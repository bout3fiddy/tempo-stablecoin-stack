import type { Clock, Scheduler } from '../../shared/runtime/index.ts'

export interface PrivateTransport {
  fetch(url: string, init: RequestInit): Promise<Response>
  clock: Pick<Clock, 'now' | 'monotonic'>
  scheduler: Pick<Scheduler, 'timeout'>
}

// Check streamed, decompressed bytes. Content-Length alone does not bound either chunked or
// compressed upstream replies. Never include an upstream diagnostic/body in an exception.
export async function boundedText(response: Response, limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 262144) throw new Error('Reply limit')

  const reader = response.body?.getReader()

  if (!reader) throw new Error('Missing upstream reply')

  const bytes = Buffer.alloc(limit)
  let length = 0

  try {
    for (let reads = 0; reads <= limit; reads++) {
      const { done, value } = await reader.read()

      if (done) return bytes.toString('utf8', 0, length)

      if (!value.length || value.length > limit - length) break

      bytes.set(value, length)
      length += value.length
    }

    throw new Error('Upstream reply too large')
  } finally {
    await reader.cancel()
    reader.releaseLock()
  }
}
