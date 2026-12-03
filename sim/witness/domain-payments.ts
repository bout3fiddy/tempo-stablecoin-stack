// Witnesses of the payments suite (sim/domain/payments/payments.database.test.ts): for each mutant
// of the payments API (sim/domain/payments/scenario.ts), a seed on which the mutant is exercised and
// a payments property fails, while the real code passes the same seed. The two lock mutants are
// caught only where the scheduler interleaves the racing requests between the read and the write,
// so each mutant pins the cheapest witness its search finds.
import {
  paymentsReplay,
  runPayments,
  type PaymentsMutant,
  type PaymentsRun,
} from '../domain/payments/scenario.ts'
import type { Cluster } from '../storage.ts'
import type { Witness } from '../witnesses.ts'

export interface SeedWitness {
  seed: string
}

/** A refresh tries at least `candidates` seeds and pins the cheapest witness, in statements. */
export const paymentsSearch = { candidates: 4, limit: 16 }

export interface PaymentsRuns {
  mutant(cluster: Cluster, mutant: PaymentsMutant, seed: bigint): Promise<PaymentsRun>
  real(cluster: Cluster, seed: bigint): Promise<PaymentsRun>
}

/** Fresh runs; a test may pass memoized ones (runs are deterministic). */
export const paymentsRuns: PaymentsRuns = {
  mutant: (cluster, mutant, seed) => runPayments(cluster, seed, { mutant, stopAtFirst: true }),
  real: (cluster, seed) => runPayments(cluster, seed),
}

/** Why `run` does not witness `mutant`, or undefined when it does. */
export function paymentsMutantMiss(mutant: PaymentsMutant, run: PaymentsRun): string | undefined {
  const exercised = (run.mutantApplied ?? 0) > 0

  if (exercised && run.violations.length) return undefined

  const why = exercised
    ? 'is exercised, but every identity property holds'
    : 'is not exercised (it rewrote no statement)'
  return `${mutant} ${why} on seed ${run.seed}; replay: ${paymentsReplay(run.seed, { mutant })}`
}

/**
 * Why `seed` does not witness `mutant`, or undefined when it does. The real code must pass the
 * seed: a real failure throws with its replay command (a failure to fix, never to refresh).
 */
export async function paymentsMiss(
  cluster: Cluster,
  mutant: PaymentsMutant,
  seed: bigint,
  runs: PaymentsRuns = paymentsRuns,
): Promise<{ why?: string; run: PaymentsRun }> {
  const run = await runs.mutant(cluster, mutant, seed)
  const why = paymentsMutantMiss(mutant, run)

  if (why) return { why, run }

  const real = await runs.real(cluster, seed)

  if (real.violations.length)
    throw new Error(
      `the real code breaks the payments properties on seed ${seed}: ` +
        `${real.violations.slice(0, 3).join('; ')}; replay: ${paymentsReplay(seed)}`,
    )

  return { run }
}

export function paymentsWitness(
  mutant: PaymentsMutant,
  runs: PaymentsRuns = paymentsRuns,
): Witness<SeedWitness> {
  return {
    id: `domain-payments/${mutant}`,
    claim: `a seed on which ${mutant} is exercised and a payments property fails`,
    async confirm(cluster, { seed }) {
      const { why } = await paymentsMiss(cluster, mutant, BigInt(seed), runs)
      return why ? [why] : []
    },
    async search(cluster, from) {
      let best: PaymentsRun | undefined

      for (let i = 0; i < paymentsSearch.limit; i++) {
        const { why, run } = await paymentsMiss(cluster, mutant, from + BigInt(i), runs)

        if (!why && (!best || run.statements < best.statements)) best = run

        if (best && i + 1 >= paymentsSearch.candidates) break
      }

      return best && { seed: String(best.seed) }
    },
  }
}
