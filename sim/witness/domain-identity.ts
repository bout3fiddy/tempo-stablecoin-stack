// Witnesses of the identity suite (sim/domain/identity/identity.database.test.ts): for each mutant
// of identity and ownership (sim/domain/identity/scenario.ts `identityMutants`), a seed on which the
// mutant is exercised and an identity property fails, while the real code passes the same seed.
// Most mutants are caught on every seed; the operator limit only where the seed's guesses pass five
// in one window, so each mutant pins the cheapest witness its search finds.
import {
  identityReplay,
  runIdentity,
  type IdentityMutant,
  type IdentityRun,
} from '../domain/identity/scenario.ts'
import type { Cluster } from '../storage.ts'
import type { Witness } from '../witnesses.ts'

export interface SeedWitness {
  seed: string
}

/** A refresh tries at least `candidates` seeds and pins the cheapest witness, in statements. */
export const identitySearch = { candidates: 4, limit: 16 }

export interface IdentityRuns {
  mutant(cluster: Cluster, mutant: IdentityMutant, seed: bigint): Promise<IdentityRun>
  real(cluster: Cluster, seed: bigint): Promise<IdentityRun>
}

/** Fresh runs; a test may pass memoized ones (runs are deterministic). */
export const identityRuns: IdentityRuns = {
  mutant: (cluster, mutant, seed) => runIdentity(cluster, seed, { mutant, stopAtFirst: true }),
  real: (cluster, seed) => runIdentity(cluster, seed),
}

/** Why `run` does not witness `mutant`, or undefined when it does. */
export function identityMutantMiss(mutant: IdentityMutant, run: IdentityRun): string | undefined {
  // A schema mutant rewrites no statement; it is exercised whenever its property fails.
  const exercised = mutant === 'second-credential' || (run.mutantApplied ?? 0) > 0

  if (exercised && run.violations.length) return undefined

  const why = exercised
    ? 'is exercised, but every identity property holds'
    : 'is not exercised (it rewrote no statement)'
  return `${mutant} ${why} on seed ${run.seed}; replay: ${identityReplay(run.seed, { mutant })}`
}

/**
 * Why `seed` does not witness `mutant`, or undefined when it does. The real code must pass the
 * seed: a real failure throws with its replay command (a failure to fix, never to refresh).
 */
export async function identityMiss(
  cluster: Cluster,
  mutant: IdentityMutant,
  seed: bigint,
  runs: IdentityRuns = identityRuns,
): Promise<{ why?: string; run: IdentityRun }> {
  const run = await runs.mutant(cluster, mutant, seed)
  const why = identityMutantMiss(mutant, run)

  if (why) return { why, run }

  const real = await runs.real(cluster, seed)

  if (real.violations.length)
    throw new Error(
      `the real code breaks the identity properties on seed ${seed}: ` +
        `${real.violations.slice(0, 3).join('; ')}; replay: ${identityReplay(seed)}`,
    )

  return { run }
}

export function identityWitness(
  mutant: IdentityMutant,
  runs: IdentityRuns = identityRuns,
): Witness<SeedWitness> {
  return {
    id: `domain-identity/${mutant}`,
    claim: `a seed on which ${mutant} is exercised and an identity property fails`,
    async confirm(cluster, { seed }) {
      const { why } = await identityMiss(cluster, mutant, BigInt(seed), runs)
      return why ? [why] : []
    },
    async search(cluster, from) {
      let best: IdentityRun | undefined

      for (let i = 0; i < identitySearch.limit; i++) {
        const { why, run } = await identityMiss(cluster, mutant, from + BigInt(i), runs)

        if (!why && (!best || run.statements < best.statements)) best = run

        if (best && i + 1 >= identitySearch.candidates) break
      }

      return best && { seed: String(best.seed) }
    },
  }
}
