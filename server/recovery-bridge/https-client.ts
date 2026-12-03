import { request } from 'node:https'
import { checkServerIdentity } from 'node:tls'
import type { Runtime } from '../../shared/runtime/index.ts'
import { bridgeHost, prefix, requireBridge, type Action } from './protocol.ts'
import {
  certificateHash,
  decodeMessage,
  encodeMessage,
  LedgerPinMismatch,
  LedgerUnavailable,
  readFrame,
  type Identity,
} from './tls.ts'

// Classify a failed exchange by how far the connection got; keep the cause text local.
function unavailable(error: unknown, connected: boolean, secured: boolean) {
  if (error instanceof LedgerPinMismatch) return error

  if (!connected) return new LedgerUnavailable('connect')

  const code = error instanceof Error && 'code' in error ? String(error.code) : ''

  if (!secured || /^ERR_(?:SSL|TLS)_/.test(code)) return new LedgerUnavailable('tls')

  return new LedgerUnavailable('response')
}

export function connectLedger(
  runtime: Runtime,
  generation: string,
  { host, port }: { host: string; port: number },
  { key, cert, ca, peer }: Identity,
) {
  let active = 0
  return async function call(action: Action, value: object, caller: AbortSignal) {
    requireBridge(active < 8)
    const body = encodeMessage({ ...value, generation })
    const path = prefix + action
    const timeoutMs = action === 'owner-prepare' ? 45000 : 3000
    const signal = AbortSignal.any([caller, runtime.scheduler.timeout(timeoutMs)])
    active++

    try {
      return await new Promise<unknown>((resolve, reject) => {
        let connected = false
        let secured = false
        const req = request(
          {
            host,
            port,
            path,
            method: 'POST',
            agent: false,
            key,
            cert,
            ca,
            servername: bridgeHost,
            rejectUnauthorized: true,
            minVersion: 'TLSv1.3',
            signal,
            maxHeaderSize: 4096,
            checkServerIdentity(name, leaf) {
              return (
                checkServerIdentity(name, leaf) ??
                (certificateHash(leaf.raw) === peer ? undefined : new LedgerPinMismatch())
              )
            },
            headers: {
              host: bridgeHost,
              'x-recovery-audience': bridgeHost + path,
              'content-type': 'application/json',
              'content-length': body.length,
              connection: 'close',
            },
          },
          (res) => {
            if (res.statusCode !== 200) {
              res.destroy()
              reject(new LedgerUnavailable('refused'))
              return
            }

            readFrame(res)
              .then(decodeMessage)
              .then(resolve, reject)
              .finally(() => res.destroy())
          },
        )

        // With agent: false the socket arrives on a later tick, before it can have connected.
        req.once('socket', (socket) => {
          socket.once('connect', () => (connected = true))
          socket.once('secureConnect', () => (secured = true))
        })
        req.once('error', (error) => reject(unavailable(error, connected, secured)))
        req.end(body)
      })
    } finally {
      active--
    }
  }
}
