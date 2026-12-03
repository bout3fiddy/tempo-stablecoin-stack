// Run against disposable PostgreSQL: RECOVERY_DATABASE_URL=... node --import tsx --test
// integration/recovery-store/journal.database.test.ts. RECOVERY_SEED replays a worker schedule.
import assert from 'node:assert/strict'
import test, { before } from 'node:test'
import { rootCertificates } from 'node:tls'
import fc from 'fast-check'
import { TxEnvelopeTempo } from 'ox/tempo'
import pg from 'pg'
import { keccak256 } from 'viem'
import { system } from '../../shared/runtime/index.ts'
import { migrateRecovery, RecoveryRefusal } from '../../server/recovery-store/index.ts'
import { verifyRecoveryTarget } from '../../server/recovery-store/database.ts'
import { loopbackPostgresTls } from './tls-fixture.ts'
import { deferred, fixtureUrl, world } from './world.ts'

before(async () => {
  await migrateRecovery(fixtureUrl(), system.files)
})

const denied = (operation: Promise<unknown>) => assert.rejects(operation, RecoveryRefusal)

const seed = Number(process.env.RECOVERY_SEED ?? 70241)
assert.ok(Number.isSafeInteger(seed) && seed >= 0 && seed <= 0xffffffff)
const sampling = { seed, numRuns: 4, endOnFailure: true }

test('IAM mode refuses an untrusted backend before requesting a token', async () => {
  const url = new URL(fixtureUrl())
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 0, max: rootCertificates.length - 1 }), async (root) => {
      let requested = 0
      const target = {
        host: 'localhost',
        port: Number(url.port || 5432),
        user: decodeURIComponent(url.username),
        ca: rootCertificates[root]!,
        getAuthToken: async () => {
          requested++
          return 'not-a-credential'
        },
      }
      const w = world()

      try {
        await denied(migrateRecovery(target, system.files))
        await denied(w.worker(system.scheduler, target).enrollmentEpoch(w.wallet))
        assert.equal(requested, 0)
      } finally {
        await w.close()
      }
    }),
    sampling,
  )
})

test('TLS PostgreSQL requests fresh credentials per physical connection', async (t) => {
  const url = new URL(fixtureUrl())
  const caFile = process.env.RECOVERY_TEST_CA_FILE
  const tls = caFile
    ? { port: Number(url.port || 5432), ca: system.files.read(caFile, 512 * 1024).toString('utf8') }
    : await loopbackPostgresTls(url)

  if ('close' in tls) t.after(tls.close)

  let requested = 0
  const target = {
    host: 'localhost',
    port: tls.port,
    user: decodeURIComponent(url.username),
    ca: tls.ca,
    getAuthToken: async () => {
      requested++
      return decodeURIComponent(url.password)
    },
  }

  // Same reachable TLS peer and backend as the success case; a bad CA must prevent auth.
  await denied(migrateRecovery({ ...target, ca: rootCertificates[0]! }, system.files))
  assert.equal(requested, 0)
  await migrateRecovery(target, system.files)
  assert.equal(requested, 1)
  const w = world()
  t.after(w.close)
  const a = w.worker(system.scheduler, target)
  assert.equal(await a.enroll(w.wallet, 0), 1)
  assert.equal(requested, 2)
  await fc.assert(
    fc.asyncProperty(fc.boolean(), async (reconnect) => {
      const previous = requested

      // Rejecting a CAS destroys the unfinished transaction's physical connection.
      if (reconnect) await denied(a.enroll(w.wallet, 0))

      assert.equal(await a.enrollmentEpoch(w.wallet), 1)
      assert.equal(requested, previous + Number(reconnect))
    }),
    { ...sampling, examples: [[false], [true]] },
  )

  // A newly authenticated connection cannot even request the provider credential when stale.
  await denied(a.enroll(w.wallet, 0))
  const beforeRotation = requested
  w.state.generation++
  await denied(a.enrollmentEpoch(w.wallet))
  assert.equal(requested, beforeRotation)
})

test('migration refuses ledger targets and repeats in the recovery database', async () => {
  const url = new URL(fixtureUrl())
  url.pathname = '/demousd_test'
  await denied(migrateRecovery(url.href, system.files))

  // A valid configured name isn't evidence about a connected backend. Exercise the same
  // pre-write check on a real foreign session without attempting any DDL there.
  url.pathname = '/postgres'
  const wrong = new pg.Client({ connectionString: url.href })
  await wrong.connect()

  try {
    await denied(verifyRecoveryTarget(wrong))
  } finally {
    await wrong.end()
  }

  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 4 }), async (migrators) => {
      await Promise.all(
        Array.from({ length: migrators }, () => migrateRecovery(fixtureUrl(), system.files)),
      )
      const reader = new pg.Client({ connectionString: fixtureUrl() })
      await reader.connect()

      try {
        await denied(verifyRecoveryTarget(reader, ''))
        const result = await reader.query('SELECT version FROM recovery.version')
        assert.deepEqual(result.rows, [{ version: 1 }])
      } finally {
        await reader.end()
      }
    }),
    sampling,
  )
})

test('lost mail replies, duplicate sends and missing evidence cannot start the wait', async (t) => {
  const w = world()
  t.after(w.close)
  const a = w.worker(),
    b = w.worker()
  await a.enroll(w.wallet, 0)
  const first = w.packet(),
    second = w.packet()
  const opened = await Promise.allSettled([a.open(first.terms), b.open(first.terms)])
  assert.equal(opened.filter((x) => x.status === 'fulfilled').length, 1)
  await denied(b.open(second.terms))
  await denied(a.claim(first.scope))
  w.state.mailFault = true
  await denied(a.deliver(first.scope))
  await w.stop(a)
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 4 }), async (duplicates) => {
      await Promise.all(Array.from({ length: duplicates }, () => denied(b.deliver(first.scope))))
      assert.equal(w.state.deliveries, 1)
    }),
    sampling,
  )
  assert.equal((await b.active(w.wallet))?.state, 'delivering')

  // Without authenticated evidence, polling neither starts the clock nor sends again.
  w.state.evidence = false
  assert.equal(await b.confirm(first.scope), null)
  assert.equal(w.state.deliveries, 1)
  assert.equal((await b.active(w.wallet))?.state, 'delivering')
  w.clock.ms += 20
  await denied(b.claim(first.scope))
  const token = w.state.token!
  await denied(b.veto(second.scope, token))
  await b.veto(first.scope, token)
  await denied(b.veto(first.scope, token))
  await denied(b.claim(first.scope))
  await b.open(second.terms)
  w.state.mailFault = false
  w.state.evidence = true
  w.state.receiptId = first.scope.id
  await b.deliver(second.scope)
  assert.equal(await b.confirm(second.scope), w.clock.ms + 10)
  await denied(b.confirm(second.scope))
  await denied(b.veto(second.scope, token))
  await b.veto(second.scope, w.state.token!)
  const third = w.packet()
  await b.open(third.terms)

  // Provider recycles the previous delivery ID. The post-delivery transaction must roll back.
  await b.deliver(third.scope)
  await denied(b.confirm(third.scope))
  w.clock.ms += 20
  await denied(b.claim(third.scope))
  assert.equal((await b.active(w.wallet))?.state, 'delivering')
})

test('seeded competing workers serialize veto and claim; a winning veto never signs', async (t) => {
  let schedule = seed
  t.diagnostic(`initial schedule seed: ${seed}`)
  const w = world()
  t.after(w.close)
  const workers = [w.worker(), w.worker()] as const
  await workers[0].enroll(w.wallet, 0)

  for (let i = 0; i < 8; i++) {
    schedule = (Math.imul(schedule, 1664525) + 1013904223) >>> 0
    const a = workers[(schedule >>> 31) as 0 | 1],
      b = workers[a === workers[0] ? 1 : 0]
    const p = w.packet(1, w.clock.ms + (i % 3 === 0 ? 30 : 0))
    await a.open(p.terms)
    await a.deliver(p.scope)
    const waitUntil = await a.confirm(p.scope)
    assert.ok(waitUntil !== null)
    assert.equal(waitUntil, Math.max(w.clock.ms + 10, p.terms.earliestMs))
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: w.clock.ms, max: waitUntil - 1 }), async (earlyMs) => {
        w.clock.ms = earlyMs
        await denied(b.claim(p.scope))
      }),
      { ...sampling, examples: [[waitUntil - 1]] },
    )
    w.clock.ms = waitUntil

    if ((schedule & 1) === 1) {
      await b.veto(p.scope, w.state.token!)
      await denied(a.claim(p.scope))
      await denied(b.send(p.scope))
      continue
    }

    // Stop the signing worker inside its locked config read; schedule veto on another connection.

    const entered = deferred(),
      resume = deferred()
    w.authority.currentConfig = async () => {
      entered.release()
      await resume.done
      return w.config
    }
    const signing = a.claim(p.scope)
    await entered.done
    const veto = denied(b.veto(p.scope, w.state.token!))
    resume.release()
    const claim = await signing
    await veto
    w.authority.currentConfig = async () => w.config
    assert.ok(claim.material === p.terms.material && claim.digest === p.terms.digest)
    await denied(b.claim(p.scope))
    w.clock.ms = p.terms.expiresMs
    await denied(a.seal(p.scope, claim.claimId, p.bytes))
    assert.equal(await a.expire(w.wallet), 1)
  }

  assert.equal(w.state.broadcasts.length, 0)
})

test('restart retries committed bytes; expiry is not finality', async (t) => {
  const w = world()
  t.after(w.close)
  const a = w.worker(),
    p = w.packet(),
    other = w.packet()
  await a.enroll(w.wallet, 0)
  await denied(a.open({ ...p.terms, digest: other.scope.digest }))
  await a.open(p.terms)
  await a.deliver(p.scope)
  await a.confirm(p.scope)
  w.clock.ms += 10
  w.state.config = w.blocks[0]
  await denied(a.claim(p.scope))
  w.state.config = w.config
  const claim = await a.claim(p.scope)
  await denied(a.send(p.scope))
  await denied(a.seal(p.scope, other.scope.id, p.bytes))
  await denied(a.seal(p.scope, claim.claimId, other.bytes))
  assert.equal(await a.seal(p.scope, claim.claimId, p.bytes), keccak256(p.bytes))

  // Negative control: try a legal state edge with an illegal packet replacement directly in SQL.
  // Even a second writer with UPDATE privileges must not rewrite the packet at reconciliation.
  const writer = new pg.Client({ connectionString: fixtureUrl() })
  await writer.connect()

  try {
    await assert.rejects(
      writer.query(
        `UPDATE recovery.intent SET state='reverted',
      final_bytes=$2, tx_hash=$3, block_number=20, block_hash=$4 WHERE id=$1`,
        [p.scope.id, other.bytes, keccak256(other.bytes), w.blocks[1]],
      ),
      { code: 'P0001', message: 'Invalid recovery journal transition' },
    )
  } finally {
    await writer.end()
  }

  w.state.sendFault = true
  await denied(a.send(p.scope))
  await w.stop(a)
  const b = w.worker()
  w.state.sendFault = false
  await denied(b.seal(p.scope, claim.claimId, other.bytes))
  w.state.config = w.blocks[0]
  await denied(b.send(p.scope))
  w.state.config = w.config

  // Entry and both config fences pass. Rotate on the *next* read, before dispatching the
  // retry. A config observation or an already sealed packet is not a generation approval.
  let sendReads = 0
  w.authority.currentGeneration = async () => (++sendReads === 4 ? 2n : 1n)
  await denied(b.send(p.scope))
  assert.equal(sendReads, 4)
  assert.deepEqual(w.state.broadcasts, [p.bytes])
  w.authority.currentGeneration = async () => 1n

  // Fault probe on a separate backend: a competing enrollment must not be able to take the
  // wallet lock while the sealed packet is crossing the broadcast boundary.
  const probe = new pg.Client({ connectionString: fixtureUrl() })
  await probe.connect()
  const broadcast = w.authority.broadcast
  let walletWasUnlocked: boolean | undefined
  w.authority.broadcast = async (bytes, signal) => {
    const lock = await probe.query<{ unlocked: boolean }>(
      'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 1)) AS unlocked',
      [w.wallet],
    )
    walletWasUnlocked = lock.rows[0]?.unlocked
    return broadcast(bytes, signal)
  }

  try {
    await b.send(p.scope)
    assert.equal(walletWasUnlocked, false)
  } finally {
    w.authority.broadcast = broadcast
    await probe.end()
  }

  assert.ok(w.state.broadcasts.length === 2 && w.state.broadcasts.every((x) => x === p.bytes))
  w.clock.ms = p.terms.expiresMs
  await denied(b.send(p.scope))
  assert.equal(await b.expire(w.wallet), 0)
  await denied(b.open(w.packet().terms))
  assert.equal(await b.reconcile(p.scope), 'pending')
  w.state.receipt = true
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 0, max: 19 }), async (height) => {
      w.state.head = BigInt(height)
      assert.equal(await b.reconcile(p.scope), 'pending')
    }),
    { ...sampling, examples: [[19]] },
  )
  w.state.head = 20n
  w.state.chainId++
  await denied(b.reconcile(p.scope))
  w.state.chainId--
  w.state.canonical = w.blocks[0]
  await denied(b.reconcile(p.scope))
  w.state.canonical = w.blocks[1]
  w.state.key = '0x44'
  await denied(b.reconcile(p.scope))
  w.state.key = p.terms.replacement
  assert.equal(await b.reconcile(p.scope), 'finalized')
  assert.deepEqual(await b.outcome(p.scope), {
    state: 'finalized',
    hash: keccak256(p.bytes),
    blockNumber: 20n,
    blockHash: w.blocks[1],
  })
  await denied(b.open(w.packet().terms))
  const client = new pg.Client({ connectionString: fixtureUrl() })
  await client.connect()

  try {
    const history = await client.query(
      `SELECT state FROM recovery.transition
        WHERE intent_id=$1 ORDER BY sequence`,
      [p.scope.id],
    )
    assert.deepEqual(
      history.rows.map((r) => r.state),
      ['notice', 'delivering', 'waiting', 'signing', 'sealed', 'finalized'],
    )
  } finally {
    await client.end()
  }
})

test('notice fences reject rotation before dispatch, evidence and commit', async (t) => {

  // Replay the reads of a send (transaction entry/commit, external entry/exit), then of its
  // confirmation (transaction entry/commit, external entry/exit, transaction entry/commit).
  // Durable state distinguishes each failure window; none starts the clock or sends again.
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 10 }), fc.boolean(), async (at, reject) => {
      const w = world()
      t.after(w.close)
      const a = w.worker()
      const p = w.packet()
      await a.enroll(w.wallet, 0)
      await a.open(p.terms)
      let reads = 0
      w.authority.currentGeneration = async () => {
        reads++

        if (reads === at && reject) throw new Error('generation source unavailable')

        return reads === at ? 2n : 1n
      }

      if (at <= 4) await denied(a.deliver(p.scope))
      else {
        await a.deliver(p.scope)
        await denied(a.confirm(p.scope))
      }

      assert.equal(reads, at)
      assert.equal(w.state.deliveries, at > 3 ? 1 : 0)
      assert.equal(w.state.evidenceReads, at > 7 ? 1 : 0)
      w.authority.currentGeneration = async () => 1n
      assert.equal((await a.active(w.wallet))?.state, at <= 2 ? 'notice' : 'delivering')

      // A fenced confirmation keeps the one veto token and a later read can still start the wait.
      if (at > 4) assert.equal(await a.confirm(p.scope), w.clock.ms + 10)

      assert.equal(w.state.deliveries, at > 3 ? 1 : 0)
      await w.stop(a)
    }),
    {
      ...sampling,
      numRuns: 12,
      examples: [
        [1, false],
        [2, true],
        [3, false],
        [4, true],
        [5, false],
        [6, true],
        [7, false],
        [8, true],
        [9, false],
        [10, true],
      ],
    },
  )
})

test(
  'a late generation read cannot approve work after its deadline',
  { timeout: 10000 },
  async (t) => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 4 }), async (at) => {
        const w = world()
        t.after(w.close)
        const entered = deferred()
        const resume = deferred()
        const deadline = new AbortController()
        const deadlines: number[] = []
        const a = w.worker({
          ...system.scheduler,
          timeout(ms) {
            deadlines.push(ms)
            return deadline.signal
          },
        })
        let reads = 0
        w.authority.currentGeneration = async () => {
          if (++reads !== at) return 1n

          entered.release()
          await resume.done // A non-cooperative source can return the right value too late.
          return 1n
        }
        const operation = denied(a.enroll(w.wallet, 0))
        await entered.done
        deadline.abort()
        await operation
        resume.release()
        assert.ok(deadlines.length > 0 && deadlines.every((ms) => ms === 3000))
        assert.equal(reads, at)
        assert.equal(w.state.verifications, at > 2 ? 1 : 0)
        const recovered = w.worker()
        assert.equal(await recovered.enrollmentEpoch(w.wallet), 0)
        assert.equal(await recovered.enroll(w.wallet, 0), 1)
        await w.close()
      }),
      { ...sampling, numRuns: 6, examples: [[1], [2], [3], [4]] },
    )
  },
)

test('claim withholds material across rotation before and after commit', async (t) => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 5 }), async (at) => {
      const w = world()
      t.after(w.close)
      const a = w.worker()
      const p = w.packet()
      await a.enroll(w.wallet, 0)
      await a.open(p.terms)
      await a.deliver(p.scope)
      w.clock.ms = (await a.confirm(p.scope))!
      let reads = 0
      w.authority.currentGeneration = async () => (++reads === at ? 2n : 1n)
      await denied(a.claim(p.scope))
      assert.equal(reads, at)
      w.authority.currentGeneration = async () => 1n
      assert.equal((await a.active(w.wallet))?.state, at < 5 ? 'waiting' : 'signing')
      assert.equal(w.state.broadcasts.length, 0)
      await w.stop(a)
    }),
    { ...sampling, examples: [[4], [5]] },
  )
})

test('restored rows cannot cross the external generation fence', async (t) => {
  const w = world()
  t.after(w.close)
  const old = w.worker(),
    p = w.packet()
  await old.enroll(w.wallet, 0)
  await old.open(p.terms)
  await old.deliver(p.scope)
  await old.confirm(p.scope)
  w.clock.ms += 10

  // Database rows remain byte-for-byte from generation 1, as in a restored snapshot.
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 1000 }), async (advance) => {
      w.state.generation += BigInt(advance)
      const restarted = w.worker()

      try {
        await denied(old.claim(p.scope))
        await denied(restarted.claim(p.scope))
      } finally {
        await w.stop(restarted)
      }
    }),
    { ...sampling, examples: [[1]] },
  )
  const current = w.worker()
  w.state.canVerify = false
  await denied(current.enroll(w.wallet, 1))
  await denied(current.open(w.packet().terms))
  w.state.canVerify = true
  assert.equal(await current.enroll(w.wallet, 1), 2)
  await denied(current.claim(p.scope))
  await denied(current.veto(p.scope, w.state.token!))
  await denied(old.enroll(w.wallet, 2))
  assert.equal(w.state.verifications, 3)
  const fresh = w.packet(2)
  await current.open(fresh.terms)
  assert.equal((await current.active(w.wallet))?.id, fresh.scope.id)
})

// A sealed packet whose window passed unincluded can never land. Without a finalized lapse proof
// it keeps the wallet's lane, whatever else is retried; with one it lapses, frees the lane for a
// new request and keeps the proof. Lane, nonce and window come from the sealed bytes.
test('only a finalized absence proof lapses a sealed packet and frees its lane', async (t) => {
  const w = world()
  t.after(w.close)
  const a = w.worker(),
    p = w.packet()
  await a.enroll(w.wallet, 0)
  await a.open(p.terms)
  await a.deliver(p.scope)
  await a.confirm(p.scope)
  w.clock.ms += 10
  const claim = await a.claim(p.scope)
  await a.seal(p.scope, claim.claimId, p.bytes)
  w.clock.ms = p.terms.expiresMs
  const sealed = { ...p.terms, bytes: p.bytes }
  const state = async () => {
    const client = new pg.Client({ connectionString: fixtureUrl() })
    await client.connect()

    try {
      const r = await client.query('SELECT state,block_hash FROM recovery.intent WHERE id=$1', [
        sealed.id,
      ])
      return r.rows[0] as { state: string; block_hash: string | null }
    } finally {
      await client.end()
    }
  }

  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.boolean(), async (attempts, fault) => {
      w.state.sendFault = fault

      for (let i = 0; i < attempts; i++) assert.equal(await a.lapse(p.scope), false)

      w.state.sendFault = false
      assert.equal(await a.expire(w.wallet), 0)
      assert.equal(await a.reconcile(p.scope), 'pending')
      await denied(a.open(w.packet().terms))
      assert.equal((await state()).state, 'sealed')
    }),
    sampling,
  )
  const read = w.state.lapseReads.at(-1)
  assert.ok(read)
  const decoded = TxEnvelopeTempo.deserialize(p.bytes as TxEnvelopeTempo.Serialized)
  assert.deepEqual(read, {
    sender: w.wallet,
    nonceKey: 0n,
    nonce: decoded.nonce,
    validBefore: decoded.validBefore,
    hash: keccak256(p.bytes),
    expectedConfig: w.config,
  })

  // Negative control straight in SQL: only 'sealed' may lapse, even with every column consistent.
  const v = world()
  t.after(v.close)
  const b = v.worker(),
    q = v.packet()
  await b.enroll(v.wallet, 0)
  await b.open(q.terms)
  await b.deliver(q.scope)
  await b.confirm(q.scope)
  const writer = new pg.Client({ connectionString: fixtureUrl() })
  await writer.connect()

  try {
    await assert.rejects(
      writer.query(
        `UPDATE recovery.intent SET state='lapsed',final_bytes=$2,tx_hash=$3,block_number=21,
        block_hash=$4 WHERE id=$1`,
        [q.scope.id, q.bytes, keccak256(q.bytes), v.blocks[1]],
      ),
      { code: 'P0001', message: 'Invalid recovery journal transition' },
    )
  } finally {
    await writer.end()
  }

  w.state.lapse = { blockNumber: 21n, blockHash: w.blocks[1] }
  assert.equal(await a.lapse(p.scope), true)
  assert.deepEqual(await state(), { state: 'lapsed', block_hash: w.blocks[1] })
  assert.equal(await a.outcome(p.scope), null)
  await denied(a.lapse(p.scope))
  await denied(a.reconcile(p.scope))
  await denied(a.send(p.scope))

  const client = new pg.Client({ connectionString: fixtureUrl() })
  await client.connect()

  try {
    await assert.rejects(
      client.query(`UPDATE recovery.intent SET state='sealed',block_number=NULL,block_hash=NULL
        WHERE id=$1`, [p.scope.id]),
      { code: 'P0001', message: 'Invalid recovery journal transition' },
    )
    const history = await client.query(
      'SELECT state FROM recovery.transition WHERE intent_id=$1 ORDER BY sequence',
      [p.scope.id],
    )
    assert.deepEqual(
      history.rows.map((r) => r.state),
      ['notice', 'delivering', 'waiting', 'signing', 'sealed', 'lapsed'],
    )
  } finally {
    await client.end()
  }

  // The lane is free: the next request opens.
  const next = w.packet()
  await a.open(next.terms)
})
