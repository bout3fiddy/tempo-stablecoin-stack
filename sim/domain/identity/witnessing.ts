// The identity test file (identity.database.test.ts) uses this: one cluster, real runs made once
// per seed and shared by the properties and the witnesses, and each mutant confirmed on its pinned
// witness (sim/witness/domain-identity.ts), with a fresh search in a sweep.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { sweeping } from '../../budget.ts'
import { Cluster } from '../../storage.ts'
import { identityRuns, identityWitness, type IdentityRuns } from '../../witness/domain-identity.ts'
import { confirmPinned } from '../../witnesses.ts'
import { runIdentity, type IdentityMutant, type IdentityRun } from './scenario.ts'

export function identitySuite() {
  const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
  let cluster: Cluster
  const made = new Map<string, Promise<IdentityRun>>()
  const runs: IdentityRuns = {
    mutant: identityRuns.mutant,
    real(c, seed) {
      let run = made.get(String(seed))

      if (!run) made.set(String(seed), (run = runIdentity(c, seed)))

      return run
    },
  }

  before(async () => {
    assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
    cluster = await Cluster.open(url)
  })

  after(() => cluster?.close())

  return {
    cluster: () => cluster,
    /** The real code's run of `seed`, made once in this process. */
    real: (seed: bigint) => runs.real(cluster, seed),
    confirm(caught: readonly IdentityMutant[]) {
      for (const mutant of caught)
        test(`the identity properties catch ${mutant}`, async () => {
          const witness = identityWitness(mutant, runs)
          await confirmPinned(cluster, witness)

          if (sweeping) assert.ok(await witness.search(cluster, 1n), `${mutant}: no fresh witness`)
        })
    },
  }
}
