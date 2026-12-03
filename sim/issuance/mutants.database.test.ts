// The issuance properties catch the mutants of the issuer retry (sim/issuance.ts
// `issuanceMutants`; S5), on real PostgreSQL:
//   - early-retry retires an expired attempt without the chain proof, so where the attempt was in
//     fact included the deposit never settles and the retired attempt is on the chain;
//   - new-reference retries a deposit under a reference other than its own, which the issuer
//     refuses to sign, so the retried deposit is never minted.
// Each is existential: the push runs exactly its pinned witness (sim/witness/issuance.ts,
// sim/witnesses.json), on which the real code passes; the sweep also searches fresh seeds.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { sweeping } from '../budget.ts'
import { issuanceMutantNames } from '../issuance.ts'
import { Cluster } from '../storage.ts'
import { issuanceMiss, issuanceSearch, issuanceWitness } from '../witness/issuance.ts'
import { confirmPinned } from '../witnesses.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

for (const mutant of issuanceMutantNames)
  test(`the ${mutant} mutant fails the issuance properties; the real code passes`, async () => {
    // A drifted witness fails with the command that refreshes it.
    await confirmPinned(cluster, issuanceWitness(mutant))

    if (!sweeping) return

    await fc.assert(
      fc.asyncProperty(fc.bigInt({ min: 0n, max: (1n << 63n) - 1n }), async (start) => {
        // The first of up to `limit` consecutive seeds that witnesses the mutant.
        const end = start + BigInt(issuanceSearch.limit)

        for (let seed = start; seed < end; seed++)
          if (!(await issuanceMiss(cluster, mutant, seed)).why) return

        assert.fail(`${mutant} survived seeds ${start}..${end - 1n}`)
      }),
      { seed: 0x155f, numRuns: 1 },
    )
  })
