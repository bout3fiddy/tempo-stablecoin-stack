// The first run's reconciliation mutants (sim/startup/firstrun.ts `mutants`): blind-reconciliation
// is caught on every seed of the `expire` and `stall` modes; reverted-as-mined, existential, on its
// pinned witness. Split from firstrun-mutants.database.test.ts to keep each file's push time short.
// The push runs one seed of each; the sweep 6, and searches reverted-as-mined afresh.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs, sweeping } from '../budget.ts'
import { Cluster } from '../storage.ts'
import { startupWitness } from '../witness/startup.ts'
import { confirmPinned } from '../witnesses.ts'
import { runFirstRunRace, type Mode } from './firstrun.ts'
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

const caught: [Mode, string][] = [
  ['expire', 'reconcile'],
  ['stall', 'liveness'],
]

for (const [mode, property] of caught) {
  test(`mutant: blind-reconciliation breaks "${property}" in ${mode} mode`, async () => {
    await fc.assert(
      fc.asyncProperty(seedArb, async (seed) => {
        const run = await runFirstRunRace(ledgers, seed, { mode, mutant: 'blind-reconciliation' })
        assert.ok(
          run.violations.some((x) => x.startsWith(`${property}:`)),
          `seed ${seed}: blind-reconciliation survived: ${run.violations.join('; ')}`,
        )
      }),
      { seed: 0xf12c, numRuns: runs(1, 6) },
    )
  })
}

// Existential: the push runs the pinned witness (sim/witnesses.json); a sweep also searches
// afresh, as the property did before it was pinned: some seed of 12 catches it.
test('mutant: reverted-as-mined breaks "reconcile" on its pinned witness', async () => {
  await confirmPinned(cluster, startupWitness())

  if (!sweeping) return

  const result = await fc.check(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await runFirstRunRace(ledgers, seed, {
        mode: 'foreign',
        mutant: 'reverted-as-mined',
      })
      assert.ok(!run.violations.some((x) => x.startsWith('reconcile:')))
    }),
    { seed: 0xf129, numRuns: 12, endOnFailure: true },
  )
  assert.ok(result.failed, 'reverted-as-mined survived 12 seeds')
})
