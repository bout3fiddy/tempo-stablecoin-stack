// Witnesses of the relay handoff suite (sim/domain/relay/handoff-mutants.database.test.ts): for
// each storage mutant of the signing handoff
// (sim/domain/relay/handoff.ts `handoffMutants`), a seed on which the mutant breaks a handoff
// property while the real code holds on the same seed. Each persistence round judges every kind of
// changed attempt and every edge of the window, so every seed exercises every mutant today; a
// change to the scenario may move that, which is drift.
import {
  handoffMutantNames,
  runHandoff,
  type HandoffMutant,
  type HandoffRun,
} from '../domain/relay/handoff.ts'
import type { Cluster } from '../storage.ts'
import type { Witness } from '../witnesses.ts'

export interface SeedWitness {
  seed: string
}

/**
 * A refresh pins the first seed that witnesses (`candidates` 1), so that every mutant of the suite
 * shares one seed and the push makes one real run of it, not one per mutant. It gives up after
 * `limit` seeds.
 */
export const domainRelaySearch = { candidates: 1, limit: 12 }

/** The exact command that replays a handoff run (no mutant: the real code). */
export const handoffReplay = (seed: bigint | string, mutant?: HandoffMutant) =>
  `node --import tsx sim/domain/relay/replay.ts ${seed}${mutant ? ` ${mutant}` : ''}`

// Runs are deterministic: the real run of a seed is shared by every mutant's witness.
const real = new Map<string, Promise<HandoffRun>>()

function realRun(cluster: Cluster, seed: bigint) {
  let run = real.get(String(seed))

  if (!run) {
    run = runHandoff(cluster, seed)
    real.set(String(seed), run)
  }

  return run
}

/** Why `seed` does not witness `mutant`, or undefined when it does; a real failure throws. */
async function handoffMiss(cluster: Cluster, mutant: HandoffMutant, seed: bigint) {
  const run = await runHandoff(cluster, seed, { mutant })

  if (!run.violations.length)
    return {
      why: `${mutant} breaks no handoff property on seed ${seed}; replay: ${handoffReplay(seed, mutant)}`,
      run,
    }

  const honest = await realRun(cluster, seed)

  if (honest.violations.length)
    throw new Error(
      `the real code breaks the handoff properties on seed ${seed}: ` +
        `${honest.violations.slice(0, 3).join('; ')}; replay: ${handoffReplay(seed)}`,
    )

  return { run }
}

export function handoffWitness(mutant: HandoffMutant): Witness<SeedWitness> {
  return {
    id: `domain-relay/${mutant}`,
    claim: `a seed on which ${mutant} breaks a handoff property while the real code holds`,
    async confirm(cluster, { seed }) {
      const { why } = await handoffMiss(cluster, mutant, BigInt(seed))
      return why ? [why] : []
    },
    async search(cluster, from) {
      let best: HandoffRun | undefined

      for (let i = 0; i < domainRelaySearch.limit; i++) {
        const { why, run } = await handoffMiss(cluster, mutant, from + BigInt(i))

        if (!why && (!best || run.statements < best.statements)) best = run

        if (best && i + 1 >= domainRelaySearch.candidates) break
      }

      return best && { seed: String(best.seed) }
    },
  }
}

/** Every witness of the suite, in a fixed order; `only` keeps those of the named mutants. */
export const domainRelayWitnesses = (only: readonly HandoffMutant[] = handoffMutantNames) =>
  only.map(handoffWitness)
