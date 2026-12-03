// The first run's race mutants (sim/startup/firstrun.ts `mutants`), each switched by the
// simulation and caught by its property on every `race` seed, and a seed's replay: the same seed
// gives the same log hash. The reconciliation mutants are in firstrun-reconcile.database.test.ts.
// The push runs one seed of each; the sweep 6 (4 replays).
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs } from '../budget.ts'
import { Cluster } from '../storage.ts'
import { runFirstRunRace, type Mutant } from './firstrun.ts'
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
  ['stale-guard', 'guard'],
  ['blind-upgrade-fence', 'fenced'],
  ['forget-completion', 'evidence'],
]

for (const [mutant, property] of caught) {
  test(`mutant: ${mutant} breaks "${property}"`, async () => {
    await fc.assert(
      fc.asyncProperty(seedArb, async (seed) => {
        const run = await runFirstRunRace(ledgers, seed, { mode: 'race', mutant })
        assert.ok(
          run.violations.some((x) => x.startsWith(`${property}:`)),
          `seed ${seed}: ${mutant} survived: ${run.violations.join('; ')}`,
        )
      }),
      { seed: 0xf127, numRuns: runs(1, 6) },
    )
  })
}

test('a first-run seed replays exactly', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const a = await runFirstRunRace(ledgers, seed)
      const b = await ledgers.cluster.churned(() => runFirstRunRace(ledgers, seed))
      assert.equal(a.hash, b.hash)
      assert.deepEqual(a.violations, b.violations)
    }),
    { seed: 0xf128, numRuns: runs(1, 4) },
  )
})
