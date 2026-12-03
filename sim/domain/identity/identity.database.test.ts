// Identity and ownership under an adversary (sim/domain/identity/scenario.ts), on real PostgreSQL:
// the whole service, an honest wallet on the real wallet code, Bob and an attacking Mallory with
// their own passkeys. Every attack is refused with the status its kind calls for, sets no session
// cookie and leaves credentials, counters, sessions, operations and cash as it found them; honest
// use keeps working, and operator sign-in follows its shared limit. With database faults aimed at
// honest logins, a failed login sets no cookie and changes nothing unless its COMMIT landed, and a
// credential write or session is reported done only for a committed login that answered 200.
//
// Every mutant of identity and ownership (`identityMutants`) is caught on its pinned witness
// (sim/witnesses.json), where the real code passes. The witnesses share seed 1, the first seed of
// the first property, so one real run serves both. A sweep (SIM_SWEEP=1) also searches fresh
// seeds.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import { runs } from '../../budget.ts'
import { attackKinds, identityMutantNames, identityReplay, runIdentity } from './scenario.ts'
import { identitySuite } from './witnessing.ts'

const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
const suite = identitySuite()

test('every identity and ownership attack is refused with nothing changed', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await suite.real(seed)
      assert.deepEqual(run.violations, [], `seed ${seed}; replay: ${identityReplay(seed)}`)

      for (const kind of attackKinds) assert.ok(run.attacks[kind], `seed ${seed}: no ${kind}`)
    }),
    // Seed 1 first: the witnesses' seed. On push, only it.
    { seed: 0x1d01, numRuns: runs(1, 60), examples: [[1n]] },
  )
})

test('a login hit by a database fault sets no cookie and reports only what committed', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await runIdentity(suite.cluster(), seed, { faults: true })
      const replay = identityReplay(seed, { faults: true })
      assert.deepEqual(run.violations, [], `seed ${seed}; replay: ${replay}`)
      assert.ok(Object.keys(run.faulted).length, `seed ${seed}: no login was faulted`)
    }),
    // Seed 1 first: its faulted logins include every kind of fault.
    { seed: 0x1d02, numRuns: runs(1, 60), examples: [[1n]] },
  )
})

test('the same seed gives the same log hash, the heap churned under the second run', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const a = await suite.real(seed)
      const b = await suite.cluster().churned(() => runIdentity(suite.cluster(), seed))
      assert.equal(b.hash, a.hash, `seed ${seed}; replay: ${identityReplay(seed)}`)
    }),
    // On push, seed 1: its plain run is the property's.
    { seed: 0x1d03, numRuns: runs(1, 6), examples: [[1n]] },
  )
})

suite.confirm(identityMutantNames)
