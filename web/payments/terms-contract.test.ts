// The wallet's terms (web/payments/terms.ts) against the server's (server/payments/terms.ts) over
// what a person may type: edge amounts (one cent, one unit, the $100 bank cap and one cent past
// it, the supply, six and seven decimals, 32 and 33 characters), malformed and lookalike text,
// and good, checksummed, mixed-case and zero addresses. The wallet tidies the typed text
// (normalizeAmount), parses it, and sends requestBody; the server reads that body with
// canonical(). The two must agree:
//   - the wallet never sends a request the server refuses as malformed, and both read the same
//     token units from it (a refusal there is a 400, which leaves the wallet's saved request open);
//   - the wallet never refuses what the server would take, once the person types the server's
//     own spelling of it.
// The wallet also refuses a spend past the finalized balance (PaymentForm), so a transfer past the
// supply, which only the server refuses, never reaches it.
import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { getAddress, zeroAddress, type Address } from 'viem'
import { runs } from '../../sim/budget.ts'
import { canonical, SUPPLY_UNITS, type PublicKind } from '../../server/payments/terms.ts'
import { normalizeAmount, parseTerms, requestBody, units } from './terms.ts'

const owner = `0x${'ab'.repeat(20)}` as Address

/** What the server reads from a body, or why it refused. */
function server(kind: PublicKind, body: Record<string, unknown>) {
  try {
    return { units: BigInt(canonical(kind, body, owner).units) }
  } catch (error) {
    return { refused: (error as Error).message }
  }
}

/** What the wallet sends for typed text, or why it refused it. */
function wallet(kind: PublicKind, typed: string, recipient: string, alias: string) {
  try {
    const amount = normalizeAmount(typed)
    const terms = parseTerms(
      kind === 'transfer' ? { kind, amount, recipient } : { kind, amount, alias },
    )
    return { body: requestBody(terms) as Record<string, unknown>, units: units(amount, kind) }
  } catch (error) {
    return { refused: (error as Error).message }
  }
}

const digits = (min: number, max: number) =>
  fc.string({ unit: fc.constantFrom(...'0123456789'), minLength: min, maxLength: max })

/** Amount text, edge-biased: what people type, what lies on a bound, and what only looks valid. */
const amount = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.constantFrom(
      '0', '0.00', '00', '01', '1', '1.', '.5', '1.0', '1.00', '0.01', '0.001', '0.000001',
      '0.0000001', '1.000000', '1.0000000', '99.99', '100', '100.00', '100.001', '100.01',
      '10000', '10000.000001', '10000000000', '9'.repeat(32), '9'.repeat(33),
      `1.${'0'.repeat(30)}`, `1.${'0'.repeat(31)}`, '1e3', '-1', '+1', ' 1 ', '$1', '$ 1.50',
      '1,50', '1,000', '1,000.00', '1_000', '0x10', 'Infinity', 'NaN', '١', '１', '', ' ',
    ),
  },
  {
    weight: 4,
    arbitrary: fc
      .tuple(digits(1, 14), fc.option(digits(0, 8), { nil: undefined }))
      .map(([whole, fraction]) => (fraction === undefined ? whole : `${whole}.${fraction}`)),
  },
  fc.string({ unit: fc.constantFrom(...'0123456789.,-+e$ '), maxLength: 12 }),
)

const hex40 = fc
  .uint8Array({ minLength: 20, maxLength: 20 })
  .map((b) => `0x${Buffer.from(b).toString('hex')}`)
const recipient = fc.oneof(
  { weight: 4, arbitrary: hex40.map((a) => getAddress(a)) },
  hex40,
  hex40.map((a) => `0x${a.slice(2).toUpperCase()}`),
  fc.constantFrom(zeroAddress, `0x${'1'.repeat(39)}`, `0x${'g'.repeat(40)}`, ''),
)
const alias = fc.oneof(
  { weight: 4, arbitrary: fc.constantFrom('fake:checking', 'fake:savings') },
  fc.constantFrom('fake:treasury', 'Fake:checking', '', ' fake:checking'),
)
const request = fc.record({
  kind: fc.constantFrom<PublicKind>('deposit', 'transfer', 'redemption'),
  typed: amount,
  recipient,
  alias,
})

test('the wallet sends only what the server accepts, as the same token units', () => {
  fc.assert(
    fc.property(request, ({ kind, typed, recipient, alias }) => {
      const sent = wallet(kind, typed, recipient, alias)

      if ('refused' in sent) return

      // A spend past the finalized balance never leaves the form; the supply bounds every balance.
      if (kind === 'transfer' && sent.units > SUPPLY_UNITS) return

      const read = server(kind, sent.body)
      assert.ok('units' in read, `server refused ${JSON.stringify(sent.body)}: ${read.refused}`)
      assert.equal(read.units, sent.units, `token units of ${JSON.stringify(typed)}`)
    }),
    { seed: 0x7e4a, numRuns: runs(2_000, 50_000) },
  )
})

test('the wallet accepts whatever the server takes, typed as the server spells it', () => {
  fc.assert(
    fc.property(request, ({ kind, typed, recipient, alias }) => {
      const body = kind === 'transfer' ? { amount: typed, recipient } : { amount: typed, alias }
      const read = server(kind, body)

      if (!('units' in read)) return

      const sent = wallet(kind, typed, recipient, alias)
      assert.ok('units' in sent, `wallet refused ${JSON.stringify(body)}: ${sent.refused}`)
      assert.equal(sent.units, read.units, `token units of ${JSON.stringify(typed)}`)
    }),
    { seed: 0x7e4b, numRuns: runs(2_000, 50_000) },
  )
})
