// Several in-process browsers in one simulated world (S6). Each client actor
// is its own loopback browser (integration/browser.test-support.ts): its own deterministic P-256
// authenticator, cookie jar, localStorage and entropy. The wallet code reads the browser globals
// (window, PublicKeyCredential, location, localStorage, fetch, crypto) at call time, so one set of
// dispatching globals routes each read to the browser whose actor is running: the simulator's
// actor name, up to its first '/', names the browser (`alice/3` is a task of `alice`).
import { installBrowser, type Browser } from '../../integration/browser.test-support.ts'
import { browser as browserClock, trip } from '../guard.ts'
import type { Random } from '../random.ts'
import type { Simulator } from '../scheduler.ts'

/** P-256 group order: a valid private scalar is in [1, n). */
const p256Order = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n
const globals = ['window', 'PublicKeyCredential', 'location', 'localStorage'] as const

interface Installed {
  fetch: Browser['fetch']
  entropy: Random
  globals: Record<(typeof globals)[number], unknown>
}

export interface Browsers {
  /** The browser of the running actor, if any. */
  current(): string | undefined
  uninstall(): void
}

export function uuid(random: Random) {
  const bytes = random.bytes(16)
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Buffer.from(bytes).toString('hex')
  return [0, 8, 12, 16, 20].map((at, i, cuts) => hex.slice(at, cuts[i + 1])).join('-')
}

/**
 * Installs one browser per name. `exchange` carries a request from the named browser to the
 * service; `clock` gives the browsers virtual time (the C2 guard answers their Date.now,
 * performance.now and AbortSignal.timeout from it).
 */
export function installBrowsers(
  sim: Simulator,
  names: readonly string[],
  exchange: (browser: string, req: Request) => Promise<Response>,
  clock: { now(): number; monotonic(): number; timeout(ms: number): AbortSignal },
): Browsers {
  const table = new Map<string, Installed>()
  const current = () => {
    const name = sim.actor().split('/')[0]!
    return table.has(name) ? name : undefined
  }
  const installed = () => table.get(current()!)!

  for (const name of names) {
    const entropy = sim.random.entropy.fork(`browser:${name}`)
    let scalar: bigint

    do scalar = BigInt(`0x${Buffer.from(entropy.bytes(32)).toString('hex')}`)
    while (scalar === 0n || scalar >= p256Order)

    const browser = installBrowser(
      (req) => exchange(name, req),
      Buffer.from(scalar.toString(16).padStart(64, '0'), 'hex'),
    )
    const own = Object.fromEntries(
      globals.map((k) => [k, (globalThis as Record<string, unknown>)[k]]),
    ) as Installed['globals']
    table.set(name, { fetch: browser.fetch, entropy, globals: own })
  }

  // Outside a browser actor the globals do not exist, as in the service's own process.
  for (const key of globals)
    Object.defineProperty(globalThis, key, {
      configurable: true,
      get: () => (current() ? installed().globals[key] : undefined),
    })

  const realFetch = globalThis.fetch
  globalThis.fetch = ((path: string, init?: RequestInit) =>
    current() ? installed().fetch(path, init) : trip('fetch')) as typeof fetch
  const releaseClock = browserClock({
    inside: () => current() !== undefined,
    now: () => clock.now(),
    monotonic: () => clock.monotonic(),
    timeout: (ms) => clock.timeout(ms),
    randomBytes: (n) => installed().entropy.bytes(n),
    randomUUID: () => uuid(installed().entropy),
  })

  return {
    current,
    uninstall() {
      releaseClock()
      globalThis.fetch = realFetch

      for (const key of globals) Reflect.deleteProperty(globalThis, key)
    },
  }
}
