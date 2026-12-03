// Replay of an issuance seed (criterion C3), on real PostgreSQL: the real
// run of the pinned early-retry witness (sim/witness/issuance.ts), whose plan retires nothing
// or something depending on the code, gives the same log twice in this process and byte for
// byte in two fresh ones. Beside the mutant file, so the push check runs the two in parallel.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Cluster } from '../storage.ts'
import { issuanceRuns, witnessBoundMs, type SeedWitness } from '../witness/issuance.ts'
import { pinned } from '../witnesses.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

/** Runs the issuance scenario of `seed` in two fresh processes (sim/cli.ts --determinism). */
function fresh(seed: string) {
  const cli = fileURLToPath(new URL('../cli.ts', import.meta.url))
  const args = ['--scenario', 'issuance', '--bound-ms', String(witnessBoundMs)].concat(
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

test('an issuance seed replays to the same log', async () => {
  const { seed } = pinned<SeedWitness>('issuance/early-retry')
  const out = fresh(seed)
  // Awaited below; until then a failure must not count as unhandled.
  out.catch(() => {})
  const a = await issuanceRuns.real(cluster, BigInt(seed))
  const b = await cluster.churned(() => issuanceRuns.real(cluster, BigInt(seed)))
  assert.equal(a.hash, b.hash)
  assert.equal(a.events, b.events)
  assert.deepEqual(a.deposits, b.deposits)
  assert.deepEqual(a.violations, b.violations)

  // In two fresh processes, byte for byte the run of this process.
  const line = `seed=${seed} hash=${a.hash} events=${a.events} identical in two processes`
  const text = await out
  assert.ok(text.split('\n').includes(line), text)
})
