// Session-scoped wallet status checks: one loop per signed-in session, read-only, never ending
// on its own. At most one poll is in flight and at most one timer is armed. A trigger that
// arrives during a poll (Check status, a finished action, the tab returning, the network
// returning) becomes one follow-up poll, never a second concurrent one. The loop never creates,
// signs, submits or retries a payment: it only calls the session's read lanes.
import { requireThat } from '../values'

/** What the loop knows about reaching the wallet service, independent of the data shown. */
export type Connection = 'connecting' | 'live' | 'retrying' | 'offline'

/** The status bar text. "Live" only while data is current and the network is up. */
export type LiveLabel = 'Connecting' | 'Live' | 'Offline' | 'Unavailable'

export const cadence = {

  /** Between successful checks while the page is visible. */
  visibleMs: 5_000,

  /** Between successful checks while hidden; browsers may throttle timers further. */
  hiddenMs: 30_000,

  /** First retry after a failed check; doubles per consecutive failure up to retryMaxMs. */
  retryFirstMs: 2_000,
  retryMaxMs: 30_000,
} as const

/** Consecutive failures that already reach retryMaxMs; counting further changes nothing. */
const failureCap = 1 + Math.ceil(Math.log2(cadence.retryMaxMs / cadence.retryFirstMs))

export type Wake = 'visible' | 'online' | 'offline'

/** Everything nondeterministic the loop touches, replaceable for deterministic replay. */
export type LiveEnvironment = {
  hidden: () => boolean
  online: () => boolean
  setTimer: (run: () => void, delayMs: number) => number
  clearTimer: (timer: number) => void

  /** Subscribes to tab and network changes; returns the unsubscribe. */
  watch: (wake: (reason: Wake) => void) => () => void
}

/**
 * The session's read lanes. `poll` must be read-only and must not reject for a failed read: it
 * records failures in the view. `view` reports whether the last read left current data.
 */
export type LiveSource = {
  poll: () => Promise<void>
  view: () => { snapshot: { stale?: string | undefined } | null }
}

export function current(source: LiveSource) {
  const snapshot = source.view().snapshot
  return snapshot !== null && snapshot.stale === undefined
}

export function retryDelayMs(failures: number) {
  requireThat(Number.isInteger(failures), 'Retry delay needs a failure.')
  requireThat(failures >= 1, 'Retry delay needs a failure.')
  const delay = cadence.retryFirstMs * 2 ** (Math.min(failures, failureCap) - 1)
  return Math.min(delay, cadence.retryMaxMs)
}

/**
 * The status bar label. With no data nothing claims to be live or last known: the first check
 * reads "Connecting" and any failure "Unavailable". Data that is stale, or shown while the
 * browser has no network, reads "Offline" (last known data).
 */
export function liveLabel(
  connection: Connection,
  snapshot: { stale?: string | undefined } | null,
): LiveLabel {
  if (!snapshot) return connection === 'connecting' ? 'Connecting' : 'Unavailable'

  if (snapshot.stale !== undefined || connection === 'offline') return 'Offline'

  return 'Live'
}

type Phase = 'idle' | 'running' | 'stopped'

export class LiveStatus {
  private phase: Phase = 'idle'
  private timer: number | null = null
  private inFlight = false
  private followUp = false
  private failures = 0
  private unwatch: () => void = () => {}

  constructor(
    private readonly check: () => Promise<boolean>,
    private readonly environment: LiveEnvironment,
    private readonly report: (connection: Connection) => void,
  ) {}

  /** Starts the loop with an immediate check. Call once; stop() ends it for good. */
  start() {
    requireThat(this.phase === 'idle', 'Live status already started.')
    this.phase = 'running'
    this.unwatch = this.environment.watch(this.wake)
    this.report(this.environment.online() ? 'connecting' : 'offline')
    this.run()
  }

  /** Ends the loop: clears the timer and listeners; a check still in flight is ignored. */
  stop() {
    if (this.phase === 'stopped') return

    this.phase = 'stopped'
    this.disarm()
    this.unwatch()
    this.followUp = false
  }

  /** Checks now, or once right after the check in flight. Never starts a concurrent check. */
  refresh = () => {
    if (this.phase !== 'running') return

    if (this.inFlight) {
      this.followUp = true
      return
    }

    this.disarm()
    this.run()
  }

  private wake = (reason: Wake) => {
    if (this.phase !== 'running') return

    // Say so at once; the timer keeps checking at the retry cadence until the network returns.
    if (reason === 'offline') this.report('offline')
    else this.refresh()
  }

  private disarm() {
    if (this.timer !== null) this.environment.clearTimer(this.timer)

    this.timer = null
  }

  private arm(delayMs: number) {
    const armed = 'Live status armed twice.'
    const range = 'Live status delay out of range.'
    requireThat(this.timer === null, armed)
    requireThat(!this.inFlight, armed)
    requireThat(delayMs > 0, range)
    requireThat(delayMs <= cadence.hiddenMs, range)
    this.timer = this.environment.setTimer(() => {
      this.timer = null
      this.run()
    }, delayMs)
  }

  // Starts synchronously, so a click under a paused page clock still reads at once.
  private run() {
    requireThat(this.phase === 'running', 'Live status is not running.')
    const overlap = 'Live status overlapped a check.'
    requireThat(!this.inFlight, overlap)
    requireThat(this.timer === null, overlap)
    this.inFlight = true
    void this.check()
      .catch(() => false)
      .then((healthy) => this.settle(healthy))
  }

  private settle(healthy: boolean) {
    requireThat(this.inFlight, 'Live status settled without a check.')
    this.inFlight = false

    // A loop stopped by sign-out, unmount or a session change reports and schedules nothing.
    if (this.phase !== 'running') return

    this.failures = healthy ? 0 : Math.min(this.failures + 1, failureCap)
    const online = this.environment.online()
    this.report(!online ? 'offline' : healthy ? 'live' : 'retrying')

    if (this.followUp) {
      this.followUp = false
      this.run()
      return
    }

    const hidden = this.environment.hidden()
    this.arm(
      this.failures > 0
        ? retryDelayMs(this.failures)
        : hidden
          ? cadence.hiddenMs
          : cadence.visibleMs,
    )
  }
}

/** The page's real tab, network and timers. */
export function browserEnvironment(): LiveEnvironment {
  return {
    hidden: () => document.visibilityState === 'hidden',
    online: () => navigator.onLine,
    setTimer: (run, delayMs) => window.setTimeout(run, delayMs),
    clearTimer: (timer) => window.clearTimeout(timer),
    watch: (wake) => {
      const visibility = () => {
        if (document.visibilityState === 'visible') wake('visible')
      }
      const online = () => wake('online')
      const offline = () => wake('offline')
      document.addEventListener('visibilitychange', visibility)
      window.addEventListener('online', online)
      window.addEventListener('offline', offline)
      return () => {
        document.removeEventListener('visibilitychange', visibility)
        window.removeEventListener('online', online)
        window.removeEventListener('offline', offline)
      }
    },
  }
}
