// Sponsored outcomes on the whole simulated service (sim/ledger/sponsored.ts), on real
// PostgreSQL: a wallet returns as itself after signing out; a binding whose commit fails leaves
// nothing and reaches no chain, and its bytes re-posted at once bind exactly once; a bound review
// re-posted by its quote id answers without any RPC; a transfer the chain misreports never settles
// until the truth returns; held and reverted outcomes settle as the chain decided; settled
// receipts reconcile again to no effect and forged ones are refused; and the day budget spends
// exactly the chain's fee debits, on every seed. The push runs two fresh seeds, the sweep 40.
// Replay one: runSponsored(cluster, seed) from sim/ledger/sponsored.ts.
// The simulator-switched mutants are caught in sponsored-mutants.database.test.ts. One-off patches
// (documented, each reverted):
//   - server/storage/sponsored-receipt.ts postTransfer without `credit.args.amount ===
//     terms.units`: "tamper" fails on the first push seed (the misreported transfer settles);
//   - sponsoredEvidence without `isAddressEqual(r.from, a.sender)`: "replay" fails on the first
//     push seed (a receipt with another sender is reconciled);
//   - server/identity/http.ts logout keeping both the session row and the cookie: "session"
//     fails on the first push seed (the signed-out read answers 200);
//   - the wallet budget settlement charging the ceiling, not the fee debit: "budget" fails on
//     the first push seed (spent 1953, fees on chain 726);
//   - server/main/projections.ts showing a held delivery as credited: the first push seed fails
//     (the real wallet code refuses it: "Missing matching credit evidence").
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs } from '../budget.ts'
import { Cluster } from '../storage.ts'
import { runSponsored } from './sponsored.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.noBias(fc.bigInt({ min: 0n, max: (1n << 64n) - 1n }))
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

test('sponsored payments bind once and settle as the chain decided', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await runSponsored(cluster, seed)
      assert.deepEqual(run.violations, [], `replay: runSponsored(cluster, ${seed}n)`)
    }),
    { seed: 0x5905, numRuns: runs(2, 40) },
  )
})

test('the same seed gives the same log hash', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const a = await runSponsored(cluster, seed)
      assert.equal(a.hash, (await cluster.churned(() => runSponsored(cluster, seed))).hash)
    }),
    { seed: 0x5906, numRuns: runs(1, 3) },
  )
})
