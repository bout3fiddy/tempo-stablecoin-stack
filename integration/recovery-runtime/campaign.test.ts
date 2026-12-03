import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import fc from 'fast-check'
import { P256, PublicKey } from 'ox'
import { toHex, type Hex } from 'viem'
import { publicKeyToAddress } from 'viem/accounts'
import {
  drive,
  fetchLimit,
  laterMs,
  promptMs,
  stuckMs,
  wakeMarginMs,
  type Io,
} from '../../tools/hosted-journey/recovery/campaign.ts'
import { inputs, readOnly, stages, type Stage } from '../../tools/hosted-journey/recovery/stages.ts'

// --- The driver against a simulated runner, input command and clock -----------------------------

// What one runner invocation does to the checkpoint, as the driver can observe it. `advance`
// finishes the stage; `idle` finds it not actionable yet and writes nothing; `later` sets a later
// wake; `refuse` stops before a write; `interrupt` stops after a write, leaving the fence set.
const runOutcomes = ['advance', 'idle', 'later', 'refuse', 'interrupt'] as const
type RunOutcome = (typeof runOutcomes)[number]
const fetchOutcomes = ['deliver', 'late', 'refuse'] as const
type FetchOutcome = (typeof fetchOutcomes)[number]

interface Script {
  start: number
  busy: boolean
  wakeMs: number | null
  delivered: boolean
  runs: RunOutcome[]
  fetches: FetchOutcome[]
  exhausted: 'advance' | 'idle'
  never: boolean
  stopAfter: number | null
}

type Event =
  | { kind: 'run'; stage: Stage; t: number; outcome: RunOutcome; advanced: boolean }
  | { kind: 'fetch'; stage: Stage; t: number; outcome: FetchOutcome }
  | { kind: 'sleep'; t: number; ms: number; forWake: boolean }

const minute = 60_000
const runMs = 7_000
const fetchMs = 4_000
const lateMs = 120_000

// The wake each stage leaves for the next, as run.ts sets it: deny waits for the denied setup to
// expire, veto for the worker, notice for the veto window, limited for the grant expiry.
const wakes: Partial<Record<Stage, number>> = {
  deny: 16 * minute,
  veto: minute,
  notice: 90_000,
  limited: 3 * minute,
}

function world(script: Script) {
  let t = 1_800_000_000_000
  let index = script.start
  let busy = script.busy
  let wake: number | undefined = script.wakeMs === null ? undefined : t + script.wakeMs
  let halted = false
  let calls = 0
  const files = new Set<string>()
  const events: Event[] = []
  const runs = [...script.runs]
  const fetches = [...script.fetches]
  const stageAt = () => stages[index]!
  const needed = (stage: Stage) => inputs[stage] ?? []

  if (script.delivered) for (const name of needed(stageAt())) files.add(name)

  const stopRequested = () => script.stopAfter !== null && calls > script.stopAfter

  // Every call the driver makes is checked against the rules it must keep.
  function acting(kind: string) {
    assert.ok(!halted, `${kind} after a stop`)
    assert.ok(!stopRequested(), `${kind} after Ctrl-C`)
    assert.ok(!busy, `${kind} on a busy checkpoint`)
    assert.notEqual(stageAt(), 'done', `${kind} after done`)
    calls++
  }

  const io: Io = {
    now: () => t,
    async sleep(ms) {
      assert.ok(Number.isSafeInteger(ms) && ms > 0, 'a positive sleep')
      events.push({ kind: 'sleep', t, ms, forWake: wake !== undefined && t < wake })
      t += ms
    },
    checkpoint: () =>
      wake === undefined ? { stage: stageAt(), busy } : { stage: stageAt(), busy, wake },
    missing: (stage) => needed(stage).some((name) => !files.has(name)),
    async run() {
      acting('run')
      const stage = stageAt()
      assert.ok(wake === undefined || t >= wake, 'run before the wake time')
      assert.ok(!io.missing(stage), 'run without the inputs')
      const outcome = runs.shift() ?? (script.exhausted === 'idle' ? 'idle' : 'advance')
      const start = t
      t += runMs

      if (outcome === 'advance') {
        files.delete(`${stage}.mail`)
        index++
        const next = wakes[stage]
        wake = next === undefined ? undefined : t + next
      } else if (outcome === 'later') wake = t + 2 * minute
      else if (outcome === 'refuse') halted = true
      else if (outcome === 'interrupt') {
        halted = true

        // A read-only stage never fences: its failure is a plain refusal.
        busy = !readOnly.includes(stage)
      }

      events.push({ kind: 'run', stage, t: start, outcome, advanced: outcome === 'advance' })

      if (halted) return 1

      return stageAt() === 'done' ? 0 : 75
    },
    async fetch() {
      acting('fetch')
      const stage = stageAt()
      assert.ok(io.missing(stage), 'fetch without a missing input')
      const outcome = fetches.shift() ?? (script.never ? 'late' : 'deliver')
      events.push({ kind: 'fetch', stage, t, outcome })
      t += fetchMs

      if (outcome === 'deliver') for (const name of needed(stage)) files.add(name)

      if (outcome === 'late') t += lateMs

      // Ctrl-C during a read ends it with SIGTERM, so its exit then means a stop, not a refusal.
      // A read writes no checkpoint, so stopping there leaves nothing to replay.
      if (outcome === 'refuse' && !stopRequested()) halted = true

      return { deliver: 0, late: 75, refuse: 1 }[outcome]
    },
    stopping: () => stopRequested(),
    log: () => {},
  }

  const state = () => ({ stage: stageAt(), busy, halted, stopped: stopRequested() })
  return { io, events, state, started: 1_800_000_000_000 }
}

// The rules a finished drive must show in its event history.
function verify(script: Script, code: number, w: ReturnType<typeof world>) {
  const { events } = w
  const end = w.state()
  const acts = events.filter((e) => e.kind !== 'sleep')

  if (script.busy) {
    assert.equal(code, 1, 'a busy checkpoint stops the driver')
    assert.equal(acts.length, 0, 'nothing runs on a busy checkpoint')
    return
  }

  assert.equal(code === 0, end.stage === 'done' && !end.busy, 'exit 0 exactly when done')
  assert.equal(code === 1, end.halted, 'exit 1 exactly when a stage or input refused')

  for (let i = 0; i < events.length; i++) {
    const e = events[i]!
    const next = events[i + 1]

    if (e.kind !== 'run' || next === undefined) continue

    const after = e.t + runMs

    // A stage that advanced is followed at once: no pause unless the runner scheduled a wake.
    if (e.advanced) {
      const wake = wakes[e.stage]

      if (wake === undefined) assert.notEqual(next.kind, 'sleep', `no pause after ${e.stage}`)
      else {
        assert.ok(next.kind === 'sleep' && next.t === after, `wake after ${e.stage}`)
        assert.equal(next.ms, wake + wakeMarginMs)
      }

      if (e.stage === 'settle') {
        assert.ok(next.kind === 'run' && next.stage === 'limited' && next.t === after, 'limited')
      }
    }

    // A stage that wrote nothing reruns after a short pause, shorter for a read-only stage.
    if (e.outcome === 'idle') {
      const ms = readOnly.includes(e.stage) ? promptMs : laterMs
      assert.deepEqual(next, { kind: 'sleep', t: after, ms, forWake: false }, `rerun ${e.stage}`)
    }
  }

  if (code !== 75 || end.stopped) return

  // Otherwise exit 75 is a bound: the input read limit, or 30 minutes without progress, counted
  // from the stage's start or its last scheduled wake.
  const last = acts.at(-1)

  if (last?.kind === 'fetch') {
    const reads = acts.filter((e) => e.kind === 'fetch' && e.stage === end.stage)
    assert.equal(reads.length, fetchLimit, 'input read limit')
    return
  }

  assert.ok(last?.kind === 'run' && last.outcome === 'idle', 'a stall ends on a stage that waits')
  const marks = events.flatMap((e) => {
    if (e.kind === 'run' && e.advanced) return [e.t + runMs]

    return e.kind === 'sleep' && e.forWake ? [e.t + e.ms] : []
  })
  const since = Math.max(w.started, ...marks)
  assert.ok(last.t + runMs - since >= stuckMs, 'stall bound reached too early')
}

const script = fc.record({
  start: fc.integer({ min: 0, max: stages.length - 2 }),
  busy: fc.integer({ min: 0, max: 9 }).map((n) => n === 0),
  wakeMs: fc.option(fc.integer({ min: -minute, max: 20 * minute }), { nil: null }),
  delivered: fc.boolean(),
  runs: fc.array(fc.constantFrom(...runOutcomes), { maxLength: 30 }),
  fetches: fc.array(fc.constantFrom(...fetchOutcomes), { maxLength: 6 }),
  exhausted: fc.constantFrom('advance' as const, 'idle' as const),
  never: fc.boolean(),
  stopAfter: fc.option(fc.integer({ min: 0, max: 40 }), { nil: null }),
})

// Every stage and outcome at least once, then random schedules: settle chained into limited, a
// refused input before the veto, an interrupted payment, a stall and a stop during a stage.
const examples: [Script][] = [
  [{ ...plain(0), runs: [] }],
  [{ ...plain(stages.indexOf('settle')), runs: ['idle', 'idle', 'advance'] }],
  [{ ...plain(stages.indexOf('veto')), fetches: ['late', 'refuse'] }],
  [{ ...plain(stages.indexOf('deposit')), runs: ['idle', 'interrupt'] }],
  [{ ...plain(stages.indexOf('promote')), exhausted: 'idle' }],
  [{ ...plain(stages.indexOf('notice')), never: true }],
  [{ ...plain(stages.indexOf('deny')), stopAfter: 1, wakeMs: 5 * minute }],
  [{ ...plain(stages.indexOf('limited')), busy: true }],
  [{ ...plain(stages.indexOf('confirm-promotion')), runs: ['later', 'idle', 'interrupt'] }],
]

function plain(start: number): Script {
  return {
    start,
    busy: false,
    wakeMs: null,
    delivered: false,
    runs: [],
    fetches: [],
    exhausted: 'advance',
    never: false,
    stopAfter: null,
  }
}

// --- The real driver and runner, on paths that stop before any network or AWS call -------------

const root = realpathSync(fileURLToPath(new URL('../../', import.meta.url)))
const driver = 'tools/hosted-journey/recovery/campaign.ts'
const scratch = realpathSync(tmpdir())
const build = 'b'.repeat(40)
const optIn = 'disposable-recovery-deposit10-send1-promote'

const point = (n: number) =>
  PublicKey.toHex(P256.getPublicKey({ privateKey: toHex(n, { size: 32 }) }))
const address = (n: number) => publicKeyToAddress(point(n) as Hex)

// A published Moderato manifest shape with five distinct roles. Nothing here is contacted.
const manifestBody = JSON.stringify({
  ready: true,
  schemaVersion: 1,
  chainId: 42431,
  decimals: 6,
  explorerBase: 'https://explore.testnet.tempo.xyz',
  token: address(11),
  controller: address(12),
  sponsor: address(13),
  state: { issuer: address(14) },
  feeRoute: { validatorToken: address(15) },
  blockNumber: '8',
  blockHash: '0x' + '8'.repeat(64),
})
const manifestDigest = createHash('sha256').update(manifestBody).digest('hex')
const requestId = '00000000-0000-4000-8000-000000000001'

function campaign(stage: string, busy: boolean, made: string[]) {
  const dir = mkdtempSync(join(scratch, 'campaign-'))
  made.push(dir)
  const manifest = join(dir, 'manifest')
  writeFileSync(manifest, manifestBody, { mode: 0o600 })
  const run = join(dir, 'run')
  mkdirSync(run)
  chmodSync(run, 0o700)
  const state = JSON.stringify({
    version: 4,
    origin: 'https://demousd.example',
    build,
    manifest: manifestDigest,
    stage,
    busy,
    spent: [],
    payments: {},
    recipientPoint: point(8),
    wallet: { sender: address(7), recipient: address(8) },
    codes: { operation: '0x' + '1'.repeat(64), locator: '0x' + '2'.repeat(64) },
  })
  writeFileSync(join(run, 'state.json'), state, { mode: 0o600, flag: 'wx' })
  return { run, manifest, state }
}

type Campaign = ReturnType<typeof campaign>

function entry(c: Campaign, args: string[] = [], extra: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', driver, ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      PATH: process.env.PATH ?? '',
      TMPDIR: scratch,
      JOURNEY_LIVE: optIn,
      JOURNEY_RUN_DIR: c.run,
      JOURNEY_BUILD: build,
      MANIFEST_PATH: c.manifest,
      ...extra,
    },
  })
  return { status: result.status, out: result.stdout, err: result.stderr.trim() }
}

function entrypoint(made: string[]) {
  // A busy fence stops the driver before it starts the runner, which would print its spend line.
  const busy = campaign('deposit', true, made)
  const stopped = entry(busy)
  assert.equal(stopped.status, 1, stopped.err)
  assert.match(stopped.out, /campaign: Interrupted write in deposit\. Never replayed/)
  assert.doesNotMatch(stopped.out, /reserved spend|Running/)
  assert.equal(readFileSync(join(busy.run, 'state.json'), 'utf8'), busy.state)

  const done = campaign('done', false, made)
  const finished = entry(done)
  assert.equal(finished.status, 0, finished.err)
  assert.match(finished.out, /campaign: Campaign done/)

  // The driver takes no flag at all: a stranded email continues only by hand.
  for (const args of [['--continue-stranded-email'], ['--continue']]) {
    const refused = entry(busy, args)
    assert.equal(refused.status, 1)
    assert.match(refused.err, /^Refused: No arguments: the driver never continues a stranded email/)
  }

  const local = entry(busy, [], { JOURNEY_ORIGIN: 'http://localhost:3000' })
  assert.equal(local.err, 'Refused: The driver runs the hosted journey only')
  const optOut = entry(busy, [], { JOURNEY_LIVE: 'yes' })
  assert.match(optOut.err, /^Refused: Live opt-in required/)
  assert.equal(readFileSync(join(busy.run, 'state.json'), 'utf8'), busy.state)

  // With its inputs present the driver runs the real runner once, in its clean environment. The
  // runner gets past every release and checkpoint check to the mail, which names another request:
  // it refuses offline and the driver stops without a rerun.
  const verify = campaign('verify', false, made)
  writeFileSync(join(verify.run, 'verify.reference'), `${address(7)}\n${requestId}`, {
    mode: 0o600,
  })
  const wrong = '00000000-0000-4000-8000-000000000002'
  const link = `https://demousd.example/recovery/mail#verify-inbox:${wrong}:0x${'3'.repeat(64)}`
  writeFileSync(join(verify.run, 'verify.mail'), `${wrong}\n${link}`, { mode: 0o600 })
  const refused = entry(verify)
  assert.equal(refused.status, 1, refused.err)
  assert.equal(refused.err, 'Refused: Wrong mail')
  assert.equal(refused.out.match(/campaign: Running verify\./g)?.length, 1)
  assert.match(refused.out, /campaign: verify stopped \(exit 1\)\. Not rerun\./)
  assert.doesNotMatch(refused.out + refused.err, /0x3{64}/)
  assert.equal(readFileSync(join(verify.run, 'state.json'), 'utf8'), verify.state)
}

test('the campaign driver chains stages, waits for inputs and never replays a write', async () => {
  const made: string[] = []

  try {
    await fc.assert(
      fc.asyncProperty(script, async (s) => {
        const w = world(s)
        const code = await drive(w.io)
        verify(s, code, w)
      }),
      { seed: Number(process.env.REPLAY_SEED ?? 7713), numRuns: examples.length + 200, examples },
    )
    entrypoint(made)
  } finally {
    for (const dir of made) rmSync(dir, { recursive: true, force: true })
  }
})
