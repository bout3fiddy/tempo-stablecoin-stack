// The host relay between the app container and the pool funding broker. The app container cannot
// reach instance credentials (IMDS hop limit 1 and the DOCKER-USER reject rule), and it must not:
// it only writes one request ID to this relay's private Unix socket. The relay, a host process
// run by systemd as its own user, forwards exactly `{ requestId, action }` to the one published
// broker version the instance role may invoke, and returns the broker's checked reply. It signs
// nothing and holds no broker state. Invokes run one at a time with a short bounded queue, so the
// relay uses at most one of the account's concurrent Lambda executions; the broker's durable
// journal lane, not this queue, is what serializes economic work. The app's side is
// deploy/pool-broker/client.ts.
//
// deploy.sh installs it as a versioned package (Node's own type stripping, no dependencies) and
// runs it as demousd-pool-relay.service:
//
//   node deploy/pool-broker/relay.ts
//
// Configuration is the unit's environment (/etc/demousd/pool-broker.env, public values only):
//
//   POOL_BROKER_FUNCTION          the broker function's name
//   POOL_BROKER_VERSION           the published version the instance role may invoke
//   POOL_BROKER_MANIFEST_SHA256   the serving manifest digest that version was published with
//   POOL_BROKER_SOCKET            socket path, /run/demousd-pool-broker/relay.sock
//   AWS_REGION                    the broker's region
//
// Beside the socket it writes relay.json, the pinned configuration the app checks before it
// offers the pool, and removes both when it stops.
import { chmodSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { dirname, join } from 'node:path'
import { instanceCredentials, lambdaInvoke } from '../../server/pool-funding/aws.ts'
import {
  BrokerBusy,
  BrokerRefusedInvoke,
  maxRequestBytes,
  parseBrokerReply,
  parseBrokerRequest,
  type BrokerInvoke,
} from '../../server/pool-funding/contract.ts'
import { parseRelayPin, relayAnswer as answer, type RelayPin } from './client.ts'

/** Requests waiting behind the one in progress; more are answered busy. */
const maxQueued = 4

/** Idle limit of one connection: longer than one broker invoke (server/pool-funding/aws.ts). */
const connectionTimeoutMs = 40_000

/**
 * One relay decision: a request line in, a reply line out. Anything but the exact request shape
 * is refused before the broker is invoked; a reply that is not a valid broker reply for the same
 * request ID is reported as unknown instead of passed on.
 */
export function relayHandler(invoke: BrokerInvoke) {
  return async function relay(line: string): Promise<string> {
    let request

    try {
      request = parseBrokerRequest(line)
    } catch {
      return answer('refused')
    }

    try {
      const reply = await invoke(JSON.stringify(request))
      return JSON.stringify(parseBrokerReply(reply, request.requestId))
    } catch (error) {
      if (error instanceof BrokerBusy) return answer('busy')

      if (error instanceof BrokerRefusedInvoke) return answer('refused')

      return answer('unknown')
    }
  }
}

/**
 * Serves `relay` on a Unix socket: one line per connection, one request at a time. A queued
 * request whose caller has already gone is dropped unsent: nobody could read its answer, and the
 * caller's next attempt with the same request ID settles it.
 */
export function serveRelay(path: string, relay: (line: string) => Promise<string>) {
  let tail: Promise<unknown> = Promise.resolve()
  let queued = 0

  const server = createServer((socket: Socket) => {
    let buffered = ''
    let done = false
    socket.setTimeout(connectionTimeoutMs, () => socket.destroy())
    socket.setEncoding('utf8')
    socket.on('error', () => socket.destroy())
    socket.on('data', (chunk: string) => {
      if (done) return

      buffered += chunk
      const end = buffered.indexOf('\n')

      if (end < 0 && Buffer.byteLength(buffered) <= maxRequestBytes) return

      done = true

      if (end < 0) return void socket.end(answer('refused') + '\n')

      if (queued >= maxQueued) return void socket.end(answer('busy') + '\n')

      queued++
      const line = buffered.slice(0, end)
      tail = tail
        .then(() => (socket.destroyed ? null : relay(line)))
        .then(
          (text) => text !== null && socket.end(text + '\n'),
          () => socket.end(answer('unknown') + '\n'),
        )
        .finally(() => queued--)
    })
  })

  rmSync(path, { force: true })
  server.listen(path, () => chmodSync(path, 0o660))
  return server
}

/**
 * Writes the pinned configuration beside the socket, replacing any earlier one atomically. Its
 * mode is set explicitly (the unit's umask is 0077): readable by the socket's group, the app.
 */
export function writeRelayPin(socketPath: string, pin: RelayPin) {
  const text = JSON.stringify(parseRelayPin(JSON.stringify(pin))) + '\n'
  const path = join(dirname(socketPath), 'relay.json')
  writeFileSync(`${path}.next`, text)
  chmodSync(`${path}.next`, 0o640)
  renameSync(`${path}.next`, path)
  return path
}

function setting(name: string, pattern: RegExp) {
  const value = process.env[name] ?? ''

  if (!pattern.test(value)) throw new Error(`Invalid ${name}`)

  return value
}

function main() {
  if (process.getuid?.() === 0) throw new Error('Run the pool broker relay as its own user')

  const region = setting('AWS_REGION', /^[a-z]{2}(?:-[a-z]+)+-\d$/)
  const pin: RelayPin = {
    function: setting('POOL_BROKER_FUNCTION', /^[A-Za-z0-9_-]{1,64}$/),
    version: setting('POOL_BROKER_VERSION', /^[1-9]\d{0,9}$/),
    region,
    manifestSha256: setting('POOL_BROKER_MANIFEST_SHA256', /^[a-f0-9]{64}$/),
  }
  const socketPath = setting('POOL_BROKER_SOCKET', /^\/[\w./-]+\.sock$/)
  const io = {
    fetch: (url: string, init: Parameters<typeof fetch>[1]) => fetch(url, init),
    now: () => Date.now(),
    timeout: (ms: number) => AbortSignal.timeout(ms),
  }
  const invoke = lambdaInvoke(
    { region, credentials: instanceCredentials(io), ...io },
    pin.function,
    pin.version,
  )
  const server = serveRelay(socketPath, relayHandler(invoke))
  let pinPath: string | null = null
  server.once('listening', () => {
    pinPath = writeRelayPin(socketPath, pin)
    console.log(`Pool broker relay ready: ${pin.function}:${pin.version}`)
  })

  for (const signal of ['SIGTERM', 'SIGINT'] as const)
    process.once(signal, () => {
      if (pinPath) rmSync(pinPath, { force: true })

      server.close(() => {
        rmSync(socketPath, { force: true })
        process.exit(0)
      })
    })
}

if (import.meta.main) main()
