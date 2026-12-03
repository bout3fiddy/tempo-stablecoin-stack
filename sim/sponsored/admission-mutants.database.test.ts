// The admission properties catch every mutant of the bind (sim/sponsored/admission.ts
// `admissionMutants`), on real PostgreSQL, on every seed: each seed binds under every condition
// alone, shows an unsupported version to another wallet, and holds the first contender for the
// last sponsor slot after its float read until its rival waits or finishes. A mutant that rewrote
// no statement was not exercised and fails the test. The push runs one seed per mutant; the sweep
// (SIM_SWEEP=1) runs 5.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs } from '../budget.ts'
import { Cluster } from '../storage.ts'
import { admissionBreaks, runAdmission, type AdmissionMutant } from './admission.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

for (const [mutant, property] of Object.entries(admissionBreaks) as [AdmissionMutant, string][])
  test(`the ${mutant} mutant breaks "${property}" on every seed`, async () => {
    await fc.assert(
      fc.asyncProperty(seedArb, async (seed) => {
        const run = await runAdmission(cluster, seed, { mutant })
        assert.ok(run.applied > 0, `seed ${seed}: ${mutant} rewrote nothing`)
        assert.ok(
          run.violations.some((v) => v.startsWith(`${property}:`)),
          `seed ${seed}: ${mutant} survived (replay: runAdmission(cluster, ${seed}n, ` +
            `{ mutant: '${mutant}' }))`,
        )
      }),
      { seed: 0x5b03, numRuns: runs(1, 5) },
    )
  })
