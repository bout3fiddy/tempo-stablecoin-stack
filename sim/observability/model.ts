// An independent model of the diagnostics emitter (server/observability/diagnostics.ts) and of
// support references (server/observability/attempts.ts), written from the export contract rather
// than from the code, for the properties in diagnostics.test.ts and wallet.ts. The vocabularies
// are the service's own lists; every exported line is also judged by the collector's independent
// schema (deploy/observability/collector/schema.mjs), which keeps its own.
//
// The emitter: a signal is read once, field by field, and rebuilt from primitives, or dropped. An
// admitted record waits in a queue of at most 64 for one sequential drain, which a deferred step
// starts; one write is in flight at a time, a failed write is counted and never retried, and each
// line carries the counters at the moment it is written. Within a window of one monotonic second
// an identical record, or any record once 128 distinct ones were admitted, is suppressed.
import { reconstruct } from '../../deploy/observability/collector/schema.mjs'
import {
  identityStages,
  progressValues,
  serverCauses,
  serviceStages,
  workerStages,
} from '../../server/observability/diagnostics.ts'
import { browserCauses, browserStages, capabilities } from '../../server/observability/schema.ts'

export interface Exported {
  event: string
  stage: string
  outcome: string
  cause?: string | undefined
  capability?: string | undefined
  progress?: string | undefined
  supportRef?: string | undefined
  status?: number | undefined
  durationMs?: number | undefined
}

/** A line as written: the record and the emitter's counters at that moment. */
export type Line = Exported & { suppressed: number; dropped: number }

const oneOf = (list: readonly string[], value: unknown): value is string =>
  typeof value === 'string' && list.includes(value)

const serverStages: Readonly<Record<string, readonly string[]>> = {
  http: ['request'],
  identity: identityStages,
  service: serviceStages,
}

/** Without the keys whose value is undefined, as JSON would write it. */
const defined = <T extends object>(value: T) => JSON.parse(JSON.stringify(value)) as T

/**
 * The record the emitter must export for `input`, or undefined where it must drop it. `text`
 * names a support reference's printable text: only references the service minted have one.
 */
export function expected(
  input: unknown,
  text: (ref: unknown) => string | undefined,
): Exported | undefined {
  let read: Record<string, unknown>

  try {
    if (input === null || input === undefined) return

    const source = input as Record<string, unknown>
    read = {}

    for (const key of [
      'event',
      'stage',
      'outcome',
      'cause',
      'capability',
      'progress',
      'ref',
      'durationMs',
      'status',
    ])
      read[key] = source[key]
  } catch {
    return
  }

  const { event, stage, outcome, cause, capability, progress, ref, durationMs, status } = read

  if (outcome !== 'ok' && outcome !== 'failed') return

  if (event === 'browser_failure_untrusted') {
    const valid =
      outcome === 'failed' &&
      progress === undefined &&
      oneOf(browserStages, stage) &&
      oneOf(browserCauses, cause) &&
      oneOf(capabilities, capability)
    return valid
      ? defined({ event, stage, outcome, cause, capability, supportRef: text(ref) })
      : undefined
  }

  if (typeof event !== 'string' || !Object.hasOwn(serverStages, event)) return

  if (!oneOf(serverStages[event]!, stage)) return

  if (cause !== undefined && !oneOf(serverCauses, cause)) return

  if (
    progress !== undefined &&
    !(outcome === 'ok' && oneOf(workerStages, stage) && oneOf(progressValues, progress))
  )
    return

  return defined({
    event,
    stage,
    outcome,
    cause: cause as string | undefined,
    progress: progress as string | undefined,
    supportRef: text(ref),
    status: Number.isInteger(status) && Number(status) >= 100 && Number(status) <= 599
      ? Number(status)
      : undefined,
    durationMs:
      typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0
        ? Math.min(600_000, Math.round(durationMs))
        : undefined,
  })
}

/** What a sink does with one write: accepts it, throws, rejects, or never settles. */
export type Write = 'ok' | 'throw' | 'reject' | 'stall'

export class EmitterModel {
  readonly queue: Exported[] = []
  /** Lines the sink accepted, in order. */
  readonly delivered: Line[] = []
  suppressed = 0
  dropped = 0
  /** Sink calls so far. */
  writes = 0
  /** The write in flight on a stalled sink. */
  stalled: Line | undefined
  /** A drain was deferred and has not started. */
  scheduled = false
  /** Why records were refused, for coverage. */
  readonly refusals = { invalid: 0, duplicate: 0, window: 0, full: 0 }
  #seen = new Set<string>()
  #until = 0
  #draining = false

  constructor(private readonly behaviour: (write: number) => Write) {}

  stats() {
    return { suppressed: this.suppressed, dropped: this.dropped, queued: this.queue.length }
  }

  emit(record: Exported | undefined, now: number): boolean {
    if (!record) {
      this.refusals.invalid++
      this.dropped++
      return false
    }

    if (now >= this.#until) {
      this.#until = now + 1000
      this.#seen.clear()
    }

    const { event, stage, outcome, cause, progress, status, capability, supportRef } = record
    const key = JSON.stringify([
      event,
      stage,
      outcome,
      cause,
      progress,
      status,
      capability,
      supportRef,
    ])

    if (this.#seen.size >= 128 || this.#seen.has(key)) {
      this.refusals[this.#seen.has(key) ? 'duplicate' : 'window']++
      this.suppressed++
      return false
    }

    if (this.queue.length >= 64) {
      this.refusals.full++
      this.dropped++
      return false
    }

    this.#seen.add(key)
    this.queue.push(record)

    if (!this.#draining) {
      this.#draining = true
      this.scheduled = true
    }

    return true
  }

  /** The deferred drain starts. */
  start() {
    if (!this.scheduled) return

    this.scheduled = false
    this.#pump()
  }

  /** The stalled write settles. */
  release(ok: boolean) {
    const line = this.stalled

    if (!line) return

    this.stalled = undefined

    if (ok) this.delivered.push(line)
    else this.dropped++

    this.#pump()
  }

  #pump() {
    while (!this.stalled && this.queue.length) {
      const line = { ...this.queue.shift()!, suppressed: this.suppressed, dropped: this.dropped }
      const write = this.behaviour(this.writes++)

      if (write === 'ok') this.delivered.push(line)
      else if (write === 'stall') this.stalled = line
      else this.dropped++
    }

    if (!this.stalled) this.#draining = false
  }
}

/**
 * Why an exported line is unacceptable, or undefined: it must end with one newline, pass the
 * collector's schema unchanged and contain none of `secrets`.
 */
export function rejectLine(line: string, secrets: readonly string[]): string | undefined {
  if (!line.endsWith('\n') || line.indexOf('\n') !== line.length - 1)
    return 'not one newline-terminated line'

  const kept = reconstruct(Buffer.from(line))

  if (kept === undefined) return 'refused by the collector schema'

  try {
    const a = JSON.stringify(Object.entries(JSON.parse(kept)).sort())
    const b = JSON.stringify(Object.entries(JSON.parse(line)).sort())

    if (a !== b) return `changed by the collector schema: ${kept}`
  } catch {
    return 'not JSON'
  }

  const leaked = secrets.find((secret) => secret && line.includes(secret))
  return leaked === undefined ? undefined : `exports a private value (${leaked.length} chars)`
}

/** The support reference format the collector accepts (printable: S- and 16 hex digits). */
export const collectorAcceptsRef = (text: unknown) =>
  reconstruct(
    Buffer.from(
      JSON.stringify({
        event: 'http',
        stage: 'request',
        outcome: 'ok',
        dropped: 0,
        suppressed: 0,
        supportRef: text,
      }) + '\n',
    ),
  ) !== undefined

const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/**
 * Support references by lookup key (attempts.ts): a client's key is a lowercase version 4 UUID
 * or nothing; a reference is fresh unless the key's own is still live; a key keeps its reference
 * for 180 s from minting, never refreshed by use; at most 1024 keys, the oldest evicted first.
 * What `get` must return: undefined, the reference minted earlier (by identity), or a fresh one.
 */
export class AttemptsModel {
  readonly #active = new Map<string, { ref: object; expires: number }>()
  evicted = 0
  /** The key evicted last, for capacity: it has no reference now, live or not. */
  lastEvicted: string | undefined

  expect(nonce: string | undefined, now: number): { ref?: object; fresh: boolean } {
    if (nonce !== undefined && !uuidV4.test(nonce)) return { fresh: false }

    const found = nonce === undefined ? undefined : this.#active.get(nonce)
    return found && found.expires > now ? { ref: found.ref, fresh: false } : { fresh: true }
  }

  /** Records the reference `get` minted for `nonce` at `now`. */
  minted(nonce: string | undefined, now: number, ref: object) {
    if (nonce === undefined) return

    this.#active.delete(nonce)

    if (this.#active.size >= 1024) {
      this.lastEvicted = this.#active.keys().next().value!
      this.#active.delete(this.lastEvicted)
      this.evicted++
    }

    this.#active.set(nonce, { ref, expires: now + 180_000 })
  }
}
