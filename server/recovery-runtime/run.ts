import type { Runtime } from '../../shared/runtime/index.ts'
import { atStage, stopAuthority } from './stage.ts'

export function authorityProcess(runtime: Runtime) {
  const path = runtime.env.RECOVERY_SOCKET

  if (
    path !== '/run/recovery/http.sock' ||
    process.getuid?.() !== 1000 ||
    process.getgid?.() !== 1000
  )
    throw new Error('Recovery requires its private socket and UID/GID')

  for (const name of [
    'DATABASE_URL',
    'RECOVERY_DATABASE_URL',
    'PGPASSWORD',
    'AWS_PROFILE',
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_SESSION_TOKEN',
    'ISSUER_PRIVATE_KEY',
    'SPONSOR_PRIVATE_KEY',
    'NODE_TLS_REJECT_UNAUTHORIZED',
  ]) {
    if (runtime.env[name] !== undefined) throw new Error('Unexpected authority credential source')
  }

  return path
}

// This entry seam requires the REAL composed service; there is no default, health-only or disabled
// handler. Open the socket only after the service has verified all its durable dependencies.
export async function runRecovery(
  runtime: Runtime,
  stop: AbortSignal,
  compose: (signal: AbortSignal) => Promise<{
    open(path: string): Promise<void>
    close(): Promise<void>
    stopped?: AbortSignal
  }>,
) {
  const path = authorityProcess(runtime)

  // Set once for this dedicated process, before bind. chmod only narrows/opens group access after
  // successful startup. Unrelated processes and pre-existing filesystem entries are untouched.

  process.umask(0o177)
  stop.throwIfAborted()
  const startup = AbortSignal.any([stop, runtime.scheduler.timeout(15000)])
  const startupDeadline = runtime.scheduler.after(16000, () =>
    runtime.halt(1, 'Private recovery authority startup timed out'),
  )
  const service = await compose(startup).catch((error: unknown) => {
    startupDeadline.cancel()
    throw error
  })

  try {
    startup.throwIfAborted()
    await atStage('socket', () => service.open(path))
    startup.throwIfAborted()
    startupDeadline.cancel()

    // Exit cleanly when the revision fence genuinely stops so Docker restarts into reconcile().
    const done = service.stopped ? AbortSignal.any([stop, service.stopped]) : stop

    if (!done.aborted) {
      await new Promise<void>((resolve) =>
        done.addEventListener('abort', () => resolve(), { once: true }),
      )
    }
  } finally {

    // Do not tear down a DB pool underneath still-running journal transactions. On drain failure
    // the executable must halt nonzero; no new requests or signatures are admitted.
    startupDeadline.cancel()
    const closed = service.close()
    let deadline: ReturnType<Runtime['scheduler']['after']> | undefined

    try {
      await Promise.race([
        closed,
        new Promise<never>((_, reject) => {
          deadline = runtime.scheduler.after(15000, () =>
            reject(new Error('Journal drain timed out')),
          )
        }),
      ])
    } finally {
      deadline?.cancel()
    }
  }
}

export async function serveRecovery(runtime: Runtime, compose: Parameters<typeof runRecovery>[2]) {
  const shutdown = new AbortController()
  const stop = () => shutdown.abort()
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)

  try {
    await runRecovery(runtime, shutdown.signal, compose)
  } catch (error) {
    stopAuthority(runtime.halt, error)
  } finally {
    process.off('SIGTERM', stop)
    process.off('SIGINT', stop)
  }
}
