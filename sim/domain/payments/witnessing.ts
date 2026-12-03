// The payments test file (payments.database.test.ts) uses this: one cluster, real runs made once
// per seed and shared by the property and the witnesses, and each mutant confirmed on its pinned
// witness (sim/witness/domain-payments.ts), with a fresh search in a sweep.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { sweeping } from '../../budget.ts'
import { Cluster } from '../../storage.ts'
import { paymentsRuns, paymentsWitness, type PaymentsRuns } from '../../witness/domain-payments.ts'
import { confirmPinned } from '../../witnesses.ts'
import { runPayments, type PaymentsMutant, type PaymentsRun } from './scenario.ts'

export function paymentsSuite() {
  const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
  let cluster: Cluster
  const made = new Map<string, Promise<PaymentsRun>>()
  const runs: PaymentsRuns = {
    mutant: paymentsRuns.mutant,
    real(c, seed) {
      let run = made.get(String(seed))

      if (!run) made.set(String(seed), (run = runPayments(c, seed)))

      return run
    },
  }

  before(async () => {
    assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
    cluster = await Cluster.open(url)
  })

  after(() => cluster?.close())

  return {
    /** The real code's run of `seed`, made once in this process. */
    real: (seed: bigint) => runs.real(cluster, seed),
    /** A fresh run of `seed` with every database it creates churned (Cluster.churn). */
    churned: (seed: bigint) => cluster.churned(() => runPayments(cluster, seed)),
    confirm(caught: readonly PaymentsMutant[]) {
      for (const mutant of caught)
        test(`the payments properties catch ${mutant}`, async () => {
          const witness = paymentsWitness(mutant, runs)
          await confirmPinned(cluster, witness)

          if (sweeping) assert.ok(await witness.search(cluster, 1n), `${mutant}: no fresh witness`)
        })
    },
  }
}
