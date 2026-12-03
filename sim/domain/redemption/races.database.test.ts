// Redemption races under the statement scheduler (sim/domain/redemption/races.ts), on real
// PostgreSQL: two scan replays settling one receipt, two payout workers, a payout against a scan
// replay, and the backing report against deposits being credited. For every seed's interleaving
// no worker fails, the redemption ends settled with its three events, one delivery and one
// payable linked to one payout and one debit, and the report is one snapshot: its totals are the
// sums over the sources it lists. Each lock and snapshot mutant (`raceMutants`) is caught on its
// pinned witness (sim/witnesses.json), where the real code passes; a sweep (SIM_SWEEP=1) also
// searches fresh seeds.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs, sweeping } from '../../budget.ts'
import { Cluster } from '../../storage.ts'
import { raceWitness } from '../../witness/domain-redemption.ts'
import { confirmPinned } from '../../witnesses.ts'
import { raceKinds, raceMutantNames, raceReplay, runRace } from './races.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

test('racing redemption workers settle and pay once, and the report is one snapshot', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, fc.constantFrom(...raceKinds), async (seed, kind) => {
      const run = await runRace(cluster, seed, { kind })
      assert.deepEqual(run.violations, [], `${kind} seed ${seed}; replay: ${raceReplay(seed)}`)
    }),
    // Each race at least twice on push.
    {
      seed: 0x4ace,
      numRuns: runs(8, 400),
      examples: raceKinds.map((k): [bigint, (typeof raceKinds)[number]] => [1n, k]),
    },
  )
})

test('the same seed gives the same log hash, the heap churned under the second run', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, fc.constantFrom(...raceKinds), async (seed, kind) => {
      const a = await runRace(cluster, seed, { kind })
      const b = await cluster.churned(() => runRace(cluster, seed, { kind }))
      assert.equal(b.hash, a.hash, `${kind} seed ${seed}; replay: ${raceReplay(seed)}`)
    }),
    // Each race once on push.
    {
      seed: 0x4acf,
      numRuns: runs(raceKinds.length, 100),
      examples: raceKinds.map((k): [bigint, (typeof raceKinds)[number]] => [1n, k]),
    },
  )
})

for (const mutant of raceMutantNames)
  test(`the race properties catch ${mutant}`, async () => {
    const witness = raceWitness(mutant)
    await confirmPinned(cluster, witness)

    if (sweeping) assert.ok(await witness.search(cluster, 1n), `${mutant}: no fresh witness`)
  })
