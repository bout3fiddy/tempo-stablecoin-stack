// The live recovery runner's ledger evidence (tools/replay/ledger.ts) on the simulated service
// (sim/evidence.ts), on real PostgreSQL: the cut check accepts the deposit held at its cut and
// refuses it once settled; the done check accepts every settled operation's own evidence and
// refuses any other hash, key, reference or effect. The push runs one fresh seed, the sweep 10.
// Mutations (documented one-off patches to tools/replay/ledger.ts, each reverted; each fails the
// first push seed): dropping the hash check lets another hash pass, dropping the key check another
// key, and dropping the redemption's acknowledgement check lets a paid redemption pass as cut.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs } from './budget.ts'
import { runEvidence } from './evidence.ts'
import { Cluster } from './storage.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

test('the live ledger evidence tells a cut from a settled operation and nothing else', async () => {
  await fc.assert(
    fc.asyncProperty(fc.bigInt({ min: 0n, max: (1n << 64n) - 1n }), async (seed) => {
      const run = await runEvidence(cluster, seed)
      assert.deepEqual(run.violations, [], `seed ${seed}: runEvidence(cluster, ${seed}n)`)
      assert.equal(run.checks.length, 18, run.checks.join(', '))
    }),
    { seed: 0xe71d, numRuns: runs(1, 10) },
  )
})
