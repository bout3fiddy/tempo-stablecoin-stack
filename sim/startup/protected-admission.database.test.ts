// The protected startup's admission mutants (sim/startup/protected.ts `mutants`), SQL rewrites of
// checkWorkers at the simulated storage, each caught by its property on every seed. Split from
// protected-mutants.database.test.ts to keep each file's push time short. The push runs one seed
// of each; the sweep 4.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs } from '../budget.ts'
import { Cluster } from '../storage.ts'
import { runProtectedStartup, type Mutant } from './protected.ts'
import { Ledgers } from './world.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
let cluster: Cluster
let ledgers: Ledgers

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
  ledgers = await Ledgers.open(cluster)
})

after(async () => {
  await ledgers?.close()
  await cluster?.close()
})

const caught: [Mutant, string][] = [
  ['admit-stalled', 'gates'],
  ['drop-gap-check', 'workers'],
  ['strict-admission', 'recover'],
]

for (const [mutant, property] of caught) {
  test(`mutant: ${mutant} breaks "${property}"`, async () => {
    await fc.assert(
      fc.asyncProperty(seedArb, async (seed) => {
        const run = await runProtectedStartup(ledgers, seed, { mutant })
        assert.ok(
          run.violations.some((x) => x.startsWith(`${property}:`)),
          `seed ${seed}: ${mutant} survived: ${run.violations.join('; ')}`,
        )
      }),
      { seed: 0x9a81, numRuns: runs(1, 4) },
    )
  })
}
