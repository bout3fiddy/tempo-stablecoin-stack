// The Fee AMM browser watchdog (watchdog.ts) under generated schedules in virtual time: when the
// worker announces its origin, how the browser launch ends, what the worker body does, whether
// close and kill return, and when a signal arrives. The real Worker, Chromium and process exit run
// in the fee browser lane (`sh tools/fee-amm/browser/run.sh`, check.py's 'fee browser').
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import type { Worker } from 'node:worker_threads'
import fc from 'fast-check'
import { runs } from '../../../sim/budget.ts'
import { virtualTimers, type Clock } from '../../virtual-time.test-support.ts'
import { supervise } from './watchdog.ts'

// Lattices keep independent sources from tying: the deadline is a whole millisecond, worker
// messages and a crash land on .5, launch and everything after it on .75, signals on .125.
type Body =
  | { kind: 'pass'; reply: number; exitAfter: number; code: number }
  | { kind: 'wrong'; reply: number; message: unknown }
  | { kind: 'block' }
  | { kind: 'crash'; after: number; code: number }
type WorkerPlan =
  | { kind: 'silent' }
  | { kind: 'early-exit'; at: number; code: number }
  | {
      kind: 'origin'
      at: number
      value: unknown
      launch: { kind: 'resolve' | 'reject' | 'never'; after: number }
      body: Body
    }
type Owner = Awaited<ReturnType<Parameters<typeof supervise>[1]>>
type Scenario = {
  deadlineMs: number
  worker: WorkerPlan
  close: number | 'hang'
  killHangs: boolean
  signal: { kind: 'SIGINT' | 'SIGTERM'; at: number } | undefined
}

// Small delays are the common case, so most runs pass or fail well before a deadline.
const delay = fc.oneof(
  { weight: 4, arbitrary: fc.integer({ min: 0, max: 20_000 }) },
  { weight: 1, arbitrary: fc.integer({ min: 0, max: 120_000 }) },
)
const code = fc.oneof({ weight: 3, arbitrary: fc.constant(0) }, fc.integer({ min: 1, max: 255 }))
const body: fc.Arbitrary<Body> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({ kind: fc.constant('pass' as const), reply: delay, exitAfter: delay, code }),
  },
  fc.record({
    kind: fc.constant('wrong' as const),
    reply: delay,
    message: fc.oneof(
      fc.string().filter((text) => text !== 'passed'),
      fc.constant('passed '),
      fc.integer(),
      fc.constant(null),
    ),
  }),
  fc.constant({ kind: 'block' as const }),
  fc.record({ kind: fc.constant('crash' as const), after: fc.integer({ min: 1, max: 60_000 }), code }),
)
const scenario: fc.Arbitrary<Scenario> = fc.record({
  deadlineMs: fc.oneof(fc.constant(90_000), fc.integer({ min: 1, max: 200_000 })),
  worker: fc.oneof(
    fc.constant({ kind: 'silent' as const }),
    fc.record({ kind: fc.constant('early-exit' as const), at: delay, code }),
    {
      weight: 8,
      arbitrary: fc.record({
        kind: fc.constant('origin' as const),
        at: delay,
        value: fc.oneof(
          { weight: 9, arbitrary: fc.constant('http://localhost:4000') },
          fc.oneof(fc.integer(), fc.constant(null), fc.constant({})),
        ),
        launch: fc.record({
          kind: fc.oneof(
            { weight: 9, arbitrary: fc.constant('resolve' as const) },
            fc.constantFrom('reject' as const, 'never' as const),
          ),
          after: delay,
        }),
        body,
      }),
    },
  ),
  close: fc.oneof({ weight: 4, arbitrary: delay }, fc.constant('hang' as const)),
  killHangs: fc.boolean(),
  signal: fc.oneof(
    { weight: 4, arbitrary: fc.constant(undefined) },
    fc.record({ kind: fc.constantFrom('SIGINT' as const, 'SIGTERM' as const), at: delay }),
  ),
})

/** What the process must do: exit with `code` at `at`, or (code 0) let the runner finish. */
function expected(s: Scenario) {
  const ends: { at: number; code: number | 'resolved' }[] = [{ at: s.deadlineMs, code: 124 }]
  let launched: number | undefined, closed: number | undefined

  if (s.signal) ends.push({ at: s.signal.at + 0.125, code: s.signal.kind === 'SIGINT' ? 130 : 143 })

  const w = s.worker

  if (w.kind === 'early-exit') ends.push({ at: w.at + 0.5, code: 1 })

  if (w.kind === 'origin') {
    const origin = w.at + 0.5
    const settled = origin + w.launch.after + 0.25
    const b = w.body

    if (b.kind === 'crash') ends.push({ at: origin + b.after, code: 1 })

    if (typeof w.value !== 'string') ends.push({ at: origin, code: 1 })
    else if (w.launch.kind === 'reject') ends.push({ at: settled, code: 1 })
    else if (w.launch.kind === 'resolve') {
      launched = settled

      if (b.kind === 'wrong') ends.push({ at: settled + b.reply, code: 1 })

      if (b.kind === 'pass') {
        const exit = settled + b.reply + b.exitAfter

        if (b.code) ends.push({ at: exit, code: 1 })
        else {
          closed = exit

          if (s.close !== 'hang') ends.push({ at: exit + s.close, code: 'resolved' })
        }
      }
    }
  }

  const end = ends.reduce((a, b) => (b.at < a.at ? b : a))
  return {
    ...end,
    // Only what follows a launch can end the run at its very instant (a reply after no delay).
    kill: end.code !== 'resolved' && launched !== undefined && launched <= end.at,
    close: closed !== undefined && closed <= end.at,
  }
}

class FakeWorker extends EventEmitter {
  exited = false
  constructor(
    private clock: Clock,
    private s: Scenario,
  ) {
    super()
  }
  exit(code: number) {
    if (this.exited) return

    this.exited = true
    this.emit('exit', code)
  }
  post(value: unknown) {
    if (!this.exited) this.emit('message', value)
  }
  postMessage(endpoint: unknown) {
    assert.equal(endpoint, 'ws://fixture')
    const w = this.s.worker

    if (w.kind !== 'origin') return

    const b = w.body

    if (b.kind === 'pass') {
      this.clock.after(b.reply, () => this.post('passed'))
      this.clock.after(b.reply + b.exitAfter, () => this.exit(b.code))
    }

    if (b.kind === 'wrong') this.clock.after(b.reply, () => this.post(b.message))
  }
}

test('the watchdog exits 124 at the deadline unless the run passes and closes first', async (t) => {
  const reset = virtualTimers(t)
  const exits: { code: number; at: number }[] = []
  const errors: unknown[] = []
  let clock: Clock
  t.mock.method(process, 'exit', ((code: number) => {
    exits.push({ code, at: clock.now })
  }) as typeof process.exit)
  t.mock.method(console, 'error', (...args: unknown[]) => errors.push(...args))

  await fc.assert(
    fc.asyncProperty(scenario, async (s) => {
      clock = reset()
      exits.length = errors.length = 0
      const before = { SIGINT: process.listeners('SIGINT'), SIGTERM: process.listeners('SIGTERM') }
      const worker = new FakeWorker(clock, s)
      const calls: { name: string; at: number }[] = []
      const w = s.worker

      if (w.kind === 'early-exit') clock.at(w.at + 0.5, () => worker.exit(w.code))

      if (w.kind === 'origin') {
        clock.at(w.at + 0.5, () => worker.post(w.value))
        const b = w.body

        if (b.kind === 'crash') clock.at(w.at + 0.5 + b.after, () => worker.exit(b.code))
      }

      const launch = (origin: string) =>
        new Promise<Owner>((resolve, reject) => {
          assert.ok(w.kind === 'origin' && origin === w.value)
          calls.push({ name: 'launch', at: clock.now })

          if (w.launch.kind === 'never') return

          clock.after(w.launch.after + 0.25, () => {
            if (w.launch.kind === 'reject') return reject(Error('launch refused'))

            resolve({
              wsEndpoint: () => 'ws://fixture',
              close: () => {
                calls.push({ name: 'close', at: clock.now })
                return new Promise<void>((done) => {
                  if (s.close !== 'hang') clock.after(s.close, done)
                })
              },
              kill: () => {
                calls.push({ name: 'kill', at: clock.now })
                return new Promise<void>((done) => {
                  if (!s.killHangs) clock.after(0, done)
                })
              },
            })
          })
        })
      let resolved: number | undefined
      void supervise(worker as unknown as Worker, launch, s.deadlineMs).then(() => {
        resolved = clock.now
      })
      const added = (name: 'SIGINT' | 'SIGTERM') =>
        process.listeners(name).filter((fn) => !before[name].includes(fn))

      // Delivered to the watchdog's own handler only, never to the test runner's.
      if (s.signal) {
        const { kind, at } = s.signal
        const [handler] = added(kind)
        assert.ok(handler)
        clock.at(at + 0.125, () => {
          if (process.listeners(kind).includes(handler)) handler(kind)
        })
      }

      try {
        await clock.run(() => exits.length > 0 || resolved !== undefined)
        const want = expected(s)

        // Never hangs: the deadline alone ends every run, and a hung close or kill delays nothing.
        assert.ok(exits.length > 0 || resolved !== undefined, 'the watchdog hung')

        if (want.code === 'resolved') {
          assert.deepEqual(exits, [])
          assert.equal(resolved, want.at)

          // The deadline is disarmed and the signal handlers removed once the run passed.
          await clock.run(() => exits.length > 0)
          assert.deepEqual(exits, [])
          assert.deepEqual(added('SIGINT'), [])
          assert.deepEqual(added('SIGTERM'), [])
        } else {
          assert.deepEqual(exits[0], { code: want.code, at: want.at })
        }

        const names = calls.map((c) => c.name)
        assert.equal(names.includes('kill'), want.kill)
        assert.equal(names.includes('close'), want.close)

        // Force kill is attempted before the exit, and never on a passing run.
        if (want.kill) assert.equal(calls.find((c) => c.name === 'kill')!.at, want.at)

        assert.equal(
          errors.includes('Fee AMM browser watchdog: deadline exceeded'),
          want.code === 124,
        )
      } finally {
        for (const name of ['SIGINT', 'SIGTERM'] as const) {
          for (const fn of added(name)) process.removeListener(name, fn)
        }
      }
    }),
    {
      seed: 0xfee0a,
      numRuns: runs(150, 2000),
      // The three subprocess fixtures this property replaced: a body blocked past the deadline,
      // a close that never returns, and a run that passes and closes in time.
      examples: [
        [fixture({ kind: 'block' }, 'hang')],
        [fixture({ kind: 'pass', reply: 0, exitAfter: 0, code: 0 }, 'hang')],
        [fixture({ kind: 'pass', reply: 0, exitAfter: 0, code: 0 }, 0)],
      ],
    },
  )
})

function fixture(body: Body, close: number | 'hang'): Scenario {
  return {
    deadlineMs: 90_000,
    worker: { kind: 'origin', at: 0, value: 'fixture', launch: { kind: 'resolve', after: 0 }, body },
    close,
    killHangs: true,
    signal: undefined,
  }
}
