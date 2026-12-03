import type { Hono } from 'hono'
import type { Runtime } from '../../shared/runtime/index.ts'
import type { AuthEnv } from '../identity/http.ts'
import { Attempts, referenceText, validNonce } from './attempts.ts'
import type { Diagnostics } from './diagnostics.ts'
import { browserStages, browserCauses, capabilities, member } from './schema.ts'

const limit = 256

// Enforce the actual streamed byte count even if Content-Length is absent or lies.

async function readReport(request: Request, scheduler: Runtime['scheduler']) {
  const reader = request.body?.getReader()

  if (!reader) return 400 as const

  const bytes = new Uint8Array(limit)
  let length = 0
  let expired = false
  const timeout = scheduler.after(2000, () => {
    expired = true
    void reader.cancel().catch(() => {})
  })

  try {

    // Reject empty chunks rather than looping without progress.
    for (;;) {
      const chunk = await reader.read()

      if (expired) return 408 as const

      if (chunk.done) break

      if (!chunk.value.length || length + chunk.value.length > limit) {
        void reader.cancel().catch(() => {})
        return 413 as const
      }

      bytes.set(chunk.value, length)
      length += chunk.value.length
    }

    const body = JSON.parse(new TextDecoder().decode(bytes.subarray(0, length)))

    if (!body || typeof body !== 'object' || Object.keys(body).length !== 3) return 400 as const

    const { stage, cause, capability } = body

    if (
      !member(browserStages, stage) ||
      !member(browserCauses, cause) ||
      !member(capabilities, capability)
    )
      return 400 as const

    return { stage, cause, capability }
  } catch {
    return 400 as const
  } finally {
    timeout.cancel()
    reader.releaseLock()
  }
}

export const reportPath = '/api/diagnostics/wallet-failure'

export function browserReports(
  app: Hono<AuthEnv>,
  origin: string,
  attempts: Attempts,
  diagnostics: Diagnostics,
  runtime: Pick<Runtime, 'clock' | 'scheduler'>,
) {
  let remaining = 0,
    until = 0,
    reading = 0
  app.post(reportPath, async (c) => {
    if (c.req.header('Origin') !== origin) return c.body(null, 403)

    if (c.req.header('Content-Type') !== 'application/json') return c.body(null, 415)

    const now = runtime.clock.monotonic()

    if (now >= until) {
      remaining = 30
      until = now + 60_000
    }

    if (remaining === 0 || reading >= 4) {
      diagnostics.suppress()
      return c.body(null, 429)
    }

    remaining--

    if (Number(c.req.header('Content-Length')) > limit) return c.body(null, 413)

    const nonce = c.req.header('Idempotency-Key')

    if (nonce !== undefined && !validNonce(nonce)) return c.body(null, 400)

    reading++

    try {
      const body = await readReport(c.req.raw, runtime.scheduler)

      if (typeof body === 'number') return c.body(null, body)

      const ref = attempts.get(nonce)
      diagnostics.emit({
        event: 'browser_failure_untrusted',
        outcome: 'failed',
        ref,
        stage: body.stage,
        cause: body.cause,
        capability: body.capability,
      })
      const text = referenceText(ref)

      if (text) c.header('X-Support-Ref', text)

      return c.body(null, 204)
    } finally {
      reading--
    }
  })
}
