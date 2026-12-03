// Operation references (S8: the fixed protocol reference vectors). A reference is keccak256 of
// the ABI encoding of ('demousd:v1', chainId, controller, kind, bytes16 uuid), with a corporate deposit referenced as a deposit. Four producers must agree on
// it: the contract-facing encoder in chain/protocol.ts (Moderato only, mint and redeem kinds), the
// shared encoder the ledger uses (shared/protocol/reference.ts, re-exported by
// server/payments/terms.ts) and the browser's review (web/payments/review.ts). The properties
// compare all of them, over random chains, controllers, ids and kinds, with a reference computed
// here from the ABI layout by hand, independently of viem's encoder and of every production
// import: a five-word head (offsets 160 and 224 to the two strings, the right-aligned chain id and
// controller, the left-aligned bytes16), then each string as its length and its left-aligned UTF-8
// bytes. Only keccak256 itself is shared.
//
// Mutations (documented one-off patches to shared/protocol/reference.ts, each reverted; every
// property fails on its first runs, push budget):
//   - the version tag 'demousd:v1' changed to 'demousd:v2': "agrees" and "pins Moderato" fail
//     (counterexample chain 42431, controller 0x…01, the zero id, deposit);
//   - corporate deposits referenced as 'corporate_deposit': "agrees" fails (first corporate
//     deposit drawn);
//   - every kind encoded as 'deposit', or the chain id encoded as 1: "agrees", "pins Moderato"
//     and "separates" fail;
//   - the UUID format check removed: "refused" fails (an id without dashes is accepted).
import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { keccak256, type Address, type Hex } from 'viem'
import { chainId as moderato, operationRef as native } from '../chain/protocol.ts'
import { operationRef as ledger } from '../server/payments/terms.ts'
import type { Deployment } from '../web/deployment.ts'
import { reference as browser } from '../web/payments/review.ts'
import { runs } from './budget.ts'

type Kind = 'deposit' | 'corporate_deposit' | 'redemption' | 'transfer'

const word = (n: bigint) => n.toString(16).padStart(64, '0')

/** One ABI string tail: its byte length, then its bytes left-aligned in whole words. */
function tail(s: string) {
  const bytes = Buffer.from(s, 'utf8')
  const words = Math.max(1, Math.ceil(bytes.length / 32))
  return word(BigInt(bytes.length)) + bytes.toString('hex').padEnd(64 * words, '0')
}

/** The reference computed from the ABI layout by hand. */
function independent(chain: number, controller: Address, kind: Kind, id: string): Hex {
  const version = tail('demousd:v1')
  const head = [
    word(160n),
    word(BigInt(chain)),
    controller.slice(2).toLowerCase().padStart(64, '0'),
    word(BigInt(160 + version.length / 2)),
    id.replaceAll('-', '').toLowerCase().padEnd(64, '0'),
  ]
  const named = kind === 'corporate_deposit' ? 'deposit' : kind
  return keccak256(`0x${head.join('')}${version}${tail(named)}`)
}

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
const controllerArb = fc
  .uint8Array({ minLength: 20, maxLength: 20 })
  .filter((b) => b.some((x) => x !== 0))
  .map((b) => `0x${hex(b)}` as Address)
const uuidArb = fc.uint8Array({ minLength: 16, maxLength: 16 }).map((b) => {
  const h = hex(b)
  return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join('-')
})
const kindArb = fc.constantFrom<Kind>('deposit', 'corporate_deposit', 'redemption', 'transfer')
const chainArb = fc.oneof(
  fc.constant(moderato),
  fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }),
)
const options = (seed: number) => ({ seed, numRuns: runs(200, 5000) })

test('every producer agrees with the independent preimage', () => {
  fc.assert(
    fc.property(chainArb, controllerArb, uuidArb, kindArb, (chain, controller, id, kind) => {
      const expected = independent(chain, controller, kind, id)
      assert.equal(ledger(chain, controller, kind, id), expected)
      // The ledger accepts the id in either case: hex is case-insensitive.
      assert.equal(ledger(chain, controller, kind, id.toUpperCase()), expected)
      const m = { chainId: chain, controller } as Deployment
      assert.equal(browser(m, id, kind), expected)

      if (chain === moderato && (kind === 'deposit' || kind === 'redemption'))
        assert.equal(native(controller, kind, id), expected)
    }),
    options(0x7ef),
  )
})

test('the contract encoder pins Moderato and admits only mint and redeem kinds', () => {
  fc.assert(
    fc.property(controllerArb, uuidArb, kindArb, (controller, id, kind) => {
      if (kind === 'deposit' || kind === 'redemption')
        assert.equal(native(controller, kind, id), independent(moderato, controller, kind, id))
      else assert.throws(() => native(controller, kind as never, id), /invalid reference kind/)
    }),
    options(0x7f0),
  )
})

test('references separate kinds, ids, controllers and chains', () => {
  // A corporate deposit is the same reference as a deposit; every other change of input changes
  // the reference.
  // The second input differs from the first in at most one field, so equal references are drawn
  // as often as distinct ones.
  const input = fc.record({
    chain: chainArb,
    controller: controllerArb,
    id: uuidArb,
    kind: kindArb,
  })
  const change = fc.record({
    field: fc.constantFrom('none', 'chain', 'controller', 'id', 'kind'),
    chain: chainArb,
    controller: controllerArb,
    id: uuidArb,
    kind: kindArb,
  })
  fc.assert(
    fc.property(input, change, (a, c) => {
      const b = c.field === 'none' ? a : { ...a, [c.field]: c[c.field] }
      const same = (k: Kind) => (k === 'corporate_deposit' ? 'deposit' : k)
      const equal =
        a.chain === b.chain &&
        a.controller === b.controller &&
        a.id === b.id &&
        same(a.kind) === same(b.kind)
      assert.equal(
        ledger(a.chain, a.controller, a.kind, a.id) === ledger(b.chain, b.controller, b.kind, b.id),
        equal,
      )
    }),
    options(0x7f1),
  )
})

test('malformed chains, controllers, kinds and ids are refused', () => {
  const bad = fc.oneof(
    fc.record({ field: fc.constant('chain' as const), chain: fc.oneof(
      fc.integer({ max: 0 }),
      fc.constant(Number.MAX_SAFE_INTEGER + 1),
      fc.double({ noInteger: true, noNaN: true }),
    ) }),
    fc.record({ field: fc.constant('controller' as const), controller: fc.oneof(
      fc.constant(`0x${'0'.repeat(40)}`),
      fc.string({ maxLength: 41 }),
      fc.uint8Array({ minLength: 19, maxLength: 19 }).map((b) => `0x${hex(b)}`),
    ) }),
    fc.record({ field: fc.constant('kind' as const), kind: fc.string().filter(
      (k) => !['deposit', 'corporate_deposit', 'redemption', 'transfer'].includes(k),
    ) }),
    fc.record({ field: fc.constant('id' as const), id: fc.oneof(
      fc.string({ maxLength: 40 }),
      uuidArb.map((u) => u.replaceAll('-', '')),
      uuidArb.map((u) => `${u}0`),
    ) }),
  )
  fc.assert(
    fc.property(controllerArb, uuidArb, kindArb, bad, (controller, id, kind, wrong) => {
      const args: Parameters<typeof ledger> = [moderato, controller, kind, id]

      if (wrong.field === 'chain') args[0] = wrong.chain
      else if (wrong.field === 'controller') args[1] = wrong.controller as Address
      else if (wrong.field === 'kind') args[2] = wrong.kind as Kind
      else args[3] = wrong.id

      assert.throws(() => ledger(...args))
    }),
    options(0x7f2),
  )
})
