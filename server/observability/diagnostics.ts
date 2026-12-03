import { referenceText, type SupportRef } from './attempts.ts'
import {
  browserStages,
  browserCauses,
  capabilities,
  member,
  type BrowserStage,
  type BrowserCause,
  type Capability,
} from './schema.ts'
import type { Sink } from './sinks.ts'
import type { Runtime } from '../../shared/runtime/index.ts'

export const identityStages = [
  'challenge',
  'challenge_store',
  'challenge_spend',
  'transaction_open',
  'credential_lookup',
  'credential_insert',
  'counter_update',
  'verification',
  'session',
] as const

// Protected startup gates in execution order. Each gate reports once per process start.
export const startupStages = [
  'startup_process',
  'startup_ledger',
  'startup_deployment',
  'startup_payment_checks',
  'startup_sheet',
  'startup_quarantine',
  'startup_admission',
  'startup_signers',
  'startup_handlers',
] as const

// One stage per scheduled worker task, in the composition's task order.
export const workerStages = [
  'worker_issue',
  'worker_broadcast',
  'worker_poll_stalled',
  'worker_scan',
  'worker_expire_unsigned',
  'worker_payout',
] as const
export const serviceStages = [
  'ready',
  'worker',
  'scan_snapshot',
  'backing_report',
  ...startupStages,
  'listen',
  'drain',
  ...workerStages,
] as const
export const serverCauses = [
  'refused',
  'stale',
  'invalid_proof',
  'capacity',
  'unknown',
  'pass_unhealthy',
  'probe_refused',
  'probe_timeout',
  'overdue',
] as const

// Only successful worker_* records carry progress. `unreported`: the worker's return contract
// does not report work; `none`/`advanced`: the scanner returned whether it committed a page.
export const progressValues = ['advanced', 'none', 'unreported'] as const
export type ServiceStage = (typeof serviceStages)[number]
export type StartupStage = (typeof startupStages)[number]
export type WorkerStage = (typeof workerStages)[number]
export type ServerCause = (typeof serverCauses)[number]
export type Progress = (typeof progressValues)[number]
type ServerStage = (typeof identityStages)[number] | ServiceStage | 'request'
type Cause = ServerCause | BrowserCause
type Outcome = 'ok' | 'failed'
// Optional fields may be present and undefined: fields() reads each by value, never by key.
export interface Signal {
  event: 'http' | 'identity' | 'service' | 'browser_failure_untrusted'
  stage: ServerStage | BrowserStage
  outcome: Outcome
  cause?: Cause | undefined
  capability?: Capability | undefined
  progress?: Progress | undefined
  ref?: SupportRef | undefined
  durationMs?: number | undefined
  status?: number | undefined
}

// Reconstruct from primitives exactly once; never serialize the input, its toJSON, or its keys.
function fields(input: Signal) {
  const { event, stage, outcome, cause, capability, progress, ref, durationMs, status } = input

  if (!member(['ok', 'failed'], outcome)) return

  if (event === 'browser_failure_untrusted') {
    if (
      progress !== undefined ||
      outcome !== 'failed' ||
      !member(browserStages, stage) ||
      !member(browserCauses, cause) ||
      !member(capabilities, capability)
    )
      return

    return { event, stage, outcome, cause, capability, supportRef: referenceText(ref) }
  }

  if (!(
    (event === 'http' && stage === 'request') ||
    (event === 'identity' && member(identityStages, stage)) ||
    (event === 'service' && member(serviceStages, stage))
  ))
    return

  if (cause !== undefined && !member(serverCauses, cause)) return

  if (
    progress !== undefined &&
    (outcome !== 'ok' || !member(workerStages, stage) || !member(progressValues, progress))
  )
    return

  return {
    event,
    stage,
    outcome,
    cause,
    progress,
    supportRef: referenceText(ref),
    status:
      typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
        ? status
        : undefined,
    durationMs:
      typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0
        ? Math.min(600_000, Math.round(durationMs))
        : undefined,
  }
}

export class Diagnostics {
  private readonly queue: NonNullable<ReturnType<typeof fields>>[] = []
  private readonly seen = new Set<string>()
  private until = 0
  private draining = false
  private suppressed = 0
  private drops = 0

  // The entry point supplies the sink (sinks.ts); the runtime's monotonic clock times the
  // deduplication window and durations, and its scheduler starts the drain after this step.
  constructor(
    private readonly sink: Sink,
    private readonly runtime: Pick<Runtime, 'clock' | 'scheduler'>,
  ) {}

  /** Monotonic milliseconds, for durations reported through this emitter. */
  now() {
    return this.runtime.clock.monotonic()
  }

  stats() {
    return { suppressed: this.suppressed, dropped: this.drops, queued: this.queue.length }
  }

  suppress() {
    this.suppressed = Math.min(Number.MAX_SAFE_INTEGER, this.suppressed + 1)
  }

  drop() {
    this.drops = Math.min(Number.MAX_SAFE_INTEGER, this.drops + 1)
  }

  // True only when the record entered the local queue. Admission is not delivery: the sink write
  // can still fail or hang and is never retried. Every refusal is counted before returning false.
  emit(input: Signal): boolean {
    try {
      const item = fields(input)

      if (!item) {
        this.drop()
        return false
      }

      const now = this.now()

      if (now >= this.until) {
        this.until = now + 1000
        this.seen.clear()
      }

      const key = [
        item.event,
        item.stage,
        item.outcome,
        item.cause,
        item.progress,
        item.status,
        item.capability,
        item.supportRef,
      ].join('|')

      if (this.seen.size >= 128 || this.seen.has(key)) {
        this.suppress()
        return false
      }

      if (this.queue.length >= 64) {
        this.drop()
        return false
      }

      this.seen.add(key)
      this.queue.push(item)

      if (!this.draining) {
        this.draining = true
        this.runtime.scheduler.defer(() => void this.drain())
      }

      return true
    } catch {
      this.drop()
      return false
    }
  }

  private async drain() {

    // No retries or pending sink promises per request. A hung sink costs one slot forever.
    while (this.queue.length) {
      const item = this.queue.shift()!

      try {
        const record = { ...item, suppressed: this.suppressed, dropped: this.drops }
        await this.sink(JSON.stringify(record) + '\n')
      } catch {
        this.drop()
      }
    }

    this.draining = false
  }
}

// Adapter only: caller supplies a real stage with a rejecting failure contract. Never logs result.
// One-shot records: a refused admission is already counted and is not offered again.
export async function observe<T>(
  diagnostics: Diagnostics | undefined,
  event: 'service' | 'identity',
  stage: ServerStage,
  work: () => Promise<T>,
  ref?: SupportRef,
) {
  const start = diagnostics?.now() ?? 0

  try {
    const result = await work()

    if (diagnostics)
      diagnostics.emit({ event, stage, ref, outcome: 'ok', durationMs: diagnostics.now() - start })

    return result
  } catch (error) {
    if (diagnostics)
      diagnostics.emit({
        event,
        stage,
        ref,
        outcome: 'failed',
        durationMs: diagnostics.now() - start,
      })

    throw error
  }
}
