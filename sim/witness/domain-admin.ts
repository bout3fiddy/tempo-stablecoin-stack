// Witnesses of the operator suite (sim/domain/admin/*.database.test.ts): for each mutant of the
// operator report (sim/domain/admin/operator.ts `adminMutants`), a seed of the phase it breaks on
// which the mutant rewrote the report's SQL and an operator property fails, while the real code
// passes the same seed. Some mutants need the seed's plan to reach them (a payout released before a
// report; more sources than the report lists), so a fresh seed alone may not test them at all.
import {
  adminMutants,
  mutantPhase,
  replayCommand,
  runOperator,
  type AdminMutant,
  type OperatorRun,
  type Phase,
} from '../domain/admin/operator.ts'
import type { Cluster } from '../storage.ts'
import type { Witness } from '../witnesses.ts'

export interface SeedWitness {
  seed: string
}

/**
 * A refresh tries at least `candidates` seeds and pins the cheapest witness among them, in
 * statements (deterministic, unlike time): the push runs it. It gives up after `limit` seeds.
 */
export const adminSearch = { candidates: 4, limit: 16 }

export interface AdminRuns {
  run(cluster: Cluster, phase: Phase, seed: bigint, mutant?: AdminMutant): Promise<OperatorRun>
}

/** Fresh runs; a test may pass memoized ones (runs are deterministic). */
export const adminRuns: AdminRuns = {
  run: (cluster, phase, seed, mutant) =>
    runOperator(cluster, phase, seed, mutant ? { mutant, first: true } : {}),
}

/**
 * Why `seed` does not witness `mutant`, or undefined when it does. The real code must pass the
 * seed: a real failure throws with its replay command (a failure to fix, never to refresh).
 */
export async function adminMiss(
  cluster: Cluster,
  mutant: AdminMutant,
  seed: bigint,
  runs: AdminRuns = adminRuns,
): Promise<{ why?: string; run: OperatorRun }> {
  const phase = mutantPhase[mutant]
  const run = await runs.run(cluster, phase, seed, mutant)

  if (!run.violations.length)
    return {
      why: `${mutant} breaks no operator property on ${phase} seed ${seed}; replay: ${replayCommand(phase, seed, mutant)}`,
      run,
    }

  const real = await runs.run(cluster, phase, seed)

  if (real.violations.length)
    throw new Error(
      `the real code breaks the operator properties on ${phase} seed ${seed}: ` +
        `${real.violations.slice(0, 3).join('; ')}; replay: ${replayCommand(phase, seed)}`,
    )

  return { run }
}

export function adminWitness(
  mutant: AdminMutant,
  runs: AdminRuns = adminRuns,
): Witness<SeedWitness> {
  if (!(mutant in adminMutants)) throw new Error(`no operator mutant ${mutant}`)

  return {
    id: `domain-admin/${mutant}`,
    claim: `a ${mutantPhase[mutant]} seed on which ${mutant} breaks an operator property`,
    async confirm(cluster, { seed }) {
      const { why } = await adminMiss(cluster, mutant, BigInt(seed), runs)
      return why ? [why] : []
    },
    async search(cluster, from) {
      let best: OperatorRun | undefined

      for (let i = 0; i < adminSearch.limit; i++) {
        const { why, run } = await adminMiss(cluster, mutant, from + BigInt(i), runs)

        if (!why && (!best || run.statements < best.statements)) best = run

        if (best && i + 1 >= adminSearch.candidates) break
      }

      return best && { seed: String(best.seed) }
    },
  }
}
