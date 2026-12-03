// Run with a disposable native demousd_test ledger and sibling demousd_recovery journal.
import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { Secp256k1 } from 'ox'
import { AccountConfig, SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import { keccak256, toHex, type Hex } from 'viem'
import { weekSeconds } from '../../chain/recovery/plan.ts'
import type { Database } from '../../db/index.ts'
import { testDatabase } from '../../db/test-database.ts'
import { createIdentity } from '../../server/identity/index.ts'
import { reserveRecoverySigner } from '../../server/identity/reserve.ts'
import { verifiedUpdate } from '../../server/recovery-service/packet.ts'
import { review } from '../../server/relay/prepare.ts'
import { checkPaymentAuthority } from '../../server/relay/recovery-payment.ts'
import { tokenUnits } from '../../shared/units.ts'
import {
  promotedPaymentAuthority,
  verifyCutover,
} from '../../server/recovery-promotion/identity.ts'
import { system } from '../../shared/runtime/index.ts'
import { runs } from '../../sim/budget.ts'
import { parseSeed } from '../../sim/random.ts'
import { fixture, origin, rpId, type Fixture } from './fixture.ts'
import { httpJourney } from './http.ts'
import { restartJourney } from './restart.ts'

assert.equal(
  URL.parse(process.env.DATABASE_URL ?? '')?.pathname,
  '/demousd_test',
  'Both checks require the disposable native PostgreSQL ledger',
)

test('PostgreSQL: claim, fenced release and finalized cutover', async () => {

  // Recovery rows are retained. Use a distinct namespace per draw; the offset is replayable
  // independently of those rows on a fresh database with PROMOTION_SERVICE_SEED set.
  const override = process.env.PROMOTION_SERVICE_SEED
  const base =
    override === undefined
      ? parseSeed('0x' + system.entropy.uuid().slice(-12)) + 1n
      : parseSeed(override)
  let index = 0n
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: weekSeconds }), async (earlySeconds) => {
      const { db, close } = await testDatabase()
      const seed = base + 3n * index++

      try {
        await restartJourney(db, ledger, seed, earlySeconds)
      } catch (cause) {
        throw new Error(`Replay on fresh DB: PROMOTION_SERVICE_SEED=${base}; draw seed=${seed}`, {
          cause,
        })
      } finally {
        await close()
      }
    }),
    { seed: 46308492, examples: [[1]], numRuns: runs(3, 8), endOnFailure: true },
  )
})

test('a sealed promotion that never lands lapses only on a finalized absence proof', async () => {
  const { db, close } = await testDatabase()

  try {
    await restartJourney(db, ledger, parseSeed('0x' + system.entropy.uuid().slice(-12)) + 1n, 1, true)
  } finally {
    await close()
  }
})

// Replay the mixed-case sender regression on fresh databases with PROMOTION_SERVICE_SEED=47111.
test('explicit promotion POSTs survive restart and record only finalized ownership', async () => {
  const { db, close } = await testDatabase()
  const seed = parseSeed(
    process.env.PROMOTION_SERVICE_SEED ?? '0x' + system.entropy.uuid().slice(-12),
  )

  try {
    await httpJourney(db, ledger, seed + 128n)
  } finally {
    await close()
  }
})

async function ledger(db: Database, f: Fixture) {
  await db.transaction(async (tx) => {
    assert.equal((await tx.query('SELECT current_database() AS name')).rows[0]?.name, 'demousd_test')
    const name = '005-recovery-promotions.sql'

    assert.equal(
      (await tx.query('SELECT 1 FROM schema_migrations WHERE name=$1', [name])).rows.length,
      1,
    )
  })
  const api = createIdentity({
    db,
    origin,
    rpId,
    runtime: { ...system, clock: { ...system.clock, ...f.chain.clock } },
    recovery: {
      client: f.chain.client,
      token: f.settings.token,
      capUnits: f.settings.capUnits,
      promotion: { cosigner: f.settings.cosigner },
    },
  })
  const post = (path: string, input: unknown) =>
    api.routes.request('/api/identity/' + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, host: rpId },
      body: JSON.stringify(input),
    })

  async function challenge() {
    const r = await post('challenge', {})
    assert.equal(r.status, 200)
    return (await r.json()).challenge as string
  }

  let counter = 1

  async function login(key: Fixture['a'], issued?: string) {
    const nonce = issued ?? (await challenge())
    return post('session', {
      challenge: nonce,
      publicKey: key.key.publicKey,
      assertion: key.auth.assert(nonce, { origin, counter: ++counter }),
    })
  }

  assert.equal((await login(f.a)).status, 200)
  const work = await verifiedUpdate(f.op, f.settings)
  await db.transaction(async (tx) => {
    const h = f.h.key
    await tx.query(
      `INSERT INTO recovery_signers(id,public_key,signer,wallet,role,counter,
        operation_id,config_commitment) VALUES ($1,$2,$3,$4,'H',0,$5,$6)`,
      [h.id, h.publicKey, h.address, f.op.wallet, f.op.source, f.op.config],
    )
    await reserveRecoverySigner(tx, origin, work.ceremony, work.possession)

    const hash = f.intent.original.transactionHash
    await tx.query(
      'INSERT INTO recovery_submissions(operation_id,wallet,transaction_hash) VALUES ($1,$2,$3)',
      [f.op.id, f.op.wallet, hash],
    )
    await tx.query(
      `INSERT INTO recovery_activations(id,operation_id,transaction_hash,block_hash,
      block_number,config_commitment,token,cap_units,activated_at,expires_at)
      VALUES ($1,$2,$3,$4,4,$5,$6,$7,to_timestamp($8),to_timestamp($9))`,
      [
        f.b.key.id,
        f.op.id,
        hash,
        toHex(4n, { size: 32 }),
        AccountConfig.getCommitment(f.plan.currentConfig),
        f.settings.token.toLowerCase(),
        String(f.settings.capUnits),
        String(f.intent.original.finalizedAt),
        String(f.intent.original.expiry),
      ],
    )
  })
  const atPromotion = f.chain.state.time
  f.chain.state.time = f.intent.original.expiry - 1n
  const limited = await login(f.b)
  assert.equal(limited.status, 200)
  assert.equal((await limited.json()).authority, 'limited')
  const priorCookie = limited.headers.get('set-cookie')?.split(';')[0]
  assert.ok(priorCookie)
  f.chain.state.time = atPromotion
  assert.equal((await login(f.b)).status, 401)
  const session = (cookie: string) =>
    api.routes.request('/api/identity/session', {
      headers: { cookie, origin, host: rpId },
    })
  return { challenge, login, session, priorCookie }
}

async function denyRestrictedPayment(db: Database, f: Fixture) {
  const authority = promotedPaymentAuthority(db, f.chain, f.settings, async () => {
    throw new Error('Promoted wallet must not consult the prior registry')
  })
  const wallet = f.op.wallet
  assert.equal((await authority.load(wallet)).phase, 'promoted')
  const now = Number(f.chain.state.time)
  const policy = f.pins.policy
  const receiver = f.h.account.address
  const payment = review(
    policy,
    {
      id: f.op.id,
      owner: wallet,
      generation: 1,
      kind: 'transfer',
      recipient: receiver,
      units: tokenUnits(1n),
    },
    {
      ...f.fee,
      nonce: 0,
      observedAt: now,
      routing: {
        blockNumber: f.chain.height,
        blockHash: toHex(f.chain.height, { size: 32 }),
        receiver,
        authorized: true,
        blockedReason: 0,
      },
    },
    now,
  )
  const tx = TxEnvelopeTempo.from({ ...payment.transaction, nonce: 0n, feePayerSignature: null })
  const signature = SignatureEnvelope.from(
    await f.limited.sign({ hash: TxEnvelopeTempo.getSignPayload(tx) }),
  )
  assert.equal(signature.type, 'keychain')
  await assert.rejects(
    checkPaymentAuthority(authority, { ...tx, signature }, payment, policy),
    /Expected the current daily owner/,
  )
}

test('HTTP ledger identity: promoted B, stale challenge and lost acknowledgement', async () => {
  const { db, close } = await testDatabase()

  try {
    const f = await fixture(db)
    const site = await ledger(db, f)
    const early = await site.challenge()
    const saved = {
      intent: f.intent,
      id: '00000000-0000-4000-a000-000000000003',
      source: f.op.id,
      credentialId: f.b.key.id,
      bytes: f.bytes,
      hash: f.hash,
      proofs: f.proofs,
    }
    const canonical = toHex(f.chain.height, { size: 32 })
    const verify = () => verifyCutover(f.chain, f.settings, saved, canonical)
    await assert.rejects(
      verifyCutover(
        f.chain,
        f.settings,
        {
          ...saved,
          proofs: { ...f.proofs, h: f.op.approval! },
        },
        canonical,
      ),
    )
    const tx = TxEnvelopeTempo.deserialize(f.bytes as `0x76${string}`)
    const payload = TxEnvelopeTempo.getFeePayerSignPayload(f.plan.transaction, {
      sender: f.intent.owners.a,
    })
    const wrongFee = Secp256k1.sign({ payload, privateKey: toHex(11n, { size: 32 }) })
    const bytes = TxEnvelopeTempo.serialize(f.plan.transaction, {
      signature: tx.signature!,
      feePayerSignature: wrongFee,
    }).toLowerCase() as Hex
    await assert.rejects(
      verifyCutover(f.chain, f.settings, { ...saved, bytes, hash: keccak256(bytes) }, canonical),
    )
    f.chain.state.hash = f.hash
    f.chain.state.fault = 'not revoked'
    await assert.rejects(verify, /not revoked/)
    f.chain.state.fault = 'none'
    const apply = await verify()
    let fences = 0
    await assert.rejects(
      apply(
        db,
        async () => {
          if (++fences === 2) throw new Error('generation changed before commit')
        },
        f.chain.client,
      ),
      /generation changed before commit/,
    )
    await db.transaction(async (tx) => {
      assert.equal((await tx.query('SELECT id FROM recovery_promotions')).rows.length, 0)
      assert.equal(
        (await tx.query('SELECT 1 FROM wallet_sessions WHERE recovered_id=$1', [f.b.key.id])).rows
          .length,
        1,
      )
    })
    const current = async () => {}
    const lost: Database = {
      async transaction(work) {
        await db.transaction(work)
        throw new Error('lost acknowledgement')
      },
    }
    await assert.rejects(apply(lost, current, f.chain.client), /lost acknowledgement/)
    const held = await db.transaction((tx) =>
      tx.query('SELECT 1 FROM wallet_sessions WHERE recovered_id=$1', [f.b.key.id]),
    )
    assert.equal(held.rows.length, 0)
    assert.equal(await apply(db, current, f.chain.client), canonical)
    assert.equal((await site.login(f.a)).status, 401)
    assert.equal((await site.login(f.h)).status, 401)

    await denyRestrictedPayment(db, f)
    assert.equal((await site.session(site.priorCookie)).status, 401)
    assert.equal((await site.login(f.b, early)).status, 401)
    const login = await site.login(f.b)
    assert.equal(login.status, 200)
    const identity = {
      wallet: f.op.wallet,
      publicKey: f.b.key.publicKey,
      credentialId: f.b.key.id,
      signer: f.b.key.address,
      authority: 'promoted',
    }
    assert.deepEqual(await login.json(), identity)
    const cookie = login.headers.get('set-cookie')?.split(';')[0]
    assert.ok(cookie)
    const active = () => site.session(cookie)
    assert.deepEqual(await (await active()).json(), identity)
    const faults = fc.constantFrom('none', 'config', 'primitive', 'not revoked')
    await fc.assert(
      fc.asyncProperty(fc.array(faults, { minLength: 1, maxLength: 5 }), async (schedule) => {
        for (const fault of schedule) {
          f.chain.state.fault = fault

          assert.equal((await active()).status, fault === 'none' ? 200 : 503)
        }

        f.chain.state.fault = 'none'
        assert.deepEqual(await (await active()).json(), identity)
      }),
      {
        seed: 46308497,
        examples: [[['config', 'none', 'primitive', 'not revoked']]],
        numRuns: runs(5, 12),
        endOnFailure: true,
      },
    )
    assert.equal(await apply(db, current, f.chain.client), canonical)
    assert.deepEqual(await (await active()).json(), identity)
    const wallets = await db.transaction((tx) => tx.query('SELECT wallet FROM credentials'))
    assert.deepEqual(wallets.rows, [{ wallet: f.op.wallet }])
  } finally {
    await close()
  }
})
