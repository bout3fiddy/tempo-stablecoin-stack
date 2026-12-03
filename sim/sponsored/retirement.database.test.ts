// Absence retirement of sponsored attempts on real PostgreSQL (sim/sponsored/retirement.ts): the
// real app, outbox, stalled poll, scanner, broadcast worker and worker health under the
// simulator, with virtual time past validity and onto later UTC days, a scripted chain history,
// a process that dies at a seeded statement, a lost commit acknowledgement of the absence
// decision, and a fresh bind racing the release of the last sponsor slot. Every seed has an
// absent attempt beside a same-second delivered payment, an absent attempt the transient faults
// aim at, attempts fenced by their inclusion (sometimes later reverted), by a twin and by an
// indexed event contradicting absence, and attempts released with their operation unknown after
// another transaction moved the nonce or beside an effect elsewhere. The properties and their
// mutants: retirement.ts; the mutants are caught
// in fence-mutants and release-mutants. The push runs one fresh seed; the sweep (SIM_SWEEP=1)
// runs 30.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs } from '../budget.ts'
import { Cluster } from '../storage.ts'
import { runRetirement } from './retirement.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

test('only complete finalized absence past validity releases a reservation, once', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await runRetirement(cluster, seed)
      assert.deepEqual(
        run.violations,
        [],
        `seed ${seed} (replay: runRetirement(cluster, ${seed}n), sim/sponsored/retirement.ts)`,
      )
      assert.ok(run.raced, `seed ${seed}: the fresh bind never raced a release`)
    }),
    { seed: 0x5e71, numRuns: runs(1, 30) },
  )
})

test('the same seed gives the same log hash, across a process death', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const a = await runRetirement(cluster, seed)
      const b = await cluster.churned(() => runRetirement(cluster, seed))
      assert.equal(a.hash, b.hash, `seed ${seed}`)
      assert.equal(a.statements, b.statements)
      assert.equal(a.crashed, b.crashed)
    }),
    { seed: 0x5e72, numRuns: runs(1, 3) },
  )
})
