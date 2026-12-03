import {
  workerStages,
  type Diagnostics,
  type Progress,
  type Signal,
  type WorkerStage,
} from './diagnostics.ts'
import { member } from './schema.ts'

// An unchanged state that was already admitted repeats at most once per interval.
export const reminderIntervalMs = 300_000

// A pass still pending after this long is reported. Readiness already refuses after 60 s.
export const overdueMs = 60_000

// Coalescing per slot (readiness or one worker): within one window a slot exports each state at
// most once. A transition back to a state already exported in the window is held, counted as
// suppressed and offered again at the slot's next evaluation. Every distinct state, including each
// failure cause, still reaches the emitter, and the latest state follows within one window.
export const transitionWindowMs = 10_000

// While a pending pass's overdue record is refused or held, its timer offers it again this often.
export const overdueRetryMs = transitionWindowMs

export const readinessCauses = ['pass_unhealthy', 'probe_refused', 'probe_timeout'] as const
export type Readiness = 'ready' | (typeof readinessCauses)[number]
type Reported = 'ok' | 'failed' | 'overdue'

// `emitted`: queued now. `current`: the admitted state within its reminder interval.
// `refused`: held by coalescing or refused by the emitter; nothing was committed.
type Admission = 'emitted' | 'current' | 'refused'

// `reported` changes only after the emitter queues the record. A refusal leaves it unchanged so the
// next evaluation of the slot offers the state again.
interface Slot<State extends string> {
  reported: State | undefined
  reportedAt: number
  windowAt: number
  exported: Set<State>
}

interface WorkerSlot extends Slot<Reported> {
  stage: WorkerStage
  advanced: boolean
}

function emptySlot<State extends string>(): Slot<State> {
  return { reported: undefined, reportedAt: 0, windowAt: 0, exported: new Set() }
}

// Only the scanner returns whether it committed a page. Every other worker resolves void after
// recording its own retry or backoff, so a resolved pass is not evidence of completed work.
function progressOf(stage: WorkerStage, value: unknown): Progress {
  if (stage !== 'worker_scan' || typeof value !== 'boolean') return 'unreported'

  return value ? 'advanced' : 'none'
}

// Bounded per-process summary of readiness and worker passes: one slot per worker plus readiness,
// each holding at most four states per window. Nothing here can throw into, delay or change the
// supervised work. Admission means local queueing only, never delivery.
export class ServiceReport {
  private readonly workers: WorkerSlot[]
  private readonly readiness = emptySlot<Readiness>()

  constructor(
    private readonly diagnostics: Diagnostics,
    stages: readonly WorkerStage[],
  ) {
    if (
      stages.length < 1 ||
      stages.length > workerStages.length ||
      new Set(stages).size !== stages.length ||
      !stages.every((stage) => member(workerStages, stage))
    )
      throw new Error('Invalid worker stages')

    this.workers = stages.map((stage) => ({ ...emptySlot<Reported>(), stage, advanced: false }))
  }

  get size() {
    return this.workers.length
  }

  // One-shot records; a refusal is counted by the emitter and the lifecycle step is not repeated.
  lifecycle(stage: 'listen' | 'drain', outcome: 'ok' | 'failed', durationMs?: number) {
    return this.diagnostics.emit({ event: 'service', stage, outcome, durationMs })
  }

  // Evaluations happen only when /health/ready or a pre-ready request arrives. A concurrent or
  // non-GET evaluation is not a state and is never passed here.
  ready(state: Readiness, now: number, durationMs?: number) {
    try {
      const failed = state !== 'ready'
      this.admit(this.readiness, state, now, {
        event: 'service',
        stage: 'ready',
        outcome: failed ? 'failed' : 'ok',
        cause: failed ? state : undefined,
        durationMs,
      })
    } catch {
      this.diagnostics.drop()
    }
  }

  pass(index: number, ok: boolean, value: unknown, now: number, durationMs: number) {
    try {
      const worker = this.worker(index)

      if (!ok) {
        worker.advanced = false
        this.admit(worker, 'failed', now, this.signal(worker, 'failed', durationMs))
        return
      }

      const progress = progressOf(worker.stage, value)
      worker.advanced ||= progress === 'advanced'
      const summary = progress === 'unreported' ? progress : worker.advanced ? 'advanced' : 'none'
      const signal = this.signal(worker, 'ok', durationMs, summary)

      // Scan progress accumulates until a record carrying it is actually queued.
      if (this.admit(worker, 'ok', now, signal) === 'emitted') worker.advanced = false
    } catch {
      this.diagnostics.drop()
    }
  }

  // Called by a timer while the pass is still pending; the loop itself remains blocked. Returns
  // false only when the record still needs admission, so the caller can offer it again.
  overdue(index: number, now: number, durationMs: number) {
    try {
      const worker = this.worker(index)
      const signal = this.signal(worker, 'overdue', durationMs)
      return this.admit(worker, 'overdue', now, signal) !== 'refused'
    } catch {
      this.diagnostics.drop()
      return true
    }
  }

  private worker(index: number) {
    const worker = this.workers[index]

    if (!worker) throw new Error('Unknown worker')

    return worker
  }

  private signal(worker: WorkerSlot, state: Reported, durationMs: number, progress?: Progress) {
    return {
      event: 'service',
      stage: worker.stage,
      outcome: state === 'ok' ? 'ok' : 'failed',
      cause: state === 'overdue' ? 'overdue' : undefined,
      progress,
      durationMs,
    } satisfies Signal
  }

  private admit<State extends string>(
    slot: Slot<State>,
    state: State,
    now: number,
    signal: Signal,
  ): Admission {
    if (!Number.isFinite(now) || now < slot.windowAt || now < slot.reportedAt)
      throw new Error('Clock moved backwards')

    if (state === slot.reported && now - slot.reportedAt < reminderIntervalMs) {
      if (signal.outcome === 'failed') this.diagnostics.suppress()

      return 'current'
    }

    if (now - slot.windowAt >= transitionWindowMs) {
      slot.windowAt = now
      slot.exported.clear()
    }

    if (slot.exported.has(state)) {
      this.diagnostics.suppress()
      return 'refused'
    }

    // Readiness has four states and workers three, so a full window already returned above.
    if (slot.exported.size >= 4) throw new Error('Slot window overflow')

    if (!this.diagnostics.emit(signal)) return 'refused'

    slot.reported = state
    slot.reportedAt = now
    slot.exported.add(state)
    return 'emitted'
  }
}
