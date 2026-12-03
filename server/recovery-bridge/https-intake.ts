import { createServer } from 'node:https'
import { TLSSocket } from 'node:tls'
import type { Scheduler } from '../../shared/runtime/index.ts'
import type { Service } from '../main/lifecycle.ts'
import { actions, bridgeHost, prefix, requireBridge } from './protocol.ts'
import { certificateHash, readFrame, type Identity } from './tls.ts'

// Authenticate and check the exact raw target and audience before reading any body. Only a
// complete, size-checked frame from the pinned peer reaches the in-process service.
export function ledgerIntake(identity: Identity, scheduler: Scheduler, fetch: Service['fetch']) {
  let active = 0
  const server = createServer(
    {
      key: identity.key,
      cert: identity.cert,
      ca: identity.ca,
      requestCert: true,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.3',
      handshakeTimeout: 3000,
      maxHeaderSize: 4096,
      headersTimeout: 3000,
      requestTimeout: 5000,
      connectionsCheckingInterval: 1000,
      keepAliveTimeout: 1,
    },
    async (req, res) => {
      if (active >= 8) {
        res.writeHead(503, { connection: 'close' }).end()
        return
      }

      active++
      const caller = new AbortController()
      res.once('close', () => caller.abort())
      const timeoutMs = req.url === prefix + 'owner-prepare' ? 45000 : 5000
      const deadline = scheduler.after(timeoutMs, () => {
        caller.abort()
        res.destroy()
      })

      try {
        const tls = req.socket
        requireBridge(tls instanceof TLSSocket)
        requireBridge(tls.authorized)
        requireBridge(certificateHash(tls.getPeerCertificate().raw) === identity.peer)
        requireBridge(req.method === 'POST')
        requireBridge(req.headers.host === bridgeHost)
        requireBridge(req.headersDistinct.host?.length === 1)
        requireBridge(!req.headers.cookie)
        requireBridge(!req.headers.origin)
        const action = actions.find((name) => req.url === prefix + name)
        const audience = req.headers['x-recovery-audience']
        requireBridge(action)
        requireBridge(audience === bridgeHost + prefix + action)
        const request = new Request('https://' + audience, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-recovery-audience': audience },
          signal: caller.signal,
          body: await readFrame(req),
        })
        const response = await fetch(request)
        caller.signal.throwIfAborted()
        requireBridge(response.status === 200)
        const body = Buffer.from(await response.arrayBuffer())
        res
          .writeHead(200, {
            'content-type': 'application/json',
            'content-length': body.length,
            connection: 'close',
            'cache-control': 'no-store',
          })
          .end(body)
      } catch {
        res.writeHead(403, { connection: 'close', 'cache-control': 'no-store' }).end()
      } finally {
        deadline.cancel()
        active--

        if (!active) server.emit('bridge-idle')
      }
    },
  )
  server.maxConnections = 16
  server.maxRequestsPerSocket = 1
  return Object.assign(server, {
    async drain() {
      if (server.listening)
        await new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve())),
        )

      if (active) await new Promise<void>((resolve) => server.once('bridge-idle', resolve))
    },
  })
}
