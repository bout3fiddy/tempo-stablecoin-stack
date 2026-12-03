// The S6 history checkers catch the service mutants (criterion C6), on real
// PostgreSQL: the redirected mint on every seed, and duplicate credit wherever the service
// processes a same-key deposit twice, which its pinned witness (sim/witness/workload.ts) does.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs, sweeping } from '../budget.ts'
import type { CheckerName } from '../checkers.ts'
import { Cluster } from '../storage.ts'
import { small, workloadWitness } from '../witness/workload.ts'
import { confirmPinned } from '../witnesses.ts'
import { runWorkload } from './world.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

const fired = (run: { violations: { checker: CheckerName }[] }) =>
  new Set(run.violations.map((v) => v.checker))

test('the checkers catch the duplicate-credit and redirected-mint mutants', async () => {
  // A fresh seed exercises duplicate credit only if the service processes a same-key deposit
  // twice. The pinned witness (sim/witnesses.json) always does, so every push tests the mutant;
  // a drifted witness fails with the command that refreshes it.
  await confirmPinned(cluster, workloadWitness())
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      // Every user deposit is minted to an address its operation does not name.
      const redirected = await runWorkload(cluster, seed, {
        knobs: { ...small, boundMs: 30_000 },
        mutant: 'redirected-mint',
      })
      assert.ok(redirected.mutantApplied! > 0, `seed ${seed}: redirected-mint not exercised`)
      assert.ok(fired(redirected).has('exactly-once'), `seed ${seed}: redirected mint missed`)

      // A same-key deposit the service processed twice credits the bank twice. The push leaves
      // fresh seeds to the sweep: the pinned witness above is its seed.
      if (!sweeping) return

      const duplicated = await runWorkload(cluster, seed, {
        knobs: small,
        mutant: 'duplicate-credit',
      })

      if (duplicated.exercise.sameKeyDeposits)
        assert.ok(fired(duplicated).has('exactly-once'), `seed ${seed}: duplicate credit missed`)
    }),
    { seed: 0x5e62, numRuns: runs(1, 2) },
  )
})
