// Properties of the pinned witnesses (sim/witnesses.ts; Decision 4) on real
// PostgreSQL: a witness that no longer witnesses fails loudly with the exact command that
// refreshes it, and that command pins one that witnesses again. The claim mutants' witnesses
// stand in for every suite's: they share the protocol and cost a fraction of a second per run.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import fc from 'fast-check'
import { runs } from './budget.ts'
import { Cluster } from './storage.ts'
import { claimMutants, claimWitness, type ClaimMutant } from './witness/claim.ts'
import { confirmPinned, Drift, pin } from './witnesses.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

/** Runs sim/cli.ts in a fresh process. */
function cli(args: string[]) {
  const file = fileURLToPath(new URL('./cli.ts', import.meta.url))
  return new Promise<{ code: number; out: string }>((resolve, reject) => {
    const proc = spawn(process.execPath, ['--import', 'tsx', file, ...args], {
      env: { ...process.env, SIM_DATABASE_URL: url },
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    let out = ''
    proc.stdout.setEncoding('utf8').on('data', (chunk: string) => (out += chunk))
    proc.on('error', reject)
    proc.on('close', (code) => resolve({ code: code ?? -1, out }))
  })
}

test('a drifted witness fails with the command that refreshes it, which does', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom(...(Object.keys(claimMutants) as ClaimMutant[])),
      fc.bigInt({ min: 1n, max: 1n << 32n }),
      async (mutant, from) => {
        const dir = mkdtempSync(join(tmpdir(), 'sim-witness-'))
        const file = join(dir, 'witnesses.json')
        const witness = claimWitness(mutant)

        try {
          // Pinned to the first seed from `from` that does not catch the mutant: drifted.
          let seed = from

          while ((await witness.confirm(cluster, { seed: String(seed) })).length === 0) seed++

          pin(witness.id, { seed: String(seed) }, file)
          const drift = await confirmPinned(cluster, witness, file).then(
            () => assert.fail(`seed ${seed} still witnesses ${mutant}`),
            (error: unknown) => error,
          )
          assert.ok(drift instanceof Drift, String(drift))
          const command = /npm run sim -- (--witnesses .+)$/.exec(drift.message)?.[1]
          assert.ok(command?.includes(`${witness.id} --refresh`), drift.message)

          // The command searches afresh and pins a seed that witnesses again.
          const refreshed = await cli(command!.split(' '))
          assert.equal(refreshed.code, 0, refreshed.out)
          const now = await confirmPinned(cluster, witness, file)
          assert.notEqual(now.seed, String(seed))
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      },
    ),
    { seed: 0x91e5, numRuns: runs(1, 4) },
  )
})
