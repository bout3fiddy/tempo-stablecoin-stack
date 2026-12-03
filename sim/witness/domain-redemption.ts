// Witnesses of the redemption race suite (sim/domain/redemption/races.database.test.ts): for each
// mutant of the redemption workers' locks and the report's snapshot (sim/domain/redemption/
// races.ts `raceMutants`), a seed whose interleaving of the mutant's race breaks a race property,
// while the real code passes the same seed. The unlocked payment fails on most seeds; the report
// read without one snapshot only where a deposit commits between two of its queries (2 of 200
// report seeds), so each pins the first witness its search finds. A seed races what its workload
// stream draws, so a witness is a seed that draws its mutant's race.
import { mutantRace, raceReplay, runRace, type RaceMutant } from '../domain/redemption/races.ts'
import type { Cluster } from '../storage.ts'
import type { Witness } from '../witnesses.ts'

export interface SeedWitness {
  seed: string
}

/** Races are cheap (tens of milliseconds): a search may try many seeds. */
export const raceSearch = { limit: 2_000 }

/** Why `seed` does not witness `mutant`, or undefined when it does; a real failure throws. */
export async function raceMiss(cluster: Cluster, mutant: RaceMutant, seed: bigint) {
  const run = await runRace(cluster, seed, { mutant })

  if (run.kind !== mutantRace[mutant]) return `seed ${seed} races ${run.kind}, not ${mutantRace[mutant]}`

  if (!run.mutantApplied || !run.violations.length)
    return (
      `${mutant} ${run.mutantApplied ? 'holds' : 'is not exercised'} on seed ${seed}; ` +
      `replay: ${raceReplay(seed, { mutant })}`
    )

  const real = await runRace(cluster, seed)

  if (real.violations.length)
    throw new Error(
      `the real code breaks the ${real.kind} race on seed ${seed}: ` +
        `${real.violations.slice(0, 3).join('; ')}; replay: ${raceReplay(seed)}`,
    )

  return undefined
}

export function raceWitness(mutant: RaceMutant): Witness<SeedWitness> {
  return {
    id: `domain-redemption/${mutant}`,
    claim: `a seed whose ${mutantRace[mutant]} interleaving ${mutant} breaks`,
    async confirm(cluster, { seed }) {
      const why = await raceMiss(cluster, mutant, BigInt(seed))
      return why ? [why] : []
    },
    async search(cluster, from) {
      for (let i = 0; i < raceSearch.limit; i++) {
        const seed = from + BigInt(i)

        if (!(await raceMiss(cluster, mutant, seed))) return { seed: String(seed) }
      }

      return undefined
    },
  }
}
