// The operator's page cursors (server/admin/snapshot.ts, ledger.ts) accept exactly what a report
// or a drilldown issues and refuse everything else, never reinterpreting it: an independent grammar
// decides each generated string, and an issued cursor parses back to the fields it was made from.
// Strings are issued cursors, their single-character mutations (insert, delete, replace, case
// flip) and short strings over the cursor alphabet. Through HTTP the operator scenario
// (operator.ts) shows the routes answer 400 for refused cursors.
import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { HolderCursorError, holderPage } from '../../../server/admin/ledger.ts'
import {
  parseHolderAfter,
  parseHolderCheckpoint,
  parseSourceCursor,
} from '../../../server/admin/snapshot.ts'
import { runs } from '../../budget.ts'

const int63 = (1n << 63n) - 1n
const int31 = (1n << 31n) - 1n
const uint = (s: string | undefined, max: bigint) =>
  s !== undefined && /^(0|[1-9][0-9]*)$/.test(s) && s.length <= 19 && BigInt(s) <= max
const uuid = (s: string | undefined) =>
  s !== undefined && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s)

/** The grammar of a source cursor, `pinBlock.flag.rank.createdMicros.id`, stated afresh. */
function sourceCursor(s: string) {
  const parts = s.split('.')
  return (
    s.length <= 96 &&
    parts.length === 5 &&
    uint(parts[0], int63) &&
    ['0', '1'].includes(parts[1]!) &&
    ['0', '1', '2', '3'].includes(parts[2]!) &&
    uint(parts[3], int63) &&
    uuid(parts[4])
  )
}

const eventCursor = (s: string) => {
  const [block, log, ...rest] = s.split('.')
  return (
    s.length <= 64 && !rest.length && uint(block, int63) && uint(log, int31) && log!.length <= 10
  )
}
const operationCursor = (s: string) => {
  const [micros, id, ...rest] = s.split('.')
  return s.length <= 64 && !rest.length && uint(micros, int63) && uuid(id)
}
const checkpoint = (s: string) => {
  const [n, hash, ...rest] = s.split('.')
  return s.length <= 86 && !rest.length && uint(n, int63) && /^0x[0-9a-f]{64}$/.test(hash ?? '')
}

const hex = (n: number) => fc.stringMatching(new RegExp(`^[0-9a-f]{${n}}$`))
const digits = fc.oneof(
  fc.bigInt({ min: 0n, max: int63 }).map(String),
  fc.constantFrom('0', '9223372036854775807', '9223372036854775808', '00', '-1', ''),
)
const uuidArb = fc.uuid().map((u) => u.toLowerCase())
const issuedSource = fc
  .tuple(digits, fc.constantFrom('0', '1'), fc.constantFrom('0', '1', '2', '3'), digits, uuidArb)
  .map((parts) => parts.join('.'))
const logIndex = fc.oneof(
  fc.integer({ min: 0, max: 2 ** 31 - 1 }).map(String),
  fc.bigInt({ min: 2n ** 31n - 8n, max: 9_999_999_999n }).map(String),
  fc.constantFrom('2147483647', '2147483648'),
  digits,
)
const issuedEvent = fc.tuple(digits, logIndex).map((p) => p.join('.'))
const issuedOperation = fc.tuple(digits, uuidArb).map((p) => p.join('.'))
const issuedCheckpoint = fc.tuple(digits, hex(64)).map(([n, h]) => `${n}.0x${h}`)
const alphabet = '0123456789abcdefABCDEFx.-= '.split('')

/** Issued strings, their one-character mutations, and short strings over the alphabet. */
const around = (issued: fc.Arbitrary<string>) =>
  fc.oneof(
    issued,
    fc
      .tuple(
        issued,
        fc.nat(),
        fc.constantFrom(...alphabet),
        fc.constantFrom('insert', 'delete', 'replace', 'case'),
      )
      .map(([s, at, c, edit]) => {
        const i = s.length ? at % s.length : 0
        return edit === 'insert'
          ? s.slice(0, i) + c + s.slice(i)
          : edit === 'delete'
            ? s.slice(0, i) + s.slice(i + 1)
            : edit === 'replace'
              ? s.slice(0, i) + c + s.slice(i + 1)
              : s.slice(0, i) + (s[i] ?? '').toUpperCase() + s.slice(i + 1)
      }),
    fc.array(fc.constantFrom(...alphabet), { maxLength: 40 }).map((cs) => cs.join('')),
  )

const options = { seed: 0xad10, numRuns: runs(300, 5_000) }

test('a source cursor parses exactly when it is one a report issues, back to its fields', () => {
  fc.assert(
    fc.property(around(issuedSource), (s) => {
      const parsed = parseSourceCursor(s)
      assert.equal(parsed !== null, sourceCursor(s), s)

      if (parsed) {
        const [block, flag, rank, micros, id] = s.split('.')
        assert.deepEqual(parsed, { block, flag, rank, micros, id })
      }
    }),
    options,
  )
})

test('a drilldown page is accepted exactly when each cursor is one a page issues', () => {
  fc.assert(
    fc.property(around(issuedEvent), around(issuedOperation), (events, operations) => {
      const valid = (!events || eventCursor(events)) && (!operations || operationCursor(operations))

      if (!valid) {
        assert.throws(() => holderPage({ events, operations }), HolderCursorError)
        return
      }

      assert.deepEqual(holderPage({ events, operations }), {
        events: events || null,
        operations: operations || null,
      })
    }),
    options,
  )
})

test('a directory page opens only at a checkpoint and after an address the directory issues', () => {
  fc.assert(
    fc.property(around(issuedCheckpoint), around(hex(40).map((h) => `0x${h}`)), (at, after) => {
      const parsed = parseHolderCheckpoint(at)
      assert.equal(parsed !== null, checkpoint(at), at)

      if (parsed) assert.deepEqual(parsed, { number: at.split('.')[0], hash: at.split('.')[1] })

      assert.equal(parseHolderAfter(after) !== null, /^0x[0-9a-f]{40}$/.test(after), after)
    }),
    options,
  )
})
