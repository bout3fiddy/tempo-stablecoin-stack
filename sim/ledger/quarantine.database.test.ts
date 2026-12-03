// The funding cutover (sim/ledger/quarantine.ts), on real PostgreSQL from an empty database: a
// legacy backlog pauses issuance exactly when a legacy job failed; every cutover, repeated or
// concurrent, quarantines exactly the incompatible obligations and restores issuer health; legacy
// keys keep their references and credits, cash and failures; the issuer prices only compatible
// work; and a restored binding of quarantined work is never due nor claimable, only polled by its
// stored hash, on every seed. The push runs three fresh seeds, the sweep 100. Replay one:
// runQuarantine(cluster, seed) from sim/ledger/quarantine.ts. Each mutant is caught on every seed:
// quarantine-blind and quarantine-twice ("quarantined"), quarantine-unfenced ("fenced"). One-off
// patches (documented, each reverted; each fails the push property, shrunk to seed 0):
//   - the issuer_health view of server/storage/composition-schema.ts ignoring stalled jobs:
//     "paused";
//   - server/workers/issuance.ts claiming quarantined jobs (no incompatible_funding filter, no
//     reference check): "priced" (priced 5, eligible 4);
//   - quarantineFunding resetting the quarantined jobs' failures: "kept".
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs } from '../budget.ts'
import { Cluster } from '../storage.ts'
import { quarantineProperties, runQuarantine, type QuarantineMutant } from './quarantine.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.noBias(fc.bigInt({ min: 0n, max: (1n << 64n) - 1n }))
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

test('the cutover quarantines incompatible funding and keeps everything else', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await runQuarantine(cluster, seed)
      assert.deepEqual(run.violations, [], `replay: runQuarantine(cluster, ${seed}n)`)
    }),
    { seed: 0xc07, numRuns: runs(3, 100) },
  )
})

test('the same seed gives the same log hash', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const a = await runQuarantine(cluster, seed)
      assert.equal(a.hash, (await cluster.churned(() => runQuarantine(cluster, seed))).hash)
    }),
    { seed: 0xc08, numRuns: runs(1, 5) },
  )
})

const caught: Record<QuarantineMutant, string> = {
  'quarantine-blind': quarantineProperties.quarantined,
  'quarantine-twice': quarantineProperties.quarantined,
  'quarantine-unfenced': quarantineProperties.fenced,
}

for (const [mutant, property] of Object.entries(caught) as [QuarantineMutant, string][])
  test(`mutant ${mutant} breaks "${property}"`, async () => {
    await fc.assert(
      fc.asyncProperty(seedArb, async (seed) => {
        const run = await runQuarantine(cluster, seed, { mutant })
        const replay = `runQuarantine(cluster, ${seed}n, { mutant: '${mutant}' })`
        assert.ok(run.applied > 0, `not exercised; replay: ${replay}`)
        assert.ok(run.broken.includes(property), `${run.broken.join(', ')}; replay: ${replay}`)
      }),
      { seed: 0xc09, numRuns: runs(1, 10) },
    )
  })
