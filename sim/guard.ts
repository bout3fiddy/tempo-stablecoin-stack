// The C2 guard (S2): while a simulated run is active, the real clock, real
// timers and real sockets throw. Every caller outside sim/ internals (service code, libraries,
// the in-process browser) must reach time and timers through the virtual runtime, and the network
// through the simulated chain, the statement scheduler or the simulated HTTP client. Each call is
// recorded as a trip before it throws, because service code may catch the error (a supervised
// task retries, a handler answers 503); a run that tripped the guard has failed whatever its
// outcome.
//
// Guarded while armed:
//   - Date.now and performance.now;
//   - setTimeout, setInterval and setImmediate: the globals, node:timers and node:timers/promises
//     (ESM bindings included, through syncBuiltinESMExports);
//   - AbortSignal.timeout;
//   - Math.random, process.hrtime, process.hrtime.bigint;
//   - node:crypto randomBytes, randomUUID and randomInt (unless inside `internally`);
//   - globalThis.crypto getRandomValues and randomUUID (virtual inside the simulated browser;
//     tripped everywhere else unless inside `internally`);
//   - net.Server.prototype.listen (node:http, node:https and node:net servers);
//   - net.Socket.prototype.connect (fetch, node:http clients, pg) unless inside `internally`.
// sim/ internals use `real`, captured before any patch, and open their PostgreSQL connections
// inside `internally` / `internallyAsync`. The simulated browser is part of the simulated world:
// while one is registered (`browser`), its own reads of Date.now, performance.now,
// AbortSignal.timeout and Web Crypto get virtual answers. Service code and libraries never do.
import crypto from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'
import net from 'node:net'
import timers from 'node:timers'
import timersPromises from 'node:timers/promises'

type Patch = { target: object; key: string; descriptor: PropertyDescriptor | undefined }

const original = {
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  setImmediate: globalThis.setImmediate,
}
const realDateNow = Date.now

/** Real event-loop primitives, for sim/ internals only. */
export const real = Object.freeze({ ...original })

export interface Trip {
  what: string
  stack: string
}

export class GuardTrip extends Error {
  constructor(what: string) {
    super(`${what} called during a simulated run; use the runtime seam`)
    this.name = 'GuardTrip'
  }
}

/** The simulated browser's clock & entropy: virtual answers for calls made from inside it. */
export interface BrowserClock {
  /** Whether the current call comes from the simulated browser (its actor). */
  inside(): boolean
  now(): number
  monotonic(): number
  timeout(ms: number): AbortSignal
  /** Virtual byte generator for browser `crypto.getRandomValues` (trips if omitted). */
  randomBytes?(n: number): Uint8Array
  /** Virtual UUID generator for browser `crypto.randomUUID` (trips if omitted). */
  randomUUID?(): string
}

let armed = 0
let inside = 0
let blindingCounter = 1
let patches: Patch[] = []
let browserClock: BrowserClock | undefined
const tripped: Trip[] = []

/** Deterministic non-zero blinding bytes for `@noble/curves` `mulCTBlinded` (never OS entropy). */
function deterministicBlinding(array: ArrayBufferView) {
  const view = new Uint8Array(array.buffer, array.byteOffset, array.byteLength)
  let x = (blindingCounter++ * 0x9e3779b1) >>> 0

  for (let i = 0; i < view.length; i++) {
    x = Math.imul(x ^ (x >>> 15), 0x85ebca6b) >>> 0
    view[i] = (x & 0xff) || 1
  }

  return array
}

/** Registers the simulated browser's clock until the returned function is called. */
export function browser(clock: BrowserClock): () => void {
  if (browserClock) throw new Error('A simulated browser is already registered')

  browserClock = clock
  return () => {
    if (browserClock === clock) browserClock = undefined
  }
}

/** Every trip since the process started, in order. */
export function trips(): readonly Trip[] {
  return tripped
}

/** Records a trip of `what` and throws it. Also used by sim shims (the simulated browser). */
export function trip(what: string): never {
  const error = new GuardTrip(what)
  tripped.push({ what, stack: error.stack ?? what })
  throw error
}

export function active(): boolean {
  return armed > 0
}

/** Runs `work` (synchronously) with real sockets/crypto allowed: sim/ internals only. */
export function internally<T>(work: () => T): T {
  inside++

  try {
    return work()
  } finally {
    inside--
  }
}

/** Runs async sim/ internal I/O (e.g. `pg` SCRAM connect) with real sockets/crypto allowed. */
export async function internallyAsync<T>(work: () => Promise<T>): Promise<T> {
  inside++

  try {
    return await work()
  } finally {
    inside--
  }
}

function wire(
  target: object,
  key: string,
  what: string,
  options: {
    internal?: boolean
    browser?: (clock: BrowserClock, args: unknown[]) => unknown
    fallback?: (args: unknown[]) => unknown
  } = {},
) {
  const value = (target as Record<string, unknown>)[key]

  if (typeof value !== 'function') return

  patches.push({ target, key, descriptor: Object.getOwnPropertyDescriptor(target, key) })
  const fn = value as (...args: unknown[]) => unknown
  Object.defineProperty(target, key, {
    configurable: true,
    writable: true,
    value: function guarded(this: unknown, ...args: unknown[]) {
      if (options.internal && inside > 0) return fn.apply(this, args)

      if (options.browser && browserClock?.inside()) return options.browser(browserClock, args)

      if (options.fallback) {
        const result = options.fallback(args)

        if (result !== undefined) return result
      }

      return trip(what)
    },
  })
}

function install() {
  blindingCounter = 1

  for (const [target, name] of [
    [globalThis, 'global'],
    [timers, 'node:timers'],
  ] as const) {
    for (const key of ['setTimeout', 'setInterval', 'setImmediate'])
      wire(target, key, `${name} ${key}`)
  }

  for (const key of ['setTimeout', 'setInterval', 'setImmediate'])
    wire(timersPromises, key, `node:timers/promises ${key}`)

  wire(timersPromises.scheduler, 'wait', 'node:timers/promises scheduler.wait')
  wire(AbortSignal, 'timeout', 'AbortSignal.timeout', {
    browser: (clock, [ms]) => clock.timeout(Number(ms)),
  })
  wire(Date, 'now', 'Date.now', {
    browser: (clock) => clock.now(),
    fallback: () => {
      // The tsx loader's async FileCache.expireDiskCache() runs on the host event loop after
      // fresh compiles and swallows errors, flaking fast DST runs right after file edits.
      const stack = new Error().stack ?? ''

      if (stack.includes('expireDiskCache') && stack.includes('/tsx/dist/')) return realDateNow()

      return undefined
    },
  })
  wire(performance, 'now', 'performance.now', { browser: (clock) => clock.monotonic() })
  wire(Math, 'random', 'Math.random', { internal: true })
  wire(process.hrtime, 'bigint', 'process.hrtime.bigint', { internal: true })
  wire(crypto, 'randomBytes', 'node:crypto randomBytes', { internal: true })
  wire(crypto, 'randomUUID', 'node:crypto randomUUID', { internal: true })
  wire(crypto, 'randomInt', 'node:crypto randomInt', { internal: true })
  wire(globalThis.crypto, 'getRandomValues', 'crypto.getRandomValues', {
    internal: true,
    browser: (clock, [array]) => {
      if (!clock.randomBytes || !array) return trip('crypto.getRandomValues')

      const target = array as ArrayBufferView
      const view = new Uint8Array(target.buffer, target.byteOffset, target.byteLength)
      view.set(clock.randomBytes(view.length))
      return target
    },
    fallback: ([array]) => {
      // @noble/curves RFC-6979 ECDSA uses getRandomValues only for side-channel scalar blinding
      // (mulCTBlinded / k2sig), never for signature entropy. Feed deterministic non-zero bytes.
      if (array && (new Error().stack ?? '').includes('@noble/curves'))
        return deterministicBlinding(array as ArrayBufferView)

      return undefined
    },
  })
  wire(globalThis.crypto, 'randomUUID', 'crypto.randomUUID', {
    internal: true,
    browser: (clock) => {
      if (!clock.randomUUID) return trip('crypto.randomUUID')

      return clock.randomUUID()
    },
  })
  wire(net.Server.prototype, 'listen', 'net.Server listen')
  wire(net.Socket.prototype, 'connect', 'net.Socket connect', { internal: true })
  syncBuiltinESMExports()
}

function uninstall() {
  for (const { target, key, descriptor } of patches.reverse()) {
    if (descriptor) Object.defineProperty(target, key, descriptor)
    else Reflect.deleteProperty(target, key)
  }

  patches = []
  syncBuiltinESMExports()
}

/** Arms the guard until the returned function is called. Nested arms share one installation. */
export function arm(): () => void {
  if (armed++ === 0) install()

  let done = false
  return () => {
    if (done) return

    done = true

    if (--armed === 0) uninstall()
  }
}
