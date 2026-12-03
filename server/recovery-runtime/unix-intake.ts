import { chmod, lstat } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { dirname } from 'node:path'
import { getRequestListener } from '@hono/node-server'
import type { Service } from '../main/lifecycle.ts'

// Inspect the raw target and header multiplicity before conversion to a Fetch request; never
// reconstruct Host or Origin from proxy headers. The service bounds work and decoded body bytes.
export function unixIntake(host: string, fetch: Service['fetch'], ready: () => Promise<boolean>) {
  const handle = getRequestListener(fetch, {
    overrideGlobalObjects: false,
    errorHandler: () => new Response(null, { status: 503 }),
  })
  const server = createServer(
    {
      maxHeaderSize: 8192,
      headersTimeout: 5000,
      requestTimeout: 10000,
      connectionsCheckingInterval: 1000,
      keepAliveTimeout: 1000,
    },
    async (req, res) => {
      if (
        req.url === '/readyz' &&
        req.method === 'GET' &&
        !req.headers.origin &&
        req.headersDistinct.host?.length === 1 &&
        req.headers.host === host
      ) {
        const status = (await ready()) ? 204 : 503
        res.writeHead(status, { connection: 'close', 'cache-control': 'no-store' }).end()
        return
      }

      if (
        !/^\/api\/recovery\/[a-z-]{1,32}$/.test(req.url ?? '') ||
        req.headersDistinct.host?.length !== 1 ||
        req.headersDistinct.origin?.length !== 1 ||
        req.rawHeaders.length > 126
      ) {
        res.writeHead(400, { connection: 'close' }).end()
        return
      }

      void handle(req, res).catch(() => res.destroy())
    },
  )
  return {
    server,
    open: (path: string) => openRecoverySocket(path, server),
    async close() {
      if (server.listening) {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        )
      }
    },
  }
}

// Bind the actual service once. Never unlink a stale socket.
export async function openRecoverySocket(path: string, server: Server) {
  if (server.listening || !path.startsWith('/') || path.length > 100 || path.includes('\0')) {
    throw new Error('Invalid recovery listener')
  }

  const directory = await lstat(dirname(path))

  if (
    !directory.isDirectory() ||
    directory.uid !== process.getuid?.() ||
    directory.gid !== process.getgid?.() ||
    (directory.mode & 0o027) !== 0
  ) {
    throw new Error('Unprotected recovery socket directory')
  }

  server.maxConnections = 16
  server.maxRequestsPerSocket = 16
  server.maxHeadersCount = 64
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen({ path, backlog: 16 }, () => {
      server.off('error', reject)
      resolve()
    })
  })

  // The dedicated process umask makes the socket owner-only until permissions are established.
  // The caller owns shutdown on every path after composition, including a chmod failure here.
  await chmod(path, 0o660)
}
