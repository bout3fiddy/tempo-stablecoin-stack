// The first run under races and faults (sim/startup/firstrun.ts), on real PostgreSQL: two
// ledgers from one handoff race the entry with lost acknowledgements, process deaths and chain
// faults. On every seed the checkpoint nonce mints at most once, the issuer guard reads the chain
// immediately before each signature, a ledger signs and broadcasts one transaction, a dead
// attempt is never pending, fenced phases never overlap, the entry's evidence is the ledger's own
// and exactly one ledger completes (none when its mint expired, its job stalled or another
// transaction took its nonce). The push runs one seed of each mode; the sweep 60, then 20 each.
// Each mutant is caught in firstrun-mutants.database.test.ts.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs } from '../budget.ts'
import { Cluster } from '../storage.ts'
import { runFirstRunRace, type Mode } from './firstrun.ts'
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

const holds = async (seed: bigint, mode: Mode) => {
  const run = await runFirstRunRace(ledgers, seed, { mode })
  assert.deepEqual(run.violations, [], `seed ${seed} (${mode}): ${JSON.stringify(run.plan, big)}`)
  return run
}
const big = (_: string, value: unknown) => (typeof value === 'bigint' ? String(value) : value)

test('two ledgers racing one handoff mint at most once and one completes', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      await holds(seed, 'race')
    }),
    { seed: 0xf125, numRuns: runs(1, 60) },
  )
})

test('an attempt lost past its validity is refused for reconciliation, never pending', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      await holds(seed, 'expire')
    }),
    { seed: 0xf126, numRuns: runs(1, 20) },
  )
})

test('a stalled mint job is refused for reconciliation, never pending', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      await holds(seed, 'stall')
    }),
    { seed: 0xf12a, numRuns: runs(1, 20) },
  )
})

test('a reverted receipt for the stored attempt is never this ledger mint', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      await holds(seed, 'foreign')
    }),
    { seed: 0xf12b, numRuns: runs(1, 20) },
  )
})
