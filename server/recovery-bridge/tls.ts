import { createHash, X509Certificate } from 'node:crypto'
import { isIPv4 } from 'node:net'
import type { Runtime } from '../../shared/runtime/index.ts'
import { maxBytes, requireBridge } from './protocol.ts'

export function privateIp(value: unknown) {
  requireBridge(typeof value === 'string')
  requireBridge(isIPv4(value))
  requireBridge(/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(value))
  return value
}

export function tlsIdentity(runtime: Runtime, role: 'recovery' | 'ledger') {
  const directory = '/run/secrets/recovery-bridge'
  const read = (name: string) => runtime.files.read(`${directory}/${name}`, 16384)
  const key = read(`${role}.key`)
  const cert = read(`${role}.crt`)
  const ca = read('peer-ca.pem')
  const peer =
    role === 'ledger'
      ? read('peer.sha256').toString('ascii').trimEnd()
      : runtime.env.RECOVERY_BRIDGE_PEER_SHA256
  requireBridge(peer)
  requireBridge(/^[0-9a-f]{64}$/.test(peer))
  const leaf = new X509Certificate(cert)
  requireBridge(!leaf.ca)
  requireBridge(new X509Certificate(ca).ca)
  requireBridge(certificateHash(leaf.raw) !== peer)
  return { key, cert, ca, peer }
}

// Only a verified ledger hostname with the wrong leaf may produce this startup diagnostic.
export class LedgerPinMismatch extends Error {}

// Where an exchange with the ledger stopped, for startup exit codes only. Never the cause text:
//   connect   no TCP connection (refused, unroutable, filtered or timed out before connecting);
//   tls       TCP connected, but the handshake failed or a TLS alert ended it;
//   response  TLS established, then no answer before the deadline or the connection reset;
//   refused   the ledger answered with a status other than 200.
export const ledgerPhases = ['connect', 'tls', 'response', 'refused'] as const
export type LedgerPhase = (typeof ledgerPhases)[number]

export class LedgerUnavailable extends Error {
  constructor(readonly phase: LedgerPhase) {
    super('Private ledger unavailable')
  }
}

export function certificateHash(raw: Buffer) {
  return createHash('sha256').update(raw).digest('hex')
}

export type Identity = ReturnType<typeof tlsIdentity>

// No chunked or compressed messages. Never echo TLS, HTTP or JSON errors across the boundary.
interface MessageFrame extends AsyncIterable<unknown> {
  headersDistinct: Record<string, string[] | undefined>
  complete: boolean
}

export async function readFrame(message: MessageFrame) {
  const headers = message.headersDistinct
  const size = headers['content-length']?.[0]
  requireBridge(headers['content-length']?.length === 1)
  requireBridge(size)
  requireBridge(/^[1-9]\d{0,4}$/.test(size))
  requireBridge(!headers['transfer-encoding'])
  requireBridge(!headers['content-encoding'])
  requireBridge(headers['content-type']?.length === 1)
  requireBridge(headers['content-type'][0] === 'application/json')
  const length = Number(size)
  requireBridge(length <= maxBytes)
  const body = Buffer.alloc(length)
  let received = 0

  for await (const chunk of message) {
    requireBridge(Buffer.isBuffer(chunk))
    requireBridge(chunk.length > 0)
    requireBridge(chunk.length <= length - received)
    chunk.copy(body, received)
    received += chunk.length
  }

  requireBridge(message.complete)
  requireBridge(received === length)
  return body
}

export function decodeMessage(body: Uint8Array): unknown {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
}

export function encodeMessage(value: unknown) {
  const bytes = Buffer.from(
    JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v)),
  )
  requireBridge(bytes.length > 0)
  requireBridge(bytes.length <= maxBytes)
  return bytes
}
