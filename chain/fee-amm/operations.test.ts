import assert from 'node:assert/strict'
import { chmodSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import { generatePrivateKey } from 'viem/accounts'
import { getAddress, keccak256, toHex, type Address, type Hex } from 'viem'
import { TxEnvelopeTempo } from 'ox/tempo'
import { Secp256k1 } from 'ox'
import { runs } from '../../sim/budget.ts'
import { feeOperations } from '../../server/admin/amm-service.ts'
import { initialize, Journal, type Proof } from '../../server/admin/amm-journal.ts'
import {
  amountUnits,
  ammCall,
  envelope,
  instruction,
  verifyInstruction,
  verifySigned,
  type Intent,
} from '../../server/admin/amm-policy.ts'
import { feeCeiling } from '../../server/submission/fees.ts'
import { id, key, other, p, r, sign, storage } from './fixture.test-support.ts'
import { amountOf } from '../../server/admin/amm-policy.ts'

const address = fc
  .uint8Array({ minLength: 20, maxLength: 20 })
  .map((b) => getAddress(toHex(b)) as Address)
const word = fc.uint8Array({ minLength: 32, maxLength: 32 }).map((b) => toHex(b))
const units = (n: bigint) => {
  const whole = n / 1_000_000n
  const fraction = (n % 1_000_000n).toString().padStart(6, '0')
  return { whole: String(whole), fraction }
}

// --------------------------------------------------------------------- amounts

// Every decimal spelling of a positive amount of at most one token, six places at most.
const spelling = fc
  .bigInt({ min: 1n, max: 1_000_000n })
  .chain((n) => {
    const { whole, fraction } = units(n)
    const least = fraction.replace(/0+$/, '').length
    return fc.integer({ min: least, max: 6 }).map((places) => ({
      n,
      text: places ? `${whole}.${fraction.slice(0, places)}` : whole,
    }))
  })
// Text the operator could type that is not such a spelling.
const refused = fc.oneof(
  fc.constantFrom<unknown>(0, '', '0', '-1', '.3', '1e-6', '0.0000001', '2', '01', ' 1'),
  fc.constantFrom<unknown>(1, 0.01, 10n, null, undefined, '0.0', '0.000000', '1.', '+1'),
  fc.constant('1.000001'),
  spelling.chain(({ text }) =>
    fc.constantFrom(
      ` ${text}`,
      `${text} `,
      `+${text}`,
      `-${text}`,
      `0${text}`,
      `${text}e0`,
      `${units(BigInt(text.split('.')[0]!) * 1_000_000n).whole}.${'0'.repeat(6)}1`,
      text.includes('.') ? `${text.padEnd(text.indexOf('.') + 7, '0')}1` : `${text}.`,
      text.startsWith('0.') ? text.slice(1) : `${text},0`,
    ),
  ),
  fc.bigInt({ min: 1_000_001n, max: 99_999_999n }).map((n) => {
    const { whole, fraction } = units(n)
    return `${whole}.${fraction}`
  }),
)

test('amounts are exactly the canonical positive decimals of at most one token', () => {
  fc.assert(
    fc.property(spelling, ({ n, text }) => {
      assert.equal(amountUnits(text), n)
    }),
    { seed: 0xa301, numRuns: runs(200, 2000), examples: [[{ n: 1n, text: '0.000001' }]] },
  )
  fc.assert(
    fc.property(refused, (text) => {
      assert.throws(() => amountUnits(text))
    }),
    { seed: 0xa302, numRuns: runs(200, 2000) },
  )
})

// --------------------------------------------------------------------- offline bounds

type Edit = Partial<Intent>
const edit: fc.Arbitrary<Edit> = fc.oneof(
  fc.oneof(word, fc.constant(r.at.blockHash)).map((poolId) => ({ poolId })),
  fc.oneof(address, fc.constant(p.validatorToken)).map((token) => ({ token })),
  fc.oneof(address, fc.constant(p.token)).map((treasury) => ({ treasury })),
  fc.oneof(address, fc.constant(p.token)).map((validatorToken) => ({ validatorToken })),
  fc.integer({ min: 0, max: 100_000 }).map((chainId) => ({ chainId })),
  fc.bigInt({ min: 0n, max: 2_000_000n }).map((n) => ({ amountUnits: String(n) })),
  fc.bigInt({ min: 0n, max: 20_000n }).map((n) => ({ quoteUnits: String(n) })),
  fc.constantFrom<Intent['kind']>('mint', 'rebalance').map((kind) => ({ kind })),
  fc.record({
    kind: fc.constant<Intent['kind']>('rebalance'),
    amountUnits: fc.bigInt({ min: 0n, max: 30_000n }).map(String),
    quoteUnits: fc.bigInt({ min: 0n, max: 30_000n }).map(String),
  }),
  fc.integer({ min: 0, max: 3 }).map((nonceKey) => ({ nonceKey: nonceKey as 0 })),
  fc.integer({ min: 0, max: 1000 }).map((nonce) => ({ nonce })),
  fc.bigInt({ min: 0n, max: 3_000_000n }).map((n) => ({ gas: String(n) })),
  fc.bigInt({ min: 0n, max: 200_000_000_000n }).map((n) => ({ maxFeePerGas: String(n) })),
  fc.bigInt({ min: 0n, max: 6_000_000_000n }).map((n) => ({ maxPriorityFeePerGas: String(n) })),
  fc.integer({ min: -5, max: 5 }).map((d) => ({ validBefore: r.validBefore + d })),
)

// The deployment pins and the demo's documented limits: at most one token per instruction, a
// positive quote, a rebalance within the reserve and its own spend, lane 0, a 240 s window, gas
// at most 2M at no more than 100 gwei with a tip of at most 5 gwei, and a 0.1 token fee ceiling.
function within(x: Intent) {
  const [amount, quote, gas, price, tip] = [
    x.amountUnits,
    x.quoteUnits,
    x.gas,
    x.maxFeePerGas,
    x.maxPriorityFeePerGas,
  ].map(BigInt) as [bigint, bigint, bigint, bigint, bigint]
  return (
    x.chainId === 42431 &&
    x.poolId === p.poolId &&
    x.token === p.token &&
    x.validatorToken === p.validatorToken &&
    x.treasury === p.treasury &&
    amount > 0n &&
    amount <= 1_000_000n &&
    quote > 0n &&
    (x.kind === 'mint' || (amount <= BigInt(x.at.userUnits) && quote <= amount)) &&
    x.nonceKey === 0 &&
    x.validBefore === x.at.timestamp + 240 &&
    gas > 0n &&
    gas <= 2_000_000n &&
    price > 0n &&
    price <= 100_000_000_000n &&
    tip <= price &&
    tip <= 5_000_000_000n &&
    feeCeiling(gas, price) <= 100_000n
  )
}

test('an instruction is built only inside the pinned deployment and the demo limits', () => {
  fc.assert(
    fc.property(fc.array(edit, { maxLength: 3 }), (edits) => {
      const x = Object.assign({ ...r }, ...edits) as Intent

      if (!within(x)) return void assert.throws(() => envelope(p, x))

      const tx = envelope(p, x)
      assert.equal(tx.chainId, 42431)
      assert.equal(tx.feeToken, p.validatorToken)
      assert.deepEqual(tx.calls, [ammCall(p, x.kind, amountOf(x.kind, BigInt(x.amountUnits)))])
      assert.equal(tx.nonce, BigInt(x.nonce))
      assert.equal(tx.nonceKey, 0n)
      assert.equal(tx.validBefore, x.validBefore)
      assert.equal(tx.gas, BigInt(x.gas))
    }),
    {
      seed: 0xa303,
      numRuns: runs(200, 2000),
      examples: [
        [[{ poolId: r.at.blockHash }]],
        [[{ token: p.validatorToken }]],
        [[{ treasury: p.token }]],
        [[{ chainId: 1 }]],
        [[{ amountUnits: '0' }]],
        [[{ quoteUnits: '0' }]],
        [[{ nonceKey: 1 as 0 }]],
        [[{ gas: '2000001' }]],
        [[{ maxFeePerGas: '100000000001' }]],
        [[{ maxPriorityFeePerGas: '5000000001' }]],
        [[{ gas: '2000000', maxFeePerGas: '100000000000' }]],
        [[{ validBefore: r.validBefore + 1 }]],
      ],
    },
  )
})

type Doc = ReturnType<typeof instruction>
const tamper = fc.oneof(
  fc.constant(null),
  fc
    .tuple(fc.constantFrom(...Object.entries(instruction(p, r).effects)), fc.bigInt({ min: 0n }))
    .filter(([[, value], n]) => String(n) !== value)
    .map(([[field], n]) => (doc: Doc) => ({
      ...doc,
      effects: { ...doc.effects, [field]: String(n) },
    })),
  fc.constantFrom(
    (doc: Doc) => ({ ...doc, intent: { ...doc.intent, recipient: p.token } }),
    (doc: Doc) => ({ ...doc, intent: { ...doc.intent, at: { ...doc.intent.at, extra: '1' } } }),
    (doc: Doc) => {
      const { gas: _, ...intent } = doc.intent
      return { ...doc, intent }
    },
    (doc: Doc) => ({ ...doc, signingPayload: keccak256(doc.signingPayload) }),
    (doc: Doc) => ({ ...doc, intent: { ...doc.intent, amountUnits: '20000' } }),
  ),
)

test('offline confirmation accepts only the derived instruction inside its window', () => {
  fc.assert(
    fc.property(
      tamper,
      fc.integer({ min: r.at.timestamp - 30, max: r.validBefore + 30 }),
      (change, now) => {
        const derived = instruction(p, r)
        const doc = (change ? change(derived) : derived) as Doc

        if (change || now < r.at.timestamp - 10 || now >= r.validBefore)
          assert.throws(() => verifyInstruction(p, doc, now))
        else assert.deepEqual(verifyInstruction(p, doc, now), envelope(p, r))
      },
    ),
    {
      seed: 0xa304,
      numRuns: runs(100, 1000),
      examples: [
        [null, r.validBefore],
        [(doc: Doc) => ({ ...doc, effects: { ...doc.effects, validatorSpendUnits: '0' } }), 1001],
      ],
    },
  )
})

// --------------------------------------------------------------------- signed bytes

type Tx = TxEnvelopeTempo.TxEnvelopeTempo
const tx: Tx = envelope(p, r)
const call = tx.calls[0]!
// One field of the envelope set to any other value.
const field = <K extends keyof Tx>(k: K, values: fc.Arbitrary<NonNullable<Tx[K]>>) =>
  values.filter((v) => v !== tx[k]).map((v) => (t: Tx) => ({ ...t, [k]: v }))
const forged: fc.Arbitrary<(t: Tx) => Tx> = fc.oneof(
  field('chainId', fc.integer({ min: 1, max: 100_000 })),
  field('feeToken', fc.oneof(address, fc.constant(p.token))),
  field('nonce', fc.bigInt({ min: 0n, max: 1000n })),
  field('nonceKey', fc.bigInt({ min: 1n, max: 1000n })),
  field('validBefore', fc.integer({ min: 1, max: 2000 })),
  field('gas', fc.bigInt({ min: 1n, max: 2_000_000n })),
  field('maxFeePerGas', fc.bigInt({ min: 1n, max: 10n ** 11n })),
  field('maxPriorityFeePerGas', fc.bigInt({ min: 0n, max: 100n })),
  fc.constantFrom(
    (t: Tx) => ({ ...t, calls: [call, call] }),
    (t: Tx) => ({ ...t, calls: [{ ...call, value: 1n }] }),
    (t: Tx) => ({ ...t, calls: [{ ...call, to: p.token }] }),
    (t: Tx) => ({ ...t, calls: [{ ...call, data: '0x' as const }] }),
    (t: Tx) => ({ ...t, accessList: [{ address: p.token, storageKeys: [] }] }),
    (t: Tx) => ({
      ...t,
      calls: envelope({ ...p, treasury: p.token }, { ...r, treasury: p.token }).calls,
    }),
    (t: Tx) => ({
      ...t,
      calls: envelope({ ...p, token: p.validatorToken }, { ...r, token: p.validatorToken }).calls,
    }),
    (t: Tx) => ({
      ...t,
      calls: envelope(p, { ...r, kind: 'rebalance', quoteUnits: '5000' }).calls,
    }),
    (t: Tx) => ({
      ...t,
      authorizationList: [
        {
          chainId: 42431,
          address: p.token,
          nonce: 0n,
          signature: TxEnvelopeTempo.deserialize(sign()).signature!,
        },
      ],
    }),
  ),
)
// How the submitted text is produced: the treasury key, another key, no signature, the
// treasury's signature with its malleable twin (high s), the canonical bytes in upper case, or
// the treasury's signature over the reviewed call transplanted onto the submitted envelope.
const signer = fc.constantFrom('treasury', 'foreign', 'unsigned', 'high-s', 'upper', 'transplant')

function submitted(t: Tx, how: string): string {
  if (how === 'unsigned') return TxEnvelopeTempo.serialize(t)

  if (how === 'foreign') return sign(t, generatePrivateKey())

  if (how === 'transplant') {
    const reviewed = TxEnvelopeTempo.deserialize(sign()).signature!
    return TxEnvelopeTempo.serialize(t, { signature: reviewed })
  }

  const bytes = sign(t)

  if (how === 'upper') return '0x' + bytes.slice(2).toUpperCase()

  if (how === 'high-s') {
    const { signature } = TxEnvelopeTempo.deserialize(bytes).signature as {
      signature: { r: Hex; s: Hex; yParity: number }
    }
    const n = Secp256k1.noble.Point.CURVE().n
    const twin = {
      ...signature,
      s: toHex(n - BigInt(signature.s), { size: 32 }),
      yParity: 1 - Number(signature.yParity),
    }
    return TxEnvelopeTempo.serialize(t, { signature: { type: 'secp256k1', signature: twin } })
  }

  return bytes
}

test('only the canonical treasury signature over exactly the reviewed call passes', () => {
  fc.assert(
    fc.property(fc.option(forged, { nil: null, freq: 2 }), signer, (change, how) => {
      const text = submitted(change ? change(tx) : tx, how)

      if (change || how === 'foreign' || how === 'unsigned' || how === 'high-s')
        return void assert.throws(() => verifySigned(p, r, text))

      const bytes = text.toLowerCase()
      assert.deepEqual(verifySigned(p, r, text), { bytes, hash: keccak256(bytes as Hex) })
      assert.equal(bytes, sign())
    }),
    {
      seed: 0xa305,
      numRuns: runs(20, 400),
      examples: [
        [null, 'treasury'],
        [null, 'foreign'],
        [null, 'unsigned'],
        [null, 'high-s'],
        [(t: Tx) => ({ ...t, gas: 1n }), 'transplant'],
      ],
    },
  )
})

// --------------------------------------------------------------------- journal lane

// Each later preview, relative to the latest operation: seconds past its expiry, finalized blocks
// after its own, and nonce change; or the treasury binding its signature to the latest.
type Step = { kind: 'next'; late: number; blocks: number; nonce: number } | { kind: 'sign' }
const step: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant('next' as const),
      late: fc.integer({ min: -40, max: 40 }),
      blocks: fc.integer({ min: -2, max: 3 }),
      nonce: fc.integer({ min: -1, max: 2 }),
    }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: 'sign' as const }) },
)
const mode = fc.constantFrom(0o600, 0o600, 0o644, 0o640, 0o604, 0o700, 0o400)

// A new preview replaces an unsigned one only once it has expired, on a later finalized block and
// a nonce at least as high; it is then expired on the same nonce and superseded otherwise, and
// can no longer be signed. A signed attempt is never replaced. A refused preview changes nothing.
// The journal is created only explicitly, and opened only as a private 0600 file.
test('a treasury lane holds one unresolved operation until a finalized expiry', async (t) => {
  fc.assert(
    fc.property(fc.array(step, { maxLength: 6 }), mode, (steps, chmod) => {
      const { dir, journal } = storage(t)
      assert.throws(() => initialize(dir), /empty, dedicated/)
      let last = r
      let signed = false
      journal.reserve(last)

      for (const [i, s] of steps.entries()) {
        if (s.kind === 'sign') {
          if (!signed) journal.bind(last, verifySigned(p, last, sign(envelope(p, last))))

          signed = true
          assert.equal(journal.find(last.id)?.state, 'pending')
          continue
        }

        const timestamp = last.validBefore + s.late
        const block = String(BigInt(last.at.block) + BigInt(s.blocks))
        const nonce = Math.max(0, last.nonce + s.nonce)
        const later = {
          ...last,
          id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
          at: { ...last.at, timestamp, block },
          nonce,
          validBefore: timestamp + 240,
        }

        if (!signed && s.late >= 0 && s.blocks > 0 && nonce >= last.nonce) {
          journal.reserve(later)
          const state = nonce === last.nonce ? 'expired' : 'superseded'
          assert.equal(journal.find(last.id)?.state, state)
          assert.equal(journal.find(later.id)?.state, 'preview')
          assert.throws(
            () => journal.bind(last, verifySigned(p, last, sign(envelope(p, last)))),
            /expired, settled/,
          )
          last = later
        } else {
          assert.throws(() => journal.reserve(later))
          assert.equal(journal.find(last.id)?.state, signed ? 'pending' : 'preview')
          assert.equal(journal.find(later.id), null)
        }
      }

      chmodSync(join(dir, 'fee-amm.sqlite'), chmod)

      if (chmod === 0o600) new Journal(dir).close()
      else assert.throws(() => new Journal(dir), /Private/)
    }),
    {
      seed: 0xa306,
      numRuns: runs(1, 60),
      examples: [
        [
          [
            { kind: 'next', late: -1, blocks: 1, nonce: 0 },
            { kind: 'next', late: 0, blocks: 1, nonce: -1 },
            { kind: 'next', late: 0, blocks: 1, nonce: 0 },
          ],
          0o644,
        ],
      ],
    },
  )
})

// --------------------------------------------------------------------- sequences

// Two valid treasury signatures over the same instruction (A, and B with extra entropy) and one
// by another key. Whichever valid one binds first is the attempt; the other is a conflict.
const A = sign()
const B = sign(envelope(p, r), key, true)
const foreign = sign(envelope(p, r), generatePrivateKey())
const bytesOf = { A, B, foreign } as const
const proof: Proof = {
  state: 'finalized',
  block: r.at.block,
  blockHash: r.at.blockHash,
  feeUnits: '1',
  validatorSpendUnits: r.amountUnits,
  lpReceiveShares: '4999',
  after: r.at,
  previewMatch: false,
}

type Action =
  | {
      do: 'preview'
      who: number
      target: 'op' | 'new'
      variant: 'same' | 'spelled' | 'amount' | 'kind'
    }
  | {
      do: 'submit'
      who: number
      input: 'none' | 'A' | 'B' | 'foreign'
      send: 'lost' | 'ok' | 'dropped'
      preflight: 'fresh' | 'stale'
    }
  | { do: 'poll' | 'restart'; who: number }
  | { do: 'expire' | 'finalize' }

const who = fc.integer({ min: 0, max: 2 })
const action: fc.Arbitrary<Action> = fc.oneof(
  fc.record({
    do: fc.constant('preview' as const),
    who,
    target: fc.constantFrom('op' as const, 'new' as const),
    variant: fc.constantFrom<'same' | 'spelled' | 'amount' | 'kind'>(
      'same',
      'spelled',
      'amount',
      'kind',
    ),
  }),
  fc.record({
    do: fc.constant('submit' as const),
    who,
    input: fc.constantFrom('none' as const, 'A' as const, 'B' as const, 'foreign' as const),
    send: fc.constantFrom('lost' as const, 'ok' as const, 'dropped' as const),
    preflight: fc.constantFrom('fresh' as const, 'fresh' as const, 'stale' as const),
  }),
  fc.record({ do: fc.constantFrom('poll' as const, 'restart' as const), who }),
  fc.record({ do: fc.constantFrom('expire' as const, 'finalize' as const) }),
)

// The documented treasury outcome of each action, from what the journal and chain hold.
type Model = {
  bytes: 'A' | 'B' | null
  state: 'preview' | 'pending' | 'finalized'
  included: Set<string>
  confirmed: boolean
  expired: boolean
  sends: string[]
}
type Outcome = { refused: RegExp } | { state: Model['state'] }

function expect(m: Model, a: Action): Outcome {
  const settle = () => {
    if (m.state === 'pending' && m.confirmed) m.state = 'finalized'
    return { state: m.state }
  }

  if (a.do === 'poll') return settle()

  if (a.do === 'preview') {
    if (a.target === 'new' || a.variant === 'amount' || a.variant === 'kind')
      return { refused: /./ }
    return { state: m.state }
  }

  if (a.do !== 'submit') return { state: m.state }

  if (a.input === 'foreign') return { refused: /do not match the reviewed treasury/ }

  if (m.state === 'finalized')
    return a.input === 'none' || a.input === m.bytes
      ? { state: m.state }
      : { refused: /Conflicting signed attempt/ }

  if (a.input === 'none' && !m.bytes) return { refused: /separate treasury signature/ }

  const sig = a.input === 'none' ? m.bytes! : a.input

  if (m.bytes && sig !== m.bytes) return { refused: /Conflicting signed attempt/ }

  if (m.bytes && settle().state === 'finalized') return { state: m.state }

  if (m.expired) return { refused: /Expired/ }

  if (m.included.has(sig)) {
    m.bytes = sig
    m.state = 'pending'
    return settle()
  }

  if (a.preflight === 'stale') return { refused: /state changed/ }

  m.bytes = sig
  m.state = 'pending'
  m.sends.push(sig)

  if (a.send !== 'dropped') m.included.add(sig)

  return settle()
}

// The original operation and recovery sequences, as explicit cases.
const lostReply: Action[] = [
  { do: 'preview', who: 1, target: 'op', variant: 'spelled' },
  { do: 'preview', who: 1, target: 'op', variant: 'kind' },
  { do: 'submit', who: 0, input: 'none', send: 'lost', preflight: 'fresh' },
  { do: 'submit', who: 0, input: 'foreign', send: 'lost', preflight: 'fresh' },
  { do: 'submit', who: 0, input: 'A', send: 'lost', preflight: 'fresh' },
  { do: 'restart', who: 2 },
  { do: 'submit', who: 2, input: 'none', send: 'lost', preflight: 'fresh' },
  { do: 'submit', who: 2, input: 'B', send: 'lost', preflight: 'fresh' },
  { do: 'expire' },
  { do: 'poll', who: 2 },
  { do: 'submit', who: 2, input: 'none', send: 'lost', preflight: 'fresh' },
  { do: 'preview', who: 2, target: 'new', variant: 'same' },
  { do: 'finalize' },
  { do: 'poll', who: 2 },
  { do: 'submit', who: 1, input: 'none', send: 'lost', preflight: 'fresh' },
  { do: 'submit', who: 1, input: 'A', send: 'lost', preflight: 'fresh' },
  { do: 'submit', who: 1, input: 'B', send: 'lost', preflight: 'fresh' },
]
const staleRetry: Action[] = [
  { do: 'submit', who: 0, input: 'A', send: 'dropped', preflight: 'stale' },
  { do: 'submit', who: 0, input: 'A', send: 'dropped', preflight: 'fresh' },
  { do: 'submit', who: 0, input: 'none', send: 'dropped', preflight: 'fresh' },
  { do: 'poll', who: 0 },
]

// Concurrent previews on separate connections, then any interleaving of signed submissions with
// lost or failed replies, restarts, expiry and finality: one operation holds the lane; every
// broadcast is the bound attempt, already visible to another connection; nothing is sent once
// the chain knows it or it expired; a conflict never replaces it; finality is reported the same
// everywhere; and no view echoes the signed bytes.
test('previews, lost replies and restarts keep one treasury effect', async (t) => {
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.array(action, { maxLength: 14 }), async (swap, actions) => {
      const { dir, journal } = storage(t)
      const observer = new Journal(dir)
      const opened = [journal, observer]
      const model: Model = {
        bytes: null,
        state: 'preview',
        included: new Set(),
        confirmed: false,
        expired: false,
        sends: [],
      }
      const [winner, loser] = swap ? [other, id] : [id, other]
      const seen: { bytes: string; visible: string | null }[] = []
      const net = { included: new Map<string, string>(), confirmed: false }
      let clock = 1001
      let stale = false
      let reply: 'lost' | 'ok' | 'dropped' = 'lost'
      const chain: Parameters<typeof feeOperations>[2] = {
        snapshot: async () => r.at,
        quote: async (request, kind, amount, prior) => {
          if (prior && stale) throw Error('state changed')

          return { ...r, id: request, kind, amountUnits: String(amount) }
        },
        network: {
          lookup: async (hash) => (net.included.has(hash) ? 'known' : 'absent'),
          send: async (bytes) => {
            let visible: string | null = null

            try {
              visible = observer.bound(winner, keccak256(bytes))
            } catch {
              /* recorded as not visible */
            }

            seen.push({ bytes, visible })

            if (reply !== 'dropped') net.included.set(keccak256(bytes), bytes)

            if (reply === 'ok') return keccak256(bytes)

            throw Error(reply === 'lost' ? 'disconnected after inclusion' : 'connection refused')
          },
        },
        final: async () => (net.confirmed ? proof : null),
      }
      const service = (j: Journal) => feeOperations(p, j, chain, () => clock)
      const services = [service(journal), service(observer), service(journal)]

      try {
        const race = await Promise.allSettled([
          services[0]!.preview(winner, 'mint', '0.01'),
          services[1]!.preview(loser, 'mint', '0.01'),
        ])
        assert.deepEqual(
          race.map((x) => x.status),
          ['fulfilled', 'rejected'],
        )

        for (const a of actions) {
          const expected = expect(model, a)
          const s = 'who' in a ? services[a.who]! : undefined
          let result: Promise<{ state: string; intent: { id: string } }> | undefined

          if (a.do === 'expire') {
            clock = r.validBefore + 1
            model.expired = true
          } else if (a.do === 'finalize') {
            model.confirmed = !!model.bytes && model.included.has(model.bytes)
            net.confirmed = net.included.size > 0
          } else if (a.do === 'restart') {
            const fresh = new Journal(dir)
            opened.push(fresh)
            services[a.who] = service(fresh)
          } else if (a.do === 'poll') result = s!.poll(winner)
          else if (a.do === 'preview') {
            const kind = a.variant === 'kind' ? 'rebalance' : 'mint'
            const amount = { same: '0.01', spelled: '0.010000', amount: '0.02', kind: '0.01' }
            result = s!.preview(a.target === 'op' ? winner : loser, kind, amount[a.variant])
          } else if (a.do === 'submit') {
            stale = a.preflight === 'stale'
            reply = a.send
            result = s!.submit(winner, a.input === 'none' ? undefined : bytesOf[a.input])
          }

          if (!result) continue

          if ('refused' in expected) await assert.rejects(result, expected.refused)
          else {
            const op = await result
            assert.equal(op.state, expected.state, JSON.stringify(a))
            assert.equal(op.intent.id, winner)
            assert.ok(!JSON.stringify(op).includes(A.slice(2)), 'no view shows signed bytes')
            assert.ok(!JSON.stringify(op).includes(B.slice(2)), 'no view shows signed bytes')
          }

          const stored = journal.find(winner)!
          assert.equal(stored.state, model.state)
          assert.equal(stored.hash, model.bytes && keccak256(bytesOf[model.bytes]))
          assert.equal(journal.find(loser), null)
        }

        // Every broadcast was the bound attempt, committed where another connection sees it.
        assert.deepEqual(
          seen.map((x) => x.bytes),
          model.sends.map((k) => bytesOf[k as 'A']),
        )

        for (const { bytes, visible } of seen) assert.equal(visible, bytes)

        assert.ok(new Set(model.sends).size <= 1, 'one signed attempt ever broadcast')

        // After healing, an included attempt finalizes once and reads the same everywhere.
        if (model.bytes && model.included.has(model.bytes)) {
          model.confirmed = net.confirmed = true

          for (const s of services) assert.deepEqual((await s.poll(winner)).proof, proof)

          const bound = bytesOf[model.bytes]
          const conflict = model.bytes === 'A' ? B : A
          assert.equal((await services[1]!.submit(winner, bound)).state, 'finalized')
          await assert.rejects(services[1]!.submit(winner, conflict), /Conflicting/)
        }
      } finally {
        for (const j of opened.slice(1)) j.close()
      }
    }),
    {
      seed: 0xa307,
      numRuns: runs(2, 60),
      examples: [
        [false, lostReply],
        [false, staleRetry],
      ],
    },
  )
})
