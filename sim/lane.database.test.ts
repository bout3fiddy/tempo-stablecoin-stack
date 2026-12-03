// Properties of the push check's simulation lane (sim/lane.ts; S7 and S8) on
// real PostgreSQL: it replays recorded failures, mutants stay caught and fixed failures stay
// fixed, and every failure prints the command that reproduces it.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Regression } from './regressions.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL

/** Runs a sim entry point (cli.ts or lane.ts) in a fresh process. */
function sim(script: 'cli.ts' | 'lane.ts', args: string[]) {
  const file = fileURLToPath(new URL(`./${script}`, import.meta.url))
  return new Promise<{ code: number; out: string }>((resolve, reject) => {
    const proc = spawn(process.execPath, ['--import', 'tsx', file, ...args], {
      env: { ...process.env, SIM_DATABASE_URL: url, DATABASE_URL: url },
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    let out = ''
    proc.stdout.setEncoding('utf8').on('data', (chunk: string) => (out += chunk))
    proc.on('error', reject)
    proc.on('close', (code) => resolve({ code: code ?? -1, out }))
  })
}

test('the push lane replays a recorded failure and prints how to reproduce it', async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  const dir = mkdtempSync(join(tmpdir(), 'sim-lane-'))
  const corpus = join(dir, 'regressions.json')

  try {
    // Exhaustive mode records the first failing interleaving it finds.
    const found = await sim('cli.ts', [
      '--exhaustive',
      '--mutant',
      'drop-for-update',
      '--record',
      '--corpus',
      corpus,
    ])
    assert.equal(found.code, 1, found.out)
    const [entry] = JSON.parse(readFileSync(corpus, 'utf8')) as Regression[]
    assert.equal(entry?.expect, 'caught')
    assert.equal(entry?.found, 'exhaustive')
    assert.deepEqual(entry?.broke, ['each job claimed once'])

    // Recorded from the real code, the same failure must stay fixed (`fixed`, beside it).
    const fixed = join(dir, 'fixed.json')
    writeFileSync(fixed, JSON.stringify([{ ...entry, expect: 'pass' }]))
    const [caught, open] = await Promise.all([
      sim('lane.ts', ['--corpus', corpus, '--budget', '1', '--key', 'c0ffee']),
      sim('lane.ts', ['--corpus', fixed, '--budget', '0']),
    ])

    // The lane replays it: the mutant is still caught, and new seeds of both scenarios run.
    assert.equal(caught.code, 0, caught.out)
    assert.match(caught.out, /^regressions: 1 replayed; 1 mutants still caught/m)
    assert.match(caught.out, /^new seeds: [1-9]\d* claim and [1-9]\d* service from key 0xc0ffee/m)

    // Expected to pass, it fails the lane, which prints the exact replay command; that
    // reproduces it.
    assert.equal(open.code, 1, open.out)
    const command = /replay: npm run sim -- (.+)$/m.exec(open.out)?.[1]
    assert.ok(command, open.out)
    const replay = await sim('cli.ts', command.split(' '))
    assert.equal(replay.code, 1, replay.out)
    assert.match(replay.out, /failures="each job claimed once"/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
