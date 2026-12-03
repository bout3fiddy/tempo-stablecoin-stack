// The wallet history through HTTP on the whole simulated service (scenario.ts; S8;
// formerly part of server/payments/history.database.test.ts): the real wallet
// code and a raw API client read their histories while deposits finalize and a send settles, and
// every page, refusal and snapshot is the model's; owner scoping, the requests-only history before
// a pinned read, and the route's session, wallet and cursor checks hold against an adversary.
// The push runs one fresh seed; the sweep (SIM_SWEEP=1) runs 40. The pinned witnesses show the
// scenario catches the history mutants end to end: without the order fingerprint an issued cursor
// is still served after a status change, and without the owner filter Bob reads Alice's requests.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs } from '../../budget.ts'
import { Cluster } from '../../storage.ts'
import { scenarioWitness, scenarioWitnessKeys } from '../../witness/domain-history.ts'
import { confirmPinned } from '../../witnesses.ts'
import { historyRunReplay, runHistory, type HistoryRun } from './scenario.ts'
import type { HistoryMutant } from './mutants.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
let cluster: Cluster
const made = new Map<string, Promise<HistoryRun>>()

/** A run of `seed`, made once per process: runs are deterministic, so tests may share one. */
function history(cluster: Cluster, seed: bigint, mutant?: HistoryMutant) {
  const key = `${seed}/${mutant ?? ''}`
  let run = made.get(key)

  if (!run) {
    run = runHistory(cluster, seed, mutant ? { mutant, failFast: true } : {})
    made.set(key, run)
  }

  return run
}

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

test('every history page, refusal and snapshot over HTTP is the model', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await history(cluster, seed)
      assert.deepEqual(run.violations, [], `seed ${seed}; replay: ${historyRunReplay(seed)}`)
      assert.ok(run.counts.pages >= 3 && run.counts.refused >= 1 && run.counts.adversarial >= 9)
    }),
    // The witnesses' seed first: on push, only it, so the witnesses reuse its real run.
    { seed: 0x41575, numRuns: runs(1, 40), examples: [[1n]] },
  )
})

test('the scenario catches the history mutants it pins', async () => {
  for (const key of scenarioWitnessKeys)
    await confirmPinned(
      cluster,
      scenarioWitness(key, (c, s, m) => history(c, s, m)),
    )
})

test('the same seed gives the same log hash, the heap churned under the second run', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const a = await history(cluster, seed)
      const b = await cluster.churned(() => runHistory(cluster, seed))
      assert.equal(b.hash, a.hash, `seed ${seed}; replay: ${historyRunReplay(seed)}`)
    }),
    // On push, seed 1: its plain run is the property's.
    { seed: 0x41577, numRuns: runs(1, 6), examples: [[1n]] },
  )
})
