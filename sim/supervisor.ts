// The worker supervisor on the simulator (S8: the coverage):
// the real `service()` of server/main/lifecycle.ts, with its ServiceReport
// (server/observability/service.ts) and Diagnostics emitter (server/observability/diagnostics.ts),
// on the virtual runtime. No database: from the seed come up to four worker tasks whose passes
// succeed, fail or wedge for scripted virtual durations (the scanner reports progress), a probe
// that answers, refuses or hangs, readiness and ordinary requests (GET and not, some at the same
// instant, a crowd past the 64 in-flight limit), bursts of unrelated diagnostics records, a sink
// (none, healthy, throwing, rejecting, hanging or slow), and a shutdown with requests in flight,
// one of them stuck past the drain deadline on some seeds. Phases: a turbulent stretch (a failure
// streak, a pass wedged past 70 s, flapping), then a calm one past the 300 s reminder.
//
// Every pass, request, response, probe, readiness or pass report and emitter call is recorded with
// its virtual time and order. `violations` checks the run against a model written from the
// contract (`spec`), never by calling the code under test:
//   - one pass at a time; backoff: after n consecutive failures a task's next pass starts at least
//     min(60, 2^n) s after the last ended (1 s after a success); pause: once due, a task starts
//     after at most 1 s of idle loop; no pass starts after shutdown;
//   - gate: every status, body and response time, replayed from the plan and the recorded passes:
//     503 at shutdown, past 64 in flight, for a non-GET or concurrent readiness evaluation, while
//     no pass is fresh (each task's latest pass succeeded within 60 s), on a probe refusal or a
//     2 s probe timeout; 204 otherwise; ordinary requests wait for the first healthy evaluation;
//   - readiness states: the evaluations reported are exactly the model's, none after shutdown;
//   - overdue: a pending pass is reported at 60 s, again every 10 s only while refused, never
//     after it settled; coalescing: each slot's emitter calls are what a model of the 10 s window,
//     the 300 s reminder and refused records predicts; every distinct state reaches the emitter;
//     a refused record is offered again; an unchanged state repeats at most once per 300 s, and
//     is reminded; the latest state is exported within one window after flapping stops;
//   - emitter: queue at most 64, admission at most once per key and 128 keys per second, each
//     refusal counted once, every admitted record written once in order; every line passes the
//     independent collector schema unchanged and carries no private worker result or error;
//   - drain: listen first, drain last; the drain starts when the loop stops, waits for every
//     request in flight (each gets its own response) and is forced and failed past 5 s;
//   - without diagnostics, the service sets no report timers; liveness: every timer is done
//     within 120 s of shutdown; C2: no real clock or timer is touched;
//   - isolation (across runs of a seed, `isolation`): every sink gives the same passes and
//     responses as no diagnostics at all.
// `features` reads which behaviours a run exercised, so a test can show none holds vacuously.
// `mutants` are runtime ports that break one rule each; sim/supervisor.test.ts shows each caught.
import { isDeepStrictEqual } from 'node:util'
import { reconstruct } from '../deploy/observability/collector/schema.mjs'
import { service, type Intake } from '../server/main/lifecycle.ts'
import {
  Diagnostics,
  workerStages,
  type Signal,
  type WorkerStage,
} from '../server/observability/diagnostics.ts'
import type { Readiness } from '../server/observability/service.ts'
import type { Sink } from '../server/observability/sinks.ts'
import type { Runtime } from '../shared/runtime/index.ts'
import { real, trips } from './guard.ts'
import { EventLog } from './log.ts'
import { stream } from './random.ts'
import { virtualRuntime } from './runtime.ts'
import { Simulator } from './scheduler.ts'

/** The supervisor's contract, stated here and never read from the code under test. */
export const spec = {
  pauseMs: 1000,
  maxBackoffS: 60,
  freshMs: 60_000,
  probeMs: 2000,
  drainMs: 5000,
  inFlight: 64,
  overdueMs: 60_000,
  retryMs: 10_000,
  windowMs: 10_000,
  reminderMs: 300_000,
  queue: 64,
  admissionMs: 1000,
  admissionKeys: 128,
} as const

/** A run stops this long after shutdown; the real code is idle well before. */
const horizonMs = 120_000

/** Private worker results and errors carry this; no exported line may. */
export const sentinel = 'private-sentinel-0x00000000000000000000000000000000deadbeef'

export const sinkKinds = ['none', 'healthy', 'throwing', 'rejecting', 'hanging', 'slow'] as const
export type SinkKind = (typeof sinkKinds)[number]

const readyPath = '/health/ready'
const appPath = '/api/x'

export interface PlannedRequest {
  id: number
  at: number
  path: typeof readyPath | typeof appPath
  method: string
  /** How long the app handler takes, if the request reaches it. */
  appMs: number
}

export interface Plan {
  /** `run()` starts here: production's monotonic clock never reads 0 at start. */
  startAt: number
  abortAt: number
  /** From here every pass succeeds quickly and every probe answers. */
  calmFrom: number
  stages: WorkerStage[]
  /** The task fails every pass it starts in [from, to). */
  streak: { task: number; from: number; to: number }
  /** The task's first pass at or after `at` stays pending for `ms`. */
  wedge: { task: number; at: number; ms: number }
  /** Passes and probes fail at random in [from, to); readiness is asked often. */
  flap: { from: number; to: number }
  requests: PlannedRequest[]
  /** Bursts of distinct unrelated records, as a busy process emits. */
  bursts: { at: number; count: number }[]
  /** A request still in its handler more than 5 s after shutdown. */
  stuck: boolean
}

export interface Knobs {
  stuck?: boolean
}

/** One seed's plan, from its workload stream. */
export function plan(seed: bigint, knobs: Knobs = {}): Plan {
  const r = stream(seed, 'workload').fork('plan')
  const pool = [...workerStages]
  const stages = Array.from({ length: 1 + r.int(4) }, () => pool.splice(r.int(pool.length), 1)[0]!)
  const startAt = 1 + r.int(999)
  const streakFrom = startAt + 5000 + r.int(20_000)
  const streakTo = streakFrom + 20_000 + r.int(40_000)
  const streak = { task: r.int(stages.length), from: streakFrom, to: streakTo }
  // After the streak, so a stale task alone makes the service unhealthy while the loop is blocked.
  const at = streakTo + 5000 + r.int(25_000)
  // Pending past 70 s and never on a 10 s boundary, so no retry coincides with the settle.
  const wedge = { task: r.int(stages.length), at, ms: 70_000 + 10_000 * r.int(3) + 1 + r.int(9998) }
  const flapFrom = at + 100_000 + r.int(30_000)
  const flap = { from: flapFrom, to: flapFrom + 30_000 + r.int(30_000) }
  // The wedge starts within about 70 s of `at` and lasts at most 100 s.
  const calmFrom = Math.max(flap.to + 5000 + r.int(10_000), at + 180_000)
  const abortAt = calmFrom + 400_000 + r.int(40_000)
  const stuck = r.chance(0.5)
  const requests: Omit<PlannedRequest, 'id'>[] = []
  const add = (at: number, path: PlannedRequest['path'], method: string, appMs = 0) =>
    requests.push({ at, path, method, appMs })
  const appMs = () => {
    const kind = r.int(3)
    return kind === 0 ? 0 : kind === 1 ? r.int(800) : 800 + r.int(2500)
  }
  const method = () => (r.chance(0.06) ? r.pick(['POST', 'HEAD']) : 'GET')

  // Before `run()`: refused.
  add(r.int(startAt), readyPath, 'GET')
  add(r.int(startAt), appPath, 'GET', appMs())

  for (let t = r.int(500); t < abortAt + 3000; ) {
    add(t, readyPath, method())

    // Sometimes others arrive at the same instant.
    if (r.chance(0.08))
      for (let n = 1 + r.int(2); n > 0; n--) {
        if (r.chance(0.5)) add(t, readyPath, method())
        else add(t, appPath, r.pick(['GET', 'POST']))
      }

    t += t >= flap.from && t < flap.to ? 200 + r.int(1000) : 300 + r.int(2700)
  }

  for (let t = startAt + r.int(3000); t < abortAt + 3000; t += 1000 + r.int(7000))
    add(t, appPath, r.pick(['GET', 'POST']), appMs())

  // A crowd past the in-flight limit, once ordinary requests pass the gate.
  const crowd = streakTo + 1000 + r.int(3000)

  for (let n = 0; n < 66; n++) add(crowd, appPath, 'GET', 500 + r.int(1000))

  add(crowd + r.int(300), readyPath, 'GET')

  // In flight at shutdown: an app request, a readiness probe, and maybe a stuck request.
  const a = 1 + r.int(2000)
  add(abortAt - a, appPath, 'GET', a + 1 + r.int(3000))
  add(abortAt - 1 - r.int(1400), readyPath, 'GET')

  if (knobs.stuck ?? stuck) {
    const c = 1 + r.int(1000)
    add(abortAt - c, appPath, 'POST', c + 6000 + r.int(8000))
  }

  const bursts = [{ at: startAt + r.int(500), count: 70 }]

  for (let n = r.int(4); n > 0; n--)
    bursts.push({
      at: startAt + 2000 + r.int(calmFrom - 15_000 - startAt - 2000),
      count: r.pick([20, 64, 140, 200]),
    })

  return {
    startAt,
    abortAt,
    calmFrom,
    stages,
    streak,
    wedge,
    flap,
    requests: requests
      .map((request, i) => ({ request, i }))
      .sort((x, y) => x.request.at - y.request.at || x.i - y.i)
      .map(({ request }, id) => ({ id, ...request })),
    bursts: bursts.sort((x, y) => x.at - y.at),
    stuck: knobs.stuck ?? stuck,
  }
}

const within = (t: number, w: { from: number; to: number }) => t >= w.from && t < w.to

/** Pass `n` of `task`, started at `t`; `wedge` says whether it is the wedged one. */
function passScript(seed: bigint, p: Plan, task: number, n: number, t: number, wedge: boolean) {
  const r = stream(seed, 'workload').fork(`pass:${task}:${n}`)
  const value = p.stages[task] === 'worker_scan' ? r.chance(0.3) : { privateResult: sentinel }

  if (t >= p.calmFrom) return { ok: true, ms: r.int(400), value }

  if (wedge) return { ok: r.chance(0.5), ms: p.wedge.ms, value }

  if (task === p.streak.task && within(t, p.streak)) return { ok: false, ms: r.int(1000), value }

  if (within(t, p.flap)) return { ok: r.chance(0.5), ms: r.int(1500), value }

  const kind = r.int(10)
  const ms = kind < 2 ? 0 : kind < 7 ? r.int(500) : 500 + r.int(3500)
  return { ok: !r.chance(0.08), ms, value }
}

/**
 * Probe call `n`, started at `t`. Before the calm, each block of three calls answers once,
 * refuses once and hangs past the 2 s deadline once, in a seeded order. Just before shutdown it
 * answers after the shutdown, within 2 s. Delays never equal the 2 s deadline.
 */
export function probeScript(seed: bigint, p: Plan, n: number, t: number) {
  const r = stream(seed, 'workload').fork(`probe:${n}`)

  if (t < p.abortAt && t >= p.abortAt - 1500)
    return { ok: true, ms: p.abortAt - t + 1 + r.int(400) }

  if (t >= p.calmFrom) return { ok: true, ms: r.int(50) }

  if (within(t, p.flap)) return { ok: r.chance(0.5), ms: r.int(300) }

  const block = stream(seed, 'workload').fork(`probes:${Math.floor(n / 3)}`)
  const kinds = ['ok', 'refuse', 'hang']

  for (let i = kinds.length - 1; i > 0; i--) {
    const j = block.int(i + 1)
    ;[kinds[i], kinds[j]] = [kinds[j]!, kinds[i]!]
  }

  const kind = kinds[n % 3]
  return kind === 'hang'
    ? { ok: r.chance(0.5), ms: 2001 + r.int(6000) }
    : { ok: kind === 'ok', ms: r.int(2000) }
}

// ----------------------------------------------------------------------------------- mutants

type Port = (runtime: Pick<Runtime, 'clock' | 'scheduler'>) => Pick<Runtime, 'clock' | 'scheduler'>
const scheduling = (
  runtime: Pick<Runtime, 'clock' | 'scheduler'>,
  change: Partial<Runtime['scheduler']>,
) => ({ ...runtime, scheduler: { ...runtime.scheduler, ...change } })
const never = { cancel() {} }

/**
 * MUTANTS: runtime ports handed to the service only (the scenario, the sink and the emitter keep
 * the true virtual runtime), each breaking one timing rule of the supervisor as a code change
 * would. `targets` names the property each must break.
 */
export const mutants = {
  /** `after` drops every timer of 60 s or more: the overdue watch never fires. */
  'drop-overdue-watch': (rt) =>
    scheduling(rt, { after: (ms, run) => (ms >= 60_000 ? never : rt.scheduler.after(ms, run)) }),
  /** `after` drops 10 s timers: a refused overdue record is never offered again. */
  'drop-overdue-retry': (rt) =>
    scheduling(rt, { after: (ms, run) => (ms === 10_000 ? never : rt.scheduler.after(ms, run)) }),
  /** The 2 s probe deadline fires at 3 s. */
  'late-probe-deadline': (rt) =>
    scheduling(rt, { after: (ms, run) => rt.scheduler.after(ms === 2000 ? 3000 : ms, run) }),
  /** `after` drops 5 s timers: the drain is never forced. */
  'drop-drain-deadline': (rt) =>
    scheduling(rt, { after: (ms, run) => (ms === 5000 ? never : rt.scheduler.after(ms, run)) }),
  /** Every sleep lasts three times as long: the loop pauses 3 s. */
  'slow-pause': (rt) =>
    scheduling(rt, { sleep: (ms, signal) => rt.scheduler.sleep(3 * ms, signal) }),
  /** The monotonic clock runs at double speed: backoff delays halve. */
  'fast-clock': (rt) => ({
    ...rt,
    clock: { now: () => rt.clock.now(), monotonic: () => 2 * rt.clock.monotonic() },
  }),
} as const satisfies Record<string, Port>
export type Mutant = keyof typeof mutants
export const mutantNames = Object.keys(mutants) as Mutant[]

/** The property each mutant breaks, and the sink and knobs that let every seed show it. */
export const targets: Record<Mutant, { property: string; sink: SinkKind; knobs?: Knobs }> = {
  'drop-overdue-watch': { property: 'overdue', sink: 'healthy' },
  'drop-overdue-retry': { property: 'overdue', sink: 'hanging' },
  'late-probe-deadline': { property: 'gate', sink: 'none' },
  // The in-process intake waits for handlers either way: only the drain record shows the deadline.
  'drop-drain-deadline': { property: 'drain', sink: 'healthy', knobs: { stuck: true } },
  'slow-pause': { property: 'pause', sink: 'none' },
  'fast-clock': { property: 'backoff', sink: 'none' },
}

// ------------------------------------------------------------------------------------ the run

type Stats = ReturnType<Diagnostics['stats']>

export interface EmitEvent {
  kind: 'emit'
  signal: Signal
  ok: boolean
  before: Stats
  after: Stats
}

/** A readiness evaluation, pass or overdue check handed to the ServiceReport. */
export interface OfferEvent {
  kind: 'offer'
  /** `ready` or the worker's stage. */
  slot: string
  what: 'ready' | 'pass' | 'overdue'
  state: string
  task?: number | undefined
  ok?: boolean | undefined
  value?: unknown
  durationMs?: number | undefined
  /** Emitter calls made during the offer: none or one. */
  emits: EmitEvent[]
  /** Suppressions the report counted itself (not the emitter). */
  suppressed: number
}

type Body =
  | { kind: 'abort' }
  | { kind: 'start' }
  | { kind: 'run-end'; error?: unknown }
  | { kind: 'pass-start'; task: number; n: number }
  | { kind: 'pass-end'; task: number; n: number; ok: boolean; value: unknown }
  | { kind: 'request'; id: number }
  | { kind: 'app-start'; id: number }
  | { kind: 'app-end'; id: number }
  | { kind: 'response'; id: number; status: number; body: string }
  | { kind: 'probe-start'; n: number }
  | { kind: 'probe-end'; n: number; ok: boolean }
  | { kind: 'sink'; line: string; failed: boolean }
  | OfferEvent
  | EmitEvent
export type Event = Body & { seq: number; t: number }
type Of<K extends Event['kind']> = Extract<Event, { kind: K }>

export interface SupervisorOptions {
  sink?: SinkKind | undefined
  mutant?: Mutant | undefined
  knobs?: Knobs | undefined
  log?: EventLog | undefined
}

export interface SupervisorRun {
  seed: bigint
  sink: SinkKind
  mutant?: Mutant | undefined
  plan: Plan
  hash: string
  steps: number
  virtualMs: number
  /** False when timers were still pending at the horizon. */
  finished: boolean
  events: Event[]
  /** Final emitter counters; undefined without diagnostics. */
  stats?: Stats | undefined
  /** Suppressions and drops counted outside any emitter call or report offer. */
  outside: { suppressed: number; dropped: number }
  /** Delay of every `after` the service asked its runtime for. */
  afters: number[]
  trips: number
  errors: string[]
}

/** The emitter, observed: each call's outcome and counters, and who counted what. */
class Observed extends Diagnostics {
  depth = 0

  constructor(
    sink: Sink,
    runtime: Pick<Runtime, 'clock' | 'scheduler'>,
    private readonly hooks: {
      emit(event: Omit<EmitEvent, 'kind'>): void
      counted(what: 'suppressed' | 'dropped'): void
    },
  ) {
    super(sink, runtime)
  }

  override emit(input: Signal) {
    const before = this.stats()
    this.depth++
    let ok = false

    try {
      ok = super.emit(input)
    } finally {
      this.depth--
    }

    this.hooks.emit({ signal: { ...input }, ok, before, after: this.stats() })
    return ok
  }

  override suppress() {
    if (!this.depth) this.hooks.counted('suppressed')

    super.suppress()
  }

  override drop() {
    if (!this.depth) this.hooks.counted('dropped')

    super.drop()
  }
}

/** Runs one seed with one sink; a mutant replaces the service's runtime port. */
export async function runSupervisor(
  seed: bigint,
  options: SupervisorOptions = {},
): Promise<SupervisorRun> {
  const kind = options.sink ?? 'healthy'
  const p = plan(seed, options.knobs)
  const sim = new Simulator({ seed, log: options.log ?? new EventLog() })
  const runtime = virtualRuntime(sim)
  const events: Event[] = []
  const errors: string[] = []
  const afters: number[] = []
  const outside = { suppressed: 0, dropped: 0 }
  // Let real work queued before the run (the module loader's own cache upkeep) finish before
  // the guard arms, so a trip is the run's own.
  await new Promise((resolve) => real.setImmediate(resolve))
  const tripped = trips().length
  const stop = new AbortController()
  let offer: OfferEvent | undefined
  const note = <B extends Body>(body: B) => {
    const event = { ...body, seq: events.length, t: sim.now }
    events.push(event as Event)
    return event
  }

  // First of all timers: at its instant the shutdown precedes every other step.
  sim.timer(p.abortAt, 'abort', () => {
    note({ kind: 'abort' })
    stop.abort()
  })

  const writes = stream(seed, 'workload').fork('sink')
  const wrote = (line: string, failed: boolean) => void note({ kind: 'sink', line, failed })
  const sinks: Record<Exclude<SinkKind, 'none'>, Sink> = {
    healthy: (line) => wrote(line, false),
    throwing: (line) => {
      wrote(line, true)
      throw new Error(sentinel)
    },
    rejecting: (line) => {
      wrote(line, true)
      return Promise.reject(new Error(sentinel))
    },
    hanging: (line) => {
      wrote(line, false)
      return new Promise<void>(() => {})
    },
    // Half-millisecond writes never tie with a service step.
    slow: (line) => {
      wrote(line, false)
      return new Promise<void>((resolve) => void sim.timer(0.5 + writes.int(150), 'sink', resolve))
    },
  }
  const diagnostics =
    kind === 'none'
      ? undefined
      : new Observed(sinks[kind], runtime, {
          emit(call) {
            const event = note({ kind: 'emit', ...call })
            offer?.emits.push(event)
          },
          counted(what) {
            if (offer && what === 'suppressed') offer.suppressed++
            else outside[what]++
          },
        })
  const ported = options.mutant ? mutants[options.mutant](runtime) : runtime
  const watched = scheduling(ported, {
    after(ms, run) {
      afters.push(ms)
      return ported.scheduler.after(ms, run)
    },
  })

  // Distinct unrelated records, a queue's worth per step: each step after the first runs once the
  // emitter drained the one before, at the same instant, so a burst fills the admission window.
  // The last step repeats the burst's first record, inside its admission window.
  let noise = 0
  const record = (status: number) =>
    diagnostics!.emit({ event: 'http', stage: 'request', outcome: 'ok', status })
  const burst = (count: number, first = 100 + (noise % 500)) => {
    const now = Math.min(count, spec.queue)

    for (let n = 0; n < now; n++) record(100 + (noise++ % 500))

    if (count > now) sim.timer(0, 'burst', () => burst(count - now, first))
    else record(first)
  }

  const wedged = p.stages.map(() => false)
  const counts = p.stages.map(() => 0)
  const workers = p.stages.map((_, task) => () => {
    const n = counts[task]!++
    const t = sim.now
    const wedge = task === p.wedge.task && !wedged[task] && t >= p.wedge.at && t < p.calmFrom
    wedged[task] ||= wedge

    // Fill the admission window that holds this pass's overdue check, so its first report is
    // refused and offered again 10 s later. Bursts half a millisecond off every service step
    // leave the check outside a full window only if records open windows exactly 58 s and 59 s
    // into the pass.
    if (wedge && diagnostics)
      for (const ahead of [1000.5, 0.5])
        sim.timer(spec.overdueMs - ahead, 'burst', () => burst(140))

    const pass = passScript(seed, p, task, n, t, wedge)
    note({ kind: 'pass-start', task, n })
    return new Promise<unknown>((resolve, reject) =>
      sim.timer(pass.ms, 'pass', () => {
        note({ kind: 'pass-end', task, n, ok: pass.ok, value: pass.value })

        if (pass.ok) resolve(pass.value)
        else reject(new Error(sentinel))
      }),
    )
  })
  let probes = 0
  const probe = () => {
    const n = probes++
    const answer = probeScript(seed, p, n, sim.now)
    note({ kind: 'probe-start', n })
    return new Promise<void>((resolve, reject) =>
      sim.timer(answer.ms, 'probe', () => {
        note({ kind: 'probe-end', n, ok: answer.ok })

        if (answer.ok) resolve()
        else reject(new Error(sentinel))
      }),
    )
  }
  const app = (request: Request) => {
    const id = Number(new URL(request.url).searchParams.get('id'))
    note({ kind: 'app-start', id })
    return new Promise<Response>((resolve) =>
      sim.timer(p.requests[id]!.appMs, 'app', () => {
        note({ kind: 'app-end', id })
        resolve(new Response('app'))
      }),
    )
  }
  const supervised = service(app, workers, probe, stop.signal, {
    runtime: watched,
    ...(diagnostics && { diagnostics }),
    stages: p.stages,
  })

  // Every report call is an offer; the emitter calls it makes attach to it.
  const report = supervised.report

  if (report) {
    const offered = <T>(body: Omit<OfferEvent, 'kind' | 'emits' | 'suppressed'>, work: () => T) => {
      offer = note({ kind: 'offer', emits: [], suppressed: 0, ...body })

      try {
        return work()
      } finally {
        offer = undefined
      }
    }
    const { ready, pass, overdue } = report
    report.ready = (state: Readiness, now: number, durationMs?: number) =>
      offered({ slot: 'ready', what: 'ready', state, durationMs }, () =>
        ready.call(report, state, now, durationMs),
      )
    report.pass = (task, ok, value, now, durationMs) => {
      const slot = p.stages[task]!
      const state = ok ? 'ok' : 'failed'
      return offered({ slot, what: 'pass', state, task, ok, value, durationMs }, () =>
        pass.call(report, task, ok, value, now, durationMs),
      )
    }
    report.overdue = (task, now, durationMs) =>
      offered({ slot: p.stages[task]!, what: 'overdue', state: 'overdue', task, durationMs }, () =>
        overdue.call(report, task, now, durationMs),
      )
  }

  for (const { at, count } of diagnostics ? p.bursts : [])
    sim.timer(at, 'burst', () => burst(count))

  sim.timer(p.startAt, 'start', () => {
    note({ kind: 'start' })
    sim.spawn('service', () => supervised.run()).then(
      () => note({ kind: 'run-end' }),
      (error: unknown) => note({ kind: 'run-end', error }),
    )
  })

  for (const request of p.requests)
    sim.timer(request.at, 'request', () => {
      note({ kind: 'request', id: request.id })
      sim
        .spawn(`request ${request.id}`, async () => {
          const url = `http://local${request.path}?id=${request.id}`
          const response = await supervised.fetch(new Request(url, { method: request.method }))
          const body = await response.text()
          note({ kind: 'response', id: request.id, status: response.status, body })
        })
        .catch((error: unknown) => errors.push(`request ${request.id}: ${String(error)}`))
    })

  // Every timer of the real code is done within seconds of the drain deadline.
  const summary = await sim.run({ until: p.abortAt + horizonMs })

  return {
    seed,
    sink: kind,
    mutant: options.mutant,
    plan: p,
    hash: sim.log.hash,
    steps: summary.steps,
    virtualMs: summary.now,
    finished: summary.stopped === 'idle',
    events,
    stats: diagnostics?.stats(),
    outside,
    afters,
    trips: trips().length - tripped,
    errors,
  }
}

/** Every sink behaviour on one seed, `none` first. */
export async function runVariants(seed: bigint, options: Omit<SupervisorOptions, 'sink'> = {}) {
  const out: SupervisorRun[] = []

  for (const sink of sinkKinds) out.push(await runSupervisor(seed, { ...options, sink }))

  return out
}

// ---------------------------------------------------------------------------------- the model

export interface Violation {
  property: string
  detail: string
}

const of = <K extends Event['kind']>(events: readonly Event[], kind: K) =>
  events.filter((e): e is Of<K> => e.kind === kind)

interface Pass {
  task: number
  n: number
  start: number
  startSeq: number
  end?: number
  endSeq?: number
  ok?: boolean
  value?: unknown
}

function passesOf(events: readonly Event[]) {
  const passes: Pass[] = []
  const open = new Map<string, Pass>()

  for (const e of events) {
    if (e.kind === 'pass-start') {
      const pass = { task: e.task, n: e.n, start: e.t, startSeq: e.seq }
      passes.push(pass)
      open.set(`${e.task}:${e.n}`, pass)
    } else if (e.kind === 'pass-end') {
      const pass = open.get(`${e.task}:${e.n}`)!
      Object.assign(pass, { end: e.t, endSeq: e.seq, ok: e.ok, value: e.value })
    }
  }

  return passes
}

const abortOf = (run: SupervisorRun) => of(run.events, 'abort')[0]

/** One pass at a time, backoff, the 1 s pause, and no pass after shutdown. */
function schedule(run: SupervisorRun): Violation[] {
  const out: Violation[] = []
  const v = (property: string, detail: string) => void out.push({ property, detail })
  const passes = passesOf(run.events)
  const abort = abortOf(run)
  const start = of(run.events, 'start')[0]
  const abortAt = run.plan.abortAt

  for (const [i, pass] of passes.entries()) {
    if (pass.end === undefined) v('one pass at a time', `pass ${pass.task}:${pass.n} never ended`)

    const next = passes[i + 1]

    if (next && (pass.endSeq ?? Infinity) > next.startSeq)
      v('one pass at a time', `${next.task}:${next.n} started before ${pass.task}:${pass.n} ended`)

    if (abort && pass.startSeq > abort.seq)
      v('pause', `pass ${pass.task}:${pass.n} started at ${pass.start} after shutdown`)
  }

  // Loop time in [from, to) spent outside every pass. Passes are disjoint and in order.
  const idle = (from: number, to: number) => {
    let lo = 0

    for (let hi = passes.length; lo < hi; ) {
      const mid = (lo + hi) >> 1

      if ((passes[mid]!.end ?? Infinity) <= from) lo = mid + 1
      else hi = mid
    }

    let left = to - from

    for (let i = lo; i < passes.length && passes[i]!.start < to; i++)
      left -= Math.max(0, Math.min(to, passes[i]!.end ?? to) - Math.max(from, passes[i]!.start))

    return left
  }

  for (const task of run.plan.stages.keys()) {
    const own = passes.filter((p) => p.task === task)
    let failures = 0
    let due = start?.t ?? Infinity

    for (let k = 0; k <= own.length; k++) {
      const next = own[k]

      if (next && next.start < due)
        v('backoff', `task ${task} pass ${k} at ${next.start}, due ${due}, ${failures} failures`)

      const until = next?.start ?? abortAt

      if (due < until && idle(due, until) > spec.pauseMs)
        v('pause', `task ${task} due at ${due} ${next ? `started ${next.start}` : 'never started'}`)

      if (!next || next.end === undefined) break

      failures = next.ok ? 0 : failures + 1
      due = next.end + Math.min(spec.maxBackoffS, 2 ** failures) * 1000
    }
  }

  return out
}

interface Expected {
  status: number
  body: string
  t: number
}

interface ReadinessState {
  t: number
  state: string
  durationMs?: number | undefined
}

/**
 * Replays the requests against the passes as they happened: the status, body and time of every
 * response, and the readiness states reported, in order.
 */
function gate(run: SupervisorRun) {
  const out: Violation[] = []
  const v = (property: string, detail: string) => void out.push({ property, detail })
  const { plan: p, seed } = run
  const tasks = p.stages.map(() => ({ success: undefined as number | undefined, failed: false }))
  const expected = new Map<number, Expected>()
  const states: ReadinessState[] = []
  const toApp = new Set<number>()
  const probeStarts = new Map(of(run.events, 'probe-start').map((e) => [e.n, e]))
  let probing: { n: number; id: number; start: number; ok: boolean; ms: number } | undefined
  let probes = 0
  let aborted = false
  let firstHealthy = false
  let active = 0
  const healthy = (t: number) =>
    !aborted &&
    tasks.length > 0 &&
    tasks.every((k) => k.success !== undefined && k.success > t - spec.freshMs && !k.failed)
  const app = (id: number, t: number) => {
    active++
    toApp.add(id)
    expected.set(id, { status: 200, body: 'app', t: t + p.requests[id]!.appMs })
  }
  const answer = (id: number, status: number, t: number) =>
    expected.set(id, { status, body: '', t })
  const report = (t: number, state: string, durationMs?: number) => {
    if (!aborted) states.push({ t, state, durationMs })
  }

  for (const e of run.events) {
    if (e.kind === 'abort') aborted = true
    else if (e.kind === 'pass-end') {
      tasks[e.task]!.failed = !e.ok

      if (e.ok) tasks[e.task]!.success = e.t
    } else if (e.kind === 'app-end') active--
    else if (e.kind === 'request') {
      const { id, path, method } = p.requests[e.id]!
      const readiness = path === readyPath

      if (aborted || active >= spec.inFlight) answer(id, 503, e.t)
      else if (!readiness && firstHealthy) app(id, e.t)
      else if ((readiness && method !== 'GET') || probing) answer(id, 503, e.t)
      else if (!healthy(e.t)) {
        report(e.t, 'pass_unhealthy')
        answer(id, 503, e.t)
      } else {
        const n = probes++
        const script = probeScript(seed, p, n, e.t)
        probing = { n, id, start: e.t, ...script }

        if (probeStarts.get(n)?.t !== e.t) v('gate', `probe ${n} for request ${id} not at ${e.t}`)

        // The 2 s deadline answers first; shutdown precedes every step of its instant.
        if (script.ms > spec.probeMs) {
          const t = e.t + spec.probeMs
          answer(id, 503, t)

          if (p.abortAt > t) states.push({ t, state: 'probe_timeout', durationMs: spec.probeMs })
        }
      }
    } else if (e.kind === 'probe-end') {
      const current = probing

      if (!current || current.n !== e.n || e.t !== current.start + current.ms) {
        v('gate', `probe ${e.n} settled at ${e.t}, unexpected`)
        continue
      }

      probing = undefined

      if (current.ms > spec.probeMs) continue

      const durationMs = e.t - current.start

      if (!e.ok) {
        report(e.t, 'probe_refused', durationMs)
        answer(current.id, 503, e.t)
      } else if (!healthy(e.t)) {
        report(e.t, 'pass_unhealthy', durationMs)
        answer(current.id, 503, e.t)
      } else {
        firstHealthy = true
        report(e.t, 'ready', durationMs)

        if (p.requests[current.id]!.path === readyPath) answer(current.id, 204, e.t)
        else app(current.id, e.t)
      }
    }
  }

  const responses = new Map(of(run.events, 'response').map((e) => [e.id, e]))

  for (const request of p.requests) {
    const want = expected.get(request.id)
    const got = responses.get(request.id)
    const seen = got && { status: got.status, body: got.body, t: got.t }

    if (!isDeepStrictEqual(seen, want))
      v(
        'gate',
        `${request.method} ${request.path} #${request.id} at ${request.at}: ` +
          `got ${JSON.stringify(seen)}, model ${JSON.stringify(want)}`,
      )
  }

  const reached = new Set(of(run.events, 'app-start').map((e) => e.id))

  if (!isDeepStrictEqual(reached, toApp))
    v('gate', `the app saw ${[...reached].join(',')}, the model routed ${[...toApp].join(',')}`)

  if (run.sink !== 'none') {
    const reported = of(run.events, 'offer')
      .filter((o) => o.slot === 'ready')
      .map((o) => ({ t: o.t, state: o.state, durationMs: o.durationMs }))
    const sorted = states.sort((a, b) => a.t - b.t)
    const length = Math.max(sorted.length, reported.length)
    const at = Array.from({ length }, (_, i) => i).find(
      (i) => !isDeepStrictEqual(sorted[i], reported[i]),
    )

    if (at !== undefined)
      v(
        'readiness states',
        `state ${at}: reported ${JSON.stringify(reported[at])}, model ` +
          `${JSON.stringify(sorted[at])} (${reported.length} reported, ${sorted.length} modelled)`,
      )
  }

  return { violations: out, expected }
}

interface Slot {
  reported?: string
  reportedAt: number
  windowAt: number
  exported: Set<string>
}

const key = (s: Signal) =>
  JSON.stringify([s.event, s.stage, s.outcome, s.cause, s.progress, s.status, s.capability])

const signalOf = (s: Signal) => ({
  event: s.event,
  stage: s.stage,
  outcome: s.outcome,
  cause: s.cause,
  progress: s.progress,
  status: s.status,
  durationMs: s.durationMs,
})

/**
 * The report's coalescing, from its contract: within a 10 s window a slot exports each state at
 * most once; an unchanged state already admitted repeats only after 300 s; a held or refused
 * record leaves the slot unchanged. Checks each offer's emitter call (or its absence) and the
 * suppressions the report counts, using the emitter's own answers, and returns the outcome.
 */
function admit(
  slot: Slot,
  offer: OfferEvent & { t: number },
  signal: Signal,
  v: (detail: string) => void,
): 'emitted' | 'current' | 'refused' {
  const failed = signal.outcome === 'failed'
  const at = `${offer.slot} ${offer.state} at ${offer.t}`

  if (offer.state === slot.reported && offer.t - slot.reportedAt < spec.reminderMs) {
    if (offer.emits.length || offer.suppressed !== (failed ? 1 : 0))
      v(`${at}: unchanged within 300 s, yet ${offer.emits.length} emits, ${offer.suppressed} held`)

    return 'current'
  }

  if (offer.t - slot.windowAt >= spec.windowMs) {
    slot.windowAt = offer.t
    slot.exported.clear()
  }

  if (slot.exported.has(offer.state)) {
    if (offer.emits.length || offer.suppressed !== 1)
      v(`${at}: exported in this window, yet ${offer.emits.length} emits, ${offer.suppressed} held`)

    return 'refused'
  }

  const [emit, ...more] = offer.emits

  if (!emit || more.length || offer.suppressed) {
    v(`${at}: ${offer.emits.length} emits and ${offer.suppressed} held, model one emit`)
    return 'refused'
  }

  if (!isDeepStrictEqual(signalOf(emit.signal), signalOf(signal)))
    v(`${at}: emitted ${JSON.stringify(emit.signal)}, model ${JSON.stringify(signal)}`)

  if (!emit.ok) return 'refused'

  slot.reported = offer.state
  slot.reportedAt = offer.t
  slot.exported.add(offer.state)
  return 'emitted'
}

const emptySlot = (): Slot => ({ reportedAt: 0, windowAt: 0, exported: new Set() })

/** Overdue offers and every slot's coalescing, against the model. */
function coalescing(run: SupervisorRun): Violation[] {
  const out: Violation[] = []
  const offers = of(run.events, 'offer')

  // Readiness: the states as reported (the gate checks them against its own model).
  const readiness = emptySlot()

  for (const offer of offers.filter((o) => o.slot === 'ready')) {
    const failed = offer.state !== 'ready'
    const signal: Signal = {
      event: 'service',
      stage: 'ready',
      outcome: failed ? 'failed' : 'ok',
      cause: failed ? (offer.state as Signal['cause']) : undefined,
      durationMs: offer.durationMs,
    }
    admit(readiness, offer, signal, (detail) => out.push({ property: 'coalescing', detail }))
  }

  // Workers: each pass ends in one offer; while pending past 60 s it is offered as overdue, and
  // again every 10 s only while refused.
  const passes = passesOf(run.events)

  for (const [task, stage] of run.plan.stages.entries()) {
    const seen = offers.filter((o) => o.task === task)
    const slot = emptySlot()
    let advanced = false
    let k = 0
    const next = (what: string, t: number, durationMs: number) => {
      const offer = seen[k++]

      if (offer?.what === what && offer.t === t && offer.durationMs === durationMs) return offer

      out.push({
        property: what === 'overdue' || offer?.what === 'overdue' ? 'overdue' : 'coalescing',
        detail:
          `${stage} offer ${k - 1}: ${offer ? `${offer.what} at ${offer.t}` : 'none'}, ` +
          `model ${what} at ${t} after ${durationMs} ms`,
      })
      return undefined
    }
    const v = (detail: string) => void out.push({ property: 'coalescing', detail })

    tracking: for (const pass of passes.filter((p) => p.task === task)) {
      if (pass.end === undefined) break

      for (let t = pass.start + spec.overdueMs; t < pass.end; t += spec.retryMs) {
        const offer = next('overdue', t, t - pass.start)

        if (!offer) break tracking

        const signal: Signal = {
          event: 'service',
          stage,
          outcome: 'failed',
          cause: 'overdue',
          durationMs: t - pass.start,
        }

        if (admit(slot, offer, signal, v) !== 'refused') break
      }

      const offer = next('pass', pass.end, pass.end - pass.start)

      if (!offer) break

      if (!pass.ok) {
        advanced = false
        const { durationMs } = offer
        admit(slot, offer, { event: 'service', stage, outcome: 'failed', durationMs }, v)
        continue
      }

      const progress =
        stage !== 'worker_scan' || typeof pass.value !== 'boolean'
          ? 'unreported'
          : pass.value
            ? 'advanced'
            : 'none'
      advanced ||= progress === 'advanced'
      const signal: Signal = {
        event: 'service',
        stage,
        outcome: 'ok',
        progress: progress === 'unreported' ? progress : advanced ? 'advanced' : 'none',
        durationMs: offer.durationMs,
      }

      if (admit(slot, offer, signal, v) === 'emitted') advanced = false
    }

    if (k < seen.length)
      out.push({ property: 'overdue', detail: `${stage}: ${seen.length - k} more offers` })
  }

  return out
}

/** Model-free consequences of coalescing, each slot on its own. */
function slots(run: SupervisorRun): Violation[] {
  const out: Violation[] = []
  const offers = of(run.events, 'offer')
  const saturates = run.sink === 'hanging'
  const slack = run.sink === 'slow' ? 10_000 : 0

  for (const name of ['ready', ...run.plan.stages]) {
    const own = offers.filter((o) => o.slot === name)
    const admitted = own.filter((o) => o.emits[0]?.ok)
    const reached = new Set<string>()

    for (const [i, offer] of own.entries()) {
      // The first offer of each state reaches the emitter.
      if (!reached.has(offer.state) && !offer.emits.length)
        out.push({
          property: 'every state reaches the emitter',
          detail: `${name} ${offer.state} first offered at ${offer.t} without an emitter call`,
        })

      reached.add(offer.state)

      // Refused by the emitter: the next offer of the state reaches it again.
      if (offer.emits[0] && !offer.emits[0].ok) {
        const again = own.slice(i + 1).find((o) => o.state === offer.state)

        if (again && !again.emits.length)
          out.push({
            property: 'refused records are offered again',
            detail: `${name} ${offer.state} refused at ${offer.t}, held at ${again.t}`,
          })
      }
    }

    // An unchanged state is admitted again only after 300 s, and then it is.
    for (const [i, a] of admitted.entries()) {
      const b = admitted[i + 1]

      if (b && b.state === a.state && b.t - a.t < spec.reminderMs)
        out.push({
          property: 'reminder',
          detail: `${name} ${a.state} admitted at ${a.t} and again at ${b.t}`,
        })

      // Unchanged, it is offered again after 300 s; allow the emitter a second to admit it.
      const changed = own.find((o) => o.t > a.t && o.state !== a.state)
      const due = a.t + spec.reminderMs + spec.admissionMs + slack
      const by = own.find((o) => o.t >= due && (!changed || o.t < changed.t))

      if (!saturates && by && (!b || b.t > by.t))
        out.push({
          property: 'reminder',
          detail: `${name} ${a.state} admitted at ${a.t}, unchanged since, not reminded by ${by.t}`,
        })
    }

    // After the last change of state, the latest state is admitted within one window (plus up
    // to a second of emitter admission and two evaluation gaps).
    const before = own.filter((o) => o.t < run.plan.abortAt)
    const last = before.at(-1)

    if (!last || saturates) continue

    let changed = before.length - 1

    while (changed > 0 && before[changed - 1]!.state === last.state) changed--

    const change = before[changed]!
    const after = before.filter((o) => o.t >= change.t)
    const gap = Math.max(0, ...after.slice(1).map((o, i) => o.t - after[i]!.t))
    const deadline = change.t + spec.windowMs + spec.admissionMs + 2 * gap + slack
    const shown = admitted.filter((o) => o.t <= deadline).at(-1)

    if (deadline < run.plan.abortAt && shown?.state !== last.state)
      out.push({
        property: 'latest state follows',
        detail:
          `${name} settled on ${last.state} at ${change.t}; at ${deadline} the last admitted ` +
          `state was ${shown ? `${shown.state} (${shown.t})` : 'none'}`,
      })
  }

  return out
}

/** The emitter's queue, admission window and accounting, and what reaches the sink. */
function emitter(run: SupervisorRun): Violation[] {
  const out: Violation[] = []
  const v = (property: string, detail: string) => void out.push({ property, detail })
  const emits = of(run.events, 'emit')
  const lines = of(run.events, 'sink')
  const offers = of(run.events, 'offer')
  const instant = ['healthy', 'throwing', 'rejecting'].includes(run.sink)
  const seen = new Set<string>()
  const admitted: Of<'emit'>[] = []
  let until = 0
  let suppressed = 0
  let dropped = 0
  let instantAt = -1
  let earlier = 0

  for (const e of emits) {
    if (e.t >= until) {
      until = e.t + spec.admissionMs
      seen.clear()
    }

    const k = key(e.signal)
    const duplicate = seen.size >= spec.admissionKeys || seen.has(k)
    const full = !duplicate && e.before.queued >= spec.queue
    const delta = {
      suppressed: e.after.suppressed - e.before.suppressed,
      dropped: e.after.dropped - e.before.dropped,
      queued: e.after.queued - e.before.queued,
    }
    const want = duplicate
      ? { suppressed: 1, dropped: 0, queued: 0 }
      : full
        ? { suppressed: 0, dropped: 1, queued: 0 }
        : { suppressed: 0, dropped: 0, queued: 1 }

    if (e.ok !== (!duplicate && !full) || !isDeepStrictEqual(delta, want))
      v(
        'emitter accounting',
        `${k} at ${e.t}: ok ${e.ok} ${JSON.stringify(delta)}, model ${JSON.stringify(want)}`,
      )

    if (e.after.queued > spec.queue) v('emitter accounting', `queue ${e.after.queued} at ${e.t}`)

    // A sink that settles at once leaves nothing queued from an earlier instant.
    if (e.t !== instantAt) {
      instantAt = e.t
      earlier = 0
    }

    if (instant && e.before.queued > earlier)
      v('emitter accounting', `${e.before.queued} queued at ${e.t}, ${earlier} admitted then`)

    suppressed += want.suppressed
    dropped += want.dropped

    if (e.ok) {
      seen.add(k)
      admitted.push(e)
      earlier++
    }
  }

  const failures = lines.filter((l) => l.failed).length
  const held = offers.reduce((n, o) => n + o.suppressed, 0)
  const stats = run.stats!
  const want = {
    suppressed: suppressed + held,
    dropped: dropped + failures,
    queued: run.sink === 'hanging' ? Math.max(0, admitted.length - 1) : 0,
  }

  if (!isDeepStrictEqual(stats, want) || run.outside.suppressed || run.outside.dropped !== failures)
    v(
      'emitter accounting',
      `final ${JSON.stringify(stats)}, model ${JSON.stringify(want)}; counted outside the ` +
        `emitter ${JSON.stringify(run.outside)} with ${failures} failed writes`,
    )

  const written = run.sink === 'hanging' ? admitted.slice(0, 1) : admitted

  if (lines.length !== written.length)
    v('emitter accounting', `${lines.length} lines written, ${written.length} expected`)

  for (const [i, { line }] of lines.entries()) {
    const accepted = reconstruct(Buffer.from(line))

    if (line.includes(sentinel) || line.includes('privateResult'))
      v('export schema', `a private value was exported: ${line}`)

    if (!accepted || !isDeepStrictEqual(JSON.parse(accepted), JSON.parse(line))) {
      v('export schema', `the collector schema changed or refused ${line}`)
      continue
    }

    const signal = written[i]?.signal
    const record = JSON.parse(line)
    delete record.suppressed
    delete record.dropped
    const want =
      signal &&
      Object.fromEntries(
        Object.entries({
          ...signalOf(signal),
          durationMs:
            signal.durationMs === undefined
              ? undefined
              : Math.min(600_000, Math.round(signal.durationMs)),
        }).filter(([, value]) => value !== undefined),
      )

    if (!isDeepStrictEqual(record, want))
      v('emitter accounting', `line ${i} ${line.trim()} is not the record ${JSON.stringify(want)}`)
  }

  return out
}

/**
 * Shutdown: the drain starts when the loop stops (at the shutdown, or when the pass pending then
 * ends), waits for every request admitted before it, is forced at 5 s, and finishes once every
 * handler and probe settled. Listen comes first and the drain record last.
 */
function drain(run: SupervisorRun, expected: Map<number, Expected>): Violation[] {
  const out: Violation[] = []
  const v = (detail: string) => void out.push({ property: 'drain', detail })
  const { plan: p } = run
  const passes = passesOf(run.events)
  const pending = passes.filter((x) => x.start < p.abortAt && (x.end ?? Infinity) >= p.abortAt)
  const stopped = Math.max(p.abortAt, ...pending.map((x) => x.end ?? Infinity))
  const answered = Math.max(
    stopped,
    ...p.requests.filter((r) => r.at < p.abortAt).map((r) => expected.get(r.id)?.t ?? Infinity),
  )
  const forced = answered > stopped + spec.drainMs
  const settled = Math.max(
    forced ? stopped + spec.drainMs : answered,
    ...of(run.events, 'app-end').map((e) => e.t),
    ...of(run.events, 'probe-end').map((e) => e.t),
  )
  const end = of(run.events, 'run-end')

  if (end.length !== 1 || end[0]!.t !== settled || end[0]!.error !== undefined)
    v(`run ended ${JSON.stringify(end.map((e) => [e.t, String(e.error ?? '')]))}, model ${settled}`)

  const responses = new Map(of(run.events, 'response').map((e) => [e.id, e]))

  for (const request of p.requests) {
    const response = responses.get(request.id)
    const inFlight = request.at < p.abortAt && (response?.t ?? Infinity) > p.abortAt
    const own =
      request.path === readyPath ? { status: 503, body: '' } : { status: 200, body: 'app' }

    if (inFlight && (response?.status !== own.status || response.body !== own.body))
      v(`request ${request.id} in flight at shutdown got ${response?.status} ${response?.body}`)

    if (request.at > p.abortAt && response?.status !== 503)
      v(`request ${request.id} after shutdown got ${response?.status}`)
  }

  if (run.sink === 'none') return out

  const lifecycle = of(run.events, 'emit').filter(
    (e) =>
      e.signal.event === 'service' && (e.signal.stage === 'listen' || e.signal.stage === 'drain'),
  )
  const records = lifecycle.map((e) => [e.signal.stage, e.signal.outcome, e.t, e.signal.durationMs])
  const want = [
    ['listen', 'ok', p.startAt, 0],
    ['drain', forced ? 'failed' : 'ok', settled, settled - stopped],
  ]

  if (!isDeepStrictEqual(records, want))
    v(`lifecycle ${JSON.stringify(records)}, model ${JSON.stringify(want)}`)

  const service = of(run.events, 'emit').filter((e) => e.signal.event === 'service')
  const first = passesOf(run.events)[0]

  if (service.at(-1)?.signal.stage !== 'drain') v('the drain is not the last service record')

  if (first && lifecycle[0] && lifecycle[0].seq > first.startSeq) v('a pass started before listen')

  return out
}

/** Every property of one run. */
export function violations(run: SupervisorRun): Violation[] {
  const { violations: gated, expected } = gate(run)
  const out = [...schedule(run), ...gated, ...drain(run, expected)]

  if (run.sink === 'none') {
    // Without diagnostics: no overdue watch, only the probe and drain deadlines.
    const extra = run.afters.filter((ms) => ms !== 2000 && ms !== 5000)

    if (extra.length)
      out.push({ property: 'no report timers', detail: `timers of ${extra.join(', ')} ms` })
  } else out.push(...coalescing(run), ...slots(run), ...emitter(run))

  if (!run.finished)
    out.push({ property: 'liveness', detail: `timers pending ${horizonMs} ms after shutdown` })

  if (run.trips) out.push({ property: 'C2', detail: `${run.trips} real clock or timer calls` })

  for (const error of run.errors) out.push({ property: 'errors', detail: error })

  return out
}

/** Behaviours a run with diagnostics must exercise somewhere, so no property holds vacuously. */
export const featureNames = [
  '204',
  '200 from the app',
  '503 before run',
  '503 non-GET readiness',
  '503 concurrent evaluation',
  '503 past 64 in flight',
  '503 after shutdown',
  'in flight at shutdown',
  'pass_unhealthy',
  'probe_refused',
  'probe_timeout',
  'failure streak',
  'overdue retried',
  'held in its window',
  'refused by the emitter',
  'reminder',
] as const

/** The features one run exercised, read from its events. */
export function features(run: SupervisorRun): Set<string> {
  const seen = new Set<string>()
  const p = run.plan
  const responses = new Map(of(run.events, 'response').map((e) => [e.id, e]))
  const failures = p.stages.map(() => 0)
  let probing = 0
  let active = 0

  for (const e of run.events) {
    if (e.kind === 'probe-start') probing++
    else if (e.kind === 'probe-end') probing--
    else if (e.kind === 'app-start') active++
    else if (e.kind === 'app-end') active--
    else if (e.kind === 'pass-end') {
      failures[e.task] = e.ok ? 0 : failures[e.task]! + 1

      if (failures[e.task]! >= 3) seen.add('failure streak')
    } else if (e.kind === 'request') {
      const { at, path, method } = p.requests[e.id]!
      const response = responses.get(e.id)

      if (response?.status !== 503 || response.t !== at) continue

      if (at < p.startAt) seen.add('503 before run')
      else if (at >= p.abortAt) seen.add('503 after shutdown')
      else if (active >= spec.inFlight) seen.add('503 past 64 in flight')
      else if (path === readyPath && method !== 'GET') seen.add('503 non-GET readiness')
      else if (path === readyPath && probing) seen.add('503 concurrent evaluation')
    } else if (e.kind === 'response') {
      if (e.status === 204) seen.add('204')
      else if (e.status === 200) seen.add('200 from the app')

      if (p.requests[e.id]!.at < p.abortAt && e.t > p.abortAt) seen.add('in flight at shutdown')
    } else if (e.kind === 'offer') {
      if (e.slot === 'ready' && e.state !== 'ready') seen.add(e.state)

      if (e.what === 'overdue' && (e.durationMs ?? 0) > spec.overdueMs) seen.add('overdue retried')

      // An unchanged success is never counted; held, it was exported earlier in its window.
      if (e.emits[0] && !e.emits[0].ok) seen.add('refused by the emitter')
      else if (!e.emits.length && e.suppressed && (e.state === 'ok' || e.state === 'ready'))
        seen.add('held in its window')
    }
  }

  for (const name of ['ready', ...p.stages]) {
    const admitted = of(run.events, 'offer').filter((o) => o.slot === name && o.emits[0]?.ok)

    if (admitted.some((o, i) => i > 0 && admitted[i - 1]!.state === o.state)) seen.add('reminder')
  }

  return seen
}

/** What a caller sees: every pass and every response. */
export function visible(run: SupervisorRun) {
  return {
    passes: passesOf(run.events).map((p) => [p.task, p.n, p.start, p.end, p.ok]),
    responses: of(run.events, 'response').map((e) => [e.id, e.status, e.t]),
  }
}

/** Diagnostics observe and never decide: `run` behaves exactly as `base` (no diagnostics). */
export function isolation(base: SupervisorRun, run: SupervisorRun): Violation[] {
  const a = visible(base)
  const b = visible(run)
  const out: Violation[] = []

  for (const what of ['passes', 'responses'] as const) {
    const i = a[what].findIndex((x, i) => !isDeepStrictEqual(x, b[what][i]))

    if (i >= 0 || a[what].length !== b[what].length)
      out.push({
        property: 'isolation',
        detail:
          `${run.sink}: ${what} ${i} ${JSON.stringify(b[what][i])}, without diagnostics ` +
          `${JSON.stringify(a[what][i])}`,
      })
  }

  return out
}

/** The replay of one run, for failure messages. */
export const replay = (seed: bigint, sink: SinkKind, mutant?: Mutant) =>
  `runSupervisor(${seed}n, { sink: '${sink}'${mutant ? `, mutant: '${mutant}'` : ''} }) in ` +
  'sim/supervisor.ts'

// ---------------------------------------------------------------------- a refused bind

/**
 * An intake that refuses to open, as a bind refused by the host: `listen` is reported failed,
 * no drain follows, the intake's own error reaches the caller, and no pass ever starts.
 */
export async function refusedBind(seed: bigint): Promise<Violation[]> {
  const sim = new Simulator({ seed })
  const runtime = virtualRuntime(sim)
  const records: string[] = []
  const refusal = new Error(sentinel)
  const stop = new AbortController()
  let passes = 0
  let outcome: unknown = 'pending'
  const stages = [...workerStages].slice(0, 1 + sim.random.workload.int(workerStages.length))
  const diagnostics = new Diagnostics((line) => void records.push(line), runtime)
  const intake: Intake = {
    open: () => Promise.reject(refusal),
    close: async () => {},
    force: () => {},
  }
  const supervised = service(
    () => new Response('app'),
    stages.map(() => async () => void passes++),
    async () => {},
    stop.signal,
    { runtime, diagnostics, stages },
  )
  sim.timer(1 + sim.random.workload.int(1000), 'start', () => {
    supervised.run(intake).then(
      () => (outcome = 'resolved'),
      (error: unknown) => (outcome = error),
    )
  })
  await sim.run()
  const lines = records.map((line) => {
    const { stage, outcome } = JSON.parse(line)
    return `${stage}:${outcome}`
  })
  const out: Violation[] = []

  if (outcome !== refusal)
    out.push({ property: 'listen', detail: `run ended with ${String(outcome)}` })

  if (!isDeepStrictEqual(lines, ['listen:failed']) || passes)
    out.push({ property: 'listen', detail: `records ${lines.join(' ')}, ${passes} passes` })

  return out
}
