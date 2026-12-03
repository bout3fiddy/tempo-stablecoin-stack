// Sponsored bind admission on real PostgreSQL (sim/sponsored/admission.ts): the real HTTP app,
// sessions and sponsoredService under the simulator, with virtual time and a scripted chain.
// Every seed binds one review under each admission condition alone and in seeded combinations
// (a forged, foreign-nonce or foreign-key signature, a stale quote id, a failed simulation, short
// route or sponsor capacity, a missing issuer gas, an old block, a stale observation, the
// wallet's day limit, a stale sponsor snapshot, a nonce history conflict), then after a seeded
// delay of the host clock, while the host clock stands on another UTC day than the database,
// for an unsupported intent version, and twice for the only free sponsor slot against a rival. The
// properties and their mutants: admission.ts; the mutants are caught in admission-mutants. The
// push runs one fresh seed; the sweep (SIM_SWEEP=1) runs 30.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs } from '../budget.ts'
import { Cluster } from '../storage.ts'
import { runAdmission } from './admission.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

test('a bind is admitted iff every condition holds, and a refusal leaves nothing', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await runAdmission(cluster, seed)
      assert.deepEqual(
        run.violations,
        [],
        `seed ${seed} (replay: runAdmission(cluster, ${seed}n), sim/sponsored/admission.ts)`,
      )
      // Each condition alone, the delayed bind, the other day and both races: all ran.
      assert.ok(run.binds >= 19, `seed ${seed}: only ${run.binds} binds`)
      assert.equal(run.admitted, 3)
    }),
    { seed: 0x5b01, numRuns: runs(1, 30) },
  )
})

test('the same seed gives the same log hash', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const a = await runAdmission(cluster, seed)
      const b = await cluster.churned(() => runAdmission(cluster, seed))
      assert.equal(a.hash, b.hash, `seed ${seed}`)
      assert.equal(a.statements, b.statements)
    }),
    { seed: 0x5b02, numRuns: runs(1, 3) },
  )
})
