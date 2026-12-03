import type { Clock, Scheduler } from '../../shared/runtime/index.ts'
import type { AwsDeps, CredentialSource } from '../pool-funding/aws.ts'

export type RecoveryKmsRuntime = {
  credentials: CredentialSource
  fetch: (url: string, init: RequestInit) => Promise<Response>
  clock: Pick<Clock, 'now'>
  scheduler: Pick<Scheduler, 'timeout'>
}

// Both KMS success replies are a few hundred bytes. Bound decoded bytes even for chunked bodies.
const responseLimitBytes = 4096

async function responseText(response: Response) {
  const reader = response.body?.getReader()

  if (!reader) throw new Error('Missing KMS response')

  const bytes = Buffer.alloc(responseLimitBytes)
  let size = 0

  try {
    for (let reads = 0; reads <= responseLimitBytes; reads++) {
      const part = await reader.read()

      if (part.done) return bytes.toString('utf8', 0, size)

      if (!part.value.length || part.value.length > responseLimitBytes - size) break

      bytes.set(part.value, size)
      size += part.value.length
    }

    await reader.cancel()
    throw new Error('Invalid KMS response size')
  } finally {
    reader.releaseLock()
  }
}

export function kmsTransport(region: string, runtime: RecoveryKmsRuntime): AwsDeps {
  const { credentials, clock, scheduler, fetch: send } = runtime

  return {
    region,
    credentials,
    now: () => clock.now(),
    timeout: (ms) => scheduler.timeout(ms),
    async fetch(url, init) {
      const reply = await send(url, { ...init, redirect: 'error' })
      return { status: reply.status, headers: reply.headers, text: () => responseText(reply) }
    },
  }
}
