// Witnesses of the ledger suite (sim/ledger/sponsored-mutants.database.test.ts): a seed on which
// S5's storage mutant ack-before-commit, with the sponsored journey's bind fault first, breaks
// "bind" (a binding whose COMMIT failed is acknowledged) while the real code keeps every sponsored
// property on the same seed. The mutant acknowledges every transaction before its COMMIT, so on
// some seeds a read races its own unsent commit and the journey breaks before the bind fault:
// the mutant is caught on every seed, but by "bind" only on some.
import { runSponsored, sponsoredProperties, type SponsoredRun } from '../ledger/sponsored.ts'
import type { Cluster } from '../storage.ts'
import type { Witness } from '../witnesses.ts'

export interface SeedWitness {
  seed: string
}

/** A refresh pins the cheapest witness, in statements, among the first `candidates` found. */
export const ledgerSearch = { candidates: 4, limit: 20 }

const aimed = "{ mutant: 'ack-before-commit', first: 'bind-fault' }"
export const ledgerReplay = (seed: bigint | string, mutant = true) =>
  `runSponsored(cluster, ${seed}n, ${mutant ? aimed : "{ first: 'bind-fault' }"}) ` +
  'from sim/ledger/sponsored.ts'

/** Why `seed` does not witness the mutant, or undefined when it does; a real failure throws. */
export async function ledgerMiss(
  cluster: Cluster,
  seed: bigint,
): Promise<{ why?: string; run: SponsoredRun }> {
  const run = await runSponsored(cluster, seed, {
    mutant: 'ack-before-commit',
    first: 'bind-fault',
  })

  if (!run.broken.includes(sponsoredProperties.bind))
    return { why: `ack-before-commit keeps "bind" on seed ${seed}; ${ledgerReplay(seed)}`, run }

  const real = await runSponsored(cluster, seed, { first: 'bind-fault' })

  if (real.violations.length)
    throw new Error(
      `the real code breaks the sponsored properties on seed ${seed}: ` +
        `${real.violations.slice(0, 3).join('; ')}; replay: ${ledgerReplay(seed, false)}`,
    )

  return { run }
}

export function ledgerWitness(): Witness<SeedWitness> {
  return {
    id: 'ledger/ack-before-commit',
    claim: 'a seed on which ack-before-commit breaks "bind"',
    async confirm(cluster, { seed }) {
      const { why } = await ledgerMiss(cluster, BigInt(seed))
      return why ? [why] : []
    },
    async search(cluster, from) {
      let best: SponsoredRun | undefined
      let found = 0

      for (let i = 0; i < ledgerSearch.limit && found < ledgerSearch.candidates; i++) {
        const { why, run } = await ledgerMiss(cluster, from + BigInt(i))

        if (why) continue

        found++

        if (!best || run.statements < best.statements) best = run
      }

      return best && { seed: String(best.seed) }
    },
  }
}
