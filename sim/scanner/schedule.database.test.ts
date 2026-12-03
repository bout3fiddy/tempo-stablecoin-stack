// Seeded sparse and dense scans (sim/scanner/pages.ts `runSchedule`; S8a-1, from
// integration/scanner.database.test.ts), on real PostgreSQL: duplicated and reordered logs, page
// faults before the cursor commit, restarts, changed partial and finalized checkpoints, bounded
// receipt reads, completion and idempotent rescans. Mutants: duplicate-activity (token activity
// without its key) is caught on every seed, frozen-partial (the dense position never advances)
// on every dense one. The same seed gives the same log hash.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs } from '../budget.ts'
import { Cluster } from '../storage.ts'
import { runSchedule, scheduleProperties } from './pages.ts'
import { scannerReplay } from './scenarios.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

test('seeded sparse and dense scans: duplicates, reorders, faults and checkpoints', async () => {
  const shapes = { sparse: 0, dense: 0 }
  const numRuns = runs(4, 100)
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await runSchedule(cluster, seed)
      assert.deepEqual(run.violations, [], `replay: ${scannerReplay('schedule', seed)}`)
      shapes[run.shape?.large === undefined ? 'sparse' : 'dense']++
    }),
    { seed: 0x5c4e, numRuns },
  )
  // The seeds draw both kinds of history.
  assert.ok(shapes.sparse > 0 && shapes.dense > 0, JSON.stringify(shapes))
})

test('the same seed gives the same log hash', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const a = await runSchedule(cluster, seed)
      const b = await cluster.churned(() => runSchedule(cluster, seed))
      assert.equal(a.hash, b.hash)
    }),
    { seed: 0x5c4f, numRuns: runs(1, 10) },
  )
})

test('mutant: token activity without its key changes state on a rescan', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await runSchedule(cluster, seed, { mutant: 'duplicate-activity' })
      const replay = scannerReplay('schedule', seed, 'duplicate-activity')
      assert.ok(run.applied > 0, `not exercised; replay: ${replay}`)
      assert.ok(run.broken.includes(scheduleProperties.rescan), `rescan held; replay: ${replay}`)
    }),
    { seed: 0x5c50, numRuns: runs(2, 20) },
  )
})

test('mutant: a dense position that never advances never completes a dense block', async () => {
  let dense = 0
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await runSchedule(cluster, seed, { mutant: 'frozen-partial' })
      const replay = scannerReplay('schedule', seed, 'frozen-partial')

      // A sparse history never pages inside a block: the mutant has nothing to freeze.
      if (run.shape?.large === undefined) return

      dense++
      assert.ok(run.applied > 0, `not exercised; replay: ${replay}`)
      assert.ok(run.broken.includes(scheduleProperties.complete), `held; replay: ${replay}`)
    }),
    { seed: 0x5c51, numRuns: runs(2, 20) },
  )
  assert.ok(dense > 0, 'no dense history drawn')
})
