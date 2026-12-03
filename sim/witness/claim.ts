// Witnesses of the claim mutants of sim/storage.database.test.ts: a seed of the standard
// demonstration (three workers, three jobs) on which the mutant breaks the property it targets.
import { runClaim, violations, type Mutant } from '../demo.ts'
import type { Cluster } from '../storage.ts'
import { replayCommand, standard } from '../trial.ts'
import type { Witness } from '../witnesses.ts'

/** Each pinned claim mutant and the property it breaks (demo.ts `properties`). */
export const claimMutants = {
  'drop-for-update': 'each job claimed once',
  'drop-skip-locked': 'a claim never waits',
} as const satisfies Partial<Record<Mutant, string>>

export type ClaimMutant = keyof typeof claimMutants

export interface SeedWitness {
  seed: string
}

/** Seeds a search tries before it gives up: the property searched 20 before it was pinned. */
export const claimSearch = 20

/** Why `seed` does not witness `mutant`, or undefined when it does. */
async function miss(cluster: Cluster, mutant: ClaimMutant, seed: bigint) {
  const broke = violations(await runClaim(cluster, seed, { mutant }))

  if (broke.includes(claimMutants[mutant])) return undefined

  const replay = replayCommand({ seed, knobs: standard, mutant })
  return (
    `${mutant} no longer breaks "${claimMutants[mutant]}" on seed ${seed} ` +
    `(it breaks ${broke.map((p) => `"${p}"`).join(', ') || 'nothing'}; replay: ${replay})`
  )
}

export function claimWitness(mutant: ClaimMutant): Witness<SeedWitness> {
  return {
    id: `claim/${mutant}`,
    claim: `a seed on which ${mutant} breaks "${claimMutants[mutant]}"`,
    async confirm(cluster, { seed }) {
      const why = await miss(cluster, mutant, BigInt(seed))
      return why ? [why] : []
    },
    async search(cluster, from) {
      for (let seed = from; seed < from + BigInt(claimSearch); seed++)
        if (!(await miss(cluster, mutant, seed))) return { seed: String(seed) }

      return undefined
    },
  }
}
