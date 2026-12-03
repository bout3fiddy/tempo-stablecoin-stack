// Properties of the claim demonstration on real PostgreSQL (S3; criterion C4):
// the real claim SQL of server/workers/issuance.ts, three workers racing over three funded jobs
// (sim/demo.ts). Each seed replays exactly, each job is claimed once, and each claim mutant is
// caught on its pinned witness (sim/witness/claim.ts).
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import fc from 'fast-check'
import { runs, sweeping } from './budget.ts'
import { runClaim, type ClaimRun } from './demo.ts'
import { Cluster } from './storage.ts'
import { claimSearch, claimWitness, type ClaimMutant } from './witness/claim.ts'
import { confirmPinned } from './witnesses.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

test('the same seed gives the same log hash', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const a = await runClaim(cluster, seed)
      const b = await cluster.churned(() => runClaim(cluster, seed))
      assert.equal(a.hash, b.hash)
      assert.equal(a.events, b.events)
    }),
    { seed: 0x5a3e, numRuns: runs(2, 6) },
  )
})

test('a seed replays byte for byte in two fresh processes', async () => {
  const cli = fileURLToPath(new URL('./cli.ts', import.meta.url))
  const out = await new Promise<string>((resolve, reject) => {
    const proc = spawn(process.execPath, ['--import', 'tsx', cli, '--seed', '7', '--determinism'], {
      env: { ...process.env, SIM_DATABASE_URL: url },
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    let text = ''
    proc.stdout.setEncoding('utf8').on('data', (chunk: string) => (text += chunk))
    proc.on('error', reject)
    proc.on('close', (code) => (code === 0 ? resolve(text) : reject(new Error(text))))
  })
  assert.match(out, /^seed=7 hash=[0-9a-f]{64} events=\d+ identical in two processes$/m)
})

// The demonstration: real claim SQL from server/workers/issuance.ts, three workers, three jobs.
const holdsOnce = async (seed: bigint, mutant?: 'drop-skip-locked' | 'drop-for-update') => {
  const run = await runClaim(cluster, seed, { mutant })
  assert.deepEqual(run.errors, [])
  assert.ok(run.audited, 'claims observed per job equal mint_jobs.failures')
  return run
}

test('each job is claimed once, and a SKIP LOCKED claim never waits', async () => {
  let waits = 0
  const interleavings = new Set<string>()
  const numRuns = runs(6, 20)

  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await holdsOnce(seed)
      assert.deepEqual(run.overlaps, [])
      assert.equal(run.claimWaits, 0)
      waits += run.waits.length
      interleavings.add(run.interleaving)
    }),
    { seed: 0xc1a1, numRuns },
  )

  // Seeds explore different interleavings, including lock waits (the release path's cash lock).
  assert.ok(waits > 0)
  assert.equal(interleavings.size, numRuns)
})

// Each mutant stays caught. The push runs the seed pinned for it in sim/witnesses.json and fails
// with the refresh command if that seed no longer catches it; a sweep also searches afresh, as
// the property did before it was pinned: some seed of 20 catches it.
const caughtWithin = async (mutant: ClaimMutant, seed: number, check: (run: ClaimRun) => void) => {
  const result = await fc.check(
    fc.asyncProperty(seedArb, async (s) => check(await holdsOnce(s, mutant))),
    { seed, numRuns: claimSearch, endOnFailure: true },
  )
  assert.ok(result.failed, `the mutant survived ${claimSearch} seeds`)
}

test('mutant: dropping FOR UPDATE from the claim breaks "each job claimed once"', async () => {
  await confirmPinned(cluster, claimWitness('drop-for-update'))

  if (sweeping)
    await caughtWithin('drop-for-update', 0xbad1, (run) => assert.deepEqual(run.overlaps, []))
})

test('mutant: dropping SKIP LOCKED breaks "a claim never waits", not "claimed once"', async () => {
  // Without SKIP LOCKED a claimer queues behind the row lock. When the holder commits, READ
  // COMMITTED rechecks the lease predicate on the new row version and moves on, so each job is
  // still claimed once: the lease predicate is what keeps claims exclusive, SKIP LOCKED is
  // what keeps claimers from waiting on each other.
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await holdsOnce(seed, 'drop-skip-locked')
      assert.deepEqual(run.overlaps, [])
    }),
    { seed: 0xbad2, numRuns: runs(3, 10) },
  )
  await confirmPinned(cluster, claimWitness('drop-skip-locked'))

  if (sweeping)
    await caughtWithin('drop-skip-locked', 0xbad3, (run) => assert.equal(run.claimWaits, 0))
})
