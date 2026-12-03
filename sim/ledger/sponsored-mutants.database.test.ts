// The sponsored-outcome properties (sim/ledger/sponsored.ts) catch each simulator-switched mutant,
// on real PostgreSQL:
//   - blind-binding: the known-binding lookup never finds the binding, so a bound review re-posted
//     by its quote id is refused ("known") and a concurrent re-post of the same bytes is refused
//     ("bind"); caught on every seed;
//   - settle-twice: settling a closed attempt charges its budget again ("replay"); caught on every
//     seed;
//   - ack-before-commit (S5's storage mutant), with the bind fault first: the binding whose COMMIT
//     fails is acknowledged ("bind"). The mutant acknowledges every transaction early, so on some
//     seeds the journey breaks before the bind fault: existential, the push runs exactly the
//     pinned witness (sim/witness/ledger.ts, sim/witnesses.json); the sweep also searches afresh.
// The push runs one fresh seed of each every-seed mutant, the sweep 5.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs, sweeping } from '../budget.ts'
import { Cluster } from '../storage.ts'
import { ledgerMiss, ledgerSearch, ledgerWitness } from '../witness/ledger.ts'
import { confirmPinned } from '../witnesses.ts'
import { runSponsored, sponsoredProperties, type SponsoredMutant } from './sponsored.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.noBias(fc.bigInt({ min: 0n, max: (1n << 64n) - 1n }))
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

const everySeed: [SponsoredMutant, string[]][] = [
  ['blind-binding', [sponsoredProperties.known, sponsoredProperties.bind]],
  ['settle-twice', [sponsoredProperties.replay]],
]

for (const [mutant, properties] of everySeed)
  test(`mutant ${mutant} breaks "${properties.join('", "')}"`, async () => {
    await fc.assert(
      fc.asyncProperty(seedArb, async (seed) => {
        const run = await runSponsored(cluster, seed, { mutant })
        const replay = `runSponsored(cluster, ${seed}n, { mutant: '${mutant}' })`

        for (const property of properties)
          assert.ok(run.broken.includes(property), `${run.broken.join(', ')}; replay: ${replay}`)
      }),
      { seed: 0x5907, numRuns: runs(1, 5) },
    )
  })

test(`ack-before-commit breaks "${sponsoredProperties.bind}"; the real code keeps it`, async () => {
  await confirmPinned(cluster, ledgerWitness())

  if (!sweeping) return

  await fc.assert(
    fc.asyncProperty(fc.bigInt({ min: 0n, max: (1n << 63n) - 1n }), async (start) => {
      const end = start + BigInt(ledgerSearch.limit)

      for (let seed = start; seed < end; seed++)
        if (!(await ledgerMiss(cluster, seed)).why) return

      assert.fail(`ack-before-commit kept "bind" on seeds ${start}..${end - 1n}`)
    }),
    { seed: 0x5908, numRuns: 1 },
  )
})
