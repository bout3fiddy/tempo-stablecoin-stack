// Deposit requests through the real HTTP app (sim/ledger/requests.ts), on real PostgreSQL: the
// owner, a stranger, an anonymous browser and the bootstrap code act at once. Malformed deposits
// answer 400, a key re-sent with the same terms answers its operation and with other terms 409,
// a stranger never reads another wallet's operation, unknown ids answer 404, requests without a
// session answer 401, the corporate deposit credits the treasury once, and nothing refused leaves
// a row, on every seed. The push runs three fresh seeds, the sweep 100. Replay one:
// runRequests(cluster, seed) from sim/ledger/requests.ts.
// Mutants, each caught on every seed: owner-blind-read ("isolation", "ledger") and
// blind-idempotency ("replay", "conflict", "corporate", "ledger"). One-off patches (documented,
// reverted):
//   - server/payments/terms.ts canonical without the precision check (`fraction.length > scale`):
//     "validation" fails on the first push seed (every seed sends one too precise amount);
//   - server/identity/index.ts requireWallet passing a GET with no session to the handler:
//     "authentication" fails on the first push seed;
//   - server/payments/operations.ts status without its id format check: "unknown" fails on the
//     first push seed (a string that is not an id answers 503).
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs } from '../budget.ts'
import { Cluster } from '../storage.ts'
import { requestProperties, runRequests, type RequestMutant } from './requests.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.noBias(fc.bigInt({ min: 0n, max: (1n << 64n) - 1n }))
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

test('deposit requests are validated, idempotent, isolated and authenticated', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await runRequests(cluster, seed)
      assert.deepEqual(run.violations, [], `replay: runRequests(cluster, ${seed}n)`)
    }),
    { seed: 0x4e9, numRuns: runs(3, 100) },
  )
})

test('the same seed gives the same log hash', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const a = await runRequests(cluster, seed)
      const b = await cluster.churned(() => runRequests(cluster, seed))
      assert.equal(a.hash, b.hash)
    }),
    { seed: 0x4ea, numRuns: runs(1, 5) },
  )
})

const { isolation, replay, conflict, corporate, ledger } = requestProperties
const caught: Record<RequestMutant, string[]> = {
  'owner-blind-read': [isolation, ledger],
  'blind-idempotency': [replay, conflict, corporate, ledger],
}

for (const [mutant, properties] of Object.entries(caught) as [RequestMutant, string[]][])
  test(`mutant ${mutant} breaks "${properties.join('", "')}"`, async () => {
    await fc.assert(
      fc.asyncProperty(seedArb, async (seed) => {
        const run = await runRequests(cluster, seed, { mutant })
        const again = `runRequests(cluster, ${seed}n, { mutant: '${mutant}' })`
        assert.ok(run.applied > 0, `not exercised; replay: ${again}`)
        assert.deepEqual(run.broken, [...properties].sort(), `replay: ${again}`)
      }),
      { seed: 0x4eb, numRuns: runs(1, 10) },
    )
  })
