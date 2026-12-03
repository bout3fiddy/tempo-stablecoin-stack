// The preview mock (web/preview/mock.ts) stands in for the server in every wallet UI test, so a UI
// test that passes there exercises production only as far as the mock answers like the app. This
// property holds the two to one contract: the same generated sequence of wallet requests (create a
// transfer or redemption with good, edge and malformed amounts; repeat its Idempotency-Key with the
// same or other terms, or send none; sign the latest review with its quote or a stale one; cancel
// it) goes to the mock's funded world and to the real HTTP app (sessions, sponsoredService and
// the ledger, sim/sponsored/fee-payment.ts) with a funded wallet, and every answer must have the
// same status (any 2xx counts as one success).
//
// `known` lists the differences found when this contract was introduced, each with what decides
// it. They are allowed only where they were found, and each must still occur: fixing one fails
// this property until its entry is removed, so the list only shrinks.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import type { Address } from 'viem'
import { runs } from '../../sim/budget.ts'
import { ApiWallet, feeWorld, recipient } from '../../sim/sponsored/fee-payment.ts'
import type { Terms } from '../payments/terms.ts'
import { prepareDocument, respond } from './mock.ts'

const origin = 'https://demousd.test'

type Kind = 'transfer' | 'redemption'
type Key = 'new' | 'same' | 'other' | 'none'
type Step =
  | { do: 'create'; kind: Kind; amount: string; key: Key }
  | { do: 'sign'; stale: boolean }
  | { do: 'cancel' }

/** Where the two disagree today, and who decides each; see the header. */
const known = {
  'malformed terms': 'the mock reads terms with the wallet’s own, stricter parser and refuses ' +
    'with 422; the app refuses malformed terms with 400 and accepts a leading zero (01). The ' +
    'wallet closes a saved request only on 422 (web/payments/journal.ts), and never sends either ' +
    '(web/payments/terms-contract.test.ts). Align the mock to the app’s parser and 400.',
  'one signing lane': 'the app refuses a second review while one is open (409, Wallet has an ' +
    'open signing lane); the mock prepares it. Model the lane in the mock.',
} as const
type Known = keyof typeof known

const amounts: Record<Kind, string[]> = {
  transfer: ['0.5', '1', '0.000001', '1.0000001', '0', '01', 'abc'],
  redemption: ['1.00', '0.01', '2', '1.001', '100.01', '0'],
}
const malformed = new Set(['1.0000001', '0', '01', 'abc', '1.001', '100.01'])
const step: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc
      .constantFrom<Kind>('transfer', 'redemption')
      .chain((kind) =>
        fc.record({
          do: fc.constant('create' as const),
          kind: fc.constant(kind),
          amount: fc.constantFrom(...amounts[kind]),
          key: fc.constantFrom<Key>('new', 'new', 'same', 'other', 'none'),
        }),
      ),
  },
  fc.record({ do: fc.constant('sign' as const), stale: fc.boolean() }),
  fc.constant({ do: 'cancel' as const }),
)

/** One side's latest operation: what the wallet would hold in its journal. */
type Latest = {
  id: string
  key: string
  kind: Kind
  amount: string
  op: Record<string, any>
  /** The quote the wallet reviewed when it was prepared: it signs against that one. */
  quote: string | undefined
}

interface Side {
  create(kind: Kind, amount: string, key: string | undefined): Promise<Answer>
  sign(latest: Latest, stale: boolean): Promise<Answer>
  cancel(latest: Latest): Promise<Answer>
}
type Answer = { status: number; body: Record<string, any> }

const bodyOf = (kind: Kind, amount: string) =>
  kind === 'transfer' ? { amount, recipient } : { amount, alias: 'fake:checking' }
const termsOf = (kind: Kind, amount: string): Terms =>
  kind === 'transfer'
    ? { kind, amount, recipient: recipient as Address }
    : { kind, amount, alias: 'fake:checking' }

// ------------------------------------------------------------ the mock, in this process
let mockOrigin = ''
const server = createServer((req, res) => {
  void respond(req, res).then((handled) => {
    if (!handled) {
      res.statusCode = 404
      res.end()
    }
  })
})

async function mockSide(world: string): Promise<Side> {
  const cookie = prepareDocument(`/?scenario=funded&world=${world}`).cookie!.split(';')[0]!
  const call = async (method: string, path: string, body?: object, key?: string) => {
    const headers: Record<string, string> = { Cookie: cookie, Origin: mockOrigin }
    const state = await (await fetch(mockOrigin + '/__preview/state', { headers })).json()
    headers['X-Expected-Wallet'] = state.wallet

    if (body) headers['Content-Type'] = 'application/json'

    if (key) headers['Idempotency-Key'] = key

    const res = await fetch(mockOrigin + path, {
      method,
      headers,
      ...(body && { body: JSON.stringify(body) }),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : {} }
  }
  return {
    create: (kind, amount, key) => call('POST', `/api/${kind}s`, bodyOf(kind, amount), key),
    sign: ({ id, quote }, stale) =>
      call('POST', `/api/operations/${id}/signature`, {
        signedTransaction: `0x78${'00'.repeat(64)}`,
        quoteId: stale ? crypto.randomUUID() : quote,
      }),
    cancel: ({ id }) => call('POST', `/api/operations/${id}/cancel`, {}),
  }
}

// ------------------------------------------------------------ the real app
async function appSide(wallet: ApiWallet): Promise<Side> {
  return {
    async create(kind, amount, key) {
      if (key !== undefined) return wallet.post(`/api/${kind}s`, bodyOf(kind, amount), key)

      // ApiWallet.post always sends a key; the wallet's own requests always do too.
      const res = await wallet.world.app.request(`/api/${kind}s`, {
        method: 'POST',
        headers: {
          Origin: origin,
          Cookie: '__Host-demousd-wallet=' + wallet.cookie,
          'X-Expected-Wallet': wallet.owner,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(bodyOf(kind, amount)),
      })
      return { status: res.status, body: JSON.parse((await res.text()) || '{}') }
    },
    async sign({ kind, amount, op, quote }, stale) {
      let signed: `0x${string}` = `0x78${'00'.repeat(64)}`

      try {
        signed = wallet.sign(wallet.review(op, termsOf(kind, amount)))
      } catch {
        // Not a reviewable quote (expired, or no quote at all): the app judges the bytes.
      }

      return wallet.post(`/api/operations/${op.id}/signature`, {
        signedTransaction: signed,
        quoteId: stale ? crypto.randomUUID() : quote,
      })
    },
    cancel: ({ id }) => wallet.post(`/api/operations/${id}/cancel`, {}),
  }
}

const same = (a: number, b: number) => a === b || (a < 300 && b < 300 && a >= 200 && b >= 200)

before(async () => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  mockOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(() => server.close())

test('the preview mock answers every wallet request with the status the real app gives', async () => {
  const seen = new Set<Known>()
  let run = 0

  await fc.assert(
    fc.asyncProperty(fc.array(step, { minLength: 2, maxLength: 7 }), async (steps) => {
      const { world, close } = await feeWorld(origin)

      try {
        const sides = {
          app: await appSide(await ApiWallet.register(world, 0x5eedn + BigInt(run))),
          mock: await mockSide(`contract-${run++}`),
        }
        const latest: Partial<Record<'app' | 'mock', Latest>> = {}
        let lastKey: { key: string; kind: Kind; amount: string } | undefined

        for (const [i, s] of steps.entries()) {
          const at = `step ${i + 1} of ${JSON.stringify(steps)}`
          const answers = {} as Record<'app' | 'mock', Answer>
          let key: string | undefined
          let kind: Kind | undefined
          let amount: string | undefined

          if (s.do === 'create') {
            kind = s.kind
            amount = s.amount

            if (s.key === 'new' || !lastKey) key = crypto.randomUUID()
            else if (s.key === 'none') key = undefined
            else {
              key = lastKey.key
              kind = lastKey.kind
              amount =
                s.key === 'same' ? lastKey.amount : amounts[kind].find((a) => a !== lastKey!.amount)!
            }
          }

          for (const name of ['app', 'mock'] as const) {
            const side = sides[name]
            const mine = latest[name]

            if (s.do === 'create') answers[name] = await side.create(kind!, amount!, key)
            else if (!mine) answers[name] = { status: 0, body: {} }
            else if (s.do === 'sign') answers[name] = await side.sign(mine, s.stale)
            else answers[name] = await side.cancel(mine)

            const a = answers[name]

            if (s.do === 'create' && a.status < 300 && a.body.id) {
              const quote = a.body.quote?.quoteId ?? a.body.quote?.id
              latest[name] = { id: a.body.id, key: key!, kind: kind!, amount: amount!, op: a.body, quote }
            }
            else if (mine && s.do !== 'create' && a.status < 300 && a.body.id)
              latest[name] = { ...mine, op: a.body }
          }

          if (s.do === 'create' && key && answers.app.status < 300)
            lastKey = { key, kind: kind!, amount: amount! }

          const { app, mock } = { app: answers.app.status, mock: answers.mock.status }

          if (same(app, mock)) continue

          // A known difference, where it was found.
          const which: Known | undefined =
            s.do === 'create' && malformed.has(amount!) && (app === 400 || app < 300) && mock === 422
              ? 'malformed terms'
              : s.do === 'create' && app === 409 && mock < 300
                ? 'one signing lane'
                : undefined

          assert.ok(which, `${at}: the app answered ${app}, the mock ${mock}`)
          seen.add(which)

          // The two now hold different state; the rest of the sequence would compare that.
          return
        }
      } finally {
        await close()
      }
    }),
    { seed: 0x5e7c, numRuns: runs(4, 40), examples: knownExamples },
  )

  // Every listed difference still occurs; a fixed one must leave the list.
  assert.deepEqual(
    [...seen].sort(),
    (Object.keys(known) as Known[]).sort(),
    'a listed difference no longer occurs: remove it from `known`',
  )
})

/** Sequences that reach each known difference, so the push run still finds every one. */
const knownExamples: [Step[]][] = [
  [[{ do: 'create', kind: 'transfer', amount: '1.0000001', key: 'new' }, { do: 'cancel' }]],
  [
    [
      { do: 'create', kind: 'transfer', amount: '1', key: 'new' },
      { do: 'create', kind: 'redemption', amount: '1.00', key: 'new' },
    ],
  ],
  // Formerly a known difference (409 vs 412); the app and the mock now both answer 412.
  [[{ do: 'create', kind: 'transfer', amount: '0.5', key: 'new' }, { do: 'sign', stale: true }]],
]
