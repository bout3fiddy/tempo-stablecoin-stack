// A legacy ledger upgraded through migration 008 (sim/scanner/upgrade.ts; S8a-1, from
// integration/upgrade.database.test.ts), on real PostgreSQL from an empty database, in both
// variants ('base mint': a 007 writer certified the block; 'exceptions': 006-009 apply to 005).
// Mutants, each caught on every seed: certify-unverified (the settlement cursor ignores
// unverified legacy events), keep-007-cursors (008 keeps the 007 checkpoints) and
// duplicate-activity (token activity without its key).
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs } from '../budget.ts'
import { Cluster } from '../storage.ts'
import type { ScannerMutantName } from './mutants.ts'
import { scannerReplay } from './scenarios.ts'
import { runUpgrade, upgradeProperties, type Missing } from './upgrade.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

const scenario = (missing: Missing) =>
  missing === 'base mint' ? 'upgrade-base-mint' : 'upgrade-exceptions'

for (const [missing, fcSeed] of [
  ['base mint', 0x0081],
  ['exceptions', 0x0082],
] as const)
  test(`008 withholds settlement until canonical replay observes missing ${missing}`, async () => {
    await fc.assert(
      fc.asyncProperty(seedArb, async (seed) => {
        const run = await runUpgrade(cluster, seed, { missing })
        assert.deepEqual(run.violations, [], `replay: ${scannerReplay(scenario(missing), seed)}`)
      }),
      { seed: fcSeed, numRuns: runs(1, 30) },
    )
  })

const caught: [ScannerMutantName, Missing, string, number][] = [
  ['certify-unverified', 'exceptions', upgradeProperties.report, 0x0083],
  ['certify-unverified', 'base mint', upgradeProperties.withheld, 0x0084],
  ['keep-007-cursors', 'base mint', upgradeProperties.withheld, 0x0085],
  ['duplicate-activity', 'exceptions', upgradeProperties.replay, 0x0086],
]

for (const [mutant, missing, property, fcSeed] of caught)
  test(`mutant: ${mutant} breaks "${property}" (${missing})`, async () => {
    await fc.assert(
      fc.asyncProperty(seedArb, async (seed) => {
        const run = await runUpgrade(cluster, seed, { missing, mutant })
        const replay = scannerReplay(scenario(missing), seed, mutant)
        assert.ok(run.applied > 0, `not exercised; replay: ${replay}`)
        assert.ok(run.broken.includes(property), `held; replay: ${replay}`)
      }),
      { seed: fcSeed, numRuns: runs(1, 10) },
    )
  })
