// The app container's side of the host relay (deploy/pool-broker/relay.ts). deploy.sh binds the
// relay's directory read-only into the app container only, at /run/pool-broker:
//
//   relay.sock    the relay's Unix socket (group-writable for the app's UID 1000 group)
//   relay.json    the relay's pinned configuration: broker function, published version,
//                 region and the serving manifest digest the broker was published with
//
// server/main/protected.ts constructs `hostPoolFunding` for the hosted demo and passes it to the
// dashboard. The pool is available only while the socket exists and the pinned configuration
// names this release's own manifest. It is the only module of deploy/pool-broker in the app image.
import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import {
  poolFundingCapability,
  type PoolFundingPort,
} from '../../server/pool-funding/capability.ts'
import {
  BrokerBusy,
  BrokerRefusedInvoke,
  maxReplyBytes,
  type BrokerInvoke,
} from '../../server/pool-funding/contract.ts'

/** The relay's directory as the app container sees it. */
export const relayDirectory = '/run/pool-broker'

/** Longer than the relay's own connection timeout, so the relay answers first. */
export const clientTimeoutMs = 45_000

/** A cached availability answer is reused this long, so catalog reads cost no file reads. */
export const availabilityCacheMs = 5_000

const maxPinBytes = 1_024

export type RelayAnswer = 'busy' | 'refused' | 'unknown'

/** The relay's own answer when it does not pass on a broker reply. */
export const relayAnswer = (relay: RelayAnswer) => JSON.stringify({ relay })

/** The relay's pinned configuration, as relay.json states it. */
export type RelayPin = {
  function: string
  version: string
  region: string
  manifestSha256: string
}

/** relay.json, checked field by field; throws on anything else. */
export function parseRelayPin(text: string): RelayPin {
  if (Buffer.byteLength(text) > maxPinBytes) throw new Error('Relay pin too large')

  const value = JSON.parse(text) as RelayPin
  const keys = Object.keys(value ?? {})
    .sort()
    .join(' ')

  if (keys !== 'function manifestSha256 region version') throw new Error('Relay pin fields')

  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value.function)) throw new Error('Relay pin function')

  if (!/^[1-9]\d{0,9}$/.test(value.version)) throw new Error('Relay pin version')

  if (!/^[a-z]{2}(?:-[a-z]+)+-\d$/.test(value.region)) throw new Error('Relay pin region')

  if (!/^[a-f0-9]{64}$/.test(value.manifestSha256)) throw new Error('Relay pin manifest')

  return value
}

/**
 * The app's BrokerInvoke over the relay socket. A relay that is not running cannot have invoked
 * the broker; a connection lost after the request was written leaves it unknown.
 */
export function relayInvoke(path: string, timeoutMs = clientTimeoutMs): BrokerInvoke {
  return (payload) =>
    new Promise<string>((resolve, reject) => {
      let reply = ''
      let written = false
      const socket = createConnection(path, () => {
        written = true
        socket.write(payload + '\n')
      })
      socket.setEncoding('utf8')
      socket.setTimeout(timeoutMs, () => socket.destroy(new Error('Relay timeout')))
      socket.on('error', (error) =>
        reject(written ? error : new BrokerRefusedInvoke('The pool broker relay is not running')),
      )
      socket.on('data', (chunk: string) => {
        reply += chunk

        if (Buffer.byteLength(reply) > maxReplyBytes + 1)
          socket.destroy(new Error('Relay reply too large'))
      })
      socket.on('end', () => {
        try {
          resolve(readRelayAnswer(reply))
        } catch (error) {
          reject(error)
        }
      })
    })
}

/** The app side of one relay answer: the broker's reply, or the relay's refusal as an error. */
export function readRelayAnswer(line: string): string {
  const text = line.trim()

  if (text === relayAnswer('busy')) throw new BrokerBusy('Pool funding broker busy')

  if (text === relayAnswer('refused'))
    throw new BrokerRefusedInvoke('The pool broker relay refused the request')

  if (text === relayAnswer('unknown')) throw new Error('Broker outcome unknown')

  return text
}

/**
 * The hosted pool funding port: the capability over the relay socket, and its availability.
 * `manifestBytes` are the serving release's verified manifest; `now` is wall-clock milliseconds.
 */
export function hostPoolFunding(
  manifestBytes: Uint8Array,
  options: { directory: string; now: () => number },
): PoolFundingPort {
  if (manifestBytes.length === 0) throw new Error('Expected the serving manifest')

  const manifestSha256 = createHash('sha256').update(manifestBytes).digest('hex')
  const socket = join(options.directory, 'relay.sock')
  const pinPath = join(options.directory, 'relay.json')
  let cached: { at: number; available: Promise<boolean> } | null = null

  async function check() {
    try {
      const [sock, pin] = await Promise.all([lstat(socket), lstat(pinPath)])

      if (!sock.isSocket() || !pin.isFile() || pin.size > maxPinBytes) return false

      return parseRelayPin(await readFile(pinPath, 'utf8')).manifestSha256 === manifestSha256
    } catch {
      return false
    }
  }

  async function available() {
    const now = options.now()

    if (!cached || now - cached.at >= availabilityCacheMs || now < cached.at)
      cached = { at: now, available: check() }

    return cached.available
  }

  return { ...poolFundingCapability(relayInvoke(socket)), available }
}
