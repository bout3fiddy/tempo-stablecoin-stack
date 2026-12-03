// Wallet sign-in diagnostics on the whole service under the simulator (wallet.ts), on real
// PostgreSQL: device refusals, tampered assertions and successful returns through the real
// wallet code, against a healthy, failing, flaky or stalling diagnostics sink. Every property
// of wallet.ts holds on every seed, for each sink; a seed replays to the same log. Replay one:
// runWallet(cluster, seed, { sink }) from sim/observability/wallet.ts.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs } from '../budget.ts'
import { Cluster } from '../storage.ts'
import { runWallet, sinkModes, type SinkMode } from './wallet.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
// Unbiased, so each sink's push run draws its own seed (a biased first run is always 0); a
// failing seed is reported as found, since a smaller seed is not a simpler one.
const seedArb = fc.noBias(fc.bigInt({ min: 0n, max: (1n << 64n) - 1n }))
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

// The first run of each sink's property, replayed by the determinism property.
const firsts: { seed: bigint; sink: SinkMode; hash: string }[] = []

for (const [i, sink] of sinkModes.entries()) {
  test(`sign-in failures are reported, private values never exported, sink ${sink}`, async () => {
    await fc.assert(
      fc.asyncProperty(seedArb, async (seed) => {
        const run = await runWallet(cluster, seed, { sink })
        assert.deepEqual(
          run.violations,
          [],
          `seed ${seed}, sink ${sink} (replay: runWallet(cluster, ${seed}n, { sink: '${sink}' }))`,
        )

        if (!firsts.some((f) => f.sink === sink)) firsts.push({ seed, sink, hash: run.hash })
      }),
      { seed: 0x0b50 + i, numRuns: runs(1, 25), endOnFailure: true },
    )
  })
}

test('the same seed gives the same wallet diagnostics log', async () => {
  // Alone (a name filter), it runs one seed twice.
  if (!firsts.length) {
    const run = await runWallet(cluster, 1n, { sink: 'healthy' })
    firsts.push({ seed: 1n, sink: 'healthy', hash: run.hash })
  }

  for (const { seed, sink, hash } of firsts.slice(0, runs(1, sinkModes.length))) {
    const again = await cluster.churned(() => runWallet(cluster, seed, { sink }))
    assert.equal(again.hash, hash, `seed ${seed}, sink ${sink}`)
  }
})
