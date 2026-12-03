// Container fixture only, mounted read-only. Redirect the authority's external fetch transport;
// PostgreSQL, private mTLS and its Unix socket are not fetch clients and are not substituted.
// Mounted at /fixture.mjs, outside any node_modules tree: import only Node built-ins.
import { readFileSync } from 'node:fs'

// Test-only mounted clock. The driver owns /run/fixture-clock and may only move the offset
// forward; both processes read it on every Date.now() call. Production waits, deadlines and
// timers are unchanged: the simulated 24-hour wait passes because wall time moves, not because a
// constant shrinks. Monotonic time (performance.now) is real.
const clockPath = '/run/fixture-clock/offset-ms'
const wall = Date.now

function offsetMs() {
  const text = readFileSync(clockPath, { encoding: 'utf8', flag: 'r' })

  if (!/^\d{1,13}$/.test(text)) throw new Error('Invalid fixture clock offset')

  return Number(text)
}

offsetMs()
Date.now = () => wall() + offsetMs()

// Only the scripted cloud and chain hosts reach the peers. Anything else, including the driver's
// own loopback RPC, keeps its real destination.
const send = globalThis.fetch
const rpcHost = 'rpc.moderato.tempo.xyz' // viem tempoModerato.rpcUrls.default
const scripted = (host) =>
  host === rpcHost || host === '169.254.169.254' || /^[a-z0-9.-]+\.amazonaws\.com$/.test(host)

globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input)

  if (!scripted(url.hostname)) return send(input, init)

  const headers = new Headers(init?.headers)
  headers.set('x-fixture-host', url.hostname)
  return send('http://peers:9988' + url.pathname + url.search, { ...init, headers })
}
