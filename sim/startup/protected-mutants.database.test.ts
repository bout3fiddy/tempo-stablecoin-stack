// The protected startup's authority, fence and evidence mutants (sim/startup/protected.ts
// `mutants`), SQL rewrites at the simulated storage, each caught by its property on every seed;
// the admission mutants are in protected-admission.database.test.ts. The push runs one seed of
// each; the sweep 4.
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
  ['blind-authority', 'authority'],
  ['blind-cut', 'evidence'],
  ['blind-settlement', 'authority'],
  ['blind-session-fence', 'fence'],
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
      { seed: 0x9a80, numRuns: runs(1, 4) },
    )
  })
}
