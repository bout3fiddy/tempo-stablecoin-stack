// The client actors of the S6 workload. Each is a browser running the real wallet code (web/):
// passkey registration (openWallet), the payments API client with its response checks
// (payments/api.ts), quote review and signing (payments/review.ts) and the plain request helper
// (http.ts). A client retries as a careful person would: the same Idempotency-Key after a lost
// response, a refusal for a busy lane or a 503; sometimes it re-sends an acknowledged create
// with the same key, re-posts the same signed bytes, or (the duplicate-credit hazard) abandons a
// deposit's key after a lost response and sends the deposit again under a new one. Some reviews
// it withdraws (POST /api/operations/:id/cancel): instead of signing them, or while their
// signature is on the way. The operator reads backing reports; the bank auditor watches bank
// movements appear.
import { formatUnits, type Address, type Hex } from 'viem'
import type { Database } from '../../db/index.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import { deployment as webDeployment } from '../../web/deployment.ts'
import { HttpError, request } from '../../web/http.ts'
import { payments as walletApi, terminal, type Operation } from '../../web/payments/api.ts'
import { review, signReviewed } from '../../web/payments/review.ts'
import type { Terms } from '../../web/payments/terms.ts'
import { WalletReports } from '../../web/wallet/diagnostics.ts'
import { openWallet } from '../../web/wallet/session.ts'
import type { History } from '../history.ts'
import type { Random } from '../random.ts'
import type { Simulator } from '../scheduler.ts'
import { Refused, credential } from '../service.ts'
import { uuid } from './browsers.ts'
import type { ActorPlan, Edge, WorkloadKnobs, Step } from './plan.ts'

/** What the browser's fetch reports when the response never arrives. */
export class Lost extends TypeError {
  constructor() {
    super('fetch failed: the connection dropped before the response arrived')
  }
}

export interface Session {
  sim: Simulator
  history: History
  runtime: Runtime
  knobs: WorkloadKnobs
  /** Per-browser entropy for idempotency keys. */
  entropy(browser: string): Random
  /** Resolves once every client has registered its wallet. */
  registered: Promise<void>
  register(actor: string, wallet: Address): void
  /** A client finished its script. */
  scripted(actor: string): void
  healed: Promise<void>
  /** Virtual time (monotonic ms) of the heal, once healed. */
  healAt(): number | undefined
  /** A client has followed every operation it knows to the end (or the bound). */
  settle(actor: string): void
  settled: Promise<void>
  /** The service is stopping. */
  stopped(): boolean
}

/** Steps follow their own operation this long before leaving it to the settle phase. */
const patienceMs = 30_000

const dollars = (cents: number) =>
  `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`

function describe(error: unknown) {
  if (error instanceof HttpError) return `HTTP ${error.status}`

  return error instanceof Error ? error.message : String(error)
}

function transient(error: unknown) {
  return (
    error instanceof Lost ||
    error instanceof Refused ||
    (error instanceof HttpError && [409, 429, 500, 503].includes(error.status))
  )
}

/** Virtual milliseconds a client waits for the service's first readiness. */
const readyLimitMs = 300_000

/**
 * Loads the app as a browser does: its deployment manifest, retried while the service boots or
 * refuses, bounded in virtual time and by its life. The service answers it only after its first
 * healthy pass, and from then on whatever its readiness probe says: under sustained faults the
 * probe rightly reports unhealthy, and a client never polls it.
 */
async function app(s: Session): Promise<unknown> {
  const until = s.runtime.clock.monotonic() + readyLimitMs

  for (;;) {
    if (s.stopped()) throw new Error('the service stopped before it was ready')

    if (s.runtime.clock.monotonic() >= until) throw new Error('the service never became ready')

    try {
      return await request('/api/deployment')
    } catch (error) {
      if (!transient(error)) throw error
    }

    await s.runtime.scheduler.sleep(1000)
  }
}

export async function client(s: Session, plan: ActorPlan) {
  const { history, runtime } = s
  const name = plan.name
  const sleep = (ms: number) => runtime.scheduler.sleep(ms)
  const now = () => runtime.clock.monotonic()
  const noted = new Set<string>()
  const note = (what: string, op?: string) => {
    if (noted.has(`${op}|${what}`)) return

    noted.add(`${op}|${what}`)
    history.note(name, what, op)
  }

  const manifest = webDeployment(await app(s))
  // A transient refusal during first use leaves the new passkey pending in this browser: the
  // person then signs in with it, which completes the registration (session.ts). While crashes
  // keep the service refusing, the person keeps trying, within the first readiness wait's bound.
  const reports = new WalletReports()
  const persist = async <T>(attempt: (n: number) => Promise<T>): Promise<T> => {
    const until = now() + readyLimitMs

    for (let n = 1; ; n++) {
      try {
        return await attempt(n)
      } catch (error) {
        if (!transient(error) || now() >= until || s.stopped()) throw error

        await sleep(2000)
      }
    }
  }
  const wallet = await persist((n) => openWallet(n === 1 ? 'register' : 'return', reports))
  const owner = wallet.address
  s.register(name, owner)
  const api = walletApi({ owner, deployment: manifest })
  const entropy = s.entropy(name)
  const key = () => uuid(entropy)
  /** Every operation this client learned of, with the terms it asked for when known. */
  const known = new Map<string, Terms | undefined>()
  await s.registered

  async function balance(): Promise<bigint> {
    for (let i = 0; i < 15; i++) {
      try {
        const snap = await api.snapshot()

        for (const p of snap.pending) if (!known.has(p.id)) known.set(p.id, undefined)

        const units = snap.finalized?.units ?? 0n

        if (units > 0n) return units
      } catch (error) {
        if (!transient(error)) note(`wallet: ${describe(error)}`)
      }

      await sleep(2000)
    }

    return 0n
  }

  async function create(terms: Terms, step: Step): Promise<Operation | undefined> {
    const body =
      terms.kind === 'transfer'
        ? { amount: terms.amount, recipient: terms.recipient }
        : { amount: terms.amount, alias: terms.alias }
    let instruction = history.instruction({
      actor: name,
      kind: terms.kind,
      key: key(),
      terms: body,
      origin: 'first',
    })
    let rekeyed = false

    for (let attempt = 1; ; attempt++) {
      try {
        const op = await api.create(terms, instruction.key)
        known.set(op.id, terms)

        if (step.retry) {
          // A double submit: the same key again must name the same operation (checkers).
          try {
            known.set((await api.create(terms, instruction.key)).id, terms)
          } catch (error) {
            if (!transient(error)) note(`resend ${instruction.id}: ${describe(error)}`)
          }
        }

        return op
      } catch (error) {
        if (attempt >= 10) {
          note(`gave up ${instruction.id}: ${describe(error)}`)
          return undefined
        }

        if (error instanceof Lost && terms.kind === 'deposit' && step.rekey && !rekeyed) {
          rekeyed = true
          instruction = history.instruction({
            actor: name,
            kind: terms.kind,
            key: key(),
            terms: body,
            origin: 'new-key',
            of: instruction.id,
          })
          continue
        }

        if (!transient(error)) {
          note(`refused ${instruction.id}: ${describe(error)}`)
          return undefined
        }

        await sleep(Math.min(2000 * attempt, 10_000))
      }
    }
  }

  async function submit(id: string, signed: Hex, quoteId: string) {
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        await api.signature(id, signed, quoteId)
        return
      } catch (error) {
        // A lost acknowledgement: the same bytes again are safe, the service answers from what
        // it stored. Anything else definitive ends the handoff; polling tells the outcome.
        if (!transient(error)) {
          note(`signature: ${describe(error)}`, id)
          return
        }

        await sleep(1000 * attempt)
      }
    }
  }

  /**
   * Withdraws a review. A refusal (409: something was signed) is definitive; a lost response or a
   * busy service is retried, and the retry answers the same.
   */
  async function withdraw(id: string) {
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        await request(`/api/operations/${id}/cancel`, { body: {}, wallet: owner })
        return
      } catch (error) {
        if (!transient(error) || (error instanceof HttpError && error.status === 409)) {
          note(`withdraw: ${describe(error)}`, id)
          return
        }
      }

      await sleep(1000 * attempt)
    }
  }

  /** Reviews the quote and signs it; a person tries again after a transient failure. */
  async function sign(op: Operation, terms: Terms, step: Step) {
    const instruction = { id: op.id, owner, terms }
    let quote = op.quote

    for (let attempt = 1; ; attempt++) {
      try {
        await signReviewed(
          review(quote, instruction, manifest).key,
          async () => (await api.get(op.id, terms)).quote,
          instruction,
          manifest,
          wallet,
          async (signed, quoteId) => {
            const race = step.withdraw?.when === 'race' ? step.withdraw : undefined
            // The person withdraws while the signature is on the way: either may arrive first.
            const handoff = async () => {
              await sleep(race && !race.late ? race.delayMs : 0)
              await submit(op.id, signed, quoteId)

              if (step.resign) await submit(op.id, signed, quoteId)
            }
            await Promise.all([
              handoff(),
              race && sleep(race.late ? race.delayMs : 0).then(() => withdraw(op.id)),
            ])
          },
        )
        return
      } catch (error) {
        if (attempt >= 3 || !transient(error)) {
          note(`sign: ${describe(error)}`, op.id)
          return
        }
      }

      await sleep(1000)

      try {
        const current = await api.get(op.id, terms)

        if (current.state !== 'prepared') return

        quote = current.quote
      } catch (error) {
        if (!transient(error)) return note(`sign: ${describe(error)}`, op.id)
      }
    }
  }

  /** Polls one operation until a terminal state or `deadline` (monotonic virtual ms). */
  async function follow(id: string, deadline: number) {
    for (;;) {
      try {
        const terms = known.get(id)
        const o = await api.get(id, terms)

        if (!terms) known.set(id, o.terms)

        if (o.terms.kind === 'redemption' && (o.state === 'burned' || o.state === 'finalized'))
          await request(`/api/redemptions/${id}`, { wallet: owner })

        if (terminal(o.state)) return true
      } catch (error) {
        if (!transient(error)) note(`poll: ${describe(error)}`, id)
      }

      if (now() >= deadline || s.stopped()) return false

      await sleep(1000)
    }
  }

  async function run(step: Step) {
    await sleep(step.delayMs)
    const intent = step.intent
    let terms: Terms

    if (intent.kind === 'deposit') {
      terms = { kind: 'deposit', amount: dollars(intent.cents), alias: intent.alias }
    } else {
      const finalized = await balance()
      const edge = intent.kind === 'abandon' ? undefined : intent.edge
      const units =
        intent.kind === 'transfer' && edge === 'smallest'
          ? 1n
          : edge === 'whole-balance'
            ? finalized
            : (finalized * BigInt(intent.perMille)) / 1000n

      if (intent.kind === 'redemption') {
        // The cap and past it are asked for whatever the balance: a refusal is the edge too.
        const edges: Partial<Record<Edge, number>> = { smallest: 1, cap: 10_000, 'over-cap': 10_001 }
        const cents = (edge && edges[edge]) ?? Math.min(Number(units / 10_000n), 10_000)

        if (cents < 1) return note(`skipped redemption: balance too small`)

        terms = { kind: 'redemption', amount: dollars(cents), alias: intent.alias }
      } else {
        if (units < 1n) return note(`skipped ${intent.kind}: balance too small`)

        const to = intent.to
        const recipient = 'actor' in to ? history.wallets[to.actor]! : to.external
        terms = { kind: 'transfer', amount: formatUnits(units, 6), recipient }
      }
    }

    const op = await create(terms, step)

    if (!op) return

    // An abandoned transfer is never signed: its quote expires and the lane is released.
    if (intent.kind === 'abandon') return

    if (op.state === 'prepared' && step.withdraw?.when === 'unsigned') await withdraw(op.id)
    else if (op.state === 'prepared') await sign(op, terms, step)

    await follow(op.id, now() + patienceMs)
  }

  // The script, at most `concurrency` steps at once on this one wallet.
  const running = new Set<Promise<void>>()

  for (const [i, step] of plan.steps.entries()) {
    while (running.size >= s.knobs.concurrency) await Promise.race(running)

    const task: Promise<void> = s.sim
      .spawn(`${name}/${i + 1}`, () => run(step))
      .catch((error: unknown) => note(`step ${i + 1}: ${describe(error)}`))
      .finally(() => running.delete(task))
    running.add(task)
  }

  await Promise.all(running)
  s.scripted(name)

  // Settle: after the heal, follow everything this client learned of, including work its wallet
  // lists that it lost track of (a create whose response never arrived), to the end.
  await s.healed
  const deadline = s.healAt()! + s.knobs.boundMs

  // A service that died just before the heal may still be restarting. Retry the listing like any
  // poll until the bound: one refused read must not drop the work only it reveals.
  for (;;) {
    try {
      for (const p of (await api.snapshot()).pending) if (!known.has(p.id)) known.set(p.id, undefined)

      break
    } catch (error) {
      if (!transient(error) || now() >= deadline || s.stopped()) {
        note(`wallet: ${describe(error)}`)
        break
      }

      await sleep(1000)
    }
  }

  await Promise.all(
    [...known.keys()].map((id, i) =>
      s.sim.spawn(`${name}/settle${i + 1}`, async () => {
        if (!(await follow(id, deadline))) note('not terminal by the bound', id)
      }),
    ),
  )

  try {
    await api.snapshot()
  } catch (error) {
    note(`wallet: ${describe(error)}`)
  }

  s.settle(name)
}

/** The operator: signs in, reads backing reports during the run and once everything settled. */
export async function operator(s: Session, lastEventBlock: () => bigint) {
  const { runtime } = s
  const sleep = (ms: number) => runtime.scheduler.sleep(ms)
  const read = async () => {
    try {
      return (await request('/api/admin/backing')) as Record<string, unknown>
    } catch {
      return undefined
    }
  }

  // Readiness answers one poll per probe, and an unhealthy service none: the operator does not
  // poll it. Once the clients are registered the service has passed its first healthy pass, and
  // operator requests are served from then on.
  await s.registered

  for (let attempt = 1; ; attempt++) {
    try {
      await request('/api/operator/session', { body: { credential } })
      break
    } catch (error) {
      if (attempt >= 30 || !transient(error)) throw error

      await sleep(2000)
    }
  }

  let healed = false
  void s.healed.then(() => (healed = true))

  while (!healed) {
    await read()
    await sleep(s.knobs.reportMs)
  }

  await s.settled
  const target = lastEventBlock()
  const until = runtime.clock.monotonic() + 60_000

  // The final report, pinned at or after the last token event.
  for (;;) {
    const r = await read()
    const pin = (r?.pin as { number?: string } | undefined)?.number

    if (r?.state === 'available' && pin !== undefined && BigInt(pin) >= target) return

    if (runtime.clock.monotonic() >= until) {
      s.history.mark('report-timeout')
      return
    }

    await sleep(1000)
  }
}

/** The bank's own view: new movements as they commit (read-only, like any other statement). */
export async function auditor(s: Session, db: Database, done: () => boolean) {
  const read = () =>
    db.transaction(async (tx) => {
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
      const { rows } = await tx.query<{
        id: string
        operation: string
        kind: string
        cents: number
        delta: number
      }>(
        `SELECT b.id,b.operation_id AS operation,b.kind,b.cents,c.delta_cents AS delta
        FROM bank_movements b JOIN cash_movements c ON c.bank_id=b.id ORDER BY b.posted_at,b.id`,
      )
      return rows
    })

  while (!done() && !s.stopped()) {
    // Under injected database faults a read can fail (a timeout, a lost connection); the
    // movements are append-only, so the next read sees them.
    try {
      s.history.bankRows(await read())
    } catch {
      // read again on the next tick
    }

    await s.runtime.scheduler.sleep(1000)
  }
}
