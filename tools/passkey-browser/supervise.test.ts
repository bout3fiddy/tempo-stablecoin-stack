// The passkey browser supervisor (supervise.mjs) under generated worker behaviour in virtual
// time: the stage messages it sends, when and how it exits, when the deadline, a signal or a
// spawn error interrupts it, and how it answers the cooperative stop, SIGTERM and SIGKILL. The
// worker is a scripted ChildProcess; the scratch directory is real. A real spawned worker over a
// real IPC channel runs in the passkey browser lane (`node tools/passkey-browser/run.mjs`).
import assert from 'node:assert/strict'
import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import { runs } from '../../sim/budget.ts'
import { eventually, virtualTimers, type Clock } from '../virtual-time.test-support.ts'
import { supervise } from './supervise.mjs'

// The fixed stage vocabulary a worker may report; anything else is untrusted and ignored.
const stageNames = [
  'bundle',
  'database',
  'loopback',
  'chromium',
  'missing pinned Chromium',
  'initial state',
  'registration',
  'revocation',
  'reject-challenge',
  'reject-route',
  'reject-await-post',
  'reject-post-shape',
  'reject-await-response',
  'reject-status-2xx',
  'reject-status-400',
  'reject-status-403',
  'reject-status-429',
  'reject-status-5xx',
  'reject-status-other',
  'reject-401-body',
  'reject-401-invalid-proof',
  'reject-no-cookie',
  'reject-unroute',
  'reject-ui-notice',
  'reject-unauthorized',
  'return',
  'complete',
]
const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
type Signal = (typeof signals)[number]
const interrupted = 'interrupted or timed out'
const unconfirmed = 'worker exit unconfirmed; scratch retained'

// Lattices keep independent sources from tying: the deadline and grace steps fall on whole
// milliseconds (or .25 after an interruption), interruptions on .25, the worker's own messages
// and exit on .5, and its answers to stop, SIGTERM and SIGKILL half a millisecond after a step.
type Answer = { mode: 'delivered' | 'false' | 'throw' | 'error'; exitAfter: number | undefined }
type Scenario = {
  deadlineMs: number
  graceMs: number | undefined
  setup: Signal | undefined // a signal before the scratch directory exists
  pid: boolean
  connected: boolean
  messages: { at: number; value: unknown }[]
  exit: { at: number; code: number | null } | undefined
  interrupt: { at: number; kind: Signal | 'error' } | undefined
  stop: { throws: boolean; exitAfter: number | undefined }
  term: Answer
  kill: Answer
}

const later = (max: number) => fc.integer({ min: 0, max })
const answerExit = fc.oneof(fc.constant(undefined), later(6000))
const answer: fc.Arbitrary<Answer> = fc.record({
  mode: fc.oneof(
    { weight: 3, arbitrary: fc.constant('delivered' as const) },
    fc.constantFrom('false' as const, 'throw' as const, 'error' as const),
  ),
  exitAfter: answerExit,
})
const message = fc.oneof(
  { weight: 4, arbitrary: fc.constantFrom(...stageNames) },
  fc.constantFrom(...stageNames).map((stage) => `${stage}: untrusted detail`),
  fc.string(),
  fc.oneof(fc.integer(), fc.constant(null), fc.constant({ stage: 'complete' })),
)
const scenario: fc.Arbitrary<Scenario> = fc
  .record({
    deadlineMs: fc.oneof(
      { weight: 2, arbitrary: fc.constant(180_000) },
      fc.constantFrom(1, 250, 300_000),
      fc.integer({ min: 1, max: 300_000 }),
    ),
    completes: fc.boolean(), // the worker's last message is 'complete'
    graceMs: fc.oneof(fc.constantFrom(undefined, 3, 300, 1500, 5000), fc.integer({ min: 3, max: 5000 })),
    setup: fc.oneof({ weight: 12, arbitrary: fc.constant(undefined) }, fc.constantFrom(...signals)),
    pid: fc.oneof({ weight: 12, arbitrary: fc.constant(true) }, fc.constant(false)),
    connected: fc.oneof({ weight: 4, arbitrary: fc.constant(true) }, fc.constant(false)),
    messages: fc.array(fc.record({ at: later(200_000), value: message }), { maxLength: 6 }),
    exit: fc.oneof(
      fc.constant(undefined),
      fc.record({
        at: fc.oneof({ weight: 3, arbitrary: later(20_000) }, later(200_000)),
        code: fc.oneof({ weight: 3, arbitrary: fc.constant(0) }, fc.integer({ min: 1, max: 255 }), fc.constant(null)),
      }),
    ),
    interrupt: fc.oneof(
      { weight: 2, arbitrary: fc.constant(undefined) },
      fc.record({
        at: fc.oneof({ weight: 3, arbitrary: later(20_000) }, later(180_000)),
        kind: fc.constantFrom(...signals, 'error' as const),
      }),
    ),
    stop: fc.record({ throws: fc.oneof({ weight: 4, arbitrary: fc.constant(false) }, fc.constant(true)), exitAfter: answerExit }),
    term: answer,
    kill: answer,
  })
  .map(({ completes, ...s }) => {
    // A worker sends nothing after it exits; a message at its exit instant goes first.
    const exit = s.exit?.at
    const messages = s.messages
      .filter((m) => exit === undefined || m.at <= exit)
      .sort((a, b) => a.at - b.at)

    if (completes) messages.push({ at: exit ?? 0, value: 'complete' })

    return { ...s, messages }
  })

/** The supervisor's answer, the virtual time it returns, and what it does to the worker. */
function expected(s: Scenario) {
  const grace = s.graceMs ?? 5000
  const step = Math.floor(grace / 3)

  if (s.setup) return { result: interrupted, at: 0, started: false, actions: [], retained: false }

  const abort = Math.min(s.deadlineMs, s.interrupt ? s.interrupt.at + 0.25 : Infinity)
  const exit = s.exit ? s.exit.at + 0.5 : Infinity

  if (exit < abort) {
    let stage = 'startup'

    for (const { value } of s.messages) {
      if (typeof value === 'string' && stageNames.includes(value)) stage = value
    }

    const result = s.exit!.code === 0 && stage === 'complete' ? null : stage
    return { result, at: exit, started: true, actions: [], retained: false }
  }

  if (!s.pid) return { result: 'startup', at: abort, started: true, actions: [], retained: false }

  // The last stage the worker reported before the abort names the interruption, in delivery
  // order: by time, then as scheduled (a stable sort).
  let reached = 'startup'

  for (const { at, value } of [...s.messages].sort((a, b) => a.at - b.at))
    if (at + 0.5 < abort && typeof value === 'string' && stageNames.includes(value)) reached = value

  const stopped = `${interrupted} at ${reached}`
  const exits = [exit]
  const actions: string[] = []
  let t = abort
  const confirmed = () => Math.min(...exits) < t + step
  const done = (result: string, at: number, retained = false) =>
    ({ result, at, started: true, actions, retained })

  if (s.connected) {
    if (!s.stop.throws) {
      actions.push('stop')

      if (s.stop.exitAfter !== undefined) exits.push(t + s.stop.exitAfter + 0.5)
    }

    if (confirmed()) return done(stopped, Math.min(...exits))

    t += step
  }

  for (const [signal, answer] of [['SIGTERM', s.term], ['SIGKILL', s.kill]] as const) {
    actions.push(signal)

    if (answer.mode !== 'delivered') continue

    if (answer.exitAfter !== undefined) exits.push(t + answer.exitAfter + 0.5)

    if (confirmed()) return done(stopped, Math.min(...exits))

    t += step
  }

  // SIGKILL was refused, or delivered without a confirmed exit within its step.
  return done(unconfirmed, t, true)
}

class Worker extends EventEmitter {
  exitCode: number | null = null
  signalCode: string | null = null
  connected: boolean
  readonly pid: number | undefined
  readonly actions: string[] = []
  unrefs = 0
  channelUnrefs = 0
  disconnects = 0
  readonly channel: { unref(): void } | undefined
  constructor(
    private clock: Clock,
    private s: Scenario,
  ) {
    super()
    this.pid = s.pid ? 4242 : undefined
    this.connected = s.connected
    this.channel = s.connected ? { unref: () => void this.channelUnrefs++ } : undefined

    for (const { at, value } of s.messages) {
      clock.at(at + 0.5, () => {
        if (this.alive()) this.emit('message', value)
      })
    }

    if (s.exit) {
      const { code } = s.exit
      clock.at(s.exit.at + 0.5, () => this.end(code, code === null ? 'SIGSEGV' : null))
    }
  }
  alive() {
    return this.exitCode === null && this.signalCode === null
  }
  end(code: number | null, signal: string | null) {
    if (!this.alive()) return

    this.exitCode = code
    this.signalCode = signal
    this.connected = false
    this.emit('exit', code, signal)
  }
  send(value: unknown, callback: () => void) {
    assert.equal(value, 'stop')
    assert.equal(typeof callback, 'function')

    if (this.s.stop.throws) throw Error('channel closed')

    this.actions.push('stop')
    const after = this.s.stop.exitAfter

    if (after !== undefined) this.clock.after(after + 0.5, () => this.end(0, null))

    return true
  }
  kill(signal: 'SIGTERM' | 'SIGKILL') {
    this.actions.push(signal)
    const answer = signal === 'SIGTERM' ? this.s.term : this.s.kill

    if (answer.mode === 'throw') throw Error('untrusted signal detail')

    if (answer.mode === 'error') {
      queueMicrotask(() => this.emit('error', Error('untrusted signal detail')))
      return false
    }

    if (answer.mode === 'false') return false

    if (answer.exitAfter !== undefined) {
      this.clock.after(answer.exitAfter + 0.5, () => this.end(null, signal))
    }

    return true
  }
  unref() {
    this.unrefs++
  }
  disconnect() {
    this.disconnects++
    this.connected = false
  }
}

const stubborn: Scenario = {
  deadlineMs: 5000,
  graceMs: 300,
  setup: undefined,
  pid: true,
  connected: true,
  messages: [{ at: 0, value: 'ready' }],
  exit: undefined,
  interrupt: { at: 0, kind: 'SIGHUP' },
  stop: { throws: false, exitAfter: undefined },
  term: { mode: 'delivered', exitAfter: undefined },
  kill: { mode: 'delivered', exitAfter: undefined },
}

const added = (before: Map<Signal, unknown[]>, signal: Signal) =>
  process.listeners(signal).filter((fn) => !before.get(signal)!.includes(fn))

test('the supervisor reports a completed run only, and stops a worker within its grace', async (t) => {
  const reset = virtualTimers(t)

  await fc.assert(
    fc.asyncProperty(scenario, async (s) => {
      const clock = reset()
      const before = new Map(signals.map((signal) => [signal, process.listeners(signal)]))
      let worker: Worker | undefined
      let scratch: string | undefined
      let existed = false
      let outcome: { value: unknown } | undefined
      const run = supervise(
        (directory) => {
          scratch = directory
          existed = existsSync(directory)
          worker = new Worker(clock, s)
          return worker as unknown as ChildProcess
        },
        s.deadlineMs,
        s.graceMs,
      ).then(
        (value) => (outcome = { value }),
        (error: unknown) => (outcome = { value: error }),
      )
      const deliver = (signal: Signal) => {
        for (const handler of added(before, signal)) handler(signal)
      }

      try {
        if (s.setup) deliver(s.setup)

        assert.ok(await eventually(() => worker !== undefined || outcome !== undefined))

        const interrupt = s.interrupt

        if (interrupt) {
          clock.at(interrupt.at + 0.25, () => {
            if (interrupt.kind === 'error') worker?.emit('error', Error('spawn failed'))
            else deliver(interrupt.kind)
          })
        }

        const deadline = clock.timers[0]!
        await clock.run(() => clock.cleared.has(deadline.id))
        assert.ok(clock.cleared.has(deadline.id), 'the supervisor never returned')
        assert.ok(await eventually(() => outcome !== undefined))
        await run
        const want = expected(s)
        assert.deepEqual(outcome, { value: want.result })
        const returned = clock.cleared.get(deadline.id)!
        assert.equal(returned, want.at)

        // Bounded: it returns by the interruption plus the grace budget, and leaves no timer.
        const abort = Math.min(s.deadlineMs, s.interrupt ? s.interrupt.at + 0.25 : Infinity)
        assert.ok(returned <= abort + (s.graceMs ?? 5000))
        assert.ok(clock.timers.every((timer) => !clock.armed(timer)))
        assert.equal(worker !== undefined, want.started)

        // The scratch directory is fresh and private to the run, and it is removed unless a
        // live worker may still use it.
        if (want.started) {
          assert.ok(existed && scratch?.startsWith(join(tmpdir(), 'demousd-passkey-browser-')))
          assert.equal(existsSync(scratch!), want.retained)
        }

        // Escalation: cooperative stop over IPC, then SIGTERM, then SIGKILL, each only when the
        // one before went unconfirmed; a retained worker is detached, never awaited.
        assert.deepEqual(worker?.actions ?? [], want.actions)

        if (worker) {
          const detached = want.retained ? 1 : 0
          assert.equal(worker.unrefs, detached)
          assert.equal(worker.channelUnrefs, s.connected ? detached : 0)
          assert.equal(worker.disconnects, s.connected ? detached : 0)
        }

        for (const signal of signals) assert.deepEqual(added(before, signal), [])
      } finally {
        for (const signal of signals) {
          for (const fn of added(before, signal)) process.removeListener(signal, fn)
        }

        if (scratch) await rm(scratch, { recursive: true, force: true })
      }
    }),
    {
      seed: 0x5afe,
      numRuns: runs(100, 2000),
      examples: [
        // The subprocess fixtures this replaced: a premature exit after untrusted text, a fixed
        // step that survives untrusted IPC, a completed run whose cleanup failed, a worker that
        // only exits when told to stop at a 250 ms deadline, and a completed run.
        ...(
          [
            [['untrusted protocol text'], 0, 5000, undefined],
            [['reject-ui-notice', 'reject-ui-notice: untrusted detail'], 0, 5000, undefined],
            [['complete'], 1, 5000, undefined],
            [[], undefined, 250, 0],
            [['complete'], 0, 5000, undefined],
          ] as const
        ).map(([sent, code, deadlineMs, onStop]): [Scenario] => [
          {
            ...stubborn,
            deadlineMs,
            graceMs: undefined,
            messages: sent.map((value) => ({ at: 0, value })),
            exit: code === undefined ? undefined : { at: 0, code },
            interrupt: undefined,
            stop: { throws: false, exitAfter: onStop },
          },
        ]),
        // And the stubborn worker: it acknowledges nothing until SIGKILL, which is delivered,
        // refused, throws, errors or never exits it.
        ...(['delivered', 'false', 'error', 'throw', 'no exit'] as const).map((mode): [Scenario] => [
          {
            ...stubborn,
            graceMs: mode === 'delivered' ? 1500 : 300,
            kill: {
              mode: mode === 'no exit' ? 'delivered' : mode,
              exitAfter: mode === 'delivered' ? 0 : undefined,
            },
          },
        ]),
      ],
    },
  )
})

test('invalid timeouts are refused before any directory, timer, signal handler or worker', async (t) => {
  const reset = virtualTimers(t)
  // Each bound's first refused value is an explicit edge case.
  const outside = fc.oneof(
    fc.constantFrom(0, 300_001),
    fc.integer({ max: 0 }),
    fc.integer({ min: 300_001 }),
    fc.double({ noInteger: true }),
  )
  const graceOutside = fc.oneof(
    fc.constantFrom(2, 5001),
    fc.integer({ max: 2 }),
    fc.integer({ min: 5001 }),
    fc.double({ noInteger: true }),
  )
  const valid = fc.integer({ min: 1, max: 300_000 })
  const grace = fc.integer({ min: 3, max: 5000 })

  await fc.assert(
    fc.asyncProperty(
      fc.oneof(fc.tuple(outside, grace), fc.tuple(valid, graceOutside), fc.tuple(outside, graceOutside)),
      async ([deadlineMs, graceMs]) => {
        const clock = reset()
        const before = new Map(signals.map((signal) => [signal, process.listeners(signal)]))
        let started = false
        await assert.rejects(
          supervise(
            () => {
              started = true
              throw Error('unreachable')
            },
            deadlineMs,
            graceMs,
          ),
          { message: 'Invalid timeout' },
        )
        assert.equal(started, false)
        assert.deepEqual(clock.timers, [])

        for (const signal of signals) assert.deepEqual(added(before, signal), [])
      },
    ),
    { seed: 0x5aff, numRuns: runs(40, 400) },
  )
})
