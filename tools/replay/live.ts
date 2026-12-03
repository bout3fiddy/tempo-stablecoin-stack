import assert from 'node:assert/strict'
import { opendirSync } from 'node:fs'
import { createJournal, type Journal } from '../local-journey/safety.ts'
import { hex, record, uuid } from '../../web/values.ts'
import { load, settings, type Config, type Kind, type Original } from './evidence.ts'
import type { Step } from './live-worker.ts'
import { supervise } from './supervisor.ts'

export function newRun(dir: string) {
  const entries = opendirSync(dir)

  try {
    assert.equal(entries.readSync(), null)
  } finally {
    entries.closeSync()
  }

  return createJournal(dir)
}

export async function runStages(
  config: Config,
  env: NodeJS.ProcessEnv,
  journal: Journal,
  drive?: (kind: Kind) => Promise<string>,
) {
  journal.append('start', {
    build: env.JOURNEY_BUILD,
    manifest: config.pins.digest,
    owner: config.owner,
    recipient: config.recipient,
    token: config.pins.token,
    chainId: 42431,
  })

  for (const kind of ['deposit', 'redemption', 'transfer'] as const) {
    const boundary = { deposit: 'mint', redemption: 'payout', transfer: null }[kind]
    const phases: Step['phase'][] =
      kind === 'deposit'
        ? ['submit', 'recover']
        : kind === 'redemption'
          ? ['submit', 'recover', 'recheck']
          : ['submit']
    let effect: string | null = null

    for (const phase of phases) {
      journal.append('start-worker', { kind, phase })
      const expected = phase === 'submit' ? boundary : null
      let ready = false
      const step: Step = { kind, phase, effect, browser: !!drive && phase === 'submit' }
      await supervise(
        new URL('./live-worker.ts', import.meta.url),
        step,
        env,
        expected,
        300_000,
        async (message) => {
          const m = record(message)

          if (m.ready === kind && phase === 'submit') {
            assert.deepEqual(Object.keys(m), ['ready'])
            assert.ok(!ready)
            ready = true

            if (drive) return { parked: uuid(await drive(kind)) }

            const target = kind === 'transfer' ? config.recipient : 'fake:checking'
            const amount = kind === 'deposit' ? '2' : '1'
            console.log(`Wallet at ${config.origin}: ${kind} ${amount} (${target}).`)
            return undefined
          }

          assert.ok(ready && expected && m.boundary === expected && !effect)
          const original = load<Original>(config.dir, kind + '-original')
          assert.equal(uuid(m.id), original.id)
          effect = expected === 'mint' ? hex(m.effect, 32) : uuid(m.effect)

          if (expected === 'mint') assert.equal(effect, original.hash)

          const cut = load<{ effect: string }>(config.dir, kind + '-cut')
          assert.equal(effect, cut.effect)
          journal.append('acknowledged', { boundary, kind, id: original.id, effect })
          return undefined
        },
        true,
      )
      assert.equal(ready, phase === 'submit')
      assert.ok(!expected || effect)
      journal.append('worker-exit', { kind, phase, signal: expected ? 'SIGKILL' : null })
    }
  }
}

async function run() {
  const config = settings(process.env)
  const journal = newRun(config.dir)

  try {
    await runStages(config, process.env, journal)
    journal.append('ready-for-host-review')
    console.log('Evidence saved. Restore the ordinary listener and inspect the three receipts.')
  } catch (error) {
    journal.append('stopped-reconcile-only')
    throw error
  } finally {
    journal.close()
  }
}

if (import.meta.main)
  await run().catch(() => {
    console.error(
      'Replay refused or interrupted. Retain journal, database and keys; reconcile only.',
    )
    process.exitCode = 1
  })
