// Replay of a legacy dense gap (sim/scanner/pages.ts `runGap`; S8a-1, from
// integration/scanner.database.test.ts), on real PostgreSQL: a scan exception names a receipt of
// up to 16,402 logs with more than 256 relevant transfers, replayed under seeded page faults and
// restarts. The keep-exception mutant (a replayed locator is never cleared) is caught on every
// seed.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs } from '../budget.ts'
import { Cluster } from '../storage.ts'
import { gapProperties, runGap } from './pages.ts'
import { scannerReplay } from './scenarios.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

test('a legacy dense gap replays every relevant transfer in pages of 256', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await runGap(cluster, seed)
      assert.deepEqual(run.violations, [], `replay: ${scannerReplay('gap', seed)}`)
    }),
    { seed: 0x9a91, numRuns: runs(1, 20) },
  )
})

test('mutant: a replayed exception that is never cleared never completes', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await runGap(cluster, seed, { mutant: 'keep-exception' })
      const replay = scannerReplay('gap', seed, 'keep-exception')
      assert.ok(run.applied > 0, `not exercised; replay: ${replay}`)
      assert.ok(run.broken.includes(gapProperties.complete), `it completed; replay: ${replay}`)
    }),
    { seed: 0x9a92, numRuns: runs(1, 5) },
  )
})
