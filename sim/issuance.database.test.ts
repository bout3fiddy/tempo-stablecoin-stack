// Issuance liveness after faults heal (sim/issuance.ts), on real PostgreSQL: the whole service
// under the simulator, a lost mint, RPC errors past its validity, finality stalls and a forward
// step of the host clock. Every deposit mints exactly once, under its own reference, within the
// bound after the heal; later deposits are not blocked and the issuer lane reopens. The push
// runs one fresh seed; the sweep (SIM_SWEEP=1) runs 300. The seeds that failed before an expired
// issuer attempt could be retired (2 and 5) are passing regressions in sim/regressions.json; the
// mutants of the retry are caught in issuance/mutants.database.test.ts, and a seed replays in
// issuance/replay.database.test.ts.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs } from './budget.ts'
import { boundMs, holds, runIssuance } from './issuance.ts'
import { Cluster } from './storage.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

test('every deposit mints exactly once within the bound after issuer faults heal', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await runIssuance(cluster, seed)
      assert.ok(run.plan && run.healedAt !== undefined, `seed ${seed}: the plan did not run`)
      assert.deepEqual(
        run.violations,
        [],
        `seed ${seed} (bound ${boundMs} ms after the heal; replay: ` +
          `npm run sim -- --scenario issuance --seed ${seed})`,
      )
      assert.ok(holds(run))
      assert.ok(run.recoveryMs !== undefined && run.recoveryMs <= boundMs)
    }),
    { seed: 0x155e, numRuns: runs(1, 300) },
  )
})
