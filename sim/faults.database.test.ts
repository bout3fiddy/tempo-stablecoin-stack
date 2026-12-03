// Properties of the whole service under seeded faults (S5; criterion C5), on
// real PostgreSQL. Each run boots the production composition as simulated processes that the
// fault plan kills and restarts while PostgreSQL, the chain, the host clock and the network
// misbehave, then heals and runs to quiescence (sim/faulted.ts). Each class's mutants and fault
// points are checked in its own file under sim/faults/, against its pinned witness.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import fc from 'fast-check'
import { runs } from './budget.ts'
import { faultHolds, runFaulted, type FaultRun } from './faulted.ts'
import { Cluster } from './storage.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

const report = (run: FaultRun) =>
  `seed ${run.seed}: ${JSON.stringify(run.violations)} fired ${JSON.stringify(run.fired)}`

test('under every fault class the service stays safe', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const run = await runFaulted(cluster, seed)
      assert.deepEqual(run.violations, [], report(run))
    }),
    { seed: 0x5e51, numRuns: runs(1, 4) },
  )
})

test('after the faults heal every operation is terminal within the bound', async () => {
  const boundMs = 300_000
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      // Every point may fire, host clock jumps included: an issuer mint they stall is retired
      // once proven absent and issued again (F1).
      const run = await runFaulted(cluster, seed, { boundMs })
      assert.ok(faultHolds(run), report(run))
      assert.ok((run.worstAfterHealMs ?? 0) <= boundMs, report(run))
    }),
    { seed: 0x5e52, numRuns: runs(1, 4) },
  )
})

test('a faulted seed replays byte for byte in two fresh processes', async () => {
  const cli = fileURLToPath(new URL('./cli.ts', import.meta.url))
  const out = await new Promise<string>((resolve, reject) => {
    const proc = spawn(
      process.execPath,
      ['--import', 'tsx', cli, '--scenario', 'faults', '--seed', '3', '--determinism'],
      { env: { ...process.env, SIM_DATABASE_URL: url }, stdio: ['ignore', 'pipe', 'ignore'] },
    )
    let text = ''
    proc.stdout.setEncoding('utf8').on('data', (chunk: string) => (text += chunk))
    proc.on('error', reject)
    proc.on('close', (code) => (code === 0 ? resolve(text) : reject(new Error(text))))
  })
  assert.match(out, /^seed=3 hash=[0-9a-f]{64} events=\d+ identical in two processes$/m)
})
