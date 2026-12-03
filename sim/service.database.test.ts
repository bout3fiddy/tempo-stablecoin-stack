// Properties of the whole service under the simulator (S2; criterion C2), on
// real PostgreSQL. Each run boots the production composition in a fresh database, drives the
// journey through HTTP and worker steps only, and checks it against the chain and the ledger.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import fc from 'fast-check'
import { runs } from './budget.ts'
import {
  conserved,
  holds,
  journeySteps,
  leaks,
  lifecycleStages,
  runService,
  type Leak,
} from './service.ts'
import { Cluster } from './storage.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

test('every seed completes the journey, conserves money and never trips the C2 guard', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await runService(cluster, seed)
      const at = `seed ${seed}`
      assert.deepEqual(
        run.trips.map((t) => t.what),
        [],
        `${at}: real time or I/O reached the service`,
      )
      assert.deepEqual(run.errors, [], at)

      for (const step of journeySteps) assert.ok(step in run.milestones, `${at}: no ${step}`)

      for (const stage of lifecycleStages)
        assert.ok(run.lifecycle.includes(stage), `${at}: no ${stage}`)

      // Supply is backed by the bank's cash, the reconciliation is exact, every unit is held by
      // someone, and the wallet's chain balance, its ledger balance and the journey agree.
      assert.ok(conserved(run.conservation), `${at}: ${JSON.stringify(run.conservation)}`)
      assert.ok(holds(run), at)
    }),
    { seed: 0x5e21, numRuns: runs(2, 12) },
  )
})

test('the same seed gives the same service log', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const a = await runService(cluster, seed)
      const b = await cluster.churned(() => runService(cluster, seed))
      assert.equal(a.hash, b.hash)
      assert.equal(a.events, b.events)
      assert.deepEqual(a.milestones, b.milestones)
    }),
    { seed: 0x5e22, numRuns: runs(1, 4) },
  )
})

test('a service seed replays byte for byte in two fresh processes', async () => {
  const cli = fileURLToPath(new URL('./cli.ts', import.meta.url))
  const out = await new Promise<string>((resolve, reject) => {
    const proc = spawn(
      process.execPath,
      ['--import', 'tsx', cli, '--scenario', 'service', '--seed', '11', '--determinism'],
      { env: { ...process.env, SIM_DATABASE_URL: url }, stdio: ['ignore', 'pipe', 'ignore'] },
    )
    let text = ''
    proc.stdout.setEncoding('utf8').on('data', (chunk: string) => (text += chunk))
    proc.on('error', reject)
    proc.on('close', (code) => (code === 0 ? resolve(text) : reject(new Error(text))))
  })
  assert.match(out, /^seed=11 hash=[0-9a-f]{64} events=\d+ identical in two processes$/m)
})

// Each leak hands the service one production port; the guard must record it, whatever the
// service then does with the error.
const caught: Record<Leak, RegExp> = {
  'real-clock': /^(?:Date\.now|performance\.now)$/,
  'real-timer': /setTimeout|setInterval|setImmediate|scheduler\.wait|AbortSignal\.timeout/,
  'real-listener': /^net\.Server listen$/,
  'real-rpc': /^(?:fetch|net\.Socket connect|global setTimeout|AbortSignal\.timeout)$/,
}

test('the C2 guard catches every leak of real time or I/O into the service', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, fc.constantFrom(...leaks), async (seed, leak) => {
      const run = await runService(cluster, seed, { leak })
      assert.ok(run.trips.length > 0, `seed ${seed}: ${leak} was not caught`)
      assert.match(run.trips[0]!.what, caught[leak])
      assert.ok(!holds(run))
    }),
    { seed: 0x5e23, numRuns: runs(8, 32) },
  )
})
