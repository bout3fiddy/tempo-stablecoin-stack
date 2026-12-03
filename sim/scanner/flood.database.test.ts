// A third-party log flood cannot pin the wallet (sim/scanner/pages.ts `runFlood`; S8a-1, from
// integration/scanner.database.test.ts), on real PostgreSQL: 16,401 logs in block 8, one or two
// scanners racing, the head moving at seeded times and a wallet reader polling the projection.
// Mutants, each caught on every seed: frozen-partial (the dense position never advances) and
// publish-partial (a page that ends inside block 8 moves the activity cursor to it).
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs } from '../budget.ts'
import { Cluster } from '../storage.ts'
import { floodProperties, runFlood } from './pages.ts'
import { scannerReplay } from './scenarios.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

test('a log flood cannot pin wallet history or balance behind an early block', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await runFlood(cluster, seed)
      assert.deepEqual(run.violations, [], `replay: ${scannerReplay('flood', seed)}`)
      assert.ok(Number(run.notes.reads) > 0, 'the wallet was read while the scanners paged')
    }),
    { seed: 0x5ca1, numRuns: runs(1, 20) },
  )
})

test('mutant: a dense position that never advances pins the wallet', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await runFlood(cluster, seed, { mutant: 'frozen-partial' })
      const replay = scannerReplay('flood', seed, 'frozen-partial')
      assert.ok(run.applied > 0, `not exercised; replay: ${replay}`)

      for (const property of [floodProperties.bound, floodProperties.final])
        assert.ok(run.broken.includes(property), `"${property}" held; replay: ${replay}`)
    }),
    { seed: 0x5ca2, numRuns: runs(1, 5) },
  )
})

test('mutant: a partly paged block published to the wallet is caught', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await runFlood(cluster, seed, { mutant: 'publish-partial' })
      const replay = scannerReplay('flood', seed, 'publish-partial')
      assert.ok(run.applied > 0, `not exercised; replay: ${replay}`)
      assert.ok(run.broken.includes(floodProperties.wallet), `held; replay: ${replay}`)
    }),
    { seed: 0x5ca3, numRuns: runs(1, 5) },
  )
})
