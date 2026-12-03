// The retirement properties catch every mutant of what a release touches (sim/sponsored/
// retirement.ts `retirementMutants`), on real PostgreSQL, on every seed: each seed polls on a
// later UTC day than it reserved, checks restart admission and readiness with expired, stalled
// and fenced sponsored attempts, has a fenced wallet ask for another operation, releases a wallet
// whose nonce another transaction moved and one beside an effect elsewhere, and holds the first
// release until a fresh bind that needs its slot waits on it. A mutant that rewrote no
// statement was not exercised and fails the test. The mutants of the absence proof are caught in
// fence-mutants. The push runs one seed per mutant; the sweep (SIM_SWEEP=1) runs 5.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs } from '../budget.ts'
import { Cluster } from '../storage.ts'
import { mutantSuites, retirementBreaks, runRetirement } from './retirement.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

for (const mutant of mutantSuites.release) {
  const property = retirementBreaks[mutant]
  test(`the ${mutant} mutant breaks "${property}" on every seed`, async () => {
    await fc.assert(
      fc.asyncProperty(seedArb, async (seed) => {
        const run = await runRetirement(cluster, seed, { mutant })
        assert.ok(run.applied > 0, `seed ${seed}: ${mutant} rewrote nothing`)
        assert.ok(
          run.violations.some((v) => v.startsWith(`${property}:`)),
          `seed ${seed}: ${mutant} survived (replay: runRetirement(cluster, ${seed}n, ` +
            `{ mutant: '${mutant}' }))`,
        )
      }),
      { seed: 0x5e74, numRuns: runs(1, 5) },
    )
  })
}
