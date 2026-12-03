// The history cursor codec (server/payments/history.ts) accepts exactly what the server can issue
// (S8; formerly part of server/payments/history.database.test.ts):
//   - every cursor the server can issue round-trips: parse(encode(c)) is c;
//   - whatever the codec accepts is canonical and valid: encode(parse(s)) is s byte for byte, and
//     the parsed cursor is one the server could issue (a movement has a head at or above its block,
//     an open request sits at the top, IDs and fingerprints are lowercase, numbers are in range
//     without leading zeros);
//   - every cursor with exactly one rule broken, and every mutation of an issued cursor that is
//     not itself an issued cursor, is refused (400, Invalid history cursor).
import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import {
  encodeHistoryCursor,
  maxCursorLength,
  parseHistoryCursor,
  type HistoryCursor,
} from '../../../server/payments/history.ts'
import { PaymentError } from '../../../server/payments/terms.ts'
import { runs } from '../../budget.ts'

const maxBlock = (1n << 63n) - 1n
const maxLog = 2 ** 31 - 1
const noRequest = '00000000-0000-0000-0000-000000000000'
const uuidArb = fc.uuid().filter((u) => u !== noRequest)
const orderArb = fc.stringMatching(/^[\da-f]{16}$/)
const blockArb = fc.oneof(fc.bigInt({ min: 0n, max: maxBlock }), fc.constantFrom(0n, maxBlock))
const headArb = fc.option(blockArb, { nil: null })

/** Every cursor the server can issue: an open request, a movement, or a resolved request. */
const issued: fc.Arbitrary<HistoryCursor> = fc
  .oneof(
    fc.record({
      tier: fc.constant(0 as const),
      anchorBlock: fc.constant(0n),
      anchorLog: fc.constant(0),
      rank: fc.constant(1 as const),
      createdMicros: blockArb,
      tie: uuidArb,
      head: headArb,
      order: orderArb,
    }),
    fc
      .record({
        tier: fc.constant(1 as const),
        anchorBlock: blockArb,
        anchorLog: fc.nat({ max: maxLog }),
        rank: fc.constant(0 as const),
        createdMicros: fc.constant(0n),
        tie: fc.constant(noRequest),
        head: blockArb,
        order: orderArb,
      })
      .map((c) => (c.anchorBlock <= c.head ? c : { ...c, head: c.anchorBlock })),
    fc.record({
      tier: fc.constant(1 as const),
      anchorBlock: blockArb,
      anchorLog: fc.nat({ max: maxLog }),
      rank: fc.constant(1 as const),
      createdMicros: blockArb,
      tie: uuidArb,
      head: headArb,
      order: orderArb,
    }),
  )
  // Plain objects, as the codec returns (fast-check may draw records without a prototype).
  .map((c) => ({ ...c }))

/** Whether `c` is a cursor the server can issue (the rules, stated apart from the codec). */
function issuable(c: HistoryCursor) {
  const movement = c.rank === 0
  return (
    (c.tier === 0 || c.tier === 1) &&
    (c.rank === 0 || c.rank === 1) &&
    c.anchorBlock >= 0n &&
    c.anchorBlock <= maxBlock &&
    Number.isInteger(c.anchorLog) &&
    c.anchorLog >= 0 &&
    c.anchorLog <= maxLog &&
    c.createdMicros >= 0n &&
    c.createdMicros <= maxBlock &&
    (c.head === null || (c.head >= 0n && c.head <= maxBlock)) &&
    /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/.test(c.tie) &&
    /^[\da-f]{16}$/.test(c.order) &&
    (c.tier === 0
      ? c.rank === 1 && c.anchorBlock === 0n && c.anchorLog === 0
      : !movement || (c.createdMicros === 0n && c.tie === noRequest)) &&
    (movement || c.tie !== noRequest) &&
    (!movement || (c.head !== null && c.anchorBlock <= c.head))
  )
}

const text = (c: HistoryCursor) =>
  [c.tier, c.anchorBlock, c.anchorLog, c.rank, c.createdMicros, c.tie, c.head ?? 'n', c.order].join(
    '.',
  )

const refused = (raw: string) => {
  try {
    parseHistoryCursor(raw)
    return false
  } catch (error) {
    assert.ok(error instanceof PaymentError && error.status === 400, String(error))
    return true
  }
}

test('every cursor the server can issue round-trips through the codec', () => {
  fc.assert(
    fc.property(issued, (c) => {
      assert.ok(issuable(c))
      const raw = encodeHistoryCursor(c)
      assert.equal(raw, text(c))
      assert.ok(raw.length <= maxCursorLength)
      assert.deepEqual(parseHistoryCursor(raw), c)
    }),
    { seed: 0x41572, numRuns: runs(300, 20_000) },
  )
})

/** One rule broken: each yields a cursor the server can never issue. */
const broken = issued.chain((c) =>
  fc.constantFrom(
    { ...c, tier: 2 as never },
    { ...c, rank: 2 as never },
    { ...c, anchorBlock: maxBlock + 1n },
    { ...c, anchorLog: maxLog + 1 },
    { ...c, createdMicros: maxBlock + 1n },
    { ...c, head: maxBlock + 1n },
    { ...c, tie: c.tie.toUpperCase() },
    { ...c, order: c.order.toUpperCase() },
    { ...c, order: `${c.order}0` },
    // An open request off the top, a movement with request fields or without a head or above
    // it, a request without an ID.
    c.tier === 0 ? { ...c, anchorBlock: 1n } : { ...c, tier: 0 as const },
    c.rank === 0 ? { ...c, createdMicros: 1n } : { ...c, rank: 0 as const },
    c.rank === 0 ? { ...c, head: null } : { ...c, tie: noRequest },
    c.rank === 0 ? { ...c, head: c.anchorBlock - 1n } : { ...c, tie: noRequest },
  ),
)

test('a cursor with one rule broken is refused', () => {
  fc.assert(
    fc.property(broken, (c) => {
      if (issuable(c)) return // e.g. an uppercase change to an all-digit order

      assert.ok(refused(text(c)), text(c))
      assert.throws(() => encodeHistoryCursor(c))
    }),
    { seed: 0x41573, numRuns: runs(300, 20_000) },
  )
})

/** Edits of an issued cursor's text: characters, digits, separators, case, length. */
const edited = fc.tuple(issued, fc.nat(), fc.nat()).chain(([c, at, pick]) => {
  const raw = text(c)
  const i = at % (raw.length + 1)
  const char = '0123456789abcdefABCDEFn.- x+'[pick % 28]!
  return fc.constantFrom(
    raw.slice(0, i) + char + raw.slice(i),
    raw.slice(0, i) + char + raw.slice(i + 1),
    raw.slice(0, i) + raw.slice(i + 1),
    raw.slice(0, i),
    raw.replace(/\.(\d)/, '.0$1'),
    raw.toUpperCase(),
    ` ${raw}`,
    `${raw}${'0'.repeat(pick % 200)}`,
    raw.split('.').reverse().join('.'),
  )
})

test('the codec accepts only canonical, issuable cursors', () => {
  fc.assert(
    fc.property(fc.oneof(edited, fc.string({ maxLength: 200 })), (raw) => {
      let c: HistoryCursor

      try {
        c = parseHistoryCursor(raw)
      } catch (error) {
        assert.ok(error instanceof PaymentError && error.status === 400, String(error))
        return
      }

      assert.ok(issuable(c), `accepted ${raw}, which no server could issue`)
      assert.equal(text(c), raw, 'accepted a cursor that is not in its canonical form')
      assert.equal(encodeHistoryCursor(c), raw)
    }),
    { seed: 0x41574, numRuns: runs(1_000, 50_000) },
  )
})
