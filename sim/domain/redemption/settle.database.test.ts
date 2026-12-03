// Settlement and payout of a redemption, as properties over the real modules on real PostgreSQL (a
// clone of the simulation's migrated template per case), with generated evidence and bank answers:
//   - only the canonical, intent-bound receipt opens a payable: every generated change to the
//     evidence (logs dropped, reordered, duplicated or forged; status, sender, hashes, block,
//     finality, chain, amounts, topics, removed flags) is refused, links nothing and leaves the redemption
//     unpaid; the redemption intent the relay checks binds the batch and the delivered route;
//   - a complete sponsored receipt (approval, the burn's zero-address transfer, the fee charge and
//     other logs around the pull, Burn and Redeemed, in any order) settles once; replays change
//     nothing; an immutable event already stored at the burn's position refuses settlement and
//     rolls back every link;
//   - a payout pays once whatever the bank answers: a receipt with other terms is reconciled,
//     never paid over; a lost reply leaves the debit for a restarted worker to find and
//     acknowledge without paying again; other terms are refused by the bank.
// MUTANT: the one-off patches in the plan's S8 note (a receipt check dropped, a payout that pays
// over a mismatched receipt, a restarted worker that pays without looking up) each fail here.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import pg from 'pg'
import { encodeAbiParameters, encodeEventTopics, type Hex, type Log } from 'viem'
import { Abis, Addresses } from 'viem/tempo'
import { postgres, type Database } from '../../../db/index.ts'
import { createBank } from '../../../server/payments/index.ts'
import { redemptionIntent } from '../../../server/redemption/intent.ts'
import { payoutPage, payRedemption } from '../../../server/redemption/payout.ts'
import { settleRedemption, type RedemptionEvidence } from '../../../server/redemption/settle.ts'
import { policy } from '../../../server/relay/fixture.test-support.ts'
import { system, type Runtime } from '../../../shared/runtime/index.ts'
import { runs } from '../../budget.ts'
import { Cluster } from '../../storage.ts'
import { addr, deployment, hash, redemptions, user } from './ledger.ts'
import { cents as bankCents, type Cents } from '../../../shared/units.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

/** A clone with a funded deposit and a signed $`cents` redemption, its receipt's evidence. */
async function burned(cents: bigint) {
  const name = await cluster.create()
  const pool = new pg.Pool({
    connectionString: cluster.connectionString(name),
    max: 4,
    options: '-c search_path=public,pg_catalog -c TimeZone=UTC',
  })
  // Dropping the clone ends its idle connections; that is the end of the case.
  pool.on('error', () => {})
  const t = Date.UTC(2026, 0, 1)
  const base = postgres(pool)
  const db: Database = {
    transaction: (work) =>
      base.transaction(async (tx) => {
        await tx.query("SELECT set_config('sim.now',$1,true),set_config('sim.clock',$1,true)", [
          String(t),
        ])
        return work(tx)
      }),
  }
  let n = 0
  const runtime = {
    clock: { now: () => t, monotonic: () => 0 },
    entropy: {
      uuid: () => `00000000-0000-4000-8000-${(++n).toString(16).padStart(12, '0')}`,
      bytes: (k: number) => new Uint8Array(k).fill(++n % 256),
    },
    scheduler: system.scheduler,
  } as unknown as Pick<Runtime, 'clock' | 'entropy' | 'scheduler'>
  const r = redemptions(db, runtime)
  await r.fund(cents + 200n)
  const { op, proof } = await r.redemption(cents)
  const sql = async (text: string, args: unknown[] = []) =>
    (await db.transaction((tx) => tx.query(text, args))).rows
  const state = () =>
    sql(
      `SELECT (SELECT count(*)::int FROM finalized_events WHERE operation_id=$1) AS events,
      (SELECT count(*)::int FROM finalized_events) AS stored,
      (SELECT count(*)::int FROM finalized_deliveries) AS deliveries,
      (SELECT count(*)::int FROM burn_payables) AS payables,
      (SELECT count(*)::int FROM bank_movements WHERE kind='redemption') AS payouts,
      (SELECT state FROM operations WHERE id=$1) AS state`,
      [op.id],
    )
  return {
    db,
    op,
    proof,
    id: runtime.entropy.uuid,
    sql,
    state,
    async close() {
      await pool.end()
      await cluster.drop(name)
    },
  }
}
type Burned = Awaited<ReturnType<typeof burned>>

const settle = (b: Burned, e: RedemptionEvidence) =>
  b.db.transaction((tx) => settleRedemption(tx, e))

/** Every way the generated change can make the evidence not the canonical receipt. */
const changes = [
  'no logs',
  'drop a log',
  'reverted',
  'finalized below',
  'not canonical',
  'other chain',
  'other sender',
  'other transaction',
  'log emitter',
  'log topic',
  'log amount',
  'log transaction',
  'log removed',
  'second Redeemed',
  'held by the guard',
  'out of order',
] as const
type Change = (typeof changes)[number]
const word = (n: number): Hex => hash(BigInt(n) + 77n)

function change(e: RedemptionEvidence, what: Change, i: number, k: number) {
  const logs = e.receipt.logs as Log<bigint, number, false>[]
  // A change to a log the evidence no longer has (after another change dropped it) is no change.
  const at = logs.length ? (i % 3) % logs.length : 0

  if (!logs.length && what !== 'no logs' && what.match(/log|Redeemed|guard|order/)) return

  switch (what) {
    case 'no logs':
      return void (e.receipt.logs = [])
    case 'drop a log':
      return void logs.splice(at, 1)
    case 'reverted':
      return void (e.receipt.status = 'reverted')
    case 'finalized below':
      return void (e.finalizedHead = e.receipt.blockNumber - BigInt(1 + (k % 5)))
    case 'not canonical':
      return void (e.canonicalHashAtReceiptHeight = word(k))
    case 'other chain':
      return void (e.chainId += 1 + (k % 9))
    case 'other sender':
      return void (e.receipt.from = addr(2 + (k % 50)))
    case 'other transaction':
      return void (e.receipt.transactionHash = word(k))
    case 'log emitter':
      // The token's logs from the controller, the controller's from the token, or a stranger.
      return void (logs[at]!.address =
        k % 2 ? addr(100 + (k % 50)) : at === 2 ? deployment.token : deployment.controller)
    case 'log topic': {
      const topics = logs[at]!.topics as Hex[]
      return void (topics[1 + (k % (topics.length - 1))] = word(k))
    }
    case 'log amount':
      return void (logs[at]!.data = encodeAbiParameters(
        [{ type: 'uint256' }],
        [BigInt(e.receipt.logs[at]!.data) + BigInt(1 + (k % 1000)) * (k % 2 ? 1n : -1n)],
      ))
    case 'log transaction':
      return void (logs[at]!.transactionHash = word(k))
    case 'log removed':
      return void (logs[at]!.removed = true)
    case 'second Redeemed':
      return void logs.push({ ...logs[2]!, logIndex: 3 + (k % 5) })
    case 'out of order': {
      const [a, z] = at === 2 ? [0, 2] : [at, at + 1]
      ;[logs[a], logs[z]] = [logs[z]!, logs[a]!]
      return void logs.forEach((l, logIndex) => (l.logIndex = logIndex))
    }
    case 'held by the guard':
      return void logs.push({
        ...logs[0]!,
        address: Addresses.receivePolicyGuard,
        logIndex: 3 + (k % 5),
        topics: encodeEventTopics({
          abi: Abis.receivePolicyGuard,
          eventName: 'TransferBlocked',
          args: { token: deployment.token, receiver: deployment.controller, blockedNonce: 1n },
        }) as Log['topics'],
        data: encodeAbiParameters(
          [{ type: 'uint256' }, { type: 'uint8' }, { type: 'bytes' }],
          [BigInt(e.receipt.logs[0]!.data), 1, '0x1234'],
        ),
      })
  }
}

test('only the canonical, intent-bound receipt opens a payable', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.bigInt({ min: 1n, max: 9_000n }),
      fc.uniqueArray(fc.constantFrom(...changes), { minLength: 1, maxLength: 3 }),
      fc.nat(),
      fc.nat(),
      async (cents, what, i, k) => {
        const b = await burned(cents)

        try {
          const before = await b.state()
          const bad = structuredClone(b.proof)

          for (const w of what) change(bad, w, i, k)

          await assert.rejects(settle(b, bad), /Unmatched redemption/, what.join(', '))
          assert.deepEqual(await b.state(), before, `${what.join(', ')} linked something`)
          const bank = createBank(b.db, { id: b.id })
          await assert.rejects(payRedemption(b.db, bank, b.op.id), /No matched redemption/)
          assert.deepEqual(await b.state(), before)
        } finally {
          await b.close()
        }
      },
    ),
    { seed: 0x5e77, numRuns: runs(6, 200), endOnFailure: true },
  )
})

test('the redemption intent binds its batch and the delivered route', async () => {
  const b = await burned(300n)

  try {
    const terms = b.op.intent!
    const relay = { ...policy, ...deployment }
    assert.deepEqual(redemptionIntent(terms, 1, relay), {
      kind: 'redemption',
      generation: 1,
      owner: user,
      ref: b.op.reference,
      units: BigInt(b.op.units),
      id: b.op.id,
    })
    fc.assert(
      fc.property(
        fc.constantFrom('drop call', 'swap calls', 'call data', 'call value', 'held', 'receiver', 'generation'),
        fc.nat(),
        (what, k) => {
          const calls = [...terms.calls]
          let generation = 1
          let route = terms.reviewedRoute

          if (what === 'drop call') calls.splice(k % 2, 1)

          if (what === 'swap calls') calls.reverse()

          if (what === 'call data')
            calls[k % 2] = { ...calls[k % 2]!, data: `${calls[k % 2]!.data.slice(0, -2)}ff` as Hex }

          if (what === 'call value') calls[k % 2] = { ...calls[k % 2]!, value: '1' as '0' }

          if (what === 'held') route = { ...route, expectedDisposition: 'held' }

          if (what === 'receiver') route = { ...route, resolvedReceiver: addr(200 + (k % 50)) }

          if (what === 'generation') generation = [0, -1, 1.5][k % 3]!

          assert.throws(() => redemptionIntent({ ...terms, calls, reviewedRoute: route }, generation, relay))
        },
      ),
      { seed: 0x5e78, numRuns: runs(50, 2_000) },
    )
  } finally {
    await b.close()
  }
})

/** Logs a sponsored receipt carries besides the matched three. */
function extras(e: RedemptionEvidence, k: number): Log<bigint, number, false>[] {
  const [pull] = e.receipt.logs as Log<bigint, number, false>[]
  const extra = (topics: ReturnType<typeof encodeEventTopics>, data?: Hex) => ({
    ...pull!,
    topics: topics as Log['topics'],
    ...(data && { data }),
  })
  return [
    extra(encodeEventTopics({ abi: Abis.tip20, eventName: 'Approval', args: { owner: user, spender: deployment.controller } })),
    extra(
      encodeEventTopics({
        abi: Abis.tip20,
        eventName: 'Transfer',
        args: { from: deployment.controller, to: '0x0000000000000000000000000000000000000000' },
      }),
    ),
    extra(
      encodeEventTopics({
        abi: Abis.tip20,
        eventName: 'Transfer',
        args: { from: deployment.sponsor, to: Addresses.feeManager },
      }),
      hash(1 + (k % 9)),
    ),
  ].slice(0, 1 + (k % 3))
}

test('a complete sponsored receipt settles once, and a conflicting stored event rolls back', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.bigInt({ min: 1n, max: 9_000n }),
      fc.nat(),
      fc.integer({ min: 1, max: 3 }),
      fc.boolean(),
      async (cents, k, replays, conflict) => {
        const b = await burned(cents)

        try {
          const e = structuredClone(b.proof)
          // The matched three, in their order, among the receipt's other logs, placed anywhere.
          const all = [...(e.receipt.logs as Log<bigint, number, false>[])]

          for (const [j, x] of extras(e, k).entries()) all.splice((k >> (2 * j)) % (all.length + 1), 0, x)

          e.receipt.logs = all.map((l, logIndex) => ({ ...l, logIndex }))
          const burn = e.receipt.logs.find((l) => l.topics[0] === b.proof.receipt.logs[1]!.topics[0])!

          if (conflict) {
            // A scan already stored another immutable Burn at the burn's position.
            await b.sql(
              `INSERT INTO finalized_events(chain_id,emitter,tx_hash,log_index,block_number,
              block_hash,event_type,fields) VALUES($1,$2,$3,$4,$5,$6,'burn',$7)`,
              [
                deployment.chainId,
                deployment.token,
                e.receipt.transactionHash,
                burn.logIndex,
                String(e.receipt.blockNumber),
                e.receipt.blockHash,
                JSON.stringify({ amount: '1', from: deployment.controller }),
              ],
            )
            const before = await b.state()
            await assert.rejects(settle(b, e), /conflicting stored event/)
            assert.deepEqual(await b.state(), before)
            assert.deepEqual(await b.sql('SELECT operation_id FROM finalized_events'), [
              { operation_id: null },
            ])
            return
          }

          await settle(b, e)
          const once = await b.state()
          assert.deepEqual(once[0], {
            events: 3,
            stored: 3,
            deliveries: 1,
            payables: 1,
            payouts: 0,
            state: 'burned',
          })

          for (let j = 0; j < replays; j++) await settle(b, e)

          assert.deepEqual(await b.state(), once, 'a replayed settlement changed the ledger')
        } finally {
          await b.close()
        }
      },
    ),
    { seed: 0x5e79, numRuns: runs(4, 150), endOnFailure: true },
  )
})

test('a payout pays once whatever the bank answers', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.bigInt({ min: 1n, max: 9_000n }),
      fc.constantFrom('other cents', 'other alias', 'other operation', 'lost reply', 'none'),
      fc.nat(),
      async (cents, answer, k) => {
        const b = await burned(cents)

        try {
          await settle(b, b.proof)
          const real = createBank(b.db, { id: b.id })
          let pays = 0
          const bank = {
            ...real,
            async lookup(id: string) {
              const found = await real.lookup(id)

              if (answer === 'none' || answer === 'lost reply') return found

              // A bank that answers with a receipt for other terms.
              return {
                id: b.id(),
                operationId: answer === 'other operation' ? b.id() : id,
                alias: answer === 'other alias' ? 'fake:savings' : 'fake:checking',
                cents: answer === 'other cents' ? String(cents + BigInt(1 + (k % 50))) : String(cents),
              }
            },
            async pay(id: string, c: Cents, alias: string) {
              pays++
              const receipt = await real.pay(id, c, alias)

              if (answer === 'lost reply') throw new Error('the bank reply was lost')

              return receipt
            },
          }
          const page = await payoutPage(b.db, bank as typeof real)
          const after = (await b.state())[0]

          if (answer === 'none') {
            assert.deepEqual(page, { after: null, retry: [], reconcile: [] })
            assert.equal(pays, 1)
            assert.deepEqual([after!.payouts, after!.state], [1, 'settled'])
          } else if (answer === 'lost reply') {
            assert.deepEqual(page, { after: null, retry: [b.op.id], reconcile: [] })
            assert.deepEqual([after!.payouts, after!.state], [1, 'burned'])
            // A restarted worker finds the receipt and acknowledges it, paying nothing.
            let repaid = 0
            const restarted = {
              lookup: (id: string) => real.lookup(id),
              pay: async () => {
                repaid++
                throw new Error('a restarted worker paid again')
              },
            }
            assert.deepEqual(await payoutPage(b.db, restarted as unknown as typeof real), {
              after: null,
              retry: [],
              reconcile: [],
            })
            assert.equal(repaid, 0)
            assert.equal((await b.state())[0]!.state, 'settled')
          } else {
            // A receipt for other terms is reconciled, never paid over.
            assert.deepEqual(page, { after: null, retry: [], reconcile: [b.op.id] })
            assert.equal(pays, 0)
            assert.deepEqual([after!.payouts, after!.state], [0, 'burned'])
          }

          // The bank refuses other terms for this redemption, paid or not.
          const owed = bankCents(cents)
          await assert.rejects(
            real.pay(b.op.id, bankCents(owed + 1n), 'fake:checking'),
            /terms differ/,
          )
          await assert.rejects(real.pay(b.op.id, owed, 'fake:savings'), /terms differ/)
          const debits = await b.sql(
            "SELECT count(*)::int AS n FROM bank_movements WHERE kind='redemption'",
          )
          assert.ok(debits[0]!.n <= 1, 'paid twice')
        } finally {
          await b.close()
        }
      },
    ),
    { seed: 0x5e7a, numRuns: runs(5, 150), endOnFailure: true },
  )
})
