import { fork } from 'node:child_process'

// Only fork a known private entry point. Never signal an existing service or a caller-supplied PID.
export async function supervise(
  entry: URL,
  input: object,
  env: NodeJS.ProcessEnv,
  expected: string | null,
  timeoutMs: number,
  observe: (message: unknown) => void | Promise<void | { parked: string }>,
  drainOnCancel = false,
) {
  const child = fork(entry, [], {
    env,
    execArgv: ['--import', 'tsx'],
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  let matched = false
  let failure: Error | undefined
  const cancel = () => {
    if (drainOnCancel) {
      if (child.connected) child.send('cancel', () => {})
    } else child.kill('SIGTERM')
  }
  const abort = () => {
    failure = new Error('Worker cancelled or exceeded deadline')
    cancel()
  }
  const timer = setTimeout(abort, timeoutMs)
  process.once('SIGINT', abort)
  process.once('SIGTERM', abort)

  try {
    await new Promise<void>((resolve, reject) => {
      let observing = false
      let observation: Promise<void> | undefined
      child.once('error', abort)
      child.on('message', (message) => {
        if (observing) return abort()

        observing = true
        observation = (async () => {
          try {
            if (failure) return

            const reply = await observe(message)

            if (failure) return

            if (reply) child.send(reply)

            if (
              expected !== null &&
              message &&
              typeof message === 'object' &&
              'boundary' in message &&
              message.boundary === expected &&
              !matched
            ) {
              matched = true
              child.kill('SIGKILL')
            }
          } catch {
            failure = new Error('Unexpected worker evidence')
            cancel()
          } finally {
            observing = false
          }
        })()
      })
      child.once('close', async (code, signal) => {
        await observation
        const ok = expected === null ? code === 0 : matched && signal === 'SIGKILL'

        if (failure || !ok) reject(failure ?? new Error('Worker exited without required evidence'))
        else resolve()
      })
      child.send(input, (error) => {
        if (error) abort()
      })
    })
  } finally {
    clearTimeout(timer)
    process.off('SIGINT', abort)
    process.off('SIGTERM', abort)
  }
}

export async function park(boundary: string, id: string, effect: string): Promise<never> {
  if (!process.send) throw new Error('Supervisor required')

  process.send({ boundary, id, effect })
  return new Promise(() => {})
}
