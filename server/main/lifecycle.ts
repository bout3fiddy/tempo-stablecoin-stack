import type { Runtime } from '../../shared/runtime/index.ts'
import type { Diagnostics, WorkerStage } from '../observability/diagnostics.ts'
import { classifyError, type ErrorClass } from '../observability/error-class.ts'
import {
  overdueMs,
  overdueRetryMs,
  ServiceReport,
  type Readiness,
} from '../observability/service.ts'

type Time = Pick<Runtime, 'clock' | 'scheduler'>

export interface WorkerFailureEvent {
  index: number
  stage?: WorkerStage
  errorClass: ErrorClass
  failures: number
}

// Diagnostics observe readiness and passes; they never decide them. `stages` names `workers`
// in the same order. Without diagnostics no timers or records are added. Every duration,
// deadline and sleep uses the runtime's monotonic clock and scheduler.
export interface Supervision {
  runtime: Time
  diagnostics?: Diagnostics
  stages?: readonly WorkerStage[]
  onWorkerFailure?: (event: WorkerFailureEvent) => void
}

// Report a pending pass as overdue. While its record is refused or held, one timer per pass
// offers it again; the pass, its schedule and readiness never see this timer. Cancel on settle.
function watchOverdue(report: ServiceReport, runtime: Time, index: number, start: number) {
  const { clock, scheduler } = runtime
  let timer = { cancel: () => {} }
  const check = () => {
    if (!report.overdue(index, clock.monotonic(), clock.monotonic() - start))
      timer = scheduler.after(overdueRetryMs, check)
  }
  timer = scheduler.after(overdueMs, check)
  return () => timer.cancel()
}

/**
 * How requests reach a service. Production's node:http listener (listener.ts, constructed only by
 * the entry points) opens a port. The simulator and in-process drivers call `Service.fetch`
 * directly and use the default in-process intake: no port and no sockets.
 */
export interface Intake {
  /** Starts accepting requests. */
  open(): Promise<void>
  /** Called once the open is reported and the signal checked; throws to refuse. */
  listening?(): void
  /** Stops accepting; resolves once every admitted request has its response. */
  close(): Promise<void>
  /** The drain deadline passed: stop waiting for open connections and drop them. */
  force(): void
}

/**
 * The supervised service. Requests enter only through `fetch`. `run` is its lifetime: open the
 * intake, run worker sweeps until the signal aborts, then drain. Every worker pass, pause,
 * readiness deadline, overdue report and the drain deadline is a step of `runtime.scheduler`, so
 * production drives from the real clock the same steps a simulator drives from virtual time.
 */
export interface Service {
  fetch(request: Request): Promise<Response>
  run(intake?: Intake): Promise<void>
  readonly report: ServiceReport | undefined
  workerFailures(): readonly {
    stage?: WorkerStage
    failures: number
    lastError: ErrorClass | null
  }[]
}

/** In-flight responses get this long after shutdown begins; then the intake is forced. */
export const drainMs = 5000

// One worker pass at a time. Refuse readiness during startup, backoff, a wedged task or drain.
export function service(
  fetch: (request: Request) => Response | Promise<Response>,
  workers: (() => Promise<unknown>)[],
  probe: () => Promise<void>,
  signal: AbortSignal,
  { runtime, diagnostics, stages, onWorkerFailure }: Supervision,
): Service {
  const { clock, scheduler } = runtime
  const report = diagnostics && new ServiceReport(diagnostics, stages ?? [])

  if (report && report.size !== workers.length) throw new Error('Worker stages mismatch')

  const tasks = workers.map((run) => ({
    run,
    failures: 0,
    due: 0,
    success: 0,
    lastError: null as ErrorClass | null,
  }))
  const healthy = () =>
    !signal.aborted &&
    tasks.length > 0 &&
    tasks.every(
      (task) => task.success > clock.monotonic() - 60_000 && task.success > 0 && !task.failures,
    )

  // Refusals after shutdown begins are reported once as `drain`, not as readiness causes.
  const observed = (state: Readiness, durationMs?: number) => {
    if (!signal.aborted) report?.ready(state, clock.monotonic(), durationMs)
  }
  let firstHealthyPass = false
  let probing: Promise<void> | undefined
  const active = new Set<Promise<Response>>()
  const handle = async (request: Request) => {
    if (signal.aborted || active.size >= 64) return new Response(null, { status: 503 })

    const readiness = new URL(request.url).pathname === '/health/ready'

    if (readiness || !firstHealthyPass) {
      if ((readiness && request.method !== 'GET') || probing)
        return new Response(null, { status: 503 })

      if (!healthy()) {
        observed('pass_unhealthy')
        return new Response(null, { status: 503 })
      }

      let cancel: (() => void) | undefined
      const start = clock.monotonic()

      try {
        probing = probe().finally(() => {
          probing = undefined
        })
        const ok = await Promise.race([
          probing.then(() => true),
          new Promise<false>((resolve) => {
            const timer = scheduler.after(2000, () => resolve(false))
            cancel = () => timer.cancel()
          }),
        ])

        if (!ok || !healthy()) {
          observed(ok ? 'pass_unhealthy' : 'probe_timeout', clock.monotonic() - start)
          return new Response(null, { status: 503 })
        }

        firstHealthyPass = true
        observed('ready', clock.monotonic() - start)

        if (readiness)
          return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } })
      } catch {
        observed('probe_refused', clock.monotonic() - start)
        return new Response(null, { status: 503 })
      } finally {
        cancel?.()
      }
    }

    const work = Promise.resolve().then(() => fetch(request))
    active.add(work)

    try {
      return await work
    } finally {
      active.delete(work)
    }
  }

  // Deliberately persistent until shutdown; never enqueue a second copy of a slow task.
  const loop = async () => {
    while (!signal.aborted) {
      for (const [index, task] of tasks.entries()) {
        if (signal.aborted || task.due > clock.monotonic()) continue

        const start = clock.monotonic()
        const cancel = report ? watchOverdue(report, runtime, index, start) : undefined
        let ok = false
        let value: unknown

        try {
          value = await task.run()
          ok = true
          task.failures = 0
          task.lastError = null
          task.success = clock.monotonic()
        } catch (error) {
          task.failures = Math.min(10, task.failures + 1)
          const errorClass = classifyError(error)
          task.lastError = errorClass
          onWorkerFailure?.({
            index,
            ...(stages?.[index] !== undefined && { stage: stages[index] }),
            errorClass,
            failures: task.failures,
          })
        } finally {
          cancel?.()
        }

        report?.pass(index, ok, value, clock.monotonic(), clock.monotonic() - start)
        task.due = clock.monotonic() + Math.min(60, 2 ** task.failures) * 1000
      }

      if (!signal.aborted) await scheduler.sleep(1000, signal).catch(() => {})
    }
  }
  const settled = () => Promise.allSettled([...active, ...(probing ? [probing] : [])])

  // Every request from entry until its response, including those still at the readiness gate:
  // what the in-process intake waits for, as server.close waits for open connections.
  const requests = new Set<Promise<Response>>()
  let drop = () => {}
  const inProcess: Intake = {
    open: async () => {},
    async close() {
      let dropped = false
      const deadline = new Promise<void>((resolve) => {
        drop = () => {
          dropped = true
          resolve()
        }
      })

      while (requests.size && !dropped)
        await Promise.race([Promise.allSettled(requests), deadline])
    },
    force: () => drop(),
  }

  return {
    report,
    workerFailures: () =>
      tasks.map((task, index) => ({
        ...(stages?.[index] !== undefined && { stage: stages[index] }),
        failures: task.failures,
        lastError: task.lastError,
      })),
    fetch(request) {
      const response = handle(request)
      requests.add(response)
      const done = () => void requests.delete(response)
      response.then(done, done)
      return response
    },
    async run(intake = inProcess) {
      signal.throwIfAborted()
      let bound = false

      try {
        const start = clock.monotonic()

        try {
          await intake.open()
        } catch (error) {
          report?.lifecycle('listen', 'failed', clock.monotonic() - start)
          throw error
        }

        bound = true
        report?.lifecycle('listen', 'ok', clock.monotonic() - start)
        signal.throwIfAborted()
        intake.listening?.()
        await loop()
      } finally {
        const start = clock.monotonic()
        let forced = false

        // Let in-flight responses (including streaming bodies) finish. The entry retains its
        // separate 30 s hard stop for wedged workers, handlers or drains. Open connections keep
        // the process alive until close, so this timer never extends its life.
        const deadline = scheduler.after(drainMs, () => {
          forced = true
          intake.force()
        })

        try {
          await intake.close()
        } finally {
          deadline.cancel()
        }

        await settled()

        // A record emitted here can still be lost if the process exits before the sink writes.
        if (bound) report?.lifecycle('drain', forced ? 'failed' : 'ok', clock.monotonic() - start)
      }
    },
  }
}
