import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Untrusted IPC strings (including errors, URLs and protocol fields) never become evidence.
const stageNames = /** @type {const} */ ([
  'bundle',
  'database',
  'loopback',
  'chromium',
  'missing pinned Chromium',
  'initial state',
  'registration',
  'revocation',
  'reject-challenge',
  'reject-route',
  'reject-await-post',
  'reject-post-shape',
  'reject-await-response',
  'reject-status-2xx',
  'reject-status-400',
  'reject-status-403',
  'reject-status-429',
  'reject-status-5xx',
  'reject-status-other',
  'reject-401-body',
  'reject-401-invalid-proof',
  'reject-no-cookie',
  'reject-unroute',
  'reject-ui-notice',
  'reject-unauthorized',
  'return',
  'complete',
])

/** @typedef {typeof stageNames[number]} Stage */
/** @type {ReadonlySet<string>} */
const stages = new Set(stageNames)

/** @typedef {import('node:child_process').ChildProcess} Child */

/** @param {Child} child @param {NodeJS.Signals} signal */
function signalChild(child, signal) {
  try {
    return child.kill(signal)
  } catch {
    return false
  }
}

/** @param {Promise<number | null>} exit @param {number} ms */
async function waitForExit(exit, ms) {

  /** @type {NodeJS.Timeout | undefined} */
  let timer

  try {
    return await Promise.race([
      exit.then(() => true),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** @param {Child} child @param {AbortController} stop @param {number} graceMs */
async function monitor(child, stop, graceMs) {
  let stage = 'startup'
  child.on('message', (value) => {
    if (typeof value === 'string' && stages.has(value)) stage = value
  })

  // A failed kill can emit 'error' without ever emitting 'exit'. Do not treat it as exit.
  child.on('error', () => stop.abort())

  /** @type {Promise<number | null>} */
  const exit = new Promise((resolve) => child.once('exit', resolve))
  const code = stop.signal.aborted ? null : await Promise.race([exit, once(stop.signal, 'abort')])

  if (!stop.signal.aborted) return code === 0 && stage === 'complete' ? null : stage

  if (child.pid === undefined) return 'startup'

  // Where the worker was when the deadline or a signal stopped it: the last stage it reported, a
  // fixed name (never its own words), so a timeout says what it was waiting on.
  const interrupted = `interrupted or timed out at ${stage}`
  const stepMs = Math.floor(graceMs / 3)

  if (child.connected) {

    // IPC delivery is best effort. Even send() returning true is not an exit acknowledgement.
    try {
      child.send('stop', () => {})
    } catch {
      // Channel closed concurrently. Continue to bounded signal escalation.
    }

    if (await waitForExit(exit, stepMs)) return interrupted
  }

  if (signalChild(child, 'SIGTERM') && (await waitForExit(exit, stepMs))) return interrupted

  if (signalChild(child, 'SIGKILL') && (await waitForExit(exit, stepMs))) return interrupted

  return 'worker exit unconfirmed; scratch retained'
}

/**
 * @param {(scratch: string) => Child} start
 * @param {number} deadlineMs
 * @param {number} graceMs Total budget for cooperative stop, TERM and KILL confirmation.
 */
export async function supervise(start, deadlineMs, graceMs = 5000) {
  if (
    !Number.isInteger(deadlineMs) ||
    deadlineMs < 1 ||
    deadlineMs > 300_000 ||
    !Number.isInteger(graceMs) ||
    graceMs < 3 ||
    graceMs > 5000
  )
    throw Error('Invalid timeout')

  const stop = new AbortController()
  const interrupt = () => stop.abort()
  const signals = /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP'])

  for (const signal of signals) process.on(signal, interrupt)

  const deadline = setTimeout(interrupt, deadlineMs)
  let scratch

  /** @type {Child | undefined} */
  let child

  try {
    scratch = await mkdtemp(join(tmpdir(), 'demousd-passkey-browser-'))

    if (stop.signal.aborted) return 'interrupted or timed out'

    child = start(scratch)
    return await monitor(child, stop, graceMs)
  } finally {
    clearTimeout(deadline)

    try {
      if (child?.pid && child.exitCode === null && child.signalCode === null) {

        // Signal delivery was denied or never confirmed. Don't unlink a live worker's HOME.
        child.unref()
        child.channel?.unref()

        if (child.connected) child.disconnect()
      } else if (scratch) {
        await rm(scratch, { recursive: true, force: true, maxRetries: 2 })
      }
    } finally {
      for (const signal of signals) process.off(signal, interrupt)
    }
  }
}
