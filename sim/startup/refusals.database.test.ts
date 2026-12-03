// What the first run refuses (sim/startup/refusals.ts), on real PostgreSQL: damaged ledgers, the
// entry under seeded faults in its inputs and ports, a prepare that dies after writing its claim
// or loses its acknowledgement, tampering with the first-run record and different claims. Every
// refusal leaves its ledger unchanged and prints only the first failing check; prepare is atomic;
// the claim is immutable. Each mutant is caught on every seed, and a seed replays exactly. The
// push runs two seeds of the property and one of each mutant; the sweep 60 and 6.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs } from '../budget.ts'
import { Cluster } from '../storage.ts'
import { runRefusals, type Mutant } from './refusals.ts'
import { Ledgers } from './world.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
let cluster: Cluster
let ledgers: Ledgers

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
  ledgers = await Ledgers.open(cluster)
})

after(async () => {
  await ledgers?.close()
  await cluster?.close()
})

test('a refusal leaves its ledger unchanged; prepare is atomic; the claim is fixed', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await runRefusals(ledgers, seed)
      assert.deepEqual(run.violations, [], `seed ${seed}: ${JSON.stringify(run.plan)}`)
    }),
    { seed: 0x2ef1, numRuns: runs(2, 60) },
  )
})

const caught: [Mutant, string][] = [
  ['blind-classify', 'unchanged'],
  ['split-prepare', 'atomic'],
  ['mutable-claim', 'immutable'],
  ['claim-unread', 'claim'],
  ['blind-settlement', 'unsettled'],
]

for (const [mutant, property] of caught) {
  test(`mutant: ${mutant} breaks "${property}"`, async () => {
    await fc.assert(
      fc.asyncProperty(seedArb, async (seed) => {
        const run = await runRefusals(ledgers, seed, { mutant })
        assert.ok(
          run.violations.some((x) => x.startsWith(`${property}:`)),
          `seed ${seed}: ${mutant} survived: ${run.violations.join('; ')}`,
        )
      }),
      { seed: 0x2ef2, numRuns: runs(1, 6) },
    )
  })
}

test('a refusal seed replays exactly', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const a = await runRefusals(ledgers, seed)
      const b = await ledgers.cluster.churned(() => runRefusals(ledgers, seed))
      assert.equal(a.hash, b.hash)
    }),
    { seed: 0x2ef3, numRuns: runs(1, 4) },
  )
})
