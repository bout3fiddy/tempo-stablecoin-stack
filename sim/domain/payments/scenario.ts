// The payments API under seeded clients (S8a): the whole service under the
// simulator (sim/service.ts), one wallet on the real wallet code (Alice) and raw clients with their
// own passkeys (sim/domain/authenticator.ts). Each seed draws its requests and their parameters from
// its workload stream; the service's answers and the ledger are judged against the documented
// rules (design/design.md: payments, admission; server/payments/operations.ts):
//   - validation and idempotency: malformed bodies and keys are refused (400) with nothing
//     written; a new deposit is credited once, funded, under the reference its kind and ID
//     derive; a retry under its key in any spelling of the same terms, alone or several at once,
//     names the same operation and writes nothing; other terms under the key are refused (409);
//     a credit interrupted by a database fault before its mint job or at COMMIT is refused
//     (503) and leaves nothing, while one whose COMMIT landed stands and its retry names it;
//   - one signing lane per wallet: of concurrent transfers one is prepared and the rest refused,
//     a redemption waits too; a retry returns the same quote, which binds the terms (the real
//     wallet's review accepts it); the quote expires on time and releases the lane; a host clock
//     that steps back past the quote's start at admission is refused (503) with nothing written,
//     and the retry under the same key succeeds; a signed attempt holds the lane past its quote's
//     expiry, until the chain proves it absent, and only then does the lane reopen;
//   - withdrawing a review: the owner's withdrawal of an unsigned review expires it at once with
//     nothing else written, and the lane opens without waiting out the quote; a retry answers the
//     same; another wallet's withdrawal (404), a deposit's and a signed review's (409) are
//     refused and change nothing; a withdrawal racing the review's signature, in either order,
//     admits exactly one of them, and a withdrawn review is never signed;
//   - admission: the per-wallet deposit rate (five a minute) and open-work limit (sixteen), the
//     global open-work limit (256) and the backing capacity ($10,000) refuse exactly the requests
//     past them, concurrent requests included, before any credit; a replay at a limit still
//     answers; a freed slot admits the refused request's retry. Synthetic open work (cloned
//     rows) brings the ledger to each limit, as the domain tests' clones did;
//   - a replay is answered from the ledger: while the chain is unreachable a retried key still
//     answers, and a new signing request is refused (503) with nothing written.
import pg from 'pg'
import { getAddress, type Address, type Hex } from 'viem'
import { deployment as webDeployment, type Deployment } from '../../../web/deployment.ts'
import { HttpError, request } from '../../../web/http.ts'
import { payments as walletApi, type Operation } from '../../../web/payments/api.ts'
import { review, signReviewed } from '../../../web/payments/review.ts'
import type { Terms } from '../../../web/payments/terms.ts'
import { openWallet } from '../../../web/wallet/session.ts'
import { operationRef } from '../../../shared/protocol/reference.ts'
import { EventLog } from '../../log.ts'
import type { Random } from '../../random.ts'
import { p, runService, type JourneyWorld } from '../../service.ts'
import type { Cluster, StatementInfo, StorageFaults } from '../../storage.ts'
import { authenticator, origin, type Authenticator } from '../authenticator.ts'

// MUTANTS of the payments API (S8a): each rewrites the service's own SQL as the
// simulated storage sends it, so the service code runs unmodified and only this simulation can
// switch one on. Every mutant counts the statements it rewrote.
const flat = (sql: string) => sql.replace(/\s+/g, ' ').trim()
const lookup = 'o.kind=$2 AND o.request_key=$3'
const lane = "FROM operations WHERE owner=$1 AND state='prepared'"
const signedLane = 'UNION ALL SELECT false WHERE EXISTS ( SELECT 1 FROM signed_attempts WHERE sender=$1 AND closed_at IS NULL)'
const expiry = "UPDATE operations SET state='expired' WHERE owner=$1 AND kind IN ('transfer','redemption') AND state='prepared'"
const rate = "WHERE owner=$1 AND kind IN ('deposit','corporate_deposit') AND created_at>$2"
const pending =
  'SELECT (SELECT count(*) FROM committed) AS pending, (SELECT count(*) FROM previews) AS prepared, (SELECT count(*) FROM committed WHERE owner=$1) + (SELECT count(*) FROM previews WHERE owner=$1) AS owned'
const cash = 'SELECT cents FROM cash_position WHERE singleton'
const withdrawSql = "UPDATE operations SET state='expired' WHERE id=$2 AND owner=$1"
const advisory = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))'
const unlockedFor = (prefix: string) =>
  `SELECT CASE WHEN $1 LIKE '${prefix}%' THEN NULL ELSE pg_advisory_xact_lock(hashtextextended($1, 0)) END`

const specs = {
  /** The idempotency lookup never finds the original: a retry inserts again. */
  'blind-idempotency': (s: string) =>
    s.includes(lookup) ? s.replace(lookup, `${lookup} AND false`) : undefined,
  /** The signing lane check sees nothing: concurrent transfers are all prepared. */
  'open-lane': (s: string) => (s.includes(lane) && s.includes('quarantine') ? `${s} LIMIT 0` : undefined),
  /** The lane check ignores open signed attempts. */
  'lane-ignores-signed': (s: string) => (s.includes(signedLane) ? s.replace(signedLane, '') : undefined),
  /** Unsigned quotes never expire: the lane is never released. */
  'never-expire': (s: string) => (s.startsWith(expiry) ? `${s} AND false` : undefined),
  /** A withdrawal ignores the review's state and evidence: a signed payment is withdrawn too. */
  'withdraw-signed': (s: string) =>
    s.startsWith(withdrawSql)
      ? `${withdrawSql} AND kind IN ('transfer','redemption') AND $3::jsonb IS NOT NULL`
      : undefined,
  /** A withdrawal releases nothing: the lane waits out the quote. */
  'withdraw-nothing': (s: string) => (s.startsWith(withdrawSql) ? `${s} AND false` : undefined),
  /** No per-wallet deposit rate. */
  'rate-unlimited': (s: string) => (s.includes(rate) ? s.replace(rate, `${rate} AND false`) : undefined),
  /** No open-work limits. */
  'pending-unbounded': (s: string) =>
    s.includes(pending)
      ? s.replace(
          pending,
          'SELECT 0::bigint AS pending, 0::bigint AS prepared, ' +
            'CASE WHEN $1::text IS NULL THEN 0::bigint ELSE 0::bigint END AS owned',
        )
      : undefined,
  /** Admission reads no cash: no backing capacity. */
  'cash-unbounded': (s: string) => (s === cash ? 'SELECT 0::bigint AS cents FROM cash_position WHERE singleton' : undefined),
  /** Creates for one wallet do not serialize. */
  'no-wallet-lock': (s: string) => (s === advisory ? unlockedFor('payments:wallet:') : undefined),
  /** Admissions do not serialize on the cash lock. */
  'no-cash-lock': (s: string) => (s === advisory ? unlockedFor('payments:cash') : undefined),
} as const satisfies Record<string, (sql: string) => string | undefined>
export type PaymentsMutant = keyof typeof specs
export const paymentsMutantNames = Object.keys(specs) as PaymentsMutant[]

export interface PaymentsOptions {
  log?: EventLog
  database?: string
  mutant?: PaymentsMutant
  /** End the run at its first violation (a witness needs only one). */
  stopAtFirst?: boolean
}

/** Ends a run at its first violation. */
class Stop extends Error {}

export interface PaymentsRun {
  seed: bigint
  hash: string
  events: number
  statements: number
  virtualMs: number
  /** Requests judged, by what they exercised. */
  counts: Record<string, number>
  mutantApplied?: number
  violations: string[]
}

interface Answer {
  status: number
  body: string
}

const dollars = (cents: number) =>
  `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`

/** A spelling of `cents` dollars: leading zeros, and zero to two fractional digits as needed. */
function spell(r: Random, cents: number) {
  const whole = String(Math.floor(cents / 100))
  const frac = String(cents % 100).padStart(2, '0')
  const lead = '0'.repeat(r.int(3))

  if (frac === '00') return `${lead}${whole}${['', '.0', '.00'][r.int(3)]}`

  return `${lead}${whole}.${frac[1] === '0' && r.chance(0.5) ? frac[0] : frac}`
}

export async function runPayments(
  cluster: Cluster,
  seed: bigint,
  options: PaymentsOptions = {},
): Promise<PaymentsRun> {
  const violations: string[] = []
  const counts: Record<string, number> = {}
  const count = (what: string) => (counts[what] = (counts[what] ?? 0) + 1)
  const fail = (what: string) => {
    violations.push(what)

    if (options.stopAtFirst) throw new Stop(what)
  }
  const mutant = options.mutant && specs[options.mutant]
  let applied = 0
  const rewrite =
    mutant &&
    ((sql: string) => {
      const out = mutant(flat(sql))

      if (out === undefined) return sql

      applied++
      return out
    })
  const database = options.database ?? (await cluster.create())
  /** Called once when the admission query is sent (a host clock step at admission). */
  let atAdmission: (() => void) | undefined
  /** A database fault aimed at the next deposit's credit transaction, and whether it fired. */
  let interrupt: 'job-timeout' | 'commit-loss' | 'ack-lost' | undefined
  let interrupted = false
  let creditTx: string | undefined
  const faults: StorageFaults = {
    send(s: StatementInfo) {
      const text = flat(s.sql)

      if (atAdmission && text.includes(pending)) {
        atAdmission()
        atAdmission = undefined
      }

      if (!interrupt) return undefined

      if (text.startsWith('INSERT INTO funded_obligations')) creditTx = s.tx

      // After the credit and its cash leg, before the mint job: the transaction must not commit.
      if (interrupt === 'job-timeout' && text.startsWith('INSERT INTO mint_jobs')) {
        interrupt = undefined
        interrupted = true
        return 'statement-timeout'
      }

      if (interrupt === 'commit-loss' && s.kind === 'end' && text === 'COMMIT' && s.tx === creditTx) {
        interrupt = undefined
        interrupted = true
        return 'connection-loss'
      }

      return undefined
    },
    commitAck(s: StatementInfo) {
      if (interrupt !== 'ack-lost' || s.tx !== creditTx) return false

      interrupt = undefined
      interrupted = true
      return true
    },
  }

  async function journey(world: JourneyWorld) {
    const { sim } = world
    const r: Random = sim.random.workload.fork('payments')
    const keys = sim.random.entropy.fork('payments')
    const pick = <T>(items: readonly T[]) => items[r.int(items.length)]!
    const chainId = p.chainId
    const controller = p.controller
    // The service host's clock runs ahead of the browser's (virtual) clock by every step taken:
    // admission, quote expiry and the deposit rate are judged on it. Steps stand in for waits
    // that need only the host's clock to pass, so the workers do not run through them.
    let skew = 0
    const hostNow = () => Date.now() + skew
    const jump = (ms: number) => {
      skew += ms
      world.jump(ms)
    }

    await world.until('readiness', async () =>
      (await fetch('/health/ready')).status === 204 ? true : undefined,
    )

    // ------------------------------------------------------------ raw clients
    async function send(
      method: 'GET' | 'POST',
      path: string,
      init: { body?: unknown; cookie?: string; wallet?: string; key?: string | null } = {},
    ): Promise<Answer> {
      const headers = new Headers({ Accept: 'application/json', Origin: origin })

      if (init.cookie) headers.set('Cookie', init.cookie)

      if (init.wallet) headers.set('X-Expected-Wallet', init.wallet)

      if (method === 'POST') headers.set('Content-Type', 'application/json')

      if (init.key !== undefined && init.key !== null) headers.set('Idempotency-Key', init.key)

      const res = await world.send(
        new Request(new URL(path, origin), {
          method,
          headers,
          ...(method === 'POST' && { body: JSON.stringify(init.body ?? {}) }),
        }),
      )
      return { status: res.status, body: await res.text() }
    }

    const json = (a: Answer) => {
      try {
        return JSON.parse(a.body) as Record<string, unknown>
      } catch {
        return {}
      }
    }

    interface Raw {
      name: string
      auth: Authenticator
      wallet: Address
      cookie: string
      post(kind: string, body: unknown, key: string | null): Promise<Answer>
      get(id: string): Promise<Answer>
    }

    async function raw(name: string): Promise<Raw> {
      const auth = authenticator(keys.fork(name))
      const ch = json(await send('POST', '/api/identity/challenge', { body: {} })).challenge as string
      const login = await world.send(
        new Request(new URL('/api/identity/session', origin), {
          method: 'POST',
          headers: { Origin: origin, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            challenge: ch,
            assertion: auth.assert(ch),
            publicKey: auth.publicKey,
          }),
        }),
      )
      const cookie = login.headers.getSetCookie()[0]?.split(';')[0] ?? ''

      if (login.status !== 200 || !cookie) fail(`${name}: could not register`)

      const wallet = auth.wallet as Address
      return {
        name,
        auth,
        wallet,
        cookie,
        post: (kind, body, key) => send('POST', `/api/${kind}s`, { body, cookie, wallet, key }),
        get: (id) => send('GET', `/api/operations/${id}`, { cookie, wallet }),
      }
    }

    // ------------------------------------------------------------ the ledger
    async function sql<R extends pg.QueryResultRow = Record<string, unknown>>(
      text: string,
      args: unknown[] = [],
    ): Promise<R[]> {
      return world.db.transaction(async (tx) => (await tx.query<R>(text, args)).rows)
    }

    /** What a refused request must leave as it found: every write a create could make. */
    const state = async () =>
      JSON.stringify(
        (
          await sql(`SELECT
          (SELECT coalesce(json_agg(json_build_object('id',id,'owner',owner,'kind',kind,
            'key',request_key,'units',units::text,'cents',cents::text,'alias',alias,
            'recipient',recipient,'reference',reference) ORDER BY id),'[]') FROM operations) AS ops,
          (SELECT count(*)::int FROM bank_movements) AS bank,
          (SELECT cents::text FROM cash_position WHERE singleton) AS cash,
          (SELECT count(*)::int FROM funded_obligations) AS obligations,
          (SELECT count(*)::int FROM mint_jobs) AS jobs,
          (SELECT count(*)::int FROM signed_attempts s JOIN operations o ON o.id=s.operation_id
            WHERE o.kind IN ('transfer','redemption')) AS attempts`)
        )[0],
      )

    async function refused(
      what: string,
      statuses: number[],
      run: () => Promise<Answer>,
      reason?: RegExp,
    ) {
      const before = await state()
      const a = await run()
      count(what)

      if (!statuses.includes(a.status))
        fail(`${what}: answered ${a.status}, expected ${statuses.join(' or ')}: ${a.body}`)
      else if (reason && !reason.test(String(json(a).error)))
        fail(`${what}: refused for another reason: ${a.body}`)

      if ((await state()) !== before) fail(`${what}: a refused request changed the ledger`)

      return a
    }

    /** A new deposit: funded, credited once, under the reference its kind and ID derive. */
    async function credited(what: string, who: Raw, a: Answer, cents: number, alias: string) {
      if (a.status !== 200) {
        fail(`${what}: a new deposit answered ${a.status}: ${a.body}`)
        return undefined
      }

      const id = String(json(a).id)
      const [row] = await sql<{
        owner: string
        kind: string
        state: string
        reference: string
        units: string
        cents: string
        alias: string
        recipient: string
        bank: number
        obligations: number
        jobs: number
      }>(
        `SELECT o.owner,o.kind,o.state,o.reference,o.units::text,o.cents::text,o.alias,o.recipient,
          (SELECT count(*)::int FROM bank_movements b WHERE b.operation_id=o.id AND b.cents=o.cents)
            AS bank,
          (SELECT count(*)::int FROM funded_obligations f WHERE f.operation_id=o.id) AS obligations,
          (SELECT count(*)::int FROM mint_jobs j WHERE j.operation_id=o.id) AS jobs
        FROM operations o WHERE o.id=$1`,
        [id],
      )

      if (
        !row ||
        row.owner !== who.wallet ||
        row.kind !== 'deposit' ||
        row.recipient !== who.wallet ||
        row.units !== String(BigInt(cents) * 10_000n) ||
        row.cents !== String(cents) ||
        row.alias !== alias ||
        row.reference !== operationRef(chainId, controller, 'deposit', id) ||
        row.bank !== 1 ||
        row.obligations !== 1 ||
        row.jobs !== 1
      )
        fail(`${what}: deposit ${id} is stored as ${JSON.stringify(row)}`)

      return id
    }

    // ------------------------------------------------------------ wallets
    const alice = await openWallet('register')
    const manifest: Deployment = webDeployment(await request('/api/deployment'))
    const api = walletApi({ owner: alice.address, deployment: manifest })
    const aliceWallet = alice.address.toLowerCase() as Address
    const [w1, w3, w4, w5] = [await raw('w1'), await raw('w3'), await raw('w4'), await raw('w5')]
    const funding = await api.create(
      { kind: 'deposit', amount: '60.00', alias: 'fake:checking' },
      world.key(),
    )

    // ------------------------------------------------------------ A: validation, idempotency
    const recipients = [aliceWallet, w3.wallet, `0x${'5'.repeat(40)}`]
    const invalidBodies = (): [string, unknown][] => [
      ['deposit', { amount: pick(['-1', '0', '0.001', '1e2', '100.01', '', ' 1', '1.']), alias: 'fake:checking' }],
      ['deposit', { amount: pick([1, null, ['1'], '9'.repeat(40)]), alias: 'fake:checking' }],
      ['deposit', { amount: '1.00', alias: pick(['real account', 'fake:treasury', 'FAKE:CHECKING', '']) }],
      ['deposit', { amount: '1.00', alias: 'fake:checking', [pick(['owner', 'corporate', 'kind'])]: true }],
      ['redemption', { amount: pick(['0', '100.001', 'one']), alias: 'fake:savings' }],
      ['transfer', { amount: '1', recipient: pick([`0x${'0'.repeat(40)}`, `0x${'A'.repeat(40)}`, '0x1234', 'alice']) }],
      ['transfer', { amount: pick(['0', '0.0000001', '-5']), recipient: aliceWallet }],
      ['transfer', { amount: '1', recipient: aliceWallet, calls: [] }],
      ['deposit', pick<unknown>([[], 'deposit', 7, null])],
    ]
    const badKeys = [null, '', 'k'.repeat(129), 'has space', 'k\u00e9y', 'a/b']
    const deposits: { key: string; cents: number; alias: string; id: string }[] = []

    async function newDeposit(who: Raw, what: string, amount?: number) {
      const cents = amount ?? 100 + r.int(4_901)
      const alias = pick(['fake:checking', 'fake:savings'])
      const key = world.key()
      const a = await who.post('deposit', { amount: spell(r, cents), alias }, key)
      const id = await credited(what, who, a, cents, alias)

      if (id) deposits.push({ key, cents, alias, id })

      count(what)
      return id
    }

    await newDeposit(w1, 'new deposit')
    const steps = ['concurrent new', 'replay', 'replay', 'conflict', 'concurrent replay', 'bad key']

    for (let i = 0; i < 7; i++) steps.push('invalid')

    for (let i = steps.length - 1; i > 0; i--) {
      const j = r.int(i + 1)
      ;[steps[i], steps[j]] = [steps[j]!, steps[i]!]
    }

    for (const step of steps) {
      const d = pick(deposits)

      if (step === 'invalid') {
        const [kind, body] = pick(invalidBodies())
        await refused(`invalid ${kind}`, [400], () => w1.post(kind, body, world.key()))
      } else if (step === 'bad key') {
        await refused('bad key', [400], () =>
          w1.post('deposit', { amount: '1.00', alias: 'fake:checking' }, pick(badKeys)),
        )
      } else if (step === 'replay' || step === 'concurrent replay') {
        const n = step === 'replay' ? 1 : 2 + r.int(2)
        const before = await state()
        const answers = await Promise.all(
          Array.from({ length: n }, () =>
            w1.post('deposit', { amount: spell(r, d.cents), alias: d.alias }, d.key),
          ),
        )
        count(step)

        for (const a of answers)
          if (a.status !== 200 || json(a).id !== d.id)
            fail(`${step}: key ${d.key} answered ${a.status} ${a.body}, not deposit ${d.id}`)

        if ((await state()) !== before) fail(`${step}: a retry wrote to the ledger`)
      } else if (step === 'conflict') {
        const other = r.chance(0.5)
          ? { amount: dollars(d.cents === 10_000 ? d.cents - 1 : d.cents + 1), alias: d.alias }
          : { amount: dollars(d.cents), alias: d.alias === 'fake:checking' ? 'fake:savings' : 'fake:checking' }
        await refused('conflicting terms', [409], () => w1.post('deposit', other, d.key))
      } else {
        // Several requests at once under one new key: one operation, one credit.
        const cents = 100 + r.int(900)
        const alias = 'fake:savings'
        const key = world.key()
        const answers = await Promise.all(
          Array.from({ length: 2 + r.int(2) }, () =>
            w1.post('deposit', { amount: spell(r, cents), alias }, key),
          ),
        )
        count(step)
        const ids = new Set(answers.map((a) => json(a).id))

        if (answers.some((a) => a.status !== 200) || ids.size !== 1)
          fail(`${step}: one key answered ${answers.map((a) => `${a.status} ${a.body}`).join('; ')}`)
        else {
          const id = await credited(step, w1, answers[0]!, cents, alias)

          if (id) deposits.push({ key, cents, alias, id })
        }
      }
    }

    // A deposit whose credit transaction is interrupted: before its mint job, or at COMMIT, it is
    // refused with nothing written; if the COMMIT landed and only its answer was lost, the
    // credit stands. Either way the same key then names exactly one credited deposit.
    for (const fault of ['job-timeout', 'commit-loss', 'ack-lost'] as const) {
      const cents = 100 + r.int(900)
      const alias = pick(['fake:checking', 'fake:savings'])
      const key = world.key()
      const before = await state()
      interrupt = fault
      interrupted = false
      creditTx = undefined
      const a = await w1.post('deposit', { amount: spell(r, cents), alias }, key)
      interrupt = undefined
      count(`interrupted credit (${fault})`)

      if (!interrupted) fail(`${fault} never reached the credit transaction`)
      else if (a.status !== 503) fail(`${fault}: the interrupted deposit answered ${a.status}`)
      else if (fault !== 'ack-lost' && (await state()) !== before)
        fail(`${fault}: an interrupted credit left part of itself in the ledger`)

      const retry = await w1.post('deposit', { amount: spell(r, cents), alias }, key)
      const id = await credited(`retry after ${fault}`, w1, retry, cents, alias)

      if (id) deposits.push({ key, cents, alias, id })
    }

    world.mark('validated')

    // ------------------------------------------------------------ B: one signing lane
    await world.until('alice funded', async () =>
      (await api.get(funding.id)).receipt ? true : undefined,
    )
    const status = (e: unknown) => (e instanceof HttpError ? e.status : 0)
    const create = async (terms: Terms, key: string) => {
      try {
        return { op: await api.create(terms, key), status: 200 }
      } catch (error) {
        if (!status(error)) throw error

        return { op: undefined, status: status(error) }
      }
    }
    const transferTerms = (): Terms => ({
      kind: 'transfer',
      amount: `${1 + r.int(5)}.${String(r.int(1_000_000)).padStart(6, '0')}`,
      // The wallet holds a recipient in checksum form, as its own form does.
      recipient: getAddress(pick(recipients)),
    })
    /** The quote binds the terms: the real wallet's review accepts it. */
    const binds = (op: Operation, terms: Terms) => {
      try {
        review(op.quote, { id: op.id, owner: alice.address, terms }, manifest)
      } catch (error) {
        fail(`quote of ${op.id} does not bind its terms: ${(error as Error).message}`)
      }
    }

    const racing = Array.from({ length: 2 + r.int(2) }, () => ({ terms: transferTerms(), key: world.key() }))
    const before = await state()
    const raced = await Promise.all(racing.map(({ terms, key }) => create(terms, key)))
    count('racing transfers')
    const won = raced.flatMap((x, i) => (x.op ? [{ ...racing[i]!, op: x.op }] : []))

    if (won.length !== 1 || raced.some((x) => !x.op && x.status !== 409))
      fail(`racing transfers on one lane answered ${raced.map((x) => x.status).join(', ')}`)

    const ops = JSON.parse(await state()).ops.length - JSON.parse(before).ops.length

    if (ops !== won.length) fail(`racing transfers stored ${ops} operations for ${won.length} answers`)

    const open = won[0]

    if (open) {
      binds(open.op, open.terms)
      await refused('redemption on an open lane', [409], async () => {
        const x = await create({ kind: 'redemption', amount: '1.00', alias: 'fake:savings' }, world.key())
        return { status: x.status, body: '' }
      })
      const again = await create(open.terms, open.key)
      count('replay prepared')

      if (again.op?.id !== open.op.id || JSON.stringify(again.op.quote) !== JSON.stringify(open.op.quote))
        fail(`replaying a prepared transfer gave ${JSON.stringify(again.op ?? again.status)}`)

      await refused('other recipient under the key', [409], async () => {
        const terms = { ...open.terms, recipient: getAddress(`0x${'6'.repeat(40)}`) }
        const x = await create(terms, open.key)
        return { status: x.status, body: '' }
      })

      // The quote expires on time and releases the lane: past its validity on the host's clock,
      // then back, so that later quotes are fresh again.
      const past = 121_000 + r.int(10_000)
      jump(past)
      const expired = await api.get(open.op.id, open.terms)
      count('quote expiry')

      if (expired.state !== 'expired') fail(`an unsigned quote is ${expired.state} past its validity`)

      const replayed = await create(open.terms, open.key)

      if (replayed.op?.id !== open.op.id || replayed.op.state !== 'expired')
        fail(`replaying an expired transfer gave ${JSON.stringify(replayed.op ?? replayed.status)}`)

      jump(-past)
    }

    // ------------------------------------------------------------ B2: withdrawing a review
    const rc = sim.random.workload.fork('payments-withdraw')
    /** Operations whose owner's withdrawal was answered: none may ever be signed or sent. */
    const withdrawn = new Set<string>()
    const withdraw = async (id: string): Promise<Answer> => {
      try {
        const body = await request(`/api/operations/${id}/cancel`, {
          body: {},
          wallet: alice.address,
        })
        return { status: 200, body: JSON.stringify(body) }
      } catch (error) {
        if (!status(error)) throw error

        return { status: status(error), body: '' }
      }
    }
    const withdrawAs = (who: Raw, id: string) =>
      send('POST', `/api/operations/${id}/cancel`, { cookie: who.cookie, wallet: who.wallet })
    const stored = async (id: string) =>
      (
        await sql<{ state: string; attempts: number }>(
          `SELECT o.state,(SELECT count(*)::int FROM signed_attempts a WHERE a.operation_id=o.id)
          AS attempts FROM operations o WHERE o.id=$1`,
          [id],
        )
      )[0]
    /** A withdrawal answered: the operation is expired, and nothing else in the ledger moved. */
    const withdrawal = async (what: string, id: string) => {
      const before = await state()
      const a = await withdraw(id)
      count(what)
      const row = await stored(id)

      if (a.status !== 200 || json(a).id !== id || json(a).state !== 'expired')
        fail(`${what}: answered ${a.status} ${a.body}`)
      else withdrawn.add(id)

      if (row?.state !== 'expired' || row.attempts) fail(`${what}: stored as ${JSON.stringify(row)}`)

      if ((await state()) !== before) fail(`${what}: a withdrawal changed the ledger`)
    }
    const lane = async (what: string) => {
      const next = { terms: transferTerms(), key: world.key() }
      const x = await create(next.terms, next.key)
      count(what)

      if (!x.op || x.op.state !== 'prepared') fail(`${what}: a new transfer answered ${x.status}`)

      return x.op && { ...next, op: x.op }
    }

    // The owner withdraws an unsigned review: expired at once, and the lane opens without waiting
    // out the quote. Another wallet cannot withdraw it, and nothing but an open transfer or
    // redemption can be withdrawn; a refusal changes nothing.
    const unsigned = await lane('review to withdraw')

    if (unsigned) {
      await refused("withdraw another wallet's review", [404], () => withdrawAs(w3, unsigned.op.id))

      if ((await api.get(unsigned.op.id, unsigned.terms)).state !== 'prepared')
        fail("another wallet's withdrawal changed the review")

      await refused('withdraw an unknown operation', [404], () => withdrawAs(w1, world.key()))
      await refused(
        'withdraw a deposit',
        [409],
        () => withdrawAs(w1, deposits[0]!.id),
        /not open for cancellation/,
      )
      await withdrawal('withdraw a review', unsigned.op.id)
      await withdrawal('withdraw again', unsigned.op.id)
      const replayed = await create(unsigned.terms, unsigned.key)
      count('replay withdrawn')

      if (replayed.op?.id !== unsigned.op.id || replayed.op.state !== 'expired')
        fail(`replaying a withdrawn transfer gave ${JSON.stringify(replayed.op ?? replayed.status)}`)
    }

    // A withdrawal races the signature of the same review, the scheduler and a seeded delay on
    // either side deciding the order: exactly one is admitted. A withdrawn review leaves no attempt
    // and the lane open; a signed one cannot be withdrawn and settles on the chain.
    for (let race = 0, races = 1 + rc.int(2); race < races; race++) {
      const contended = await lane(race ? 'review to race' : 'lane free after withdrawal')

      if (!contended) break

      const { op, terms } = contended
      binds(op, terms)
      const instruction = { id: op.id, owner: alice.address, terms }
      let handoff: { signed: Hex; quoteId: string } | undefined
      await signReviewed(
        review(op.quote, instruction, manifest).key,
        async () => (await api.get(op.id, terms)).quote,
        instruction,
        manifest,
        alice,
        async (signed, quoteId) => void (handoff = { signed, quoteId }),
      )

      if (!handoff) {
        fail('the wallet signed no handoff')
        break
      }

      const { signed, quoteId } = handoff
      const delay = rc.pick([0, 0, 1, 20, 200, 2_000])
      const late = rc.chance(0.5)
      const [signature, cancelled] = await Promise.all([
        world
          .sleep(late ? 0 : delay)
          .then(() => api.signature(op.id, signed, quoteId))
          .then(
            () => 200,
            (error: unknown) => status(error),
          ),
        world.sleep(late ? delay : 0).then(() => withdraw(op.id)),
      ])
      count('withdrawal races a signature')
      const row = await stored(op.id)

      if (
        (signature === 200) === (cancelled.status === 200) ||
        ![200, 409].includes(signature) ||
        ![200, 409].includes(cancelled.status)
      )
        fail(`a signature and a withdrawal answered ${signature} and ${cancelled.status}`)

      if (cancelled.status === 200) {
        withdrawn.add(op.id)

        if (row?.state !== 'expired' || row.attempts)
          fail(`a withdrawn review is stored as ${JSON.stringify(row)}`)

        continue
      }

      if (row?.state === 'expired' || row?.attempts !== 1)
        fail(`a signed review is stored as ${JSON.stringify(row)}`)

      await refused('withdraw a signed review', [409], () => withdraw(op.id))
      let ended = false

      for (let i = 0; i < 300 && !ended; i++) {
        ended = ['finalized', 'failed', 'expired'].includes((await api.get(op.id, terms)).state)

        if (!ended) await world.sleep(2_000)
      }

      if (!ended) fail('a signed review that won its race never ended')
    }

    // A host clock that steps back past the quote's start at admission: refused, nothing written;
    // the same key then succeeds.
    const stepped = { terms: transferTerms(), key: world.key() }
    const back = 5_000 + r.int(20_000)
    atAdmission = () => jump(-back)
    await refused('clock regression at admission', [503], async () => {
      const x = await create(stepped.terms, stepped.key)
      return { status: x.status, body: '' }
    })
    jump(back)
    const retried = await create(stepped.terms, stepped.key)
    count('retry after regression')

    if (!retried.op || retried.op.state !== 'prepared') fail(`retry after a refused admission: ${retried.status}`)

    /** Alice's last prepared transfer, released before the chain goes away. */
    let lastOpen: { id: string; terms: Terms } | undefined

    // ------------------------------------------------------------ C: a signed attempt holds the lane
    if (retried.op) {
      binds(retried.op, stepped.terms)
      world.chain.harm({ lose: 1 })
      const instruction = { id: retried.op.id, owner: alice.address, terms: stepped.terms }
      await signReviewed(
        review(retried.op.quote, instruction, manifest).key,
        async () => (await api.get(retried.op!.id, stepped.terms)).quote,
        instruction,
        manifest,
        alice,
        (signed, quoteId) => api.signature(retried.op!.id, signed, quoteId),
      )
      await refused('withdraw while signed', [409], () => withdraw(retried.op!.id))
      const validBefore = Number((retried.op.quote as { validBefore: number }).validBefore) * 1000
      // While the attempt is open the lane is held, before its quote's validity ends and past
      // it on the host's clock (an unsigned quote would have released the lane by then); the
      // chain loses every transaction meanwhile. Once healed, the attempt lands and ends.
      const held = async (when: string) => {
        const x = await create(transferTerms(), world.key())
        count(`create while signed ${when}`)

        if (x.status !== 409) fail(`a create while an attempt is open (${when}) answered ${x.status}`)
      }
      await held('before its validity')
      const past = Math.max(0, validBefore - hostNow()) + 1_000 + r.int(30_000)
      jump(past)
      const o = await api.get(retried.op.id, stepped.terms)

      if (['finalized', 'failed', 'expired'].includes(o.state))
        fail(`a signed attempt ended (${o.state}) with its quote, not on evidence from the chain`)
      else await held('past its validity')

      jump(-past)
      world.chain.heal()
      let terminal = false

      for (let i = 0; i < 300 && !terminal; i++) {
        const o = await api.get(retried.op.id, stepped.terms)
        terminal = ['finalized', 'failed', 'expired'].includes(o.state)

        if (!terminal) {
          await held('until it ends')
          await world.sleep(2_000)
        }
      }

      if (!terminal) fail('a signed attempt never ended once the chain healed')

      const next = await create(transferTerms(), world.key())
      count('lane reopens')

      if (next.status !== 200) fail(`the lane did not reopen after the attempt ended: ${next.status}`)

      lastOpen = next.op && { id: next.op.id, terms: next.op.terms }
    }

    world.mark('lanes')

    // ------------------------------------------------------------ D: admission
    // The per-wallet deposit rate: five a minute; a replay at the limit still answers.
    const recent: string[] = []

    for (let i = 0; i < 5; i++) {
      const id = await newDeposit(w3, 'rate')

      if (id) recent.push(id)
    }

    await refused(
      'sixth deposit in a minute',
      [429],
      () => w3.post('deposit', { amount: '1.00', alias: 'fake:checking' }, world.key()),
      /Deposit rate limit/,
    )
    const first = deposits.find((d) => d.id === recent[0])

    if (first) {
      const again = await w3.post('deposit', { amount: dollars(first.cents), alias: first.alias }, first.key)
      count('replay at the rate limit')

      if (again.status !== 200 || json(again).id !== first.id)
        fail(`a replay at the rate limit answered ${again.status}`)
    }

    jump(61_000)
    await newDeposit(w3, 'rate after a minute')

    /** Waits until every real deposit is minted: only synthetic work (no mint job) is open. */
    const quiet = () =>
      world.until('quiet ledger', async () => {
        const [row] = await sql<{ n: number }>(
          `SELECT count(*)::int AS n FROM funded_obligations f JOIN mint_jobs j
          ON j.operation_id=f.operation_id WHERE f.minted_event_id IS NULL`,
        )
        return row!.n === 0 ? true : undefined
      })
    const template = deposits[0]!.id
    /** Synthetic funded, unminted deposits of `owner`, cloned from a real one with its legs. */
    async function funded(owner: string, n: number, cents: number, label: string) {
      await world.db.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO operations (id,owner,kind,request_key,chain_id,controller,token,reference,
          units,cents,alias,recipient,state,intent,expires_at,created_at,reviewed_route)
          SELECT md5($2||i)::uuid,$3::text,kind,$2||i,chain_id,controller,token,
          '0x'||md5($2||i)||md5(i||$2),$4::bigint*10000,$4,alias,$3::text,'funded',intent,expires_at,
          created_at-interval '1 hour',
          jsonb_set(jsonb_set(reviewed_route,'{requestedAddress}',to_jsonb($3::text)),
            '{resolvedReceiver}',to_jsonb($3::text))
          FROM operations,generate_series(1,$5::int) i
          WHERE id=$1`,
          [template, label, owner, cents, n],
        )
        await tx.query(
          `INSERT INTO bank_movements(id,operation_id,kind,cents,alias)
          SELECT md5('b'||id::text)::uuid,id,kind,cents,alias FROM operations
          WHERE request_key LIKE $1||'%'`,
          [label],
        )
        await tx.query(
          `INSERT INTO funded_obligations(operation_id,credit_id)
          SELECT id,md5('b'||id::text)::uuid FROM operations WHERE request_key LIKE $1||'%'`,
          [label],
        )
      })
    }

    // The per-wallet open-work limit: sixteen. Fifteen synthetic, then two at once: one admitted.
    await quiet()
    await funded(w4.wallet, 15, 1, 'w4-open-')
    const pair = await Promise.all(
      [0, 1].map(() => w4.post('deposit', { amount: '1.00', alias: 'fake:checking' }, world.key())),
    )
    count('open-work limit')
    const pairStatuses = pair.map((a) => a.status).sort().join()

    if (pairStatuses !== '200,429') fail(`two deposits at fifteen open answered ${pairStatuses}`)

    await refused(
      'seventeenth open operation',
      [429],
      () => w4.post('deposit', { amount: '1.00', alias: 'fake:checking' }, world.key()),
      /Pending work limit/,
    )

    // The global preview limit: 256. Synthetic prepared transfers that expire soon fill it to
    // 255; of several wallets at once one is admitted; when they expire, a refused retry is.
    const prepared = (await sql<{ id: string }>(
      `SELECT id FROM operations WHERE owner=$1 AND kind='transfer' ORDER BY created_at,id LIMIT 1`,
      [aliceWallet],
    ))[0]?.id

    if (prepared) {
      await newDeposit(w5, 'fund for preview', 200)
      await quiet()
      const openPrepared = Number(
        (
          await sql<{ n: string }>(
            `SELECT count(*)::text AS n FROM operations WHERE kind IN ('redemption','transfer')
            AND state='prepared' AND expires_at>$1`,
            [new Date(hostNow())],
          )
        )[0]!.n,
      )
      const fill = 255 - openPrepared
      await world.db.transaction((tx) =>
        tx.query(
          `INSERT INTO operations (id,owner,kind,request_key,chain_id,controller,token,reference,
          units,cents,alias,recipient,state,intent,expires_at,created_at,reviewed_route)
          SELECT md5('t'||i)::uuid,'0x'||lpad(to_hex(i+65536),40,'0'),kind,'synthetic-'||i,chain_id,
          controller,token,'0x'||md5('t'||i)||md5(i||'t'),units,cents,alias,recipient,'prepared',
          intent,to_timestamp(floor($3::bigint/1000.0)+40),to_timestamp($3::bigint/1000.0),
          reviewed_route FROM operations,generate_series(1,$2::int) i WHERE id=$1`,
          [prepared, fill, hostNow()],
        ),
      )
      const racers = [w1, w3, w5]
      const keyed = racers.map(() => world.key())
      const burst = await Promise.all(
        racers.map((who, i) =>
          who.post('transfer', { amount: '0.50', recipient: aliceWallet }, keyed[i]!),
        ),
      )
      count('global limit')
      const admitted = burst.filter((a) => a.status === 200).length

      if (admitted !== 1 || burst.some((a) => a.status !== 200 && a.status !== 429))
        fail(`at 255 open, a burst answered ${burst.map((a) => a.status).join(', ')}`)

      // The synthetic transfers expire; a refused wallet's retry under its key is admitted.
      jump(41_000)
      const loser = burst.findIndex((a) => a.status === 429)

      if (loser >= 0) {
        const retry = await racers[loser]!.post(
          'transfer',
          { amount: '0.50', recipient: aliceWallet },
          keyed[loser]!,
        )
        count('retry after a freed slot')

        if (retry.status !== 200) fail(`a retry after the slots freed answered ${retry.status}`)
      }
    }

    // Backing capacity: $10,000 of cash. Synthetic deposits bring it to one deposit short.
    await quiet()
    const [position] = await sql<{ cents: string }>(
      'SELECT cents::text AS cents FROM cash_position WHERE singleton',
    )
    const held = position!.cents
    const last = 1 + r.int(9_999)
    let room = 1_000_000 - Number(held) - last
    let batch = 0

    while (room > 0) {
      const cents = Math.min(10_000, room)
      await funded(`0x${'7'.repeat(39)}${batch % 10}`, 1, cents, `cash-${batch++}-`)
      room -= cents
    }

    const fits = await newDeposit(w5, 'the last deposit that fits', last)

    if (fits) {
      await refused(
        'a deposit past capacity',
        [503],
        () => w5.post('deposit', { amount: '0.01', alias: 'fake:checking' }, world.key()),
        /Backing capacity reached/,
      )
    }

    world.mark('admission')

    // ------------------------------------------------------------ E: replays without the chain
    // Alice's lane is free again: her last quote expires (on the host's clock, then back).
    if (lastOpen) {
      jump(121_000)
      await api.get(lastOpen.id, lastOpen.terms)
      jump(-121_000)
    }

    world.chain.harm({ rpcError: 1 })
    const d = deposits[0]!
    const answered = await w1.post('deposit', { amount: spell(r, d.cents), alias: d.alias }, d.key)
    count('replay without the chain')

    if (answered.status !== 200 || json(answered).id !== d.id)
      fail(`a replay while the chain is unreachable answered ${answered.status}`)

    await refused('a transfer without the chain', [503], async () => {
      const x = await create(transferTerms(), world.key())
      return { status: x.status, body: '' }
    })
    world.chain.heal()

    // A withdrawn review is never signed, so never sent, however the run went on.
    for (const id of withdrawn) {
      const row = await stored(id)

      if (row?.state !== 'expired' || row.attempts)
        fail(`withdrawn ${id} ends stored as ${JSON.stringify(row)}`)
    }
  }

  try {
    const run = await runService(cluster, seed, {
      log: options.log ?? new EventLog(),
      database,
      limitMs: 900_000,
      journey,
      faults,
      ...(rewrite && { rewrite }),
    })
    violations.push(
      ...run.trips.map((t) => `the C2 guard tripped: ${t.what}`),
      ...(options.stopAtFirst ? [] : run.errors),
    )
    return {
      seed,
      hash: run.hash,
      events: run.events,
      statements: run.statements,
      virtualMs: run.virtualMs,
      counts,
      ...(mutant && { mutantApplied: applied }),
      violations,
    }
  } finally {
    if (!options.database) await cluster.drop(database)
  }
}

/** The exact command that replays a run. */
export const paymentsReplay = (seed: bigint | string, options: { mutant?: string } = {}) =>
  `npm run sim -- --scenario payments${options.mutant ? ` --mutant ${options.mutant}` : ''} --seed ${seed}`
