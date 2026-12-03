// Witnesses of the issuance suite (sim/issuance/mutants.database.test.ts): for each mutant of the
// issuer retry (sim/issuance.ts `issuanceMutants`), a seed on which the mutant is exercised (an
// issuer attempt is retired) and an issuance property fails, while the real code passes the same
// seed. Seeds that never retire anything leave a mutant unexercised, and the early retry only
// goes wrong where the attempt it retires was in fact included (most `hidden` seeds, about one
// in five), so a fresh seed alone may not test it at all.
import { runIssuance, type IssuanceMutant, type IssuanceRun } from '../issuance.ts'
import type { Cluster } from '../storage.ts'
import type { Witness } from '../witnesses.ts'

/** Witness runs use a 120 s liveness bound: a failing run lasts until the bound expires. */
export const witnessBoundMs = 120_000

export interface SeedWitness {
  seed: string
}

/**
 * A refresh tries at least `candidates` seeds and pins the cheapest witness among them, in
 * statements (deterministic, unlike time): the push runs it. It gives up after `limit` seeds.
 */
export const issuanceSearch = { candidates: 8, limit: 24 }

/** The exact command that replays a witness run (no mutant: the real code). */
export const issuanceReplay = (seed: bigint | string, mutant?: IssuanceMutant) =>
  `npm run sim -- --scenario issuance --bound-ms ${witnessBoundMs}` +
  `${mutant ? ` --mutant ${mutant}` : ''} --seed ${seed}`

export interface IssuanceRuns {
  mutant(cluster: Cluster, mutant: IssuanceMutant, seed: bigint): Promise<IssuanceRun>
  real(cluster: Cluster, seed: bigint): Promise<IssuanceRun>
}

/** Fresh runs; a test may pass memoized ones (runs are deterministic). */
export const issuanceRuns: IssuanceRuns = {
  mutant: (cluster, mutant, seed) =>
    runIssuance(cluster, seed, { mutant, boundMs: witnessBoundMs }),
  real: (cluster, seed) => runIssuance(cluster, seed, { boundMs: witnessBoundMs }),
}

/** Why `run` does not witness `mutant`, or undefined when it does. */
export function mutantMiss(mutant: IssuanceMutant, run: IssuanceRun): string | undefined {
  if (run.retired && run.violations.length) return undefined

  const why = run.retired
    ? 'retires an attempt, but every issuance property holds'
    : 'is not exercised (no issuer attempt was retired)'
  return `${mutant} ${why} on seed ${run.seed}; replay: ${issuanceReplay(run.seed, mutant)}`
}

/**
 * Why `seed` does not witness `mutant`, or undefined when it does. The real code must pass the
 * seed: a real failure throws with its replay command (a failure to fix, never to refresh).
 */
export async function issuanceMiss(
  cluster: Cluster,
  mutant: IssuanceMutant,
  seed: bigint,
  runs: IssuanceRuns = issuanceRuns,
): Promise<{ why?: string; run: IssuanceRun }> {
  const run = await runs.mutant(cluster, mutant, seed)
  const why = mutantMiss(mutant, run)

  if (why) return { why, run }

  const real = await runs.real(cluster, seed)

  if (real.violations.length)
    throw new Error(
      `the real code breaks the issuance properties on seed ${seed}: ` +
        `${real.violations.slice(0, 3).join('; ')}; replay: ${issuanceReplay(seed)}`,
    )

  return { run }
}

export function issuanceWitness(
  mutant: IssuanceMutant,
  runs: IssuanceRuns = issuanceRuns,
): Witness<SeedWitness> {
  return {
    id: `issuance/${mutant}`,
    claim: `a seed on which ${mutant} retires an issuer attempt and an issuance property fails`,
    async confirm(cluster, { seed }) {
      const { why } = await issuanceMiss(cluster, mutant, BigInt(seed), runs)
      return why ? [why] : []
    },
    async search(cluster, from) {
      let best: IssuanceRun | undefined

      for (let i = 0; i < issuanceSearch.limit; i++) {
        const { why, run } = await issuanceMiss(cluster, mutant, from + BigInt(i), runs)

        if (!why && (!best || run.statements < best.statements)) best = run

        if (best && i + 1 >= issuanceSearch.candidates) break
      }

      return best && { seed: String(best.seed) }
    },
  }
}
