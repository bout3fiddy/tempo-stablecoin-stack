// The scanner settling a finalized mint (sim/scanner/settle.ts; S8a-1, the scanner behaviours of
// integration/finality.database.test.ts), on real PostgreSQL:
//   - race: two scanners on the same prior cursor and the outbox's finish produce one set of rows;
//   - recovery: an interrupted page rolls back, a receipt missing the controller mint is refused,
//     one missing only the fee indexes without settling, and a reordered rediscovery settles once.
// Mutants: blind-page (the page's cursor check reads a stale cursor) and release-unverified-fee
// (an unverified fee closes the attempt) are caught on every seed; unlocked-reconcile (no row
// lock on the scanner's read of the attempt) is existential, pinned per scenario
// (sim/witness/scanner.ts).
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs, sweeping } from '../budget.ts'
import { Cluster } from '../storage.ts'
import {
  scannerMiss,
  scannerSearch,
  scannerWitness,
  scannerWitnesses,
  type ScannerWitness,
} from '../witness/scanner.ts'
import { confirmPinned } from '../witnesses.ts'
import { scannerReplay } from './scenarios.ts'
import { raceProperties, recoveryProperties, runRace, runRecovery } from './settle.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

test('two scanners on one prior cursor racing a finish produce one set of rows', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await runRace(cluster, seed)
      assert.deepEqual(run.violations, [], `replay: ${scannerReplay('race', seed)}`)
      assert.ok(run.waits > 0, 'the racing pages waited on each other')
    }),
    { seed: 0x2ace, numRuns: runs(4, 100) },
  )
})

test('interrupted, refused, unsettled and reordered receipts settle exactly once', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await runRecovery(cluster, seed)
      assert.deepEqual(run.violations, [], `replay: ${scannerReplay('recovery', seed)}`)
    }),
    { seed: 0x2ecf, numRuns: runs(3, 60) },
  )
})

test('the same seed gives the same log hash', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const again = await cluster.churned(() => runRace(cluster, seed))
      assert.equal((await runRace(cluster, seed)).hash, again.hash)
    }),
    { seed: 0x2ad0, numRuns: runs(1, 10) },
  )
})

test('mutant: a page whose cursor check reads a stale cursor commits twice', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await runRace(cluster, seed, { mutant: 'blind-page' })
      const replay = scannerReplay('race', seed, 'blind-page')
      assert.ok(run.applied > 0, `not exercised; replay: ${replay}`)
      assert.ok(run.broken.includes(raceProperties.once), `one page committed; replay: ${replay}`)
    }),
    { seed: 0x2ad1, numRuns: runs(2, 20) },
  )
})

test('mutant: an unverified fee that releases the nonce is caught', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await runRecovery(cluster, seed, { mutant: 'release-unverified-fee' })
      const replay = scannerReplay('recovery', seed, 'release-unverified-fee')
      assert.ok(run.applied > 0, `not exercised; replay: ${replay}`)
      assert.ok(run.broken.includes(recoveryProperties.missingFee), `held; replay: ${replay}`)
    }),
    { seed: 0x2ad2, numRuns: runs(1, 10) },
  )
})

// Existential: the push runs exactly the pinned witness (sim/witnesses.json) and fails with the
// refresh command if it drifted; a sweep also searches afresh from a random start.
for (const key of Object.keys(scannerWitnesses) as ScannerWitness[])
  test(`mutant: ${key} breaks a settlement race; the real code passes`, async () => {
    await confirmPinned(cluster, scannerWitness(key))

    if (!sweeping) return

    await fc.assert(
      fc.asyncProperty(fc.bigInt({ min: 0n, max: (1n << 63n) - 1n }), async (start) => {
        for (let seed = start; seed < start + BigInt(scannerSearch); seed++)
          if (!(await scannerMiss(cluster, key, seed))) return

        assert.fail(`${key} survived ${scannerSearch} seeds from ${start}`)
      }),
      { seed: 0x2ad3, numRuns: 1 },
    )
  })
