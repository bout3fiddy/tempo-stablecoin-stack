// The only way service code reaches time, timers, randomness, files, configuration or process exit
// (S1). `system` is production. The simulator supplies a
// deterministic Runtime driven by one seed, so a run replays exactly. Code outside this module and
// the entry points must not call Date.now, new Date(), performance.now, timers, crypto randomness,
// fs or process.exit directly; the push check enforces it.
import { randomBytes, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readdirSync, readSync } from 'node:fs'
import { setTimeout as sleepFor } from 'node:timers/promises'

export interface Clock {
  /** Wall-clock milliseconds since the Unix epoch (timestamps, expiry, SQL time). */
  now(): number
  /** Monotonic milliseconds for durations, deadlines and rate windows. */
  monotonic(): number
}

export interface Timer {
  cancel(): void
}

export interface Scheduler {
  /** Resolves after `ms`; rejects with the signal's reason if it aborts first. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>
  /** Runs `run` once after `ms`. */
  after(ms: number, run: () => void): Timer
  /** Runs `run` every `ms` until cancelled. */
  every(ms: number, run: () => void): Timer
  /** A signal that aborts after `ms` (replaces AbortSignal.timeout). */
  timeout(ms: number): AbortSignal
  /** Runs `run` after the current step (replaces setImmediate and queueMicrotask). */
  defer(run: () => void): void
  /**
   * Awaits unavoidable real asynchronous work that touches neither the runtime nor shared state,
   * such as WebCrypto inside a library. Production runs `work()` as is. The simulator counts it
   * as in flight, waits for it to settle before its next choice, and delivers the outcome at a
   * step it chooses, so a real completion never lands at an arbitrary point. `work` must not wait
   * on this runtime (a timer, a statement, a request): the simulator would wait for it forever.
   */
  external<T>(label: string, work: () => Promise<T>): Promise<T>
}

export interface Entropy {
  /** Cryptographic bytes in production; seeded and replayable in simulation. */
  bytes(length: number): Uint8Array
  uuid(): string
}

export interface Files {
  /** Reads a regular file of at most `limit` bytes without following a final symlink. */
  read(path: string, limit: number): Buffer
  /** Entry names in a directory, in no particular order (readdirSync). */
  list(path: string): string[]
}

export interface Runtime {
  clock: Clock
  scheduler: Scheduler
  entropy: Entropy
  files: Files
  env: Readonly<Record<string, string | undefined>>
  /** Ends the process (production) or the simulated service instance (simulation). */
  halt(code: number, reason: string): never
}

function readFile(path: string, limit: number) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)

  try {
    const stat = fstatSync(fd)

    if (!stat.isFile() || stat.size <= 0 || stat.size > limit) throw new Error('invalid input file')

    const bytes = Buffer.alloc(stat.size)

    if (readSync(fd, bytes) !== stat.size) throw new Error('short read')

    return bytes
  } finally {
    closeSync(fd)
  }
}

export const system: Runtime = {
  clock: { now: () => Date.now(), monotonic: () => performance.now() },
  scheduler: {
    sleep: (ms, signal) => sleepFor(ms, undefined, { signal }),
    after(ms, run) {
      const timer = setTimeout(run, ms)
      return { cancel: () => clearTimeout(timer) }
    },
    every(ms, run) {
      const timer = setInterval(run, ms)
      return { cancel: () => clearInterval(timer) }
    },
    timeout: (ms) => AbortSignal.timeout(ms),
    defer: (run) => void setImmediate(run),
    external: (_label, work) => work(),
  },
  entropy: { bytes: (length) => new Uint8Array(randomBytes(length)), uuid: () => randomUUID() },
  files: { read: readFile, list: (path) => readdirSync(path) },
  env: process.env,
  halt(code, reason) {
    console.error(reason)
    process.exit(code)
  },
}
