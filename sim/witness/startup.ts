// Witness of the startup suite (sim/startup/firstrun-mutants.database.test.ts): a `foreign`-mode
// seed on which the reverted-as-mined mutant reports pending for an attempt whose nonce another
// transaction consumed while its own reverted, and the real code passes. Elsewhere the outbox
// stalls the reverted attempt on its own receipt before the lane's own check is ever consulted
// (about half the seeds), so a fresh seed alone may not test the mutant at all.
import { runFirstRunRace, type FirstRun } from '../startup/firstrun.ts'
import { Ledgers } from '../startup/world.ts'
import type { Cluster } from '../storage.ts'
import type { Witness } from '../witnesses.ts'

export interface SeedWitness {
  seed: string
}

/** A refresh pins the cheapest witness, in statements, among the first `candidates` found. */
export const startupSearch = { candidates: 8, limit: 24 }

/** How to replay a witness run (no CLI scenario: the function and its options). */
export const startupReplay = (seed: bigint | string, mutant?: string) =>
  `runFirstRunRace(ledgers, ${seed}n, { mode: 'foreign'${mutant ? `, mutant: '${mutant}'` : ''} })`

async function withLedgers<T>(cluster: Cluster, work: (ledgers: Ledgers) => Promise<T>) {
  const ledgers = await Ledgers.open(cluster)

  try {
    return await work(ledgers)
  } finally {
    await ledgers.close()
  }
}

/** Why `seed` does not witness the mutant, or undefined; a real-code failure throws. */
async function miss(ledgers: Ledgers, seed: bigint): Promise<{ why?: string; run: FirstRun }> {
  const run = await runFirstRunRace(ledgers, seed, { mode: 'foreign', mutant: 'reverted-as-mined' })

  if (!run.violations.some((v) => v.startsWith('reconcile:')))
    return { why: `reverted-as-mined survives seed ${seed}`, run }

  const real = await runFirstRunRace(ledgers, seed, { mode: 'foreign' })

  if (real.violations.length)
    throw new Error(
      `the real code breaks the first-run properties on seed ${seed}: ` +
        `${real.violations.slice(0, 3).join('; ')}; replay: ${startupReplay(seed)}`,
    )

  return { run }
}

export function startupWitness(): Witness<SeedWitness> {
  return {
    id: 'startup/reverted-as-mined',
    claim: 'a foreign-mode seed on which reverted-as-mined reports pending for a dead attempt',
    confirm: (cluster, { seed }) =>
      withLedgers(cluster, async (ledgers) => {
        const { why } = await miss(ledgers, BigInt(seed))
        return why ? [why] : []
      }),
    search: (cluster, from) =>
      withLedgers(cluster, async (ledgers) => {
        let best: FirstRun | undefined

        for (let i = 0; i < startupSearch.limit; i++) {
          const { why, run } = await miss(ledgers, from + BigInt(i))

          if (!why && (!best || run.statements < best.statements)) best = run

          if (best && i + 1 >= startupSearch.candidates) break
        }

        return best && { seed: String(best.seed) }
      }),
  }
}
