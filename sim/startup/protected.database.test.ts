// Protected startup on the ledger the first run initialized (sim/startup/protected.ts), on real
// PostgreSQL: the service ledger check, the release and process gates, the lifetime fence and
// its loss, every worker condition in both modes, startup refused at a seeded gate, a stale cut
// and the signer-off catch-up, and a retryable mint admitted, served and minted. Every property
// holds on every seed, and a seed replays exactly. The push runs one seed; the sweep 40.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs } from '../budget.ts'
import { Cluster } from '../storage.ts'
import { runProtectedStartup } from './protected.ts'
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

test('protected startup admits only a fresh, healthy, settled ledger and recovers', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await runProtectedStartup(ledgers, seed)
      assert.deepEqual(run.violations, [], `seed ${seed}`)
    }),
    { seed: 0x9a7e, numRuns: runs(1, 40) },
  )
})

test('a protected-startup seed replays exactly', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const a = await runProtectedStartup(ledgers, seed)
      const b = await ledgers.cluster.churned(() => runProtectedStartup(ledgers, seed))
      assert.equal(a.hash, b.hash)
    }),
    { seed: 0x9a7f, numRuns: runs(1, 4) },
  )
})
