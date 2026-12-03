// The stalled-lane properties (sim/ledger/lane.ts) catch each lane mutant on every seed of the
// cause it is aimed at, on real PostgreSQL:
//   - unpaused: the issuer_admission trigger is dropped, so deposits are credited while the lane
//     is stalled ("paused", any cause);
//   - uncapped-sends: the outbox reads every attempt's failures as zero, so a lost response is
//     resent past ten ("stall", cause sends);
//   - stored-hash-blind: the stalled poll skips stalled attempts, so a revert with no token log is
//     never settled ("stored hash", cause expired, a revert);
//   - issuer-rebind: the issuer forgets its binding and signs the deposit again ("held", cause
//     expired);
//   - revert-binds: the issuer keeps a reverted attempt as the deposit's binding, so the deposit
//     is never signed again ("retry", a revert).
// The push runs one fresh seed of each, the sweep 10.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs } from '../budget.ts'
import { Cluster } from '../storage.ts'
import { laneProperties, runLane, type LaneOptions } from './lane.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.noBias(fc.bigInt({ min: 0n, max: (1n << 64n) - 1n }))
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

const aimed: [LaneOptions, string][] = [
  [{ mutant: 'unpaused' }, laneProperties.paused],
  [{ mutant: 'uncapped-sends', cause: 'sends' }, laneProperties.stall],
  [
    { mutant: 'stored-hash-blind', cause: 'expired', settled: 'reverted' },
    laneProperties.storedHash,
  ],
  [{ mutant: 'issuer-rebind', cause: 'expired' }, laneProperties.held],
  [{ mutant: 'revert-binds', cause: 'expired', settled: 'reverted' }, laneProperties.retry],
]

for (const [options, property] of aimed)
  test(`mutant ${options.mutant} breaks "${property}"`, async () => {
    await fc.assert(
      fc.asyncProperty(seedArb, async (seed) => {
        const run = await runLane(cluster, seed, options)
        const replay = `replay: runLane(cluster, ${seed}n, ${JSON.stringify(options)})`
        // unpaused only drops a trigger; every other mutant rewrites statements.
        assert.ok(options.mutant === 'unpaused' || run.applied > 0, `not exercised; ${replay}`)
        assert.ok(run.broken.includes(property), `${run.broken.join(', ')}; ${replay}`)
      }),
      { seed: 0x1a50, numRuns: runs(1, 10) },
    )
  })
