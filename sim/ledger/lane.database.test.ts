// A stalled issuer lane (sim/ledger/lane.ts), on real PostgreSQL: ten lost send responses or a
// lagging signer's expired attempt stall the lane exactly there, and ten failed quotes leave the
// job retrying; while it is stalled every new deposit is refused with nothing credited and the
// original key still answers; the issuer never signs again; an interrupted settlement leaves
// nothing; a finalized revert with no token log is settled through the stored hash alone and,
// once the lane heals, signed again once and minted once; a finalized mint once; a wallet read
// without the balance RPC answers the last block-pinned read. The push runs two fresh seeds, the
// sweep 60. Replay one: runLane(cluster, seed) from sim/ledger/lane.ts. The mutants are caught in
// lane-mutants.database.test.ts. One-off patch (documented, reverted): walletDTO
// (server/main/projections.ts) storing a zero balance when the balance read fails breaks
// "wallet" on every seed that settles a mint (first: runLane(cluster, 2n), cause expired).
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs } from '../budget.ts'
import { Cluster } from '../storage.ts'
import { runLane } from './lane.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.noBias(fc.bigInt({ min: 0n, max: (1n << 64n) - 1n }))
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

test('a stalled issuer lane pauses issuance and settles only through its stored hash', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await runLane(cluster, seed)
      assert.deepEqual(run.violations, [], `replay: runLane(cluster, ${seed}n)`)
    }),
    { seed: 0x1a4e, numRuns: runs(2, 60) },
  )
})

test('the same seed gives the same log hash', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const again = await cluster.churned(() => runLane(cluster, seed))
      assert.equal((await runLane(cluster, seed)).hash, again.hash)
    }),
    { seed: 0x1a4f, numRuns: runs(1, 5) },
  )
})
