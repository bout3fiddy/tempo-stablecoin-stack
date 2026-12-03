// Wallet sign-in diagnostics on the whole service under the simulator (sim/service.ts): the
// production composition with its diagnostics emitter, the real wallet code (web/wallet) in the
// simulated browser, and a diagnostics sink whose behaviour the seed draws: healthy, failing
// (every write throws or rejects), flaky, or stalling for good after some writes. The browser
// opens its wallet several times; the seed orders the attempts and their faults: the device
// refuses the passkey prompt (NotAllowedError, AbortError, SecurityError or NotSupportedError),
// the session's assertion is tampered with in transit so the real verifier refuses it, or the
// attempt succeeds. Each attempt is a fresh page (its own WalletReports). The operator signs in
// and reads /api/operator/diagnostics between attempts and at the end. Every request carries an
// Authorization header the service must never export.
//
// Properties of every seed (`violations`):
//   - each attempt settles within `limitMs` of virtual time and sends exactly the requests its
//     kind needs; a success opens the session (the same wallet each time, whatever the sink
//     does, a stalled sink included) and is never reported; a failure is reported once, without
//     credentials, with its stage, its cause and the page's capability, and the 204 echoes a
//     printable support reference in X-Support-Ref: the attempt's own (the one its challenge
//     returned), new to this browser;
//   - every exported line ends with one newline, passes the collector's schema unchanged and
//     contains no private value: no cookie, idempotency key, address, public key, challenge,
//     assertion id, clientDataJSON, signature, Authorization header, device message or operator
//     credential; neither does a report or an operator read;
//   - every identity record and every 401 carries a support reference, and each reference's
//     records fit its attempt: a denied session has no session success, a success has no browser
//     report, at most one report per reference; with a healthy sink each attempt's records are
//     all there: a verification invalid_proof and an http 401 for a denial, credential_insert
//     (first binding) or counter_update and a session success for a success, the report;
//   - the operator sees every failed write: each read's `dropped` is at least the writes that had
//     failed when it was sent, so with a failing sink the loss shows though nothing was ever
//     delivered; a stalled sink holds one write in flight and nothing more is written.
import { reportPath } from '../../server/observability/browser.ts'
import { printable } from '../../server/observability/schema.ts'
import type { Sink } from '../../server/observability/sinks.ts'
import { HttpError, request } from '../../web/http.ts'
import { WalletReports } from '../../web/wallet/diagnostics.ts'
import { openWallet } from '../../web/wallet/session.ts'
import { streams, type Random } from '../random.ts'
import { credential, runService, type JourneyWorld } from '../service.ts'
import type { Cluster } from '../storage.ts'
import { rejectLine, type Write } from './model.ts'

export const sinkModes = ['healthy', 'failing', 'flaky', 'stalls'] as const
export type SinkMode = (typeof sinkModes)[number]

/** A device's refusal of the passkey prompt, and the cause the wallet must report for it. */
export const deviceErrors = {
  NotAllowedError: 'not_allowed_ambiguous',
  AbortError: 'aborted',
  SecurityError: 'security',
  NotSupportedError: 'unsupported',
} as const
export type DeviceError = keyof typeof deviceErrors

export type Fault = 'none' | 'device' | 'tamper'

export interface Attempt {
  fault: Fault
  device: DeviceError
  /** How the assertion's signature is tampered with: replaced, or one character changed. */
  tamper: 'replace' | 'flip'
  /** The operator reads the diagnostics after this attempt. */
  operator: boolean
  /** Virtual milliseconds before the next attempt. */
  pauseMs: number
}

export interface Plan {
  sink: SinkMode
  /** `stalls`: the writes accepted before the one that never settles. */
  stallAfter: number
  /** window.isSecureContext: a report's capability is `available`, otherwise `insecure`. */
  secure: boolean
  attempts: Attempt[]
}

/** NotAllowedError, the ambiguous refusal (cancelled or not allowed), twice as often. */
const devices: DeviceError[] = [
  'NotAllowedError',
  'NotAllowedError',
  'AbortError',
  'SecurityError',
  'NotSupportedError',
]

export function drawPlan(random: Random, sink?: SinkMode): Plan {
  const kinds: Fault[] = ['none', 'device', 'tamper']
  const extra = random.int(4)

  for (let i = 0; i < extra; i++) kinds.push(random.pick(['none', 'device', 'tamper'] as const))

  // Fisher-Yates: every seed meets each fault at least once, in its own order.
  for (let i = kinds.length - 1; i > 0; i--) {
    const j = random.int(i + 1)
    ;[kinds[i], kinds[j]] = [kinds[j]!, kinds[i]!]
  }

  // Drawn even when the caller names the mode, so the rest of the plan stays the seed's.
  const drawn = random.pick(sinkModes)
  return {
    sink: sink ?? drawn,
    stallAfter: random.int(30),
    secure: random.chance(0.75),
    attempts: kinds.map((fault) => ({
      fault,
      device: random.pick(devices),
      tamper: random.chance(0.5) ? 'replace' : 'flip',
      operator: random.chance(0.3),
      pauseMs: random.int(6) * 1000,
    })),
  }
}

/** What one attempt did, as the browser saw it. */
export interface AttemptRecord {
  mode: 'register' | 'return'
  fault: Fault
  /** The wallet it opened, or the error's HTTP status (0: not an HTTP error). */
  opened?: string
  status?: number
  paths: string[]
  /** The support reference the challenge returned. */
  challengeRef?: string
  reports: { body: string; init: string; status: number; ref: string | null }[]
  /** Neither the attempt nor its report settled within `limitMs`. */
  hung?: boolean
}

/** Virtual milliseconds an attempt, its report or an operator read may take. */
export const limitMs = 60_000

export interface WalletRun {
  seed: bigint
  hash: string
  plan: Plan
  attempts: AttemptRecord[]
  /** Lines the sink was handed, accepted, and failed. */
  writes: number
  delivered: number
  failedWrites: number
  reads: { failedBefore: number; stats: unknown }[]
  violations: string[]
}

export interface WalletOptions {
  /** A sink mode in place of the seed's. */
  sink?: SinkMode
  database?: string
}

const authorization = 'Bearer private-authorization-never-exported'
const deviceMessage = 'private-device-message-never-exported'
const tamperedSignature = 'private-tampered-signature-never-exported'
const sinkMessage = 'private-sink-error-never-exported'

/** The records of a reference, by kind: `http:<status>`, `identity:<stage>:<outcome>[:<cause>]`
 * and `browser:<stage>:<cause>:<capability>`. */
function kindOf(r: Record<string, unknown>) {
  if (r.event === 'http') return `http:${r.status}`

  if (r.event === 'identity')
    return `identity:${r.stage}:${r.outcome}${r.cause === undefined ? '' : `:${r.cause}`}`

  if (r.event === 'browser_failure_untrusted')
    return `browser:${r.stage}:${r.cause}:${r.capability}`

  return `${r.event}:${r.stage}:${r.outcome}`
}

export async function runWallet(
  cluster: Cluster,
  seed: bigint,
  options: WalletOptions = {},
): Promise<WalletRun> {
  const plan = drawPlan(streams(seed).workload.fork('observability'), options.sink)
  const writeRandom = streams(seed).faults.fork('observability-sink')
  const capability = plan.secure ? 'available' : 'insecure'
  const violations: string[] = []
  const lines: string[] = []
  const delivered: string[] = []
  const attempts: AttemptRecord[] = []
  const reads: WalletRun['reads'] = []
  const secrets = new Set([authorization, deviceMessage, tamperedSignature, sinkMessage])
  // A private value the browser sent or received (short or empty values are not identifying).
  const note = (value: unknown) => {
    if (typeof value === 'string' && value.length >= 8) secrets.add(value)
  }
  note(credential)
  let failedWrites = 0

  const sink: Sink = (line) => {
    const n = lines.length
    lines.push(line)
    const write: Write =
      plan.sink === 'healthy'
        ? 'ok'
        : plan.sink === 'failing'
          ? writeRandom.pick(['throw', 'reject'] as const)
          : plan.sink === 'flaky'
            ? writeRandom.pick(['ok', 'ok', 'throw', 'reject'] as const)
            : n < plan.stallAfter
              ? 'ok'
              : 'stall'

    if (write === 'ok') {
      delivered.push(line)
      return
    }

    if (write === 'stall') return new Promise<void>(() => {})

    failedWrites++

    if (write === 'throw') throw new Error(sinkMessage)

    return Promise.reject(new Error(sinkMessage))
  }

  async function journey(world: JourneyWorld) {
    await world.until('readiness', async () =>
      (await fetch('/health/ready')).status === 204 ? true : undefined,
    )
    world.mark('ready')
    Object.assign(window, { isSecureContext: plan.secure })
    const browserFetch = globalThis.fetch
    const credentials = window.navigator.credentials as unknown as Record<string, unknown>
    const prompts = { create: credentials.create, get: credentials.get }
    let current: AttemptRecord | undefined
    let tamper: Attempt['tamper'] | undefined
    let inflight: Promise<unknown>[] = []

    // The browser's network as the page sees it: every request gains a private Authorization
    // header; a tampering attempt rewrites the session's assertion; everything private is noted.
    globalThis.fetch = (async (input: string, init: RequestInit = {}) => {
      const path = String(input)
      const headers = new Headers(init.headers)
      headers.set('Authorization', authorization)
      const key = headers.get('Idempotency-Key')

      note(key)

      let body = init.body

      if (path === '/api/identity/session' && typeof body === 'string') {
        const sent = JSON.parse(body) as {
          address?: string
          publicKey?: string
          challenge?: string
          assertion?: { id?: string; response?: Record<string, string> }
        }
        const response = sent.assertion?.response ?? {}

        for (const value of [
          sent.address,
          sent.publicKey,
          sent.challenge,
          sent.assertion?.id,
          response.clientDataJSON,
          response.signature,
        ])
          note(value)

        if (tamper && response.signature) {
          const s = response.signature
          response.signature =
            tamper === 'replace'
              ? tamperedSignature
              : `${s.slice(0, 20)}${s[20] === 'A' ? 'Q' : 'A'}${s.slice(21)}`
          note(response.signature)
          body = JSON.stringify(sent)
        }
      }

      const failedBefore = failedWrites
      const exchange = browserFetch(input, {
        ...init,
        headers,
        ...(body !== undefined && { body }),
      }).then(async (res) => {
        for (const cookie of res.headers.getSetCookie())
          note(cookie.split(';')[0]!.split('=').slice(1).join('='))

        if (path === '/api/operator/diagnostics') {
          const stats = (await res.clone().json()) as unknown
          reads.push({ failedBefore, stats })
        } else if (current) {
          current.paths.push(path)

          if (path === '/api/identity/challenge' && res.ok) {
            const options = (await res.clone().json()) as Record<string, unknown>
            note(options.challenge)
            current.challengeRef = String(options.supportRef)
          }

          if (path === reportPath)
            current.reports.push({
              body: String(init.body),
              init: [init.credentials, init.mode, init.redirect].join(' '),
              status: res.status,
              ref: res.headers.get('X-Support-Ref'),
            })
        }

        return res
      })

      if (path === reportPath) inflight.push(exchange.catch(() => {}))

      return exchange
    }) as typeof fetch

    // The simulated network has no request timeout, so a request the service never answers
    // would hold the journey for ever: each step gets `limitMs` of virtual time.
    const within = (work: Promise<unknown>) =>
      new Promise<boolean>((resolve, reject) => {
        const deadline = world.sim.timer(limitMs, 'wallet deadline', () => resolve(false))
        work.then(
          () => {
            deadline.cancel()
            resolve(true)
          },
          (error: unknown) => {
            deadline.cancel()
            reject(error)
          },
        )
      })

    async function operatorRead() {
      if (!reads.length) await request('/api/operator/session', { body: { credential } })

      const stats = JSON.stringify(await request('/api/operator/diagnostics'))

      if ([...secrets].some((secret) => stats.includes(secret)))
        violations.push('the operator read exports a private value')
    }

    let bound = false
    let pending = false

    try {
      for (const [i, a] of plan.attempts.entries()) {
        const mode = bound || pending ? 'return' : 'register'
        const record: AttemptRecord = { mode, fault: a.fault, paths: [], reports: [] }
        attempts.push(record)
        current = record
        tamper = a.fault === 'tamper' ? a.tamper : undefined

        if (a.fault === 'device')
          credentials[mode === 'register' ? 'create' : 'get'] = async () => {
            throw new DOMException(deviceMessage, a.device)
          }

        const opened = openWallet(mode, new WalletReports()).then(
          (wallet) => void (record.opened = wallet.address),
          (error: unknown) => void (record.status = error instanceof HttpError ? error.status : 0),
        )
        const settled = await within(opened)
        Object.assign(credentials, prompts)
        tamper = undefined

        // The report is fire-and-forget: wait for its answer before the next page.
        if (!settled || !(await within(Promise.all(inflight)))) {
          record.hung = true
          return
        }

        inflight = []
        current = undefined

        if (record.opened) {
          bound = true
          pending = false
        } else if (mode === 'register' && a.fault === 'tamper') pending = true

        world.mark(`attempt${i}-${mode}-${a.fault}`)

        if (a.operator && !(await within(operatorRead()))) return

        await world.sleep(a.pauseMs)
      }

      await within(operatorRead())
    } finally {
      globalThis.fetch = browserFetch
    }
  }

  const run = await runService(cluster, seed, { journey, sink, database: options.database })
  violations.push(...run.errors, ...run.trips.map((t) => `C2 guard: ${t.what}`))
  check()
  return {
    seed,
    hash: run.hash,
    plan,
    attempts,
    writes: lines.length,
    delivered: delivered.length,
    failedWrites,
    reads,
    violations,
  }

  function check() {
    const fail = (what: string) => violations.push(what)
    const known = new Set<string>()
    // Per support reference: the kinds of record its attempt may export, and, with a healthy
    // sink, those it must.
    const kinds = new Map<string, string[]>()
    const required = new Map<string, string[]>()
    let wallet: string | undefined
    let binding = true

    if (attempts.length !== plan.attempts.length) fail('the journey did not finish its attempts')

    // The browser's view of each attempt.
    for (const [i, a] of attempts.entries()) {
      const at = `attempt ${i} (${a.mode}, ${a.fault})`
      const device = plan.attempts[i]!.device

      if (a.hung) fail(`${at}: no answer within ${limitMs} ms`)
      const stage =
        a.fault === 'tamper'
          ? 'session'
          : a.fault === 'device'
            ? a.mode === 'register'
              ? 'create_credential'
              : 'get_assertion'
            : undefined
      const cause =
        a.fault === 'tamper' ? 'server_denied' : a.fault === 'device' ? deviceErrors[device] : ''
      const challenge = !(a.fault === 'device' && a.mode === 'register')
      const paths = [
        ...(challenge ? ['/api/identity/challenge'] : []),
        ...(a.fault === 'device' ? [] : ['/api/identity/session']),
        ...(stage ? [reportPath] : []),
      ]

      if (JSON.stringify(a.paths) !== JSON.stringify(paths))
        fail(`${at}: requests ${a.paths.join(' ')}, expected ${paths.join(' ')}`)

      if (challenge && !printable(a.challengeRef)) fail(`${at}: no printable challenge reference`)

      if (a.fault === 'none') {
        if (!a.opened) fail(`${at}: the wallet did not open (status ${a.status})`)
        else if (wallet !== undefined && a.opened !== wallet) fail(`${at}: another wallet`)

        wallet ??= a.opened
      } else {
        if (a.opened) fail(`${at}: the wallet opened`)
        else if (a.status !== (a.fault === 'tamper' ? 401 : 0))
          fail(`${at}: failed with status ${a.status}`)
      }

      if (!stage) {
        if (a.reports.length) fail(`${at}: a success was reported`)
      } else if (a.reports.length !== 1) fail(`${at}: ${a.reports.length} reports`)
      else {
        const [report] = a.reports as [AttemptRecord['reports'][number]]

        if (report.body !== JSON.stringify({ stage, cause, capability }))
          fail(`${at}: reported ${report.body}`)

        if (report.init !== 'omit same-origin error') fail(`${at}: report sent as ${report.init}`)

        if (report.status !== 204 || !printable(report.ref))
          fail(`${at}: report answered ${report.status} with reference ${report.ref}`)
        else if (challenge && report.ref !== a.challengeRef)
          fail(`${at}: the report's reference is not the attempt's own`)
        else if (!challenge && known.has(report.ref)) fail(`${at}: the reference is not new`)

        if ([...secrets].some((secret) => report.body.includes(secret)))
          fail(`${at}: the report carries a private value`)
      }

      const ref = a.challengeRef ?? a.reports[0]?.ref

      if (ref && printable(ref)) {
        if (known.has(ref) && challenge) fail(`${at}: the reference is not new`)

        known.add(ref)
        const reach = challenge
          ? ['http:200', 'identity:challenge_store:ok', 'identity:challenge:ok']
          : []
        const spend = ['identity:challenge_spend:ok', 'identity:credential_lookup:ok']
        const report = stage ? [`browser:${stage}:${cause}:${capability}`] : []
        const write = binding ? 'identity:credential_insert:ok' : 'identity:counter_update:ok'
        const own =
          a.fault === 'none'
            ? [...spend, 'identity:verification:ok', write, 'identity:session:ok']
            : a.fault === 'tamper'
              ? [...spend, 'identity:verification:failed:invalid_proof', 'http:401']
              : []
        kinds.set(ref, [...reach, ...own, ...report])

        if (plan.sink === 'healthy')
          required.set(ref, [
            ...(challenge ? ['identity:challenge:ok'] : []),
            ...(a.fault === 'none' ? [write, 'identity:session:ok'] : []),
            ...(a.fault === 'tamper'
              ? ['identity:verification:failed:invalid_proof', 'http:401']
              : []),
            ...report,
          ])

        if (a.opened) binding = false
      }
    }

    // The exported stream: every line handed to the sink, whether or not it was accepted.
    const secretList = [...secrets]
    const byRef = new Map<string, string[]>()

    for (const line of lines) {
      const why = rejectLine(line, secretList)

      if (why) {
        fail(`exported line: ${why}`)
        continue
      }

      const record = JSON.parse(line) as Record<string, unknown>
      const ref = record.supportRef as string | undefined
      const kind = kindOf(record)

      if (!ref) {
        if (record.event !== 'service' && (record.event !== 'http' || record.status === 401))
          fail(`${kind} without a support reference`)

        continue
      }

      if (!kinds.has(ref)) fail(`${kind} carries a reference no attempt had`)
      else if (!kinds.get(ref)!.includes(kind)) fail(`${kind} does not fit its attempt`)

      byRef.set(ref, [...(byRef.get(ref) ?? []), kind])
    }

    for (const [ref, seen] of byRef)
      if (seen.filter((kind) => kind.startsWith('browser:')).length > 1)
        fail(`${ref} reported more than once`)

    for (const [ref, needed] of required)
      for (const kind of needed)
        if (!byRef.get(ref)?.includes(kind)) fail(`no ${kind} for ${ref}`)

    // The operator's view of the sink.
    for (const { failedBefore, stats } of reads) {
      const s = stats as Record<string, unknown>
      const counts = ['queued', 'suppressed', 'dropped'].map((k) => s[k])

      if (!counts.every((n) => Number.isSafeInteger(n) && Number(n) >= 0) || Number(s.queued) > 64)
        fail(`operator read ${JSON.stringify(stats)}`)
      else if (Number(s.dropped) < failedBefore)
        fail(`operator read dropped ${s.dropped} after ${failedBefore} failed writes`)

      if (plan.sink === 'failing' && failedBefore < 1) fail('no write had failed before a read')
    }

    if (!reads.length) fail('the operator never read the diagnostics')

    if (plan.sink === 'failing' && delivered.length) fail('a failing sink accepted a line')

    if (plan.sink === 'stalls' && lines.length > plan.stallAfter + 1)
      fail(`${lines.length} writes past a stall after ${plan.stallAfter}`)
  }
}

export const holds = (run: WalletRun) => !run.violations.length
