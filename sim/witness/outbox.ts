// Witnesses of the outbox suite (sim/outbox/mutants.database.test.ts): for each mutant of
// sim/outbox.ts, a seed on which the mutant breaks the property it targets while the real code
// keeps every property on the same seed. Most mutants are caught on most seeds; a stale send
// check and a blind lookup need a worker to stop at the right moment, or finality to lag behind a
// retry, about one seed in eight, so a fresh seed alone may not test them.
import {
  outboxCaughtBy,
  runOutbox,
  type OutboxMutant,
  type OutboxRun,
} from '../outbox.ts'
import type { Cluster } from '../storage.ts'
import type { Witness } from '../witnesses.ts'

export interface SeedWitness {
  seed: string
}

/** A refresh pins the cheapest witness, in statements, among the first `candidates` found. */
export const outboxSearch = { candidates: 8, limit: 40 }

export const outboxReplay = (seed: bigint | string, mutant?: OutboxMutant) =>
  `npm run sim -- --scenario outbox${mutant ? ` --mutant ${mutant}` : ''} --seed ${seed}`

/** Why `seed` does not witness `mutant`, or undefined when it does; a real failure throws. */
export async function outboxMiss(
  cluster: Cluster,
  mutant: OutboxMutant,
  seed: bigint,
): Promise<{ why?: string; run: OutboxRun }> {
  const run = await runOutbox(cluster, seed, { mutant })
  const property = outboxCaughtBy[mutant]

  if (!run.violations.some((v) => v.property === property))
    return {
      why:
        `${mutant} keeps "${property}" on seed ${seed}; replay: ` + outboxReplay(seed, mutant),
      run,
    }

  const real = await runOutbox(cluster, seed)

  if (real.violations.length)
    throw new Error(
      `the real code breaks the outbox properties on seed ${seed}: ` +
        `${real.violations
          .slice(0, 3)
          .map((v) => `${v.property}: ${v.detail}`)
          .join('; ')}; replay: ${outboxReplay(seed)}`,
    )

  return { run }
}

export function outboxWitness(mutant: OutboxMutant): Witness<SeedWitness> {
  return {
    id: `outbox/${mutant}`,
    claim: `a seed on which ${mutant} breaks "${outboxCaughtBy[mutant]}"`,
    async confirm(cluster, { seed }) {
      const { why } = await outboxMiss(cluster, mutant, BigInt(seed))
      return why ? [why] : []
    },
    async search(cluster, from) {
      let best: OutboxRun | undefined
      let found = 0

      for (let i = 0; i < outboxSearch.limit && found < outboxSearch.candidates; i++) {
        const { why, run } = await outboxMiss(cluster, mutant, from + BigInt(i))

        if (why) continue

        found++

        if (!best || run.statements < best.statements) best = run
      }

      return best && { seed: String(best.seed) }
    },
  }
}
