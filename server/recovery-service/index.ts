import type { Hex } from 'viem'
import { RecoveryError } from '../../chain/recovery/plan.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import { recoveryPath, type RecoveryRouteInputs } from '../../shared/protocol/recovery-service.ts'
import { InvalidRecoveryProof } from '../recovery-credential/index.ts'
import { RecoveryRefusal, requireRecovery as check } from '../recovery-store/database.ts'
import { context } from './context.ts'
import { enroll, start, verifyInbox } from './intake.ts'
import { veto } from './journal.ts'
import type { Ports, Settings } from './model.ts'
import { outflowLane } from './outflow.ts'
import { mountPromotion } from './promotion.ts'
import { browserSteps } from './steps.ts'
import { status } from './status.ts'
import { approve, prepare, tick } from './workflow.ts'

const fields = {
  enroll: ['bridge', 'inbox'],
  start: ['locator'],
  'promotion-open': ['operation'],
  'promotion-status': ['operation'],
  'promotion-approve': ['operation', 'id', 'b', 'h'],
  status: ['operation'],
  begin: ['operation'],
  finish: ['operation', 'proofJSON'],
  prepare: ['operation'],
  approve: ['operation', 'signature'],
  'verify-inbox': ['id', 'token'],
  veto: ['id', 'token'],
} satisfies { [K in keyof RecoveryRouteInputs]: (keyof RecoveryRouteInputs[K])[] }
type Route = keyof typeof fields

const maxBodyBytes = 65536
const networkErrorCodes = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EHOSTUNREACH',
])

// Secret-free worker failure classification: emits only static categories, SQLSTATE codes, or
// sanitized constructor names — never raw messages, tokens, URLs, SQL text or stack traces.
export function classifyWorkerError(error: unknown): string {
  if (error instanceof RecoveryRefusal) return 'recovery_refusal'

  if (error instanceof RecoveryError) return 'recovery_error'

  if (error instanceof InvalidRecoveryProof) return 'invalid_proof'

  if (error && typeof error === 'object') {
    const record = error as { name?: unknown; code?: unknown }

    if (record.name === 'AbortError' || record.name === 'TimeoutError') return 'aborted'

    if (typeof record.code === 'string') {
      if (/^[0-9A-Z]{5}$/.test(record.code)) return `pg_${record.code}`

      if (networkErrorCodes.has(record.code)) return `net_${record.code}`
    }

    if (error instanceof Error) {
      const ctor = error.constructor?.name ?? ''

      if (/^[A-Za-z][A-Za-z0-9]{0,31}$/.test(ctor)) return `error_${ctor}`
    }
  }

  return 'unknown'
}

function parseStartAttempt(headers: Headers): number | undefined {
  const raw = headers.get('x-recovery-attempt')

  if (raw === null) return undefined

  check(/^[1-9]\d{0,15}$/.test(raw))
  const value = Number(raw)
  check(Number.isSafeInteger(value))
  check(value > 0)
  return value
}

async function body(req: Request, route: Route, runtime: Runtime) {
  check(req.headers.get('content-type') === 'application/json')
  check(!req.headers.has('content-encoding'))
  const declared = req.headers.get('content-length')
  const size = declared === null ? maxBodyBytes : Number(declared)
  check(Number.isSafeInteger(size))
  check(size > 0)
  check(size <= maxBodyBytes)
  check(req.body)
  const bytes = Buffer.alloc(size)
  const reader = req.body.getReader()
  let offset = 0
  let timedOut = false
  const deadline = runtime.scheduler.after(10000, () => {
    timedOut = true
    void reader.cancel().catch(() => {})
  })

  try {
    for (;;) {
      const { done, value } = await reader.read()
      check(!timedOut)

      if (done) break

      check(value.length > 0)
      check(value.length <= size - offset)
      bytes.set(value, offset)
      offset += value.length
    }
  } catch (error) {
    void reader.cancel().catch(() => {})
    throw error
  } finally {
    deadline.cancel()
    reader.releaseLock()
  }

  check(offset > 0)
  check(declared === null || offset === size)
  const data = JSON.parse(bytes.toString('utf8', 0, offset))
  check(data)
  check(typeof data === 'object')
  check(!Array.isArray(data))
  check(Object.keys(data).length === fields[route].length)

  for (const field of fields[route]) {
    check(Object.hasOwn(data, field))
    check(typeof data[field] === 'string')
  }

  return data as Record<string, string>
}

function reply(status: number, output: unknown) {
  const headers = new Headers({
    'cache-control': 'no-store',
    'content-type': 'application/json',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  })

  if (status === 405) headers.set('allow', 'POST')

  return new Response(JSON.stringify(output), { status, headers })
}

// Production intake must expose fetch only on /run/recovery/http.sock (0660) behind mTLS.
// This service opens no listener. Never log tokens, credentials or raw errors.
export async function recoveryService(settings: Settings, ports: Ports, runtime: Runtime) {
  const ctx = await context(settings, ports, runtime)
  let promotion: Awaited<ReturnType<typeof mountPromotion>> | undefined

  try {

    // IAM-backed production must not claim readiness for a replacement-only authority.
    check(!settings.database || ports.promotion)

    if (ports.promotion) promotion = await mountPromotion(ctx, ports.promotion)
  } catch (error) {
    await ctx.close()
    throw error
  }

  const steps = browserSteps(ctx)
  const site = new URL(settings.origin)
  const inFlight = new Set<Promise<Response>>()
  let activeTick: Promise<boolean> | null = null
  let closed = false

  async function route(name: Route, input: Record<string, string>, headers: Headers) {
    switch (name) {
      case 'enroll':
        return enroll(ctx, input.bridge!, input.inbox!)
      case 'start':
        return start(ctx, input.locator!, parseStartAttempt(headers))
      case 'promotion-open':
        check(promotion)
        return promotion.open(input.operation!)
      case 'promotion-status':
        check(promotion)
        return promotion.status(input.operation!)
      case 'promotion-approve':
        check(promotion)
        return promotion.approve(input.operation!, input.id!, input.b as Hex, input.h as Hex)
      case 'verify-inbox':
        await verifyInbox(ctx, input.id!, input.token!)
        return { received: true }
      case 'veto':
        await veto(ctx, input.id!, input.token!)
        return { received: true }
    }

    const op = await ctx.read(input.operation!)

    switch (name) {
      case 'status':
        return status(ctx, op)
      case 'begin':
        return steps.begin(headers, op)
      case 'finish':
        return steps.finish(headers, op, input.proofJSON!)
      case 'prepare':
        return prepare(ctx, op)
      case 'approve':
        return approve(ctx, op, input.signature as Hex)
    }
  }

  async function handle(req: Request) {
    if (req.method !== 'POST') return reply(405, {})

    try {
      const url = new URL(req.url)
      const fetchSite = req.headers.get('sec-fetch-site')
      check(req.headers.get('host') === site.host)
      check(url.host === site.host)
      check(req.headers.get('origin') === site.origin)
      check(fetchSite === null || fetchSite === 'same-origin')
      check(url.pathname.startsWith(recoveryPath))
      check(url.href === url.origin + url.pathname)
      const name = url.pathname.slice(recoveryPath.length)
      check(Object.hasOwn(fields, name))
      await ctx.fence()
      const input = await body(req, name as Route, runtime)
      const output = await route(name as Route, input, req.headers)
      await ctx.fence()
      return reply(200, output)
    } catch {
      return reply(400, { error: 'recovery_unavailable' })
    }
  }

  // Fair even when a lane is backlogged or failing: each tick starts at the next lane. No lane
  // can open a promotion; only already sealed promotion bytes enter periodic reconciliation.
  const outflow = ports.outflow ? outflowLane(ctx, ports.outflow) : undefined
  const lanes: (() => Promise<boolean>)[] = [() => tick(ctx)]

  const mounted = promotion

  if (mounted) lanes.push(() => mounted.advanceNext())

  if (outflow) lanes.push(() => outflow.advanceNext())

  check(lanes.length >= 1)
  check(lanes.length <= 3)
  let first = 0

  async function next() {
    first = (first + 1) % lanes.length

    for (let offset = 0; offset < lanes.length; offset++) {
      if (await lanes[(first + offset) % lanes.length]!()) return true
    }

    return false
  }

  async function advance() {
    if (activeTick || closed) return false

    activeTick = next()

    try {
      return await activeTick
    } finally {
      activeTick = null
    }
  }

  // Bounded, non-secret health and error-classification signal. A failed tick never rewinds a
  // committed claim.
  let failed = false
  let failures = 0
  let lastErrorClass: string | null = null
  const timer = runtime.scheduler.every(1000, () => {
    if (!activeTick && !closed) {
      void advance().then(
        () => {
          failed = false
          failures = 0
          lastErrorClass = null
        },
        (error: unknown) => {
          failed = true
          failures = Math.min(1000, failures + 1)
          const classification = classifyWorkerError(error)
          lastErrorClass = classification
          ports.onWorkerError?.({ classification, failures })
        },
      )
    }
  })
  const workerFailed = () => failed || (outflow?.degraded() ?? false)
  return {
    async fetch(request: Request) {
      if (closed || inFlight.size >= 8) return reply(503, {})

      const response = handle(request)
      inFlight.add(response)

      try {
        return await response
      } finally {
        inFlight.delete(response)
      }
    },
    advance,
    workerFailed,
    workerStatus: () => ({ failed: workerFailed(), failures, lastErrorClass }),
    async close() {
      closed = true
      timer.cancel()

      await Promise.allSettled(inFlight)

      // Drain a claimed sign/send before releasing this process's generation and DB pool.
      try {
        if (activeTick) await activeTick
      } finally {
        await ctx.close()
      }
    },
  }
}
