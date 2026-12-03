// Witness of the workload suite (sim/workload/workload.database.test.ts): a seed of the small
// workload on which the service processes a same-key deposit twice under the duplicate-credit
// mutant and the exactly-once checker catches it. Seeds that never re-send a deposit leave the
// mutant unexercised (12 of 100), so a fresh seed alone may not test it at all.
import type { Cluster } from '../storage.ts'
import type { Witness } from '../witnesses.ts'
import { runWorkload, type WorkloadRun } from '../workload/world.ts'

/** Smaller scripts and a shorter bound keep each run to a few seconds. */
export const small = { operations: 3, boundMs: 120_000 }

export interface SeedWitness {
  seed: string
}

/**
 * A refresh tries at least `candidates` seeds and pins the cheapest witness among them, in
 * statements (deterministic, unlike time): the push runs it. It gives up after `limit` seeds.
 */
export const workloadSearch = { candidates: 8, limit: 16 }

/** The exact command that replays the duplicate-credit run of `seed`. */
export const duplicateReplay = (seed: bigint) =>
  `npm run sim -- --scenario workload --operations ${small.operations} ` +
  `--bound-ms ${small.boundMs} --mutant duplicate-credit --seed ${seed}`

export const duplicateCredit = (cluster: Cluster, seed: bigint) =>
  runWorkload(cluster, seed, { knobs: small, mutant: 'duplicate-credit' })

/** Why `run` does not witness the duplicate-credit mutant, or undefined when it does. */
export function duplicateMiss(run: WorkloadRun): string | undefined {
  const caught = run.violations.some((v) => v.checker === 'exactly-once')

  if (run.exercise.sameKeyDeposits && caught) return undefined

  const why = run.exercise.sameKeyDeposits
    ? 'is exercised but exactly-once does not fire'
    : 'is not exercised (no same-key deposit was processed twice)'
  return `duplicate-credit ${why} on seed ${run.seed}; replay: ${duplicateReplay(run.seed)}`
}

/**
 * `run` lets the witness reuse a run the caller already made of the same seed (runs are
 * deterministic).
 */
export function workloadWitness(
  run: (cluster: Cluster, seed: bigint) => Promise<WorkloadRun> = duplicateCredit,
): Witness<SeedWitness> {
  return {
    id: 'workload/duplicate-credit',
    claim: 'a seed on which duplicate-credit processes a deposit twice and exactly-once fires',
    async confirm(cluster, { seed }) {
      const why = duplicateMiss(await run(cluster, BigInt(seed)))
      return why ? [why] : []
    },
    async search(cluster, from) {
      let best: WorkloadRun | undefined

      for (let i = 0; i < workloadSearch.limit; i++) {
        const tried = await run(cluster, from + BigInt(i))

        if (!duplicateMiss(tried) && (!best || tried.statements < best.statements)) best = tried

        if (best && i + 1 >= workloadSearch.candidates) break
      }

      return best && { seed: String(best.seed) }
    },
  }
}
