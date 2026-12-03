import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { runs } from '../../sim/budget.ts'
import type { Database } from '../../db/index.ts'
import { testDatabase } from '../../db/test-database.ts'
import { recoveryRotation } from '../../server/identity/rotation.ts'
import { faults, txHash } from './chain.ts'
import { assertRecoveryMigration, createReceipt, enroll, gate, world } from './world.ts'

const cookie = (r: Response) => {
  assert.equal(r.status, 200)
  const value = r.headers.get('set-cookie')?.split(';')[0]
  assert.ok(value)
  return value
}
const refused = async (response: Promise<Response>) => {
  const r = await response
  assert.equal(r.status, 401)
  assert.equal(r.headers.get('set-cookie'), null)
}

// Run only on a real multi-connection private PostgreSQL schema. IDs, assertions, entropy,
// scheduling choices and RPC failure order are replayable with RECOVERY_IDENTITY_SEED.
async function scenario(db: Database, seed: bigint, schedule: number) {
  const w = world(db, seed)
  const original = cookie(await w.login(w.a))
  await createReceipt(db, w)
  const credits = () => db.transaction((tx) => tx.query('SELECT * FROM delivered_user_credits'))
  const historical = await credits()
  assert.equal(historical.rows.length, 1)
  await enroll(db, w, original)
  const journal = {
    wallet: w.owners.a,
    operationId: 'replace',
    transactionHash: txHash,
    window: w.window,
  }
  let signalLoad: (() => void) | undefined
  const config = {
    db,
    clock: w.runtime.clock,
    client: w.chain.client,
    cosigner: w.owners.c,
    capUnits: w.grant.capUnits,
    token: w.grant.token,
    async load() {
      signalLoad?.()
      return journal
    },
  }
  const rotation = recoveryRotation(config)
  await assert.rejects(rotation.activate('replace'), /not armed/)
  await assert.rejects(rotation.arm('wrong'), /journal entry/)

  for (const key of [w.b, w.h]) {
    await refused(w.login(key))
    await refused(w.login(key, undefined, 'YWxpYXM'))
  }

  assert.equal((await w.read(original)).status, 200)
  const lateA = await w.challenge()
  const lateB = await w.challenge()
  const sessions = [original]

  if (schedule % 2 === 0) {

    // A is in WebCrypto holding the credential lock as arming begins on another connection.
    const entered = gate(),
      release = gate(),
      arming = gate()
    w.pauseVerify(async () => {
      entered.open()
      await release.promise
    })
    const proof = w.login(w.a)
    await entered.promise
    signalLoad = arming.open
    const arm = rotation.arm('replace')
    await arming.promise
    release.open()
    sessions.push(cookie(await proof))
    await arm
    signalLoad = undefined
    w.pauseVerify()
  } else {
    await rotation.arm('replace')
  }

  for (const session of sessions) await refused(w.read(session))

  await refused(w.login(w.a, lateA))
  await refused(w.login(w.a, undefined, 'YWxpYXM'))
  const inventory = async () =>
    (
      await db.transaction((tx) =>
        tx.query(`SELECT
    (SELECT count(*)::int FROM credentials) AS wallets,
    (SELECT count(*)::int FROM recovery_activations) AS active,
    (SELECT count(*)::int FROM wallet_sessions WHERE credential_id IS NOT NULL) AS originals`),
      )
    ).rows[0]
  const pending = { wallets: 1, active: 0, originals: sessions.length }
  const order = [...faults]

  while (order.length) {
    w.chain.set(order.splice(w.random.scheduling.int(order.length), 1)[0]!)
    await assert.rejects(rotation.activate('replace'))
    await refused(w.login(w.b))
    assert.deepEqual(await inventory(), pending)
  }

  w.chain.set('none')

  // Cut power on either side of COMMIT. Without the transaction the rollback case would leave B
  // authorized; without idempotent acknowledgement the retry would depend on another RPC read.
  const onActivationWrite = (mode: 'rollback' | 'lost'): Database => ({
    async transaction(work) {
      let wrote = false
      const result = await db.transaction(async (tx) => {
        const value = await work({
          query(text, values) {
            if (/^\s*INSERT\s+INTO\s+recovery_activations\b/i.test(text)) wrote = true

            return tx.query(text, values)
          },
          exec(text) {
            return tx.exec(text)
          },
        })

        if (wrote && mode === 'rollback') throw new Error('before commit')

        return value
      })

      if (wrote && mode === 'lost') throw new Error('lost ack')

      return result
    },
  })
  await assert.rejects(
    recoveryRotation({ ...config, db: onActivationWrite('rollback') }).activate('replace'),
    /before commit/,
  )
  assert.deepEqual(await inventory(), pending)
  await assert.rejects(
    recoveryRotation({ ...config, db: onActivationWrite('lost') }).activate('replace'),
    /lost ack/,
  )
  w.chain.set('offline')
  assert.equal(await rotation.activate('replace'), 'already-recorded')
  assert.deepEqual(await inventory(), { wallets: 1, active: 1, originals: 0 })
  await refused(w.login(w.b, lateB))
  await refused(w.login(w.a))
  await refused(w.login(w.h))
  await refused(w.login(w.a, undefined, 'YWxpYXM'))
  await refused(w.login(w.b, undefined, 'YWxpYXM'))
  const unavailable = await w.login(w.b)
  assert.equal(unavailable.status, 503)
  assert.equal(unavailable.headers.get('set-cookie'), null)
  w.chain.set('none')
  const nonce = await w.challenge()
  const attempts = await Promise.all([w.login(w.b, nonce), w.login(w.b, nonce)])
  attempts.sort((a, b) => a.status - b.status)
  const fresh = cookie(attempts[0]!)
  await refused(Promise.resolve(attempts[1]!))
  const identity = {
    credentialId: w.b.id,
    wallet: w.a.wallet,
    publicKey: w.b.publicKey,
    authority: 'limited',
    signer: w.b.wallet,
  }
  assert.deepEqual(await attempts[0]!.json(), identity)
  assert.deepEqual(await (await w.read(fresh)).json(), identity)
  assert.deepEqual((await credits()).rows, historical.rows)
  w.chain.set('config')
  await refused(w.read(fresh))
  w.chain.set('offline')
  assert.equal((await w.read(fresh)).status, 503)
  w.chain.set('none')
  w.expire()
  await refused(w.read(fresh))
  await refused(w.login(w.b))
}

async function reconcileExpired(db: Database, period: number) {
  const w = world(db, 525432n, period)
  await enroll(db, w, cookie(await w.login(w.a)))
  const config = {
    db,
    clock: w.runtime.clock,
    client: w.chain.client,
    cosigner: w.owners.c,
    ...w.grant,
    load: async () => ({
      wallet: w.owners.a,
      operationId: 'replace',
      transactionHash: txHash,
      window: w.window,
    }),
  }
  await recoveryRotation(config).arm('replace')
  w.expire()
  const resumed = recoveryRotation(config)
  assert.equal(await resumed.activate('replace'), 'activated')
  assert.equal(await resumed.activate('replace'), 'already-recorded')
  const record = await db.transaction((tx) =>
    tx.query('SELECT activated_at, expires_at FROM recovery_activations'),
  )
  assert.equal(+new Date(record.rows[0]!.activated_at), w.window.validAfter * 1000)
  assert.equal(+new Date(record.rows[0]!.expires_at), (w.window.validBefore + period) * 1000)
  await refused(w.login(w.a))
  await refused(w.login(w.b))
}

test('late reconciliation records the exact grant without reviving limited login', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 300 }), async (period) => {
      const { db, close } = await testDatabase()

      try {
        await reconcileExpired(db, period)
      } finally {
        await close()
      }
    }),
    { seed: 525432, examples: [[20]], numRuns: 3 },
  )
})

async function replay(schedule: number, offset: number) {
  const seed = BigInt(process.env.RECOVERY_IDENTITY_SEED ?? '525431') + BigInt(schedule + offset)
  assert.ok(process.env.DATABASE_URL, 'DATABASE_URL must select a real PostgreSQL server')
  const { db, close } = await testDatabase()

  try {
    await assertRecoveryMigration(db)
    await scenario(db, seed, schedule)
  } catch (cause) {
    throw new Error(`Recovery cutover seed=${seed} schedule=${schedule}`, { cause })
  } finally {
    await close()
  }
}

// Offset zero preserves the original schedule witness. Generated offsets vary the signed keys
// and order of all ten chain failures without removing either contention schedule from a run.
const offsets = fc.integer({ min: 0, max: 0xffff })
const budget = {
  seed: 525431,
  examples: [[0]] as [number][],
  numRuns: runs(3, 8),
  endOnFailure: true,
}

test('an in-flight A proof cannot outlive recovery', { timeout: 60_000 }, async () => {
  await fc.assert(
    fc.asyncProperty(offsets, (offset) => replay(0, offset)),
    budget,
  )
})

test('late challenges cannot cross the finalized cutover', { timeout: 60_000 }, async () => {
  await fc.assert(
    fc.asyncProperty(offsets, (offset) => replay(1, offset)),
    budget,
  )
})
