// Deposit requests through the real HTTP app (S8a-1: the request behaviours of
// integration/finality.database.test.ts and integration/composition.database.test.ts), a targeted
// seeded scenario on the ledger world (world.ts): application() with createOperations on real
// PostgreSQL, real wallet sessions, one statement at a time. Four actors run at once, each step
// after a seeded pause, so their requests interleave as the seed chooses:
//   - the owner deposits under a key, re-sends it in other spellings of the same amount, re-sends
//     the key with other terms, posts malformed deposits (some under the same key) and reads ids
//     that are unknown or not ids;
//   - a stranger reads the owner's operation, then deposits under the owner's key;
//   - an anonymous browser reads the wallet, the operation and the operator's pages and posts a
//     deposit, with no cookie, a forged one, or the owner's wallet cookie on an operator page;
//   - the bootstrap code makes a corporate deposit and re-sends it in another spelling and with
//     another amount.
// The owner sends one malformed deposit of every kind in a seeded catalogue, each drawn afresh,
// and a few more: an amount that is not a decimal string, too precise, zero, past the bound,
// mis-spelled or too long; a missing, wrong or corporate-only alias; a missing or extra field; a
// body that is not an object or not JSON; another content type; a missing or invalid
// Idempotency-Key.
// Properties (`requestProperties`), each a list of violations:
//   - validation: every malformed deposit answers 400;
//   - replay: a key re-sent with the same terms, however the amount is spelled, answers the
//     original operation unchanged;
//   - conflict: a key re-sent with other terms answers 409;
//   - isolation: a stranger never reads another wallet's operation (404), and a key is the
//     wallet's own (the stranger's deposit under it is a new operation of the stranger's);
//   - unknown: an unknown operation id, or a string that is not one, answers 404;
//   - authentication: every request without a valid session of its realm answers 401;
//   - corporate: the corporate deposit credits the sponsor's treasury alias once per key, and a
//     key re-sent with another amount is refused (409);
//   - ledger: at the end the ledger holds exactly the three deposits (owner, stranger, corporate),
//     each with one credit, one obligation and one mint job: nothing refused left a row.
// Mutants (`requestMutants`, SQL rewrites at the simulated storage):
//   - owner-blind-read: operations are read by id alone, whoever asks ("isolation");
//   - blind-idempotency: the request-key lookup never finds the original and the (owner, kind,
//     request_key) backstop is dropped ("replay", "conflict", "ledger").
import type { Address } from 'viem'
import { PaymentError } from '../../server/payments/terms.ts'
import type { EventLog } from '../log.ts'
import type { Random } from '../random.ts'
import { uuid } from '../service.ts'
import type { Cluster } from '../storage.ts'
import {
  count,
  hexOf,
  p,
  payments,
  register,
  replacing,
  rows,
  served,
  simulate,
  type Answer,
  type Mutant,
  type Outcome,
} from './world.ts'

export const requestProperties = {
  validation: 'every malformed deposit answers 400',
  replay: 'a key re-sent with the same terms answers the original operation',
  conflict: 'a key re-sent with other terms answers 409',
  isolation: "a stranger never reads or reuses another wallet's operation",
  unknown: 'an unknown operation id answers 404',
  authentication: 'a request without a valid session of its realm answers 401',
  corporate: 'a corporate deposit credits the treasury once per key',
  ledger: 'nothing refused left a row',
} as const

const ownerRead = 'WHERE o.owner=$1 AND '
const lookup = 'o.kind=$2 AND o.request_key=$3'

export const requestMutants = {
  'owner-blind-read': () => replacing([[ownerRead, 'WHERE $1::text IS NOT NULL AND ']]),
  'blind-idempotency': () =>
    replacing(
      [[lookup, `${lookup} AND false`]],
      'ALTER TABLE operations DROP CONSTRAINT operations_owner_kind_request_key_key',
    ),
} satisfies Record<string, () => Mutant>
export type RequestMutant = keyof typeof requestMutants

/** Every way of writing `cents` as a deposit amount the service accepts. */
function spellings(cents: number) {
  const whole = String(Math.floor(cents / 100))
  const frac = String(cents % 100).padStart(2, '0')
  const out = [`${whole}.${frac}`, `00${whole}.${frac}`]

  if (frac.endsWith('0')) out.push(`${whole}.${frac[0]}`)

  if (frac === '00') out.push(whole, `${whole}.0`)

  return out
}

interface Malformed {
  label: string
  body?: unknown
  raw?: string
  type?: string
  key?: string
}

const alias = 'fake:checking'

/** The seeded catalogue of malformed deposits; `amount` is a valid amount for the other fields. */
const malformed: ((r: Random, amount: string) => Malformed)[] = [
  (r) => ({ label: 'amount type', body: { amount: r.pick([{}, [], 10, null, true, 1.5]), alias } }),
  (r) => ({
    label: 'amount precision',
    // Small enough that, read without its precision check, it would be a valid amount.
    body: { amount: `${r.int(10)}.${String(r.int(100)).padStart(2, '0')}${1 + r.int(9)}`, alias },
  }),
  (r) => ({ label: 'amount zero', body: { amount: r.pick(['0', '0.00', '000', '0.0']), alias } }),
  (r) => ({
    label: 'amount bound',
    body: { amount: `${100 + r.int(10 ** 6)}.${1 + r.int(9)}`, alias },
  }),
  (r) => ({
    label: 'amount text',
    body: {
      amount: r.pick(['-1', '1e3', ' 1', '1.', '.5', '0x10', '', '1,00', '+1', '1 ', '1..0']),
      alias,
    },
  }),
  () => ({ label: 'amount length', body: { amount: `${'0'.repeat(32)}1`, alias } }),
  (r, amount) => ({
    label: 'alias',
    body: {
      amount,
      alias: r.pick(['real account', 'fake:treasury', 'FAKE:checking', '', 1, null]),
    },
  }),
  (_, amount) => ({ label: 'missing alias', body: { amount } }),
  () => ({ label: 'missing amount', body: { alias } }),
  (r, amount) => ({
    label: 'extra field',
    body: { amount, alias, [r.pick(['recipient', 'owner', 'cents', 'units', 'kind'])]: '1' },
  }),
  (r, amount) => ({ label: 'not an object', body: r.pick([[], 'deposit', 1, null, [amount]]) }),
  (r) => ({ label: 'not JSON', raw: r.pick(['{', '', 'amount=1', '{"amount":"1",}']) }),
  (r, amount) => ({
    label: 'content type',
    raw: JSON.stringify({ amount, alias }),
    type: r.pick(['text/plain', 'application/x-www-form-urlencoded']),
  }),
  (r, amount) => ({
    label: 'key',
    body: { amount, alias },
    key: r.pick(['', 'has space', 'k'.repeat(129), 'a/b', 'k?y']),
  }),
]

export interface RequestOptions {
  mutant?: RequestMutant
  log?: EventLog
}

export async function runRequests(
  cluster: Cluster,
  seed: bigint,
  options: RequestOptions = {},
): Promise<Outcome> {
  const mutant = options.mutant && requestMutants[options.mutant]()
  return simulate(cluster, seed, { mutant, log: options.log }, async (w) => {
    const rng = w.sim.random.workload.fork('requests')
    const pause = (r: Random) => w.runtime.scheduler.sleep(r.pick([0, 0, 1, 3, 20]))
    const wallet = (r: Random) =>
      hexOf(BigInt(`0x${Buffer.from(r.bytes(20)).toString('hex')}`) | 1n, 20) as Address
    const owner = await register(w, wallet(rng))
    const stranger = await register(w, wallet(rng))
    const ops = payments(w)
    const request = served(w, ops)
    const fail = (property: keyof typeof requestProperties, detail: string) =>
      w.violate(requestProperties[property], detail)
    const expect = (
      property: keyof typeof requestProperties,
      what: string,
      a: Answer,
      status: number,
    ) => {
      if (a.status !== status) fail(property, `${what}: ${a.status} ${JSON.stringify(a.body)}`)
    }

    const cents = 1 + rng.int(10_000)
    const forms = spellings(cents)
    const key = uuid(rng)
    let opened!: (id: string | undefined) => void
    const ownersOperation = new Promise<string | undefined>((resolve) => (opened = resolve))
    const deposits = { owner: cents, stranger: cents, corporate: 0 }
    w.notes.cents = cents

    async function asOwner() {
      const r = rng.fork('owner')
      const first = await request('/api/deposits', owner, {
        body: { amount: r.pick(forms), alias },
        key,
      })
      opened(first.status === 200 ? String(first.body.id) : undefined)

      if (first.status !== 200 || first.body.state !== 'funded')
        return fail('replay', `the deposit answered ${first.status} ${JSON.stringify(first.body)}`)

      const steps: (() => Promise<void>)[] = []

      for (let i = 0; i < 1 + r.int(3); i++)
        steps.push(async () => {
          const again = await request('/api/deposits', owner, {
            body: { amount: r.pick(forms), alias },
            key,
          })

          if (again.status !== 200 || JSON.stringify(again.body) !== JSON.stringify(first.body))
            fail('replay', `re-sent: ${again.status} ${JSON.stringify(again.body)}`)
        })

      for (let i = 0; i < 1 + r.int(2); i++)
        steps.push(async () => {
          // Another amount (never the same one), or the other alias.
          const other = 1 + ((cents + r.int(9_999)) % 10_000)
          const body = r.chance(0.5)
            ? { amount: spellings(other)[0], alias }
            : { amount: r.pick(forms), alias: 'fake:savings' }
          const sent = await request('/api/deposits', owner, { body, key })
          expect('conflict', `re-sent as ${JSON.stringify(body)}`, sent, 409)
        })

      // Every kind of malformed deposit, each drawn afresh, and a few more of any kind.
      const kinds = [...malformed, ...Array.from({ length: r.int(4) }, () => r.pick(malformed))]

      for (const kind of kinds)
        steps.push(async () => {
          const bad = kind(r, r.pick(forms))
          const sent = await request('/api/deposits', owner, {
            body: bad.body,
            raw: bad.raw,
            type: bad.type,
            key: bad.key ?? (r.chance(0.3) ? key : uuid(r)),
          })
          expect('validation', `${bad.label} ${JSON.stringify(bad.body ?? bad.raw)}`, sent, 400)
        })

      steps.push(async () => {
        const id = r.chance(0.5)
          ? uuid(r)
          : r.pick(['not-an-id', String(first.body.id).slice(1), '0'])
        expect('unknown', `read ${id}`, await request(`/api/operations/${id}`, owner), 404)
      })
      steps.push(async () => {
        const read = await request(`/api/operations/${first.body.id}`, owner)

        if (read.status !== 200 || read.body.id !== first.body.id)
          fail('replay', `the owner read ${read.status} ${JSON.stringify(read.body)}`)
      })

      for (const step of shuffle(steps, r)) {
        await pause(r)
        await step()
      }
    }

    async function asStranger() {
      const r = rng.fork('stranger')
      const id = await ownersOperation

      if (!id) return

      const read = () => request(`/api/operations/${id}`, stranger)
      await pause(r)
      expect('isolation', "the owner's operation", await read(), 404)
      await pause(r)
      const own = await request('/api/deposits', stranger, {
        body: { amount: r.pick(forms), alias },
        key,
      })

      if (own.status !== 200 || own.body.id === id || own.body.state !== 'funded')
        fail('isolation', `its deposit under the key: ${own.status} ${JSON.stringify(own.body)}`)

      await pause(r)
      expect('isolation', "the owner's operation, again", await read(), 404)
    }

    async function anonymous() {
      const r = rng.fork('anonymous')
      const id = (await ownersOperation) ?? uuid(r)
      const forged = Buffer.from(r.bytes(32)).toString('base64url').padEnd(43, 'A').slice(0, 43)
      const valid = { amount: forms[0], alias }
      const reads: [string, () => Promise<Answer>][] = [
        ['wallet', () => request('/api/wallet')],
        ['wallet, forged cookie', () => request('/api/wallet', undefined, { cookie: forged })],
        ['operation', () => request(`/api/operations/${id}`)],
        ['deposit', () => request('/api/deposits', undefined, { body: valid, key: uuid(r) })],
        ['operator progress', () => request('/api/operator/progress')],
        ['operator diagnostics', () => request('/api/operator/diagnostics')],
        [
          'operator page with a wallet cookie',
          () => request('/api/operator/progress', undefined, { cookie: owner.cookie }),
        ],
      ]

      for (const [what, read] of shuffle(reads, r)) {
        await pause(r)
        expect('authentication', what, await read(), 401)
      }
    }

    async function bootstrap() {
      const r = rng.fork('corporate')
      const corporate = 1 + r.int(10_000)
      const spelled = spellings(corporate)
      const ck = `corporate-${uuid(r)}`
      deposits.corporate = corporate
      await pause(r)
      const made = await ops.corporateDeposit(ck, r.pick(spelled))
      await pause(r)
      const again = await ops.corporateDeposit(ck, r.pick(spelled))

      if (
        again.id !== made.id ||
        made.recipient !== p.sponsor.toLowerCase() ||
        made.alias !== 'fake:treasury' ||
        made.kind !== 'corporate_deposit' ||
        made.cents !== String(corporate)
      )
        fail('corporate', `${JSON.stringify(made)} then ${again.id}`)

      await pause(r)
      const other = (corporate % 10_000) + 1

      try {
        await ops.corporateDeposit(ck, spellings(other)[0]!)
        fail('corporate', `the key re-sent with ${other} cents was admitted`)
      } catch (error) {
        if (!(error instanceof PaymentError && error.status === 409))
          fail('corporate', `the key re-sent with another amount: ${String(error)}`)
      }
    }

    await Promise.all([
      w.actor('owner', requestProperties.replay, asOwner),
      w.actor('stranger', requestProperties.isolation, asStranger),
      w.actor('anonymous', requestProperties.authentication, anonymous),
      w.actor('bootstrap', requestProperties.corporate, bootstrap),
    ])

    // Exactly the three deposits, each with its credit, obligation and mint job.
    const ledger = await rows(
      w.db,
      `SELECT o.owner,o.kind,o.cents::int AS cents,
      (SELECT count(*)::int FROM bank_movements b WHERE b.operation_id=o.id) AS credits,
      (SELECT count(*)::int FROM funded_obligations f WHERE f.operation_id=o.id) AS owed,
      (SELECT count(*)::int FROM mint_jobs j WHERE j.operation_id=o.id) AS jobs
      FROM operations o ORDER BY o.kind,o.owner`,
    )
    const expected = [
      { owner: p.sponsor.toLowerCase(), kind: 'corporate_deposit', cents: deposits.corporate },
      ...[
        { owner: owner.address.toLowerCase(), kind: 'deposit', cents: deposits.owner },
        { owner: stranger.address.toLowerCase(), kind: 'deposit', cents: deposits.stranger },
      ].sort((a, b) => (a.owner < b.owner ? -1 : 1)),
    ].map((e) => ({ ...e, credits: 1, owed: 1, jobs: 1 }))

    if (JSON.stringify(ledger) !== JSON.stringify(expected))
      fail('ledger', JSON.stringify(ledger))

    const credits = await count(w.db, 'SELECT FROM bank_movements')

    if (credits !== 3) fail('ledger', `${credits} bank movements`)
  })
}

function shuffle<T>(items: readonly T[], r: Random): T[] {
  const out = [...items]

  for (let i = out.length - 1; i > 0; i--) {
    const j = r.int(i + 1)
    ;[out[i], out[j]] = [out[j]!, out[i]!]
  }

  return out
}
