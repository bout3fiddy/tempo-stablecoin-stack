// The sponsored signing handoff through the whole simulated service (sim/domain/relay/handoff.ts),
// on real PostgreSQL: changed or stale handoffs are refused with the ledger unchanged; the relay's
// persistence tail stores exactly the co-signed attempt, inside its window, once; the honest
// binding is idempotent and stores the reviewed lane; a legacy binding resolves by its stored hash
// for its owner only. The push runs one fresh seed; the sweep (SIM_SWEEP=1) runs 20. Each storage
// mutant of handoff.ts is caught on its pinned witness in handoff-mutants.database.test.ts.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs } from '../../budget.ts'
import { Cluster } from '../../storage.ts'
import { handoffReplay } from '../../witness/domain-relay.ts'
import { runHandoff } from './handoff.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

test('a signing handoff binds once, only for the reviewed bytes, and refusals change nothing', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await runHandoff(cluster, seed)
      assert.deepEqual(run.violations, [], `seed ${seed}; replay: ${handoffReplay(seed)}`)
      assert.ok(run.counts.changed >= 6 && run.counts.persisted >= 30 && run.counts.legacy >= 2)
    }),
    { seed: 0x7e1c01, numRuns: runs(1, 20) },
  )
})

test('the same seed gives the same log hash, the heap churned under the second run', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const a = await runHandoff(cluster, seed)
      const b = await cluster.churned(() => runHandoff(cluster, seed))
      assert.equal(b.hash, a.hash, `seed ${seed}; replay: ${handoffReplay(seed)}`)
    }),
    { seed: 0x7e1c02, numRuns: runs(1, 3) },
  )
})
