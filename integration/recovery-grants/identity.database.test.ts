import assert from 'node:assert/strict'
import test from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import fc from 'fast-check'
import { TxEnvelopeTempo } from 'ox/tempo'
import { Pool } from 'pg'
import { keccak256, TransactionReceiptNotFoundError, zeroHash, type Address, type Hex } from 'viem'
import type { Client } from '../../chain/deploy/network.ts'
import { loginChallengeCapacity } from '../../server/identity/index.ts'
import { lapseProof, packetLapseTerms } from '../../chain/recovery/lapse.ts'
import { packetLapses } from '../../server/recovery-bridge/lapse.ts'
import { feeCeiling } from '../../server/submission/fees.ts'
import { runs } from '../../sim/budget.ts'
import { postgres, type Database } from '../../db/index.ts'
import { migrateService } from '../../server/storage/migration.ts'
import { recoveryRotation } from '../../server/identity/rotation.ts'
import { system } from '../../shared/runtime/index.ts'
import { txHash } from '../recovery-identity/chain.ts'
import {
  assertRecoveryMigration,
  createReceipt,
  enroll,
  world,
} from '../recovery-identity/world.ts'

function embedded(pg: PGlite): Database {
  return {
    transaction: (work) =>
      pg.transaction(async (tx) => {
        return work({
          query: (sql, args) => tx.query(sql, args),
          exec: async (sql) => {
            await tx.exec(sql)
          },
        })
      }),
  }
}

function asRole(admin: Database, role: 'migrator' | 'service' | 'independent'): Database {
  return {
    transaction: (work) =>
      admin.transaction(async (tx) => {
        await tx.exec(`SET LOCAL ROLE ${role}; SET LOCAL search_path=ledger`)
        return work(tx)
      }),
  }
}

async function recover(db: Database) {
  const w = world(db, BigInt(process.env.RECOVERY_GRANTS_SEED ?? '16388'))
  const original = await w.login(w.a)
  assert.equal(original.status, 200)
  const cookie = original.headers.get('set-cookie')?.split(';')[0]
  assert.ok(cookie)
  await createReceipt(db, w)
  await enroll(db, w, cookie)
  const rotation = recoveryRotation({
    db,
    clock: w.runtime.clock,
    client: w.chain.client,
    cosigner: w.owners.c,
    ...w.grant,
    async load() {
      return {
        wallet: w.owners.a,
        operationId: 'replace',
        transactionHash: txHash,
        window: w.window,
      }
    },
  })
  const stale = await w.challenge()
  await rotation.arm('replace')
  assert.equal((await w.read(cookie)).status, 401)
  assert.equal(await rotation.activate('replace'), 'activated')
  assert.equal(await rotation.activate('replace'), 'already-recorded')
  assert.equal((await w.login(w.b, stale)).status, 401)
  assert.equal((await w.login(w.h)).status, 401)
  assert.equal((await w.login(w.b)).status, 200)
  const { rows } = await db.transaction((tx) =>
    tx.query(`SELECT c.wallet,o.owner
    FROM credentials c CROSS JOIN operations o`),
  )
  assert.deepEqual(rows, [{ wallet: w.a.wallet, owner: w.a.wallet }])
  return w
}

async function denied(db: Database, sql: string, code = '42501') {
  await assert.rejects(
    db.transaction((tx) => tx.exec(sql)),
    { code },
  )
}

// The released ledger on an empty database: roles, every migration and the runtime grants.
async function ledger(admin: Database) {
  const owner = asRole(admin, 'migrator')
  await admin.transaction((tx) =>
    tx.exec(`CREATE ROLE migrator; CREATE ROLE service;
      CREATE ROLE independent; CREATE SCHEMA ledger AUTHORIZATION migrator;
      GRANT USAGE ON SCHEMA ledger TO service`),
  )
  await migrateService(owner, system.files)
  await assertRecoveryMigration(owner)
  await owner.transaction((tx) =>
    tx.exec(system.files.read('deploy/runtime/grants.sql', 8192).toString()),
  )
  return { owner, service: asRole(admin, 'service'), independent: asRole(admin, 'independent') }
}

async function exercise(admin: Database) {
  const { owner, service, independent } = await ledger(admin)
  const wallet = await recover(service)

  for (const table of ['recovery_activations', 'recovery_submissions']) {
    for (const sql of [`DELETE FROM ${table}`, `UPDATE ${table} SET operation_id=operation_id`]) {
      // The service may delete a submission only behind a recorded lapse (013-recovery-lapse).
      const sqlDelete = sql.startsWith('DELETE') && table === 'recovery_submissions'
      await denied(service, sql, sqlDelete ? 'P0001' : '42501')
      await denied(owner, sql, 'P0001')
    }

    await denied(service, `TRUNCATE ${table}`)
  }

  // A lapse record cannot release an activated reservation: the activation keeps its foreign keys.
  // The lapse proofs themselves are append-only.
  await denied(
    service,
    `INSERT INTO recovery_lapses(operation_id,wallet,transaction_hash,block_hash,block_number,
       released) SELECT operation_id,wallet,transaction_hash,transaction_hash,1,'{}'
       FROM recovery_submissions;
     DELETE FROM recovery_submissions`,
    '23503',
  )
  await denied(service, 'UPDATE recovery_lapses SET block_number=0')
  await denied(service, 'DELETE FROM recovery_lapses')

  await denied(service, 'UPDATE recovery_signers SET wallet=wallet')
  await denied(service, 'UPDATE credentials SET wallet=wallet')
  await denied(service, "SELECT setval('login_order',1)")
  await denied(service, 'INSERT INTO recovery_activations(cutover_order) VALUES (1)')
  await denied(service, 'INSERT INTO login_challenges(issued_order) VALUES (1)')
  await denied(independent, 'SELECT * FROM ledger.wallet_login_keys')
  await denied(independent, 'INSERT INTO ledger.recovery_submissions DEFAULT VALUES')
  return wallet
}

// Native lane: use a fresh, disposable cluster with an empty recovery_grants_test database.
// Set RECOVERY_GRANTS_POSTGRES=1 and PGHOST to its Unix socket directory; never use DATABASE_URL.
function openDatabase() {
  if (process.env.RECOVERY_GRANTS_POSTGRES === '1') {
    const host = process.env.PGHOST
    assert.ok(host?.startsWith('/'), 'expected a disposable PostgreSQL Unix socket')
    const pool = new Pool({ host, database: 'recovery_grants_test', max: 1 })

    return { db: postgres(pool), close: () => pool.end() }
  }

  const pg = new PGlite()

  return { db: embedded(pg), close: () => pg.close() }
}

test('service recovers one wallet without rewriting history', async () => {
  const { db, close } = openDatabase()

  try {
    const wallet = await exercise(db)
    const roles = ['a', 'h', 'b'] as const
    const orders = fc.shuffledSubarray([...roles], { minLength: 3, maxLength: 3 })
    await fc.assert(
      fc.asyncProperty(orders, async (order) => {
        for (const role of order) {
          const response = await wallet.login(wallet[role])
          assert.equal(response.status, role === 'b' ? 200 : 401)
        }
      }),
      { seed: 16388, numRuns: runs(3, 8), endOnFailure: true },
    )
  } finally {
    await close()
  }
})

// A sealed recovery packet that can never land must release what it reserved, through the
// service role's grants alone: its fee reservation, and the signer and submission rows that would
// otherwise freeze A or block the next attempt. Short of a finalized absence proof (still in its
// window, nonce consumed, or a receipt), nothing changes. The chain is a fixture; the SQL is not.
test('a lapsed packet releases its reservation through the service grants only', async () => {
  const { db, close } = openDatabase()

  try {
    const { service } = await ledger(db)

    // deploy/recovery/ledger.sql brackets itself in BEGIN/COMMIT for psql; run its body here.
    const bridge = system.files
      .read('deploy/recovery/ledger.sql', 16384)
      .toString()
      .replace(/^BEGIN;$/m, '')
      .replace(/^COMMIT;$/m, '')
    await db.transaction((tx) => tx.exec(bridge))
    await db.transaction((tx) => tx.exec(bridge)) // rerun on populated tables: additive, idempotent

    const sponsor = '0x5555555555555555555555555555555555555555' as Address
    const token = '0x20c0000000000000000000000000000000000001' as Address
    const fee = { feeToken: token, gas: 100_000n, maxFeePerGas: 20_000_000_000n }
    const ceiling = feeCeiling(fee.gas, fee.maxFeePerGas)
    const day = 20_000
    const validBefore = 1_800_000_100
    const hex = (n: number, bytes: number) => `0x${n.toString(16).padStart(bytes * 2, '0')}`
    const wallets = { e: hex(0xa1, 20), r: hex(0xa2, 20) } as const
    const ops = {
      e: '00000000-0000-4000-8000-00000000000e',
      r: '00000000-0000-4000-8000-00000000000f',
      held: '00000000-0000-4000-8000-0000000000e2',
    } as const
    const envelope = (to: string, nonce: bigint) =>
      TxEnvelopeTempo.serialize(
        TxEnvelopeTempo.from({
          chainId: 42431,
          calls: [{ to: to as Address, data: '0x' }],
          nonce,
          validBefore,
          ...fee,
          maxPriorityFeePerGas: 1n,
        }),
      ) as Hex
    const packets: Record<string, { wallet: string; nonce: bigint; bytes: Hex }> = {
      [ops.e]: { wallet: wallets.e, nonce: 3n, bytes: envelope(wallets.e, 3n) },
      [ops.r]: { wallet: wallets.r, nonce: 9n, bytes: envelope(wallets.r, 9n) },
    }

    // Wallet e: enrollment sealed, never landed (H reserved). Wallet r: enrolled earlier under a
    // settled packet (H kept), then a replacement sealed and armed, never landed (B, submission).
    await db.transaction(async (tx) => {
      await tx.exec('SET LOCAL search_path=ledger')
      let key = 0

      for (const wallet of Object.values(wallets)) {
        await tx.query(
          'INSERT INTO credentials(id,public_key,rp_id,wallet,counter) VALUES ($1,$2,$3,$4,0)',
          [`a-${wallet}`, hex(++key, 64), 'localhost', wallet],
        )
      }

      const signer = (wallet: string, role: string, op: string) =>
        tx.query(
          `INSERT INTO recovery_signers(id,public_key,signer,wallet,role,counter,operation_id,
            config_commitment) VALUES ($1,$2,$3,$4,$5,0,$6,$7)`,
          [`${role}-${op}`, hex(++key, 64), hex(0xb000 + key, 20), wallet, role, op, hex(1, 32)],
        )
      await signer(wallets.e, 'H', ops.e)
      await signer(wallets.r, 'H', ops.held)
      await signer(wallets.r, 'B', ops.r)
      await tx.query(
        'INSERT INTO recovery_submissions(operation_id,wallet,transaction_hash) VALUES ($1,$2,$3)',
        [ops.r, wallets.r, keccak256(packets[ops.r]!.bytes)],
      )

      for (const [id, p] of Object.entries(packets)) {
        await tx.query(
          `INSERT INTO recovery_bridge.packet(id,generation,claim,wallet,nonce,evidence,bytes,hash,
            day) VALUES ($1,1,$2,$3,$4,'{}',$5,$6,$7)`,
          [id, id === ops.r ? id : null, p.wallet, String(p.nonce), p.bytes, keccak256(p.bytes), day],
        )
        await tx.query('INSERT INTO wallet_budget(owner,day,reserved) VALUES ($1,$2,$3)', [
          p.wallet,
          day,
          String(ceiling),
        ])
      }

      await tx.query('INSERT INTO sponsor_budget(payer,token,reserved) VALUES ($1,$2,$3)', [
        sponsor,
        token,
        String(2n * ceiling),
      ])
    })

    const chain = {
      timestamp: BigInt(validBefore),
      consumed: false,
      receipt: false,
      head: { number: 77n, hash: hex(77, 32) as Hex },
    }
    const clock = { now: () => Number(chain.timestamp) * 1000 }
    const client = {
      getChainId: async () => 42431,
      async getBlock(args: { blockTag?: string; blockNumber?: bigint }) {
        assert.ok(args.blockTag === 'finalized' || args.blockNumber === chain.head.number)
        return { ...chain.head, timestamp: chain.timestamp }
      },
      async getTransactionCount({ address }: { address: Address }) {
        const p = Object.values(packets).find((x) => x.wallet === address)
        assert.ok(p)
        return Number(p.nonce) + (chain.consumed ? 1 : 0)
      },
      async getTransactionReceipt({ hash }: { hash: Hex }) {
        if (chain.receipt) return { transactionHash: hash, status: 'success' }

        throw new TransactionReceiptNotFoundError({ hash })
      },
    } as unknown as Client
    const charge = (id: string) => ({
      saved: {
        hash: keccak256(packets[id]!.bytes),
        update: {
          fee,
          sponsor,
          wallet: { owners: { a: packets[id]!.wallet as Address } },
          window: { validAfter: validBefore - 120, validBefore },
        },
      },
      resolved: false,
    })
    const attempt = (async (_: unknown, id: string) => charge(id)) as unknown as Parameters<
      typeof packetLapses
    >[4]
    const pins = { generation: '1', sponsor, token } as Parameters<typeof packetLapses>[3]
    const lapseNext = packetLapses(service, client, { clock } as never, pins, attempt)
    const snapshot = () =>
      db.transaction(async (tx) => {
        await tx.exec('SET LOCAL search_path=ledger')
        const q = async (sql: string) => (await tx.query(sql)).rows
        return {
          packets: await q('SELECT id,lapsed FROM recovery_bridge.packet ORDER BY id'),
          signers: await q('SELECT id FROM recovery_signers ORDER BY id'),
          submissions: await q('SELECT operation_id FROM recovery_submissions'),
          lapses: await q('SELECT operation_id,block_hash FROM recovery_lapses ORDER BY 1'),
          sponsor: await q('SELECT reserved::text FROM sponsor_budget'),
          wallets: await q('SELECT owner,reserved::text FROM wallet_budget ORDER BY owner'),
          logins: await q('SELECT wallet FROM wallet_login_keys ORDER BY wallet'),
        }
      })
    const before = await snapshot()
    assert.deepEqual(before.logins, [{ wallet: wallets.e }]) // A of wallet r is frozen

    // Still in the window, nonce consumed by something else, or included: no proof, no change.
    const unproven = fc.constantFrom('window', 'consumed', 'receipt')
    await fc.assert(
      fc.asyncProperty(fc.array(unproven, { minLength: 1, maxLength: 4 }), async (cases) => {
        for (const c of cases) {
          chain.timestamp = BigInt(validBefore - (c === 'window' ? 1 : 0))
          chain.consumed = c === 'consumed'
          chain.receipt = c === 'receipt'
          assert.equal(await lapseNext(system.scheduler.timeout(5000)), false)
          assert.equal(await lapseNext(system.scheduler.timeout(5000)), false)
        }

        assert.deepEqual(await snapshot(), before)
      }),
      { seed: 51108, numRuns: runs(4, 16), endOnFailure: true },
    )

    chain.timestamp = BigInt(validBefore)
    chain.consumed = false
    chain.receipt = false
    const lapsed = []

    for (let i = 0; i < 3; i++) lapsed.push(await lapseNext(system.scheduler.timeout(5000)))

    assert.deepEqual(lapsed.filter(Boolean).length, 2)
    const after = await snapshot()
    assert.deepEqual(after.packets, [
      { id: ops.e, lapsed: chain.head.hash },
      { id: ops.r, lapsed: chain.head.hash },
    ])
    assert.deepEqual(after.signers, [{ id: `H-${ops.held}` }])
    assert.deepEqual(after.submissions, [])
    assert.deepEqual(after.lapses, [
      { operation_id: ops.e, block_hash: chain.head.hash },
      { operation_id: ops.r, block_hash: chain.head.hash },
    ])
    assert.deepEqual(after.sponsor, [{ reserved: '0' }])
    assert.ok(after.wallets.every((w) => w.reserved === '0'))
    assert.deepEqual(after.logins, [{ wallet: wallets.e }, { wallet: wallets.r }])

    // The lane is live again for the same nonce; a settled or lapsed packet never lapses twice.
    const next = `${envelope(wallets.r, 9n)}00` as Hex
    await db.transaction((tx) =>
      tx.query(
        `INSERT INTO recovery_bridge.packet(id,generation,claim,wallet,nonce,evidence,bytes,hash,
          day) VALUES ($1,1,$1,$2,9,'{}',$3,$4,$5)`,
        ['00000000-0000-4000-8000-000000000010', wallets.r, next, keccak256(next), day],
      ),
    )
    await assert.rejects(
      service.transaction((tx) =>
        tx.exec(`UPDATE recovery_bridge.packet SET lapsed=NULL WHERE id='${ops.r}'`),
      ),
      { code: '23505' },
    )
  } finally {
    await close()
  }
})

// Anonymous challenge requests cannot block sign-in: at capacity the oldest outstanding challenge
// is evicted instead of every new one being refused (server/identity/index.ts). A flood of any
// size past capacity costs the attacker only the challenges it issued first.
test('an anonymous challenge flood never blocks a passkey sign-in', async () => {
  const { db, close } = openDatabase()

  try {
    const { service } = await ledger(db)
    const w = world(service, BigInt(process.env.RECOVERY_GRANTS_SEED ?? '16388'))
    const outstanding = async () =>
      (
        await service.transaction((tx) =>
          tx.query('SELECT count(*)::int AS n FROM login_challenges'),
        )
      ).rows[0]?.n
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 3 }), async (extra) => {
        const early = await w.challenge()

        for (let i = 0; i < loginChallengeCapacity + extra; i++) await w.challenge()

        assert.equal(await outstanding(), loginChallengeCapacity)
        assert.equal((await w.login(w.a, early)).status, 401)
        assert.equal((await w.login(w.a)).status, 200)
      }),
      { seed: 16389, numRuns: runs(1, 4), endOnFailure: true },
    )
  } finally {
    await close()
  }
})

// External lane-0 nonce consumption (e.g. a thief holding daily key A sending a direct tx)
// must not permanently lock enrollment or recovery: past validBefore, absent receipt + unchanged
// finalized account config proves lapse, whereas a changed config still fails closed (TLA-01).
test('external lane-0 nonce advance lapses when finalized config is unchanged, refuses if changed', async () => {
  const padHex = (n: number, bytes: number) => `0x${n.toString(16).padStart(bytes * 2, '0')}`
  await fc.assert(
    fc.asyncProperty(fc.bigInt({ min: 1n, max: 5n }), async (jump) => {
      const wallet = padHex(0xabc1, 20) as Address
      const enrolledConfig = padHex(0xbeef, 32) as Hex
      const validBefore = 1_750_000_200
      const state = {
        timestamp: BigInt(validBefore),
        nonce: 4n + jump,
        receipt: false,
        commitment: zeroHash as Hex,
        primitive: true,
      }
      const head = { number: 91n, hash: padHex(91, 32) as Hex }
      const client = {
        getChainId: async () => 42431,
        async getBlock(args: { blockTag?: string; blockNumber?: bigint }) {
          assert.ok(args.blockTag === 'finalized' || args.blockNumber === head.number)
          return { ...head, timestamp: state.timestamp }
        },
        async getTransactionCount() {
          return Number(state.nonce)
        },
        async getTransactionReceipt({ hash }: { hash: Hex }) {
          if (state.receipt) return { transactionHash: hash, status: 'success' }

          throw new TransactionReceiptNotFoundError({ hash })
        },
        async readContract({ functionName }: { functionName: string }) {
          if (functionName === 'getConfigCommitment') return state.commitment

          if (functionName === 'isAdminKey') return state.primitive

          throw new Error('unexpected readContract ' + functionName)
        },
      } as unknown as Client
      const clock = { now: () => Number(state.timestamp) * 1000 }
      const bytes = TxEnvelopeTempo.serialize(
        TxEnvelopeTempo.from({
          chainId: 42431,
          nonceKey: 0n,
          nonce: 4n,
          validBefore,
          gas: 500_000n,
          maxFeePerGas: 10n ** 9n,
          maxPriorityFeePerGas: 1n,
          calls: [{ to: wallet }],
        }),
      ) as Hex

      // 1. Sealed upgrade with consumed nonce + unchanged primitive config (zeroHash) lapses.
      const upgradeTerms = { ...packetLapseTerms(bytes, wallet), expectedConfig: zeroHash }
      assert.deepEqual(await lapseProof(client, clock, upgradeTerms), {
        blockNumber: head.number,
        blockHash: head.hash,
      })

      // 2. Uncertain upgrade (hash: null) with consumed nonce + unchanged config also lapses.
      assert.deepEqual(
        await lapseProof(client, clock, {
          sender: wallet,
          nonceKey: 0n,
          nonce: 4n,
          validBefore,
          hash: null,
          expectedConfig: zeroHash,
        }),
        { blockNumber: head.number, blockHash: head.hash },
      )

      // 3. If config actually changed on-chain, lapse MUST refuse (fail closed).
      state.commitment = enrolledConfig
      state.primitive = false
      assert.equal(await lapseProof(client, clock, upgradeTerms), null)

      // 4. Sealed replacement with consumed nonce + unchanged enrolledConfig lapses; receipt fails.
      const replaceTerms = { ...packetLapseTerms(bytes, wallet), expectedConfig: enrolledConfig }
      assert.deepEqual(await lapseProof(client, clock, replaceTerms), {
        blockNumber: head.number,
        blockHash: head.hash,
      })
      state.receipt = true
      assert.equal(await lapseProof(client, clock, replaceTerms), null)
    }),
    { seed: 51112, numRuns: 3, examples: [[1n]], endOnFailure: true },
  )
})
