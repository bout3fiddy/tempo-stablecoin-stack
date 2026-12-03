// Simulated service processes: death and restart (S5; boundary row "OS process
// death"). This replaces the real SIGKILL tests of tests/recovery: a process is one incarnation of
// the service with its own pool of PostgreSQL backends (a SimulatedStorage), its own view of the
// runtime and its own chain transport and HTTP handlers. Dying:
//   1. at once (synchronously, wherever the death is decided): the process is marked dead, every
//      timer, statement, delivery and connect it registered is withdrawn, and from then on
//      nothing it waits for (a timer, a statement, an RPC answer, a response, real external work)
//      is ever delivered, so its code stays suspended for ever and its in-memory state is gone;
//   2. at the next step (`kill`): every one of its backends is terminated with
//      pg_terminate_backend, waiting until each exits, so PostgreSQL really rolls back its open
//      transactions and releases its locks and the lifetime fence. The kill reports the
//      durability of what was open: each open write transaction must now be aborted unless its
//      COMMIT already reached PostgreSQL, and none may have been reported committed to the
//      service. Payment state lives only in PostgreSQL, so that is exactly what a crash loses;
//   3. after a virtual delay: a fresh process boots on the same database and chain through the
//      production composition (the scenario's `boot`).
// A process that exits with an error (a boot failure, a halt) dies the same way and restarts,
// as the deployment's restart policy would.
import type { Runtime, Scheduler, Timer } from '../shared/runtime/index.ts'
import type { FaultPlan } from './faults.ts'
import type { Field } from './log.ts'
import { SimulatedHalt } from './runtime.ts'
import type { Simulator, TimerHandle as SimTimer } from './scheduler.ts'
import { SimulatedStorage, type Cluster, type Killed, type StorageOptions } from './storage.ts'

/** The wall clock of the host the service processes run on: it may jump; monotonic time never. */
export class HostClock {
  offset = 0
  readonly jumps: { at: number; by: number }[] = []
  readonly #sim: Simulator

  constructor(sim: Simulator) {
    this.#sim = sim
  }

  jump(by: number) {
    this.offset += by
    this.jumps.push({ at: this.#sim.now, by })
    this.#sim.record('clock-jump', { by, offset: this.offset })
  }

  /** Back to true time (an NTP step at heal). */
  reset() {
    if (this.offset) this.jump(-this.offset)
  }
}

const never = <T>() => new Promise<T>(() => {})

export type Mode = 'seed' | 'serve'

export interface Crash {
  process: string
  mode: Mode
  at: number
  reason: string
  killed?: Killed
}

/** One incarnation of the service. */
export class Proc {
  readonly n: number
  readonly name: string
  readonly mode: Mode
  readonly storage: SimulatedStorage
  readonly runtime: Runtime
  /** Aborted when the process dies (not on a graceful stop). */
  readonly death = new AbortController()
  /** Aborted to stop the process gracefully: its service drains and exits. */
  readonly stop = new AbortController()
  readonly startedAt: number
  alive = true
  endedAt: number | undefined
  /** Open requests to this process: each is reset when it dies. */
  readonly requests = new Set<() => void>()
  /** When its supervisor started, and its worker pass spans [start, end], in virtual ms. */
  supervisedAt: number | undefined
  /** How many worker tasks its supervisor runs. */
  tasks = 0
  readonly passes: { task: number; start: number; end: number }[] = []
  /** The scenario's per-process data (its service, while serving). */
  serving: { fetch(request: Request): Promise<Response> } | undefined
  readonly #timers = new Set<() => void>()

  constructor(
    n: number,
    mode: Mode,
    sim: Simulator,
    storage: SimulatedStorage,
    base: Runtime,
    host: HostClock,
    die: (proc: Proc, reason: string) => void,
    wallDurations: boolean,
  ) {
    this.n = n
    this.name = `p${n}`
    this.mode = mode
    this.storage = storage
    this.startedAt = sim.now
    this.runtime = this.#runtime(sim, base, host, die, wallDurations)
  }

  /** Resolves or rejects like `promise` while the process lives; never after it died. */
  gate<T>(promise: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) =>
      promise.then(
        (value) => this.alive && resolve(value),
        (error: unknown) => this.alive && reject(error),
      ),
    )
  }

  /** Cancels every timer the process registered (it died). */
  cancelTimers() {
    for (const cancel of this.#timers) cancel()

    this.#timers.clear()
  }

  #track(handle: Timer, once: boolean) {
    const cancel = () => {
      this.#timers.delete(cancel)
      handle.cancel()
    }
    this.#timers.add(cancel)
    return { cancel, done: once ? () => this.#timers.delete(cancel) : () => {} }
  }

  /**
   * The runtime this process's service code receives: the virtual runtime, with everything it
   * schedules owned by the process (cancelled or never delivered once it is dead), the host's
   * wall clock (which jumps) and its monotonic clock (which does not), and a halt that kills it.
   * `wallDurations` is the clock mutant: monotonic time read from the wall clock.
   */
  #runtime(
    sim: Simulator,
    base: Runtime,
    host: HostClock,
    die: (proc: Proc, reason: string) => void,
    wallDurations: boolean,
  ): Runtime {
    const alive = () => this.alive
    const s = base.scheduler
    const epoch = base.clock.now() - base.clock.monotonic()
    const now = () => base.clock.now() + host.offset
    const scheduler: Scheduler = {
      sleep: (ms, signal) => {
        if (!alive()) return never()

        const both = signal ? AbortSignal.any([signal, this.death.signal]) : this.death.signal
        return this.gate(s.sleep(ms, both))
      },
      after: (ms, run) => {
        if (!alive()) return { cancel: () => {} }

        const t = this.#track(
          s.after(ms, () => {
            t.done()

            if (alive()) run()
          }),
          true,
        )
        return { cancel: t.cancel }
      },
      every: (ms, run) => {
        if (!alive()) return { cancel: () => {} }

        const t = this.#track(
          s.every(ms, () => {
            if (alive()) run()
          }),
          false,
        )
        return { cancel: t.cancel }
      },
      timeout: (ms) => {
        const controller = new AbortController()
        const inner = s.timeout(ms)
        inner.addEventListener(
          'abort',
          () => {
            if (alive()) controller.abort(inner.reason)
          },
          { once: true },
        )
        return controller.signal
      },
      defer: (run) => {
        if (alive()) s.defer(() => alive() && run())
      },
      external: (label, work) => (alive() ? this.gate(s.external(label, work)) : never()),
    }
    return {
      clock: {
        now,
        monotonic: wallDurations ? () => now() - epoch : () => base.clock.monotonic(),
      },
      scheduler,
      entropy: base.entropy,
      files: base.files,
      env: base.env,
      halt: (code, reason) => {
        sim.record('halt', { process: this.name, code })
        die(this, `halt ${code}: ${reason}`)
        throw new SimulatedHalt(code, reason)
      },
    }
  }
}

export interface ProcessOptions {
  sim: Simulator
  cluster: Cluster
  database: string
  /** The virtual runtime the processes' runtimes wrap. */
  base: Runtime
  host: HostClock
  plan: FaultPlan
  /** Storage options for every process (fault hooks, mutants); the label is per process. */
  storage?: Omit<StorageOptions, 'label'>
  /** The clock mutant: the service measures durations on the wall clock. */
  wallDurations?: boolean
  /**
   * Runs one process's lifetime as its main actor. Returning means a clean exit (for a seed
   * process: its work is done); throwing means it failed and must restart.
   */
  boot(proc: Proc): Promise<void>
  /** Called when a process exits cleanly; returns the mode of the next process, if any. */
  next(proc: Proc): Mode | undefined
}

/**
 * At most one live process at a time, as the lifetime fence ensures in production. Deaths come
 * from fault points (`die`, `crash`), halts and failed exits; every death is followed by a kill
 * step and, until `shutdown`, a restart after a virtual delay drawn from the faults stream.
 */
export class Processes {
  live: Proc | undefined
  readonly all: Proc[] = []
  readonly crashes: Crash[] = []
  readonly #o: ProcessOptions
  #restart: SimTimer | undefined
  #down = false

  constructor(options: ProcessOptions) {
    this.#o = options
  }

  /** Boots a new process now. */
  start(mode: Mode): Proc {
    const o = this.#o
    const n = this.all.length + 1
    const storage = new SimulatedStorage(o.sim, o.cluster, o.database, {
      ...o.storage,
      clockOffset: o.storage?.clockOffset ?? (() => o.host.offset),
      label: `p${n}.`,
    })
    const proc = new Proc(
      n,
      mode,
      o.sim,
      storage,
      o.base,
      o.host,
      (p, reason) => this.die(p, reason),
      !!o.wallDurations,
    )
    this.all.push(proc)
    this.live = proc
    o.sim.record('boot', { process: proc.name, mode })
    o.sim.spawn(`${proc.name}:main`, () => o.boot(proc)).then(
      () => {
        if (!proc.alive) return

        proc.alive = false
        proc.endedAt = o.sim.now
        o.sim.record('process-exit', { process: proc.name })

        if (this.live === proc) this.live = undefined

        const mode = this.#down ? undefined : o.next(proc)

        if (mode) this.start(mode)
      },
      (error: unknown) => {
        if (!proc.alive) return

        const reason =
          error instanceof SimulatedHalt
            ? `halt ${error.code}`
            : `exit: ${(error as Error).message}`
        this.die(proc, reason)
      },
    )
    return proc
  }

  /**
   * The process dies now: it is cut off from every completion at once, its open requests are
   * reset, and a kill step terminates its backends. Safe to call from inside its own code (a
   * hook, a halt, an RPC reply): that code is then suspended for ever.
   */
  die(proc: Proc, reason: string) {
    if (!proc.alive) return

    const { sim } = this.#o
    proc.alive = false
    proc.endedAt = sim.now
    proc.death.abort()
    proc.cancelTimers()
    proc.storage.freeze()
    proc.serving = undefined

    for (const reset of proc.requests) reset()

    proc.requests.clear()

    if (this.live === proc) this.live = undefined

    const crash: Crash = { process: proc.name, mode: proc.mode, at: sim.now, reason }
    this.crashes.push(crash)
    sim.record('die', { process: proc.name, reason: reason.slice(0, 60) })
    sim.ready({ label: `kill ${proc.name}`, run: () => this.#kill(proc, crash) })
  }

  /** A fault point decided the live process dies at this step (Simulator.inject). */
  async crash(reason: string) {
    const proc = this.live

    if (!proc) return

    this.die(proc, reason)
  }

  async #kill(proc: Proc, crash: Crash) {
    const { sim, plan } = this.#o
    crash.killed = await proc.storage.kill()
    const data: Record<string, Field> = { process: proc.name, open: crash.killed.open.length }
    sim.record('killed', data)

    if (this.#down) return

    const delay = plan.size('restart', 500, 5_000)
    this.#restart = sim.timer(delay, `restart after ${proc.name}`, () => {
      this.#restart = undefined

      if (!this.#down) this.start(proc.mode)
    })
  }

  /** Ends the run: no more restarts; the live process stops gracefully. */
  shutdown() {
    this.#down = true
    this.#restart?.cancel()
    this.#restart = undefined
    this.live?.stop.abort()
  }

  get down(): boolean {
    return this.#down
  }
}
