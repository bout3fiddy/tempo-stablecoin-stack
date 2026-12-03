// The payment terms the API accepts (server/payments/terms.ts, delivery.ts), as properties over
// generated requests against an independent model of the rules (design/design.md, payments):
//   - an amount is a plain decimal string, at most 32 characters, with no more fractional digits
//     than its scale (cents for deposits and redemptions, token units for transfers), positive and
//     at most the limit ($100 per bank operation, the supply for a transfer); equal amounts in any
//     spelling give the same canonical terms, so an idempotent retry may re-spell them;
//   - only the documented fields: an alias from the fake bank's two accounts (the treasury for the
//     corporate seed), a recipient that is a full, nonzero address in lowercase or its checksum;
//   - an Idempotency-Key is 1 to 128 of [A-Za-z0-9._:-];
//   - a route review is accepted only for the requested address, a nonzero receiver, a 32-byte
//     block hash and a known disposition, and is stored normalized.
// Everything else is refused (400, or 503 for a review), never coerced. MUTANT: the one-off patches
// listed in the plan's S8 note (a relaxed precision check, a lowercase-only address check, an
// unbounded key) each make a property fail.
import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { getAddress, zeroAddress, type Address } from 'viem'
import { validateReview, type ReviewedRoute } from '../../../server/payments/delivery.ts'
import {
  address,
  canonical,
  PaymentError,
  requestKey,
  SUPPLY_UNITS,
  type Kind,
} from '../../../server/payments/terms.ts'
import { runs } from '../../budget.ts'

const kinds: Kind[] = ['deposit', 'redemption', 'transfer', 'corporate_deposit']
const owner = `0x${'ab'.repeat(20)}` as Address

/** The model: the canonical integer an amount names in its kind's scale, or null if refused. */
function amountOf(kind: Kind, amount: unknown): bigint | null {
  if (typeof amount !== 'string' || amount.length > 32) return null

  const scale = kind === 'transfer' ? 6 : 2
  const match = /^([0-9]+)(?:\.([0-9]+))?$/.exec(amount)

  if (!match || (match[2] ?? '').length > scale) return null

  const n = BigInt(match[1]!) * 10n ** BigInt(scale) + BigInt((match[2] ?? '').padEnd(scale, '0') || '0')
  const limit = kind === 'transfer' ? SUPPLY_UNITS : 10_000n
  return n > 0n && n <= limit ? n : null
}

/** Spellings of `n` in `scale`: leading zeros, trailing zeros within the scale, a point or not. */
const spelling = (n: bigint, scale: number) =>
  fc.record({ lead: fc.nat({ max: 3 }), trail: fc.nat({ max: scale }) }).map(({ lead, trail }) => {
    const whole = (n / 10n ** BigInt(scale)).toString()
    const frac = (n % 10n ** BigInt(scale)).toString().padStart(scale, '0').replace(/0+$/, '')
    const fraction = frac + '0'.repeat(Math.min(trail, scale - frac.length))
    return `${'0'.repeat(lead)}${whole}${fraction ? `.${fraction}` : ''}`
  })

/** Decimals built near every boundary: small or large whole parts, 0 to 8 fractional digits. */
const structured = fc
  .record({
    lead: fc.nat({ max: 2 }),
    whole: fc.oneof(fc.nat({ max: 120 }), fc.bigInt({ min: 0n, max: 20_000_000_000n })),
    digits: fc.nat({ max: 8 }),
    frac: fc.nat(),
  })
  .map(
    ({ lead, whole, digits, frac }) =>
      `${'0'.repeat(lead)}${whole}${digits ? `.${String(frac).padStart(digits, '0').slice(-digits)}` : ''}`,
  )
/** Amount strings near and across every boundary of the grammar. */
const amounts = fc.oneof(
  { arbitrary: structured, weight: 6 },
  fc.stringMatching(/^-?[0-9]{0,6}(\.[0-9]{0,8})?$/),
  fc.stringMatching(/^[0-9]{1,4}(\.[0-9]{1,3})?([eE][0-9])?$/),
  fc.constantFrom('', '.', '1.', '.5', '0', '0.00', '100', '100.00', '100.01', '1e2', ' 1', '1 ', '+1', '0x10', '１'),
  fc.bigInt({ min: 0n, max: 2n * SUPPLY_UNITS }).map((n) => String(n)),
  fc.string({ maxLength: 40 }),
  fc.constantFrom<unknown>(1, 1.5, null, undefined, [], {}, '9'.repeat(33)),
)
const validAliases = (kind: Kind) =>
  kind === 'corporate_deposit' ? ['fake:treasury'] : ['fake:checking', 'fake:savings']
const aliases = fc.oneof(
  { arbitrary: fc.constantFrom<unknown>('fake:checking', 'fake:savings', 'fake:treasury'), weight: 6 },
  fc.constantFrom<unknown>('real account', 'FAKE:CHECKING', '', null, 7),
  fc.string({ maxLength: 16 }),
)
const hexAddress = fc.uint8Array({ minLength: 20, maxLength: 20 }).map((b) => `0x${Buffer.from(b).toString('hex')}`)
/** Addresses in every case: lower, checksum, upper, mixed at random, zero, malformed. */
const recipients = fc.oneof(
  { arbitrary: hexAddress, weight: 3 },
  hexAddress.map((a) => getAddress(a)),
  hexAddress.map((a) => `0x${a.slice(2).toUpperCase()}`),
  fc.tuple(hexAddress, fc.array(fc.boolean(), { minLength: 40, maxLength: 40 })).map(
    ([a, up]) => `0x${a.slice(2).replace(/./g, (c, i: number) => (up[i] ? c.toUpperCase() : c))}`,
  ),
  fc.constantFrom<unknown>(zeroAddress, getAddress(zeroAddress), '0x', `0x${'1'.repeat(39)}`, `0x${'1'.repeat(41)}`, `${'1'.repeat(40)}`, `0x${'g'.repeat(40)}`, null, 5),
)

/** The model of an address: a full address in lowercase or exactly its checksum, never zero. */
function addressOf(value: unknown): string | null {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(value)) return null

  const lower = value.toLowerCase()

  if (lower === zeroAddress) return null

  return value === lower || value === getAddress(value) ? lower : null
}

const refuses = (status: number, run: () => unknown) => {
  try {
    run()
  } catch (error) {
    return error instanceof PaymentError && error.status === status
  }

  return false
}

test('canonical terms are exactly the model, and refusals are 400', () => {
  fc.assert(
    fc.property(
      fc.constantFrom(...kinds),
      amounts,
      aliases,
      recipients,
      fc.option(fc.constantFrom('owner', 'calls', 'kind', 'corporate', 'wallet'), {
        nil: undefined,
        freq: 8,
      }),
      (kind, amount, alias, recipient, extra) => {
        const body: Record<string, unknown> =
          kind === 'transfer' ? { amount, recipient } : { amount, alias }

        if (extra) body[extra] = owner

        const n = amountOf(kind, amount)
        const target = kind === 'transfer' ? addressOf(recipient) : null
        const aliasOk = kind === 'transfer' || validAliases(kind).includes(alias as string)
        const ok = !extra && n !== null && aliasOk && (kind !== 'transfer' || target !== null)

        if (!ok) {
          assert.ok(refuses(400, () => canonical(kind, body, owner)), JSON.stringify(body))
          return
        }

        const terms = canonical(kind, body, owner)

        if (kind === 'transfer')
          assert.deepEqual(terms, { units: String(n), cents: null, alias: null, recipient: target })
        else
          assert.deepEqual(terms, {
            units: String(n! * 10_000n),
            cents: String(n),
            alias,
            recipient: owner,
          })
      },
    ),
    { seed: 0x7e01, numRuns: runs(2_000, 50_000) },
  )
})

test('every spelling of one amount gives the same terms', () => {
  fc.assert(
    fc.property(
      fc.constantFrom<Kind>('deposit', 'redemption', 'transfer'),
      fc.bigInt({ min: 1n, max: 10_000n }),
      fc.nat(),
      (kind, n, seed) => {
        const scale = kind === 'transfer' ? 6 : 2
        const [a, b] = fc.sample(spelling(n, scale), { seed, numRuns: 2 })
        const body = (amount: string) =>
          kind === 'transfer' ? { amount, recipient: owner } : { amount, alias: 'fake:savings' }
        // Spellings past 32 characters are refused whatever they name.
        fc.pre(a!.length <= 32 && b!.length <= 32)
        assert.deepEqual(canonical(kind, body(a!), owner), canonical(kind, body(b!), owner))
      },
    ),
    { seed: 0x7e02, numRuns: runs(1_000, 20_000) },
  )
})

test('an address is accepted in lowercase or as its checksum, never zero', () => {
  fc.assert(
    fc.property(recipients, (value) => {
      const model = addressOf(value)

      if (model === null) assert.ok(refuses(400, () => address(value)), String(value))
      else assert.equal(address(value), model)
    }),
    { seed: 0x7e03, numRuns: runs(2_000, 50_000) },
  )
})

test('an Idempotency-Key is 1 to 128 of [A-Za-z0-9._:-]', () => {
  fc.assert(
    fc.property(
      fc.oneof(
        fc.stringMatching(/^[A-Za-z0-9._:-]{1,140}$/),
        fc.string({ maxLength: 140 }),
        fc.constantFrom<unknown>('', undefined, null, 1, 'a b', 'ключ', 'k'.repeat(128), 'k'.repeat(129)),
      ),
      (key) => {
        const ok = typeof key === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(key)

        if (ok) assert.equal(requestKey(key), key)
        else assert.ok(refuses(400, () => requestKey(key)), String(key))
      },
    ),
    { seed: 0x7e04, numRuns: runs(2_000, 50_000) },
  )
})

test('a route review is accepted only as the model allows, and stored normalized', () => {
  const hash32 = fc.oneof(
    fc.uint8Array({ minLength: 32, maxLength: 32 }).map((b) => `0x${Buffer.from(b).toString('hex')}`),
    fc.uint8Array({ minLength: 32, maxLength: 32 }).map((b) => `0x${Buffer.from(b).toString('hex').toUpperCase()}`),
    fc.constantFrom<unknown>('0x', `0x${'1'.repeat(63)}`, `0x${'1'.repeat(65)}`, null, 3),
  )
  fc.assert(
    fc.property(
      hexAddress,
      fc.boolean(),
      recipients,
      recipients,
      hash32,
      fc.constantFrom<unknown>('delivered', 'held', 'burned', 'DELIVERED', null),
      (requested, same, claimed, receiver, blockHash, disposition) => {
        const route = {
          requestedAddress: same ? requested : claimed,
          resolvedReceiver: receiver,
          blockHash,
          expectedDisposition: disposition,
        } as unknown as ReviewedRoute
        const ok =
          addressOf(route.requestedAddress) === requested &&
          addressOf(receiver) !== null &&
          typeof blockHash === 'string' &&
          /^0x[0-9a-fA-F]{64}$/.test(blockHash) &&
          (disposition === 'delivered' || disposition === 'held')

        if (!ok) {
          assert.ok(refuses(503, () => validateReview(route, requested as Address)))
          return
        }

        assert.deepEqual(validateReview(route, requested as Address), {
          requestedAddress: requested,
          resolvedReceiver: addressOf(receiver),
          blockHash: (blockHash as string).toLowerCase(),
          expectedDisposition: disposition,
        })
      },
    ),
    { seed: 0x7e05, numRuns: runs(2_000, 50_000) },
  )
})
