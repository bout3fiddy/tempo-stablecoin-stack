// The outbox properties catch the mutants of sim/outbox.ts that resend or re-sign, on real
// PostgreSQL:
//   - issuer-rebind: the issuer forgets its binding and signs a deposit again, and both
//     transactions are broadcast ("bytes");
//   - blind-lookup: the lookup by hash forgets the sent transaction, so a worker resends one the
//     chain already included while finality lags ("resend").
// Each is existential: the push runs exactly its pinned witness (sim/witness/outbox.ts,
// sim/witnesses.json), on which the real code keeps every property; the sweep also searches
// fresh seeds. The lease mutants are in leases.database.test.ts.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { sweeping } from '../budget.ts'
import { outboxCaughtBy } from '../outbox.ts'
import { Cluster } from '../storage.ts'
import { outboxMiss, outboxSearch, outboxWitness } from '../witness/outbox.ts'
import { confirmPinned } from '../witnesses.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

for (const mutant of ['issuer-rebind', 'blind-lookup'] as const)
  test(`${mutant} breaks "${outboxCaughtBy[mutant]}"; the real code keeps it`, async () => {
    await confirmPinned(cluster, outboxWitness(mutant))

    if (!sweeping) return

    await fc.assert(
      fc.asyncProperty(fc.bigInt({ min: 0n, max: (1n << 63n) - 1n }), async (start) => {
        const end = start + BigInt(outboxSearch.limit)

        for (let seed = start; seed < end; seed++)
          if (!(await outboxMiss(cluster, mutant, seed)).why) return

        assert.fail(`${mutant} survived seeds ${start}..${end - 1n}`)
      }),
      { seed: 0x0b0f, numRuns: 1 },
    )
  })
