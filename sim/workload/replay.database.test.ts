// Replay of a failing S6 workload seed (criteria C3 and C6), on real
// PostgreSQL: the pinned duplicate-credit witness (sim/witness/workload.ts) fails the same way
// twice in this process and byte for byte in two fresh ones. Beside workload.database.test.ts in
// a file of its own, so the push check runs the two in parallel.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Cluster } from '../storage.ts'
import { duplicateCredit, small, workloadWitness, type SeedWitness } from '../witness/workload.ts'
import { confirmPinned, pinned } from '../witnesses.ts'
import type { WorkloadRun } from './world.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

/** Runs the duplicate-credit workload of `seed` in two fresh processes (sim/cli.ts). */
function fresh(seed: string) {
  const cli = fileURLToPath(new URL('../cli.ts', import.meta.url))
  const args = ['--scenario', 'workload', '--operations', String(small.operations)].concat(
    ['--bound-ms', String(small.boundMs), '--mutant', 'duplicate-credit'],
    ['--seed', seed, '--determinism'],
  )
  return new Promise<string>((resolve, reject) => {
    const proc = spawn(process.execPath, ['--import', 'tsx', cli, ...args], {
      env: { ...process.env, SIM_DATABASE_URL: url },
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    let text = ''
    proc.stdout.setEncoding('utf8').on('data', (chunk: string) => (text += chunk))
    proc.on('error', reject)
    proc.on('close', (code) => (code === 0 ? resolve(text) : reject(new Error(text))))
  })
}

test('a failing seed replays to the same failure', async () => {
  // The two fresh processes run beside the two runs here; the witness's own run is the first.
  let first: WorkloadRun | undefined
  const witness = workloadWitness(async (c, s) => (first = await duplicateCredit(c, s)))
  const { seed } = pinned<SeedWitness>(witness.id)
  const out = fresh(seed)
  // Awaited below; until then a failure must not count as unhandled.
  out.catch(() => {})
  await confirmPinned(cluster, witness)
  const a = first!
  const b = await cluster.churned(() => duplicateCredit(cluster, BigInt(seed)))
  assert.ok(a.violations.length > 0, `seed ${seed} must fail under the duplicate-credit mutant`)
  assert.equal(a.hash, b.hash)
  assert.equal(a.historyDigest, b.historyDigest)
  assert.deepEqual(a.violations, b.violations)

  // In two fresh processes, byte for byte the run of this process.
  const line = `seed=${seed} hash=${a.hash} events=${a.events} identical in two processes`
  const text = await out
  assert.ok(text.split('\n').includes(line), text)
})
