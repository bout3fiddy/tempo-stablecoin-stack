// The deterministic core of the simulator (S3). Every boundary where async work
// completes registers a pending completion: a virtual timer, a database statement, a chain RPC, an
// inbound request or real external work (scheduler.external). The loop
//   1. drains the JavaScript job queue until quiescent (no statement is running then: the storage
//      layer returns from a step only once each sent statement has finished or waits on a lock);
//   2. waits for every pending external work to settle, and offers each outcome as a ready
//      completion in call order;
//   3. chooses the next completion with the scheduling stream: a ready completion, or the earliest
//      timer, which advances virtual time;
//   4. resolves it, and repeats.
// Real event-loop primitives are allowed only inside sim/, and the C2 guard (guard.ts) makes them
// throw for everyone else while a run is active. Same seed, same order of completions.
import { AsyncLocalStorage } from 'node:async_hooks'
import { arm, real } from './guard.ts'
import { EventLog, digest, type Field } from './log.ts'
import { streams, type Streams } from './random.ts'

export interface Completion {
  /** Deterministic name for the log, e.g. `send tx3#2`. */
  readonly label: string
  /** Resolves the boundary. Settle simulated promises last: nothing may run after them. */
  run(): void | Promise<void>
}

export interface TimerHandle {
  readonly seq: number
  readonly due: number
  readonly cancelled: boolean
  cancel(): void
}

interface TimerEntry extends TimerHandle {
  label: string
  fire: () => void | Promise<void>
  weak: boolean
  cancelled: boolean
}

export interface SimulatorOptions {
  seed: bigint
  log?: EventLog
  /**
   * Probability that the earliest future timer competes with ready completions at a step. Zero
   * (the default) advances virtual time only when nothing else can run, so a statement never
   * appears slower than a timer; S5 raises it to model slow I/O.
   */
  timerRace?: number
  /** Arm the C2 guard (guard.ts) while `run` is active. Default true. */
  guard?: boolean
  /** Real milliseconds external work may take before the run fails (it waited on the runtime). */
  externalLimitMs?: number
  /**
   * Picks the completion at every step in place of the scheduling stream (S7: replaying a forced
   * schedule, exhaustive enumeration, coverage-guided mutation). Without it the stream draws once
   * per step that has more than one candidate. With `timerRace` above zero, whether a future
   * timer competes is still drawn from the scheduling stream.
   */
  choose?: Chooser
}

interface External {
  label: string
  settled: Promise<void>
  deliver(): void
}

/** The candidates of one step. */
export interface Choice {
  /** Ready completions in registration order, then the competing timer, if any. */
  readonly labels: readonly string[]
  /** Index of the timer among `labels`, or -1. */
  readonly timer: number
  /** Picking the timer advances virtual time. */
  readonly advances: boolean
}

/** Returns an index into `choice.labels`. */
export type Chooser = (choice: Choice) => number

export interface RunLimits {
  /** Do not advance virtual time past this many milliseconds. */
  until?: number
  maxSteps?: number
}

export interface RunSummary {
  steps: number
  now: number
  stopped: 'idle' | 'horizon'
}

const quiet = () => new Promise<void>((resolve) => real.setImmediate(resolve))

function before(a: TimerEntry, b: TimerEntry) {
  return a.due < b.due || (a.due === b.due && a.seq < b.seq)
}

/** Binary min-heap on (due, seq). */
class TimerQueue {
  #items: TimerEntry[] = []

  get size() {
    return this.#items.length
  }

  push(entry: TimerEntry) {
    const items = this.#items
    items.push(entry)
    let i = items.length - 1

    while (i > 0) {
      const parent = (i - 1) >> 1

      if (!before(items[i]!, items[parent]!)) break
      ;[items[i], items[parent]] = [items[parent]!, items[i]!]
      i = parent
    }
  }

  peek(): TimerEntry | undefined {
    while (this.#items[0]?.cancelled) this.pop()

    return this.#items[0]
  }

  pop(): TimerEntry | undefined {
    const items = this.#items
    const top = items[0]
    const last = items.pop()

    if (!top || !last || top === last) return top

    items[0] = last
    let i = 0

    for (;;) {
      const l = 2 * i + 1
      const r = l + 1
      let m = i

      if (l < items.length && before(items[l]!, items[m]!)) m = l

      if (r < items.length && before(items[r]!, items[m]!)) m = r

      if (m === i) break
      ;[items[i], items[m]] = [items[m]!, items[i]!]
      i = m
    }

    return top
  }
}

export class Simulator {
  readonly seed: bigint
  readonly random: Streams
  readonly log: EventLog
  /** Virtual milliseconds since the start of the run. */
  now = 0
  step = 0
  readonly #ready = new Map<number, Completion>()
  readonly #timers = new TimerQueue()
  readonly #actors = new AsyncLocalStorage<string>()
  /**
   * Probability that the earliest future timer competes with ready completions at a step
   * (SimulatorOptions.timerRace). Mutable so a fault plan can raise it and heal it (S5).
   */
  timerRace: number
  /**
   * Fault injection (S5, sim/faults.ts): consulted once before each choice while anything can
   * run. A returned completion runs as that step instead of a scheduled one, which stays pending.
   */
  inject: (() => Completion | undefined) | undefined
  readonly #guard: boolean
  readonly #externalLimitMs: number
  /** External work started and not yet offered, in call order. */
  readonly #external: External[] = []
  readonly #choose: Chooser | undefined
  /** Timers registered or cancelled so far: a step that changes it touched the timer queue. */
  timerChanges = 0
  #nextId = 0
  #timerSeq = 0
  #externalSeq = 0
  #strong = 0
  #running = false

  constructor(options: SimulatorOptions) {
    this.seed = options.seed
    this.random = streams(options.seed)
    this.log = options.log ?? new EventLog()
    this.timerRace = options.timerRace ?? 0
    this.#guard = options.guard ?? true
    this.#externalLimitMs = options.externalLimitMs ?? 30_000
    this.#choose = options.choose
  }

  record(kind: string, data: Record<string, Field> = {}) {
    this.log.record(this.step, this.now, kind, data)
  }

  /** Name of the simulated actor whose code is running, for log attribution. */
  actor(): string {
    return this.#actors.getStore() ?? '-'
  }

  /** Registers a ready completion. The returned function withdraws it. */
  ready(completion: Completion): () => void {
    const id = this.#nextId++
    this.#ready.set(id, completion)
    return () => void this.#ready.delete(id)
  }

  /**
   * Registers a virtual timer. Timers fire in (due, registration) order whatever the scheduling
   * choices. A weak timer (an abandoned timeout signal) does not keep the run alive.
   */
  timer(
    delay: number,
    label: string,
    fire: () => void | Promise<void>,
    options: { weak?: boolean } = {},
  ): TimerHandle {
    if (!Number.isFinite(delay) || delay < 0) throw new RangeError(`invalid delay ${delay}`)

    const weak = options.weak ?? false
    this.timerChanges++
    const entry: TimerEntry = {
      seq: this.#timerSeq++,
      due: this.now + delay,
      label,
      fire,
      weak,
      cancelled: false,
      cancel: () => {
        if (entry.cancelled) return

        entry.cancelled = true
        this.timerChanges++

        if (!weak) this.#strong--
      },
    }

    if (!weak) this.#strong++

    this.#timers.push(entry)
    return entry
  }

  /**
   * Real asynchronous work (scheduler.external): it starts now and counts as in flight. Before
   * its next choice the loop waits for it to settle, then offers the outcome as a ready
   * completion, so the caller resumes at a step the seed chooses, never when the real work
   * happened to finish. Only the outcome's kind is logged: the value is the caller's business.
   */
  external<T>(label: string, work: () => Promise<T>): Promise<T> {
    const seq = ++this.#externalSeq
    const name = `${label}#${seq}`
    let outcome: { ok: true; value: T } | { ok: false; error: unknown } | undefined
    let started: Promise<T>

    try {
      started = Promise.resolve(work())
    } catch (error) {
      started = Promise.reject(error)
    }

    this.record('external', { label: name, actor: this.actor() })
    return new Promise<T>((resolve, reject) => {
      this.#external.push({
        label: name,
        settled: started.then(
          (value) => {
            outcome = { ok: true, value }
          },
          (error: unknown) => {
            outcome = { ok: false, error }
          },
        ),
        deliver: () => {
          const settled = outcome!
          this.record('external-done', { label: name, ok: settled.ok })

          if (settled.ok) resolve(settled.value)
          else reject(settled.error)
        },
      })
    })
  }

  /** Waits for all external work in flight, then offers each outcome in call order. */
  async #settleExternal() {
    while (this.#external.length) {
      const batch = this.#external.splice(0)
      let watchdog: ReturnType<typeof setTimeout> | undefined

      try {
        await Promise.race([
          Promise.all(batch.map((e) => e.settled)),
          new Promise((_, reject) => {
            watchdog = real.setTimeout(
              () =>
                reject(
                  new Error(
                    `external work ${batch.map((e) => e.label).join(',')} did not settle in ` +
                      `${this.#externalLimitMs} ms: it must not wait on the simulated runtime`,
                  ),
                ),
              this.#externalLimitMs,
            )
          }),
        ])
      } finally {
        real.clearTimeout(watchdog)
      }

      for (const e of batch) this.ready({ label: `external ${e.label}`, run: () => e.deliver() })

      await quiet()
    }
  }

  /** Runs `body` as a named actor. Its outcome is logged; the caller owns the returned promise. */
  spawn<T>(name: string, body: () => Promise<T>): Promise<T> {
    this.record('spawn', { actor: name })
    const done = this.#actors.run(name, body)
    done.then(
      () => this.record('exit', { actor: name }),
      (error: unknown) =>
        this.record('crash', {
          actor: name,
          error: digest(error instanceof Error ? `${error.name}:${error.message}` : String(error)),
        }),
    )
    return done
  }

  /** Steps until nothing can run, or virtual time would pass `until`. */
  async run(limits: RunLimits = {}): Promise<RunSummary> {
    if (this.#running) throw new Error('Simulator is already running')

    this.#running = true
    const until = limits.until ?? Infinity
    const maxSteps = limits.maxSteps ?? 1_000_000
    const disarm = this.#guard ? arm() : () => {}

    try {
      for (;;) {
        await quiet()
        await this.#settleExternal()
        const timer = this.#timers.peek()
        const ready = [...this.#ready.entries()]
        const race =
          timer !== undefined &&
          (timer.due <= this.now ||
            (ready.length > 0 &&
              timer.due <= until &&
              this.random.scheduling.chance(this.timerRace)))

        if (!ready.length && !race) {
          if (!timer || !this.#strong) return { steps: this.step, now: this.now, stopped: 'idle' }

          if (timer.due > until) return { steps: this.step, now: this.now, stopped: 'horizon' }
        }

        if (this.step >= maxSteps) throw new Error(`Simulation exceeded ${maxSteps} steps`)

        const injected = this.inject?.()

        if (injected) {
          this.step++
          this.record('inject', { label: injected.label })
          await injected.run()
          continue
        }

        this.step++
        // Candidates: ready completions in registration order, then the earliest timer.
        const count = ready.length + (race || !ready.length ? 1 : 0)
        const index = this.#choose
          ? this.#chosen(ready, count > ready.length ? timer! : undefined)
          : count > 1
            ? this.random.scheduling.int(count)
            : 0
        const picked = ready[index]

        if (picked) {
          const [id, completion] = picked
          this.#ready.delete(id)
          this.record('pick', { label: completion.label, of: count })
          await completion.run()
          continue
        }

        const due = this.#timers.pop()!

        if (!due.weak) this.#strong--

        due.cancelled = true

        if (due.due > this.now) this.now = due.due

        this.record('timer', { seq: due.seq, label: due.label, of: count })
        await due.fire()
      }
    } finally {
      this.#running = false
      disarm()
    }
  }

  /** Asks the chooser; `sim.step` is already the step being chosen. */
  #chosen(ready: Array<[number, Completion]>, timer: TimerEntry | undefined): number {
    const labels = ready.map(([, completion]) => completion.label)

    if (timer) labels.push(`timer#${timer.seq} ${timer.label}`)

    const index = this.#choose!({
      labels,
      timer: timer ? labels.length - 1 : -1,
      advances: timer !== undefined && timer.due > this.now,
    })

    if (!Number.isInteger(index) || index < 0 || index >= labels.length)
      throw new RangeError(`chooser picked ${index} of ${labels.length}`)

    return index
  }
}
