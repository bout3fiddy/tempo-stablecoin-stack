// The production intake: a node:http listener in front of a supervised service. Only entry points
// (and operator tools) construct it; the simulator sends requests to `Service.fetch` instead, so
// no simulated run opens a port. The determinism lint allows sockets here and in no other
// service module.
import { createServer } from 'node:http'
import { getRequestListener } from '@hono/node-server'
import { service, type Intake, type Service, type Supervision } from './lifecycle.ts'

/** Serves `handle` on `address`; `listening` receives the bound port. */
export function httpIntake(
  address: { hostname: string; port: number },
  handle: Service['fetch'],
  listening?: (port: number) => void,
): Intake {
  const server = createServer(
    getRequestListener((request) => handle(request), {
      errorHandler: () => new Response(null, { status: 503 }),
    }),
  )
  server.maxConnections = 128
  return {
    open: () =>
      new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(address.port, address.hostname, resolve)
      }),
    listening() {
      const local = server.address()

      if (!local || typeof local === 'string') throw new Error('Listener unavailable')

      listening?.(local.port)
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    force: () => server.closeAllConnections(),
  }
}

/** A supervised service behind the node:http listener, from start until drained. */
export async function runListener(
  address: { hostname: string; port: number },
  fetch: (request: Request) => Response | Promise<Response>,
  workers: (() => Promise<unknown>)[],
  probe: () => Promise<void>,
  signal: AbortSignal,
  listening: ((port: number) => void) | undefined,
  supervision: Supervision,
) {
  signal.throwIfAborted()
  const supervised = service(fetch, workers, probe, signal, supervision)
  await supervised.run(httpIntake(address, supervised.fetch, listening))
}
