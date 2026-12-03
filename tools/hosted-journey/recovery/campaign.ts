// Runs the hosted recovery acceptance campaign (run.ts beside this file) stage after stage, in the
// runner's own environment, from wherever its checkpoint stands:
//   JOURNEY_LIVE=disposable-recovery-deposit10-send1-promote MANIFEST_PATH=... JOURNEY_BUILD=... \
//     JOURNEY_RUN_DIR=... node --import tsx tools/hosted-journey/recovery/campaign.ts
// Put the dedicated mailbox in JOURNEY_RUN_DIR/mailbox first, as for run.ts. Each runner gets a
// clean environment: those four values, PATH, HOME and PLAYWRIGHT_BROWSERS_PATH (default 0). The
// rest of this process's environment (AWS_PROFILE, RUN_DIR) reaches only ./deploy.sh. Run no other
// ./deploy.sh command meanwhile: they share one lock, and a refused input read stops the driver.
//
// Each round reads the checkpoint's stage, busy fence and wake time, and nothing else from it:
// - A busy fence stops the driver (exit 1). It never clears one: reconcile by hand (run.ts header).
// - It waits for the wake time, then runs the stage once.
// - verify, veto and notice need private inputs. While one is missing it runs
//   `./deploy.sh recovery-input JOURNEY_RUN_DIR`, which reads the demo inbox and the wallet ledger
//   and waits a bounded time for the message. The veto window opens at delivery, so veto.mail is
//   read straight after request-veto and the veto runs as soon as it is written.
// - A stage that advanced is followed at once by the next, so limited runs right after settle.
// - A stage that did not advance wrote nothing (the runner fences only right before a write). A
//   read-only stage reruns after 5 s, any other after 15 s, for at most 30 minutes.
// - Any other runner or input exit stops the driver (exit 1). It never reruns a stage that
//   refused, never replays a write and never passes --continue-stranded-email: that continuation
//   is an owner's decision, run by hand with run.ts.
// Exit 0: done, with receipt.json in the private directory. 1: stopped as above. 75: incomplete
// (no progress for 30 minutes, the message never arrived, or Ctrl-C); rerun to resume.
// Ctrl-C stops after the running stage finishes: the runner runs in its own process group, so an
// interrupt never cuts a write short. An input read in progress gets SIGTERM; its shell lets the
// command it is running finish. The driver prints only stage names, exit codes and times.
import { spawn, type ChildProcess } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { check, checkBrowserEnvironment, Refusal } from '../../local-journey/safety.ts'
import { privateDirectory, privateInput } from './private.ts'
import { inputs, readOnly, stage, type Stage } from './stages.ts'

export interface Checkpoint {
  stage: Stage
  busy: boolean
  wake?: number
}

// Everything the driver does to the world. main() spawns processes; a simulation can stand in.
export interface Io {
  now(): number
  sleep(ms: number): Promise<void>
  checkpoint(): Checkpoint
  missing(stage: Stage): boolean
  run(): Promise<number>
  fetch(): Promise<number>
  stopping(): boolean
  log(line: string): void
}

export const promptMs = 5_000
export const laterMs = 15_000
export const stuckMs = 30 * 60_000
export const wakeMarginMs = 1_000

// Each fetch waits up to its own bound (deploy/recovery/operator), so this is about 20 minutes.
export const fetchLimit = 10
const roundLimit = 10_000

const at = (ms: number) => new Date(ms).toISOString()

async function fetchMissingInput(
  io: Io,
  stage: Stage,
  current: { stage: Stage; since: number; fetches: number },
): Promise<number | null> {
  if (current.fetches === fetchLimit) {
    io.log(`No input for ${stage} after ${fetchLimit} reads. Rerun to resume.`)
    return 75
  }

  current.fetches++
  io.log(`Reading the ${stage} input.`)
  const fetched = await io.fetch()

  // On Ctrl-C the read ends with SIGTERM: a stop, not a refusal. A read wrote no checkpoint.
  if (fetched === 0 || fetched === 75 || io.stopping()) return null

  io.log(`Input for ${stage} refused (exit ${fetched}). ${stage} not run.`)
  return 1
}

function interpretOutcome(
  io: Io,
  before: Checkpoint,
  after: Checkpoint,
  code: number,
  since: number,
): number | 'continue' | 'wait' {
  if (after.busy) {
    io.log(`Interrupted write in ${after.stage} (exit ${code}). Never replayed: reconcile it.`)
    return 1
  }

  if (code === 0 && after.stage === 'done') {
    io.log('Campaign done: receipt.json is in the private directory.')
    return 0
  }

  if (code !== 75) {
    io.log(`${before.stage} stopped (exit ${code}). Not rerun.`)
    return 1
  }

  if (after.stage !== before.stage || (after.wake !== undefined && io.now() < after.wake))
    return 'continue'

  if (io.now() - since >= stuckMs) {
    io.log(`No progress in ${before.stage} for 30 minutes. Rerun to resume.`)
    return 75
  }

  return 'wait'
}

// One stage per runner invocation, until done, a stop or a bound. Returns the exit code.
export async function drive(io: Io): Promise<number> {
  let current: { stage: Stage; since: number; fetches: number } | undefined

  for (let round = 0; round < roundLimit; round++) {
    if (io.stopping()) {
      io.log('Stopped between stages. Rerun to resume.')
      return 75
    }

    const before = io.checkpoint()

    if (before.busy) {
      io.log(`Interrupted write in ${before.stage}. Never replayed: reconcile it by hand.`)
      return 1
    }

    if (before.stage === 'done') {
      io.log('Campaign done: receipt.json is in the private directory.')
      return 0
    }

    if (current?.stage !== before.stage)
      current = { stage: before.stage, since: io.now(), fetches: 0 }

    if (before.wake !== undefined && io.now() < before.wake) {
      io.log(`Waiting until ${at(before.wake)} for ${before.stage}.`)
      await io.sleep(before.wake - io.now() + wakeMarginMs)
      current.since = io.now()
      continue
    }

    if (io.missing(before.stage)) {
      const stop = await fetchMissingInput(io, before.stage, current)

      if (stop !== null) return stop

      continue
    }

    io.log(`Running ${before.stage}.`)
    const code = await io.run()
    const next = interpretOutcome(io, before, io.checkpoint(), code, current.since)

    if (typeof next === 'number') return next

    if (next === 'wait') await io.sleep(readOnly.includes(before.stage) ? promptMs : laterMs)
  }

  io.log('Round limit reached. Rerun to resume.')
  return 75
}

const root = fileURLToPath(new URL('../../../', import.meta.url))
const runner = 'tools/hosted-journey/recovery/run.ts'

function read(dir: string): Checkpoint {
  const raw = privateInput(dir, 'state.json')

  if (raw === undefined) return { stage: 'fresh', busy: false }

  const s = JSON.parse(raw) as { stage?: unknown; busy?: unknown; wake?: unknown }
  check(typeof s.busy === 'boolean', 'Invalid checkpoint')
  check(
    s.wake === undefined || (typeof s.wake === 'number' && Number.isSafeInteger(s.wake)),
    'Invalid checkpoint',
  )
  const found = { stage: stage(s.stage), busy: s.busy }
  return s.wake === undefined ? found : { ...found, wake: s.wake }
}

function present(dir: string, name: string) {
  try {
    lstatSync(join(dir, name))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false

    throw error
  }

  return true
}

// Its own process group: a terminal interrupt reaches the driver, never a stage mid-write.
function child(command: string, args: string[], env: NodeJS.ProcessEnv, track?: Tracked) {
  return new Promise<number>((resolve, reject) => {
    const started = spawn(command, args, {
      cwd: root,
      env,
      stdio: ['ignore', 'inherit', 'inherit'],
      detached: true,
    })

    if (track) track.current = started

    started.on('error', reject)
    started.on('exit', (code, signal) => {
      if (track) track.current = undefined

      resolve(code ?? (signal === 'SIGTERM' ? 143 : 1))
    })
  })
}

interface Tracked {
  current?: ChildProcess | undefined
}

async function main() {
  check(
    process.argv.length === 2,
    'No arguments: the driver never continues a stranded email; run run.ts for that',
  )
  check(
    process.env.JOURNEY_LIVE === 'disposable-recovery-deposit10-send1-promote',
    'Live opt-in required: JOURNEY_LIVE=disposable-recovery-deposit10-send1-promote',
  )
  const env = process.env
  check(!env.JOURNEY_ORIGIN, 'The driver runs the hosted journey only')

  // The same checks as the runner's options (../config.ts); the runner repeats them.
  checkBrowserEnvironment(env)
  check(
    env.JOURNEY_RUN_DIR &&
      isAbsolute(env.JOURNEY_RUN_DIR) &&
      env.MANIFEST_PATH &&
      isAbsolute(env.MANIFEST_PATH),
    'Absolute paths required',
  )
  check(env.JOURNEY_BUILD && /^[a-f0-9]{40}$/.test(env.JOURNEY_BUILD), 'Service revision required')
  const dir = privateDirectory(env.JOURNEY_RUN_DIR)
  const clean = {
    PATH: env.PATH ?? '',
    HOME: env.HOME ?? '',
    PLAYWRIGHT_BROWSERS_PATH: env.PLAYWRIGHT_BROWSERS_PATH ?? '0',
    JOURNEY_LIVE: env.JOURNEY_LIVE,
    MANIFEST_PATH: env.MANIFEST_PATH,
    JOURNEY_BUILD: env.JOURNEY_BUILD,
    JOURNEY_RUN_DIR: dir,
  }
  let stop = false
  let wake: (() => void) | undefined
  const fetching: Tracked = {}
  const interrupt = () => {
    if (!stop) console.log('Stopping after the running step finishes.')

    stop = true
    wake?.()
    fetching.current?.kill('SIGTERM')
  }
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)

  process.exitCode = await drive({
    now: () => Date.now(),
    sleep: (ms) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms)
        wake = () => {
          clearTimeout(timer)
          resolve()
        }
      }),
    checkpoint: () => read(dir),
    missing: (name) => (inputs[name] ?? []).some((input) => !present(dir, input)),
    run: () => child(process.execPath, ['--import', 'tsx', runner], clean),
    fetch: () => child(join(root, 'deploy.sh'), ['recovery-input', dir], env, fetching),
    stopping: () => stop,
    log: (line) => console.log(`[${new Date().toISOString().slice(11, 19)}Z] campaign: ${line}`),
  })
}

if (import.meta.main) {
  await main().catch((error: unknown) => {

    // Refusals carry fixed text written here; anything else may hold private values.
    if (error instanceof Refusal) console.error(`Refused: ${error.message}`)
    else console.error('Campaign driver failed. Inspect the checkpoint; never replay a write.')

    process.exitCode = 1
  })
}
