// The shape every operator property file shares (schedule, sources, holders): on real PostgreSQL,
// fresh seeds of one phase pass every operator property, and each mutant that phase catches is
// confirmed on its pinned witness (sim/witness/domain-admin.ts, sim/witnesses.json), on which the
// real code passes. Runs are deterministic, so the file memoizes them: the push runs the pinned
// seed of the phase as its one fresh seed and shares that real run with every witness.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs, sweeping } from '../../budget.ts'
import { Cluster } from '../../storage.ts'
import { adminMiss, adminSearch, adminWitness, type AdminRuns } from '../../witness/domain-admin.ts'
import { confirmPinned, pinned } from '../../witnesses.ts'
import {
  adminMutantNames,
  mutantPhase,
  replayCommand,
  runOperator,
  type AdminMutant,
  type OperatorRun,
  type Phase,
} from './operator.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.bigInt({ min: 0n, max: (1n << 63n) - 1n })

/**
 * `mutants` picks which of the phase's mutants this file confirms (default: all); `property`
 * false leaves the fresh-seed property to another file of the phase. A long phase splits its
 * mutants across files to keep each file within the push budget.
 */
export function suite(
  phase: Phase,
  claim: string,
  sweep: number,
  fcSeed: number,
  only: { property?: boolean; mutants?: readonly AdminMutant[] } = {},
) {
  let cluster: Cluster
  const made = new Map<string, Promise<OperatorRun>>()
  const memo: AdminRuns = {
    run(c, p, seed, mutant) {
      const key = `${p}|${seed}|${mutant ?? ''}`
      let run = made.get(key)

      if (!run) {
        run = runOperator(c, p, seed, mutant ? { mutant, first: true } : {})
        made.set(key, run)
      }

      return run
    },
  }
  const all = adminMutantNames.filter((m) => mutantPhase[m] === phase)
  const mutants = only.mutants ?? all
  // The push's fresh seed is the phase's first pinned witness: one real run serves both.
  const example = BigInt(pinned<{ seed: string }>(`domain-admin/${all[0]}`).seed)

  before(async () => {
    assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
    cluster = await Cluster.open(url)
  })

  after(() => cluster?.close())

  if (only.property !== false)
    test(claim, async () => {
      await fc.assert(
        fc.asyncProperty(seedArb, async (seed) => {
          const run = await memo.run(cluster, phase, seed)
          assert.deepEqual(
            run.violations,
            [],
            `${phase} seed ${seed}; replay: ${replayCommand(phase, seed)}`,
          )
        }),
        { seed: fcSeed, numRuns: runs(1, sweep), examples: [[example]] },
      )
    })

  if (only.property !== false)
    test(`the same ${phase} seed gives the same log hash, the heap churned under the second run`, async () => {
      await fc.assert(
        fc.asyncProperty(seedArb, async (seed) => {
          const a = await memo.run(cluster, phase, seed)
          const b = await cluster.churned(() => runOperator(cluster, phase, seed))
          assert.equal(b.hash, a.hash, `${phase} seed ${seed}; replay: ${replayCommand(phase, seed)}`)
        }),
        // On push, the phase's pinned seed: its plain run is the property's.
        { seed: fcSeed + 2, numRuns: runs(1, 3), examples: [[example]] },
      )
    })

  for (const mutant of mutants)
    test(`the ${mutant} mutant fails the ${phase} properties; the real code passes`, async () => {
      // A drifted witness fails with the command that refreshes it.
      await confirmPinned(cluster, adminWitness(mutant, memo))

      if (!sweeping) return

      await fc.assert(
        fc.asyncProperty(seedArb, async (start) => {
          const end = start + BigInt(adminSearch.limit)

          for (let seed = start; seed < end; seed++)
            if (!(await adminMiss(cluster, mutant, seed, memo)).why) return

          assert.fail(`${mutant} survived ${phase} seeds ${start}..${end - 1n}`)
        }),
        { seed: fcSeed + 1, numRuns: 1 },
      )
    })
}
