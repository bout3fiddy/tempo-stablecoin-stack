// A virtual implementation of the Runtime contract (shared/runtime/index.ts) driven by one
// Simulator: the clock reads virtual time, which only the simulator advances; every timer is a
// simulator timer ordered by (due time, sequence); real external work (WebCrypto) is in flight
// until the simulator delivers it at a step it chooses; entropy comes from the seed's entropy
// stream; files come from an in-memory map (read and list); halt throws SimulatedHalt instead of
// ending the process.
import { posix } from 'node:path'
import type { Files, Runtime } from '../shared/runtime/index.ts'
import type { Simulator } from './scheduler.ts'

/** 2026-01-01T00:00:00Z: virtual wall time at step zero. */
export const defaultEpoch = 1_767_225_600_000

export class SimulatedHalt extends Error {
  readonly code: number
  readonly reason: string

  constructor(code: number, reason: string) {
    super(`Simulated halt ${code}: ${reason}`)
    this.name = 'SimulatedHalt'
    this.code = code
    this.reason = reason
  }
}

export interface VirtualRuntimeOptions {
  /** Virtual wall-clock milliseconds at step zero. */
  epoch?: number
  files?: Readonly<Record<string, string | Uint8Array>>
  env?: Readonly<Record<string, string | undefined>>
  /**
   * Called before halt throws. Service code may catch the SimulatedHalt, so the simulator must
   * discard the instance here rather than rely on the exception reaching the top (S5).
   */
  onHalt?: (code: number, reason: string) => void
}

/** Node's timer delay rule: truncate, and use 1 ms outside [1, 2^31 - 1]. */
function delay(ms: number) {
  const value = Math.trunc(Number(ms))
  return value >= 1 && value <= 2 ** 31 - 1 ? value : 1
}

function uuid(bytes: Uint8Array) {
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Buffer.from(bytes).toString('hex')
  return [0, 8, 12, 16, 20].map((at, i, cuts) => hex.slice(at, cuts[i + 1])).join('-')
}

function fsError(code: 'ENOENT' | 'ENOTDIR', call: string, path: string) {
  const text = code === 'ENOENT' ? 'no such file or directory' : 'not a directory'
  return Object.assign(new Error(`${code}: ${text}, ${call} '${path}'`), { code })
}

const normal = (path: string) => {
  const p = posix.normalize(path)
  return p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p
}

/**
 * Files from an in-memory map of path to contents. `list` is the S1 directory listing
 * (readdirSync in production): the names directly under a directory, sorted so every run sees the
 * same order. Directories exist implicitly, as prefixes of the stored paths.
 */
export function virtualFiles(
  entries: Readonly<Record<string, string | Uint8Array>> = {},
): Files & { list(path: string): string[] } {
  const files = new Map(
    Object.entries(entries).map(([path, body]) => [normal(path), Buffer.from(body)]),
  )

  return {
    read(path, limit) {
      const body = files.get(normal(path))

      if (!body) throw fsError('ENOENT', 'open', path)

      if (body.length <= 0 || body.length > limit) throw new Error('invalid input file')

      return Buffer.from(body)
    },
    list(path) {
      const dir = normal(path)

      if (files.has(dir)) throw fsError('ENOTDIR', 'scandir', path)

      const prefix = dir === '/' ? '/' : `${dir}/`
      const names = new Set<string>()

      for (const file of files.keys()) {
        if (file.startsWith(prefix)) names.add(file.slice(prefix.length).split('/')[0]!)
      }

      if (!names.size) throw fsError('ENOENT', 'scandir', path)

      return [...names].sort()
    },
  }
}

export function virtualRuntime(sim: Simulator, options: VirtualRuntimeOptions = {}): Runtime {
  const epoch = options.epoch ?? defaultEpoch
  const files = virtualFiles(options.files)
  const entropy = sim.random.entropy

  return {
    clock: { now: () => epoch + sim.now, monotonic: () => sim.now },
    scheduler: {
      sleep(ms, signal) {
        if (signal?.aborted) return Promise.reject(signal.reason)

        return new Promise<void>((resolve, reject) => {
          const abort = () => {
            timer.cancel()
            reject(signal!.reason)
          }
          const timer = sim.timer(delay(ms), 'sleep', () => {
            signal?.removeEventListener('abort', abort)
            resolve()
          })
          signal?.addEventListener('abort', abort, { once: true })
        })
      },
      after(ms, run) {
        const timer = sim.timer(delay(ms), 'after', run)
        return { cancel: () => timer.cancel() }
      },
      every(ms, run) {
        const period = delay(ms)
        let timer = sim.timer(period, 'every', tick)

        function tick() {
          timer = sim.timer(period, 'every', tick)
          run()
        }

        return { cancel: () => timer.cancel() }
      },
      timeout(ms) {
        const controller = new AbortController()
        sim.timer(
          delay(ms),
          'timeout',
          () =>
            controller.abort(
              new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
            ),
          { weak: true },
        )
        return controller.signal
      },
      defer(run) {
        sim.timer(0, 'defer', run)
      },
      external: (label, work) => sim.external(label, work),
    },
    entropy: {
      bytes: (length) => entropy.bytes(length),
      uuid: () => uuid(entropy.bytes(16)),
    },
    files,
    env: Object.freeze({ ...options.env }),
    halt(code, reason) {
      sim.record('halt', { code })
      options.onHalt?.(code, reason)
      throw new SimulatedHalt(code, reason)
    },
  }
}
