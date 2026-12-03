// Properties of the sponsored relay policy (server/relay/policy.ts, prepare.ts and the handlers of
// sponsor.ts), migrated from the example tests deleted earlier (S8). The
// handlers run unmodified over the in-memory store of server/relay/fixture.test-support.ts; every
// envelope, mutation, credential fault, client-data rewrite, capacity fault and clock is generated.
// Each refusal must leave the relay as it was: no attempt stored, no budget used, no build.
import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import {
  encodeFunctionData,
  erc20Abi,
  keccak256,
  parseAbi,
  toHex,
  type Address,
  type Hex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { Transaction } from 'viem/tempo'
import { intentFormatVersion } from '../../../shared/protocol/intent.ts'
import { operationRef } from '../../../shared/protocol/reference.ts'
import {
  assertion,
  fixture,
  handoff,
  owner,
  policy,
  sponsorKey,
  unsigned,
} from '../../../server/relay/fixture.test-support.ts'
import type { Operation, Policy } from '../../../server/relay/prepare.ts'
import { runs } from '../../budget.ts'
import { feeUnits, tokenUnits } from '../../../shared/units.ts'

type Kind = 'transfer' | 'redemption'
type Envelope = TxEnvelopeTempo.TxEnvelopeTempo
type Relay = ReturnType<typeof fixture>

const redeemAbi = parseAbi(['function redeem(bytes32,uint256)'])
const nonZero = (a: Address) => a.toLowerCase() !== `0x${'0'.repeat(40)}`
const addressArb = fc
  .uint8Array({ minLength: 20, maxLength: 20 })
  .map((b) => toHex(b) as Address)
  .filter(nonZero)
const p256Order = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n
const keyArb = fc
  .uint8Array({ minLength: 32, maxLength: 32 })
  .map((b) => BigInt(toHex(b)))
  .filter((k) => k > 0n && k < p256Order)
  .map((k) => `0x${k.toString(16).padStart(64, '0')}` as Hex)

/** One operation the relay may sponsor: its kind, ID, amount and (for a transfer) recipient. */
interface Action {
  kind: Kind
  id: string
  units: bigint
  recipient: Address
}

const actionArb: fc.Arbitrary<Action> = fc
  .record({
    kind: fc.constantFrom<Kind>('transfer', 'redemption'),
    id: fc.uuid({ version: 4 }),
    // A redemption is whole cents up to $100; a transfer any positive amount.
    cents: fc.integer({ min: 1, max: 10_000 }),
    extra: fc.bigInt({ min: 0n, max: 10n ** 12n }),
    recipient: addressArb,
  })
  .map(({ kind, id, cents, extra, recipient }) => ({
    kind,
    id,
    units: kind === 'redemption' ? BigInt(cents) * 10_000n : 1n + extra,
    recipient,
  }))

/** Quote terms inside the fixture policy: the fee ceiling stays within its 3-unit budget. */
const quoteArb = fc.record({
  nonce: fc.integer({ min: 0, max: 2 ** 31 - 1 }),
  gas: fc.bigInt({ min: 21_000n, max: policy.gasLimit }),
  maxFeePerGas: fc.bigInt({ min: 1n, max: policy.feePerGasLimit }),
  priority: fc.bigInt({ min: 0n, max: policy.priorityLimit }),
})

/**
 * The fixture relay whose store holds `actions` (the first one also answers any other ID, as a
 * second operation of the same kind): the store's own state is kept.
 */
function relayFor(actions: Action | Action[], p: Policy = policy, base?: Relay): Relay {
  const f = base ?? fixture(p)
  const store = f.store
  const list = Array.isArray(actions) ? actions : [actions]
  store.load = async (_session, id) => {
    const action = list.find((a) => a.id === id) ?? list[0]!
    const ref = operationRef(p.chainId, p.controller, 'redemption', id)
    const generation = store.generations.get(id) ?? 1
    const op: Operation =
      action.kind === 'transfer'
        ? {
            id,
            generation,
            owner,
            units: tokenUnits(action.units),
            kind: 'transfer',
            recipient: action.recipient,
          }
        : { id, generation, owner, units: tokenUnits(action.units), kind: 'redemption', ref }
    const attempt = store.attempts.get(id)
    const prepared = store.intents.get(id)
    return {
      operation: op,
      ...(prepared && { prepared }),
      ...(attempt && {
        bound: {
          operationId: attempt.operationId,
          generation: attempt.generation,
          hash: attempt.hash,
          status: 'queued' as const,
        },
      }),
    }
  }
  return f
}

type QuoteTerms = typeof quoteArb extends fc.Arbitrary<infer T> ? T : never

function quoted(f: Relay, q: QuoteTerms) {
  f.q.nonce = q.nonce
  f.q.gas = q.gas
  f.q.maxFeePerGas = q.maxFeePerGas
  f.q.maxPriorityFeePerGas = q.priority < q.maxFeePerGas ? q.priority : q.maxFeePerGas
}

/** The calls a reviewed action must carry, encoded independently of the relay. */
function expectedCalls(action: Action, p: Policy = policy) {
  if (action.kind === 'transfer')
    return [
      {
        to: p.token,
        data: encodeFunctionData({
          abi: erc20Abi,
          functionName: 'transfer',
          args: [action.recipient, action.units],
        }),
      },
    ]

  const ref = operationRef(p.chainId, p.controller, 'redemption', action.id)
  return [
    {
      to: p.token,
      data: encodeFunctionData({
        abi: erc20Abi,
        functionName: 'approve',
        args: [p.controller, action.units],
      }),
    },
    {
      to: p.controller,
      data: encodeFunctionData({
        abi: redeemAbi,
        functionName: 'redeem',
        args: [ref, action.units],
      }),
    },
  ]
}

/** Everything a refusal must leave untouched. */
function relayState(f: Relay) {
  return {
    attempts: f.store.attempts.size,
    history: f.store.history.size,
    walletUsed: f.store.walletUsed,
    builds: f.store.builds,
    intents: structuredClone([...f.store.intents.entries()]),
    generations: [...f.store.generations.entries()],
  }
}

async function refused(f: Relay, attempt: () => Promise<unknown>, pattern: RegExp, what: string) {
  const before = relayState(f)
  await assert.rejects(attempt(), pattern, what)
  assert.deepEqual(relayState(f), before, `${what}: a refusal changed the relay`)
}

// --------------------------------------------------------------------------- honest handoffs

test('an honest handoff is co-signed for exactly its reviewed action, once', async () => {
  await fc.assert(
    fc.asyncProperty(actionArb, quoteArb, fc.boolean(), async (action, q, viaSdk) => {
      const f = relayFor(action)
      quoted(f, q)
      const r = await f.prepare(owner, action.id)
      const calls = expectedCalls(action)
      assert.deepEqual(
        r.transaction.calls,
        calls.map((c) => ({ ...c, value: 0n })),
      )
      const scale = 10n ** 12n
      assert.equal(r.ceiling, (q.gas * q.maxFeePerGas + scale - 1n) / scale)
      assert.equal(r.transaction.nonce, q.nonce)
      assert.equal(r.transaction.validBefore - r.transaction.validAfter, policy.quoteSeconds)

      // The browser SDK's handoff and ox's are the same bytes; either one binds.
      let raw: Hex = handoff(unsigned(r))

      if (viaSdk) {
        const sig = Transaction.deserialize(raw as `0x78${string}`).signature
        raw = await Transaction.serialize(r.transaction, sig)
      }

      const bound = await f.signature(owner, action.id, raw)
      const a = f.store.attempts.get(action.id)!
      assert.equal(bound.hash, keccak256(a.bytes))
      const tx = TxEnvelopeTempo.deserialize(a.bytes as `0x76${string}`)
      assert.deepEqual(tx.calls, calls)
      assert.equal(tx.feeToken, policy.token)
      assert.equal(TxEnvelopeTempo.getSignPayload(tx), TxEnvelopeTempo.getSignPayload(unsigned(r)))
      assert.ok(
        SignatureEnvelope.verify(tx.signature!, {
          address: owner,
          payload: TxEnvelopeTempo.getSignPayload(tx),
        }),
        'the sender signature is the owner passkey',
      )
      assert.ok(
        SignatureEnvelope.verify(
          { type: 'secp256k1', signature: tx.feePayerSignature! },
          {
            address: privateKeyToAccount(sponsorKey).address,
            payload: TxEnvelopeTempo.getFeePayerSignPayload(tx, { sender: owner }),
          },
        ),
        'the fee payer signature is the sponsor',
      )
      assert.equal(a.ceiling, r.ceiling)
      assert.equal(f.store.walletUsed, r.ceiling)

      // A retry, with the same bytes or none, answers from the binding without a new build.
      assert.deepEqual(await f.signature(owner, action.id, raw), bound)
      assert.deepEqual(await f.signature(owner, action.id, '0x'), bound)
      assert.equal(f.store.builds, 1)
    }),
    { seed: 0x7e1a01, numRuns: runs(6, 200) },
  )
})

// --------------------------------------------------------------------------- reviewed fields

const bigDifferent = (from: bigint | undefined) =>
  fc.bigInt({ min: 0n, max: 2n ** 64n - 1n }).filter((v) => v !== from)
const intDifferent = (from: number | undefined, min = 0) =>
  fc.integer({ min, max: 2 ** 32 - 1 }).filter((v) => v !== from)

/** A generated change to one field the review fixed, signed by the owner as if it were honest. */
const mutationArb = (tx: Envelope, action: Action): fc.Arbitrary<[string, Partial<Envelope>]> => {
  const call = tx.calls[0]!
  const common: fc.Arbitrary<[string, Partial<Envelope>]>[] = [
    intDifferent(tx.chainId, 1).map((chainId) => ['chainId', { chainId }]),
    bigDifferent(tx.nonce).map((nonce) => ['nonce', { nonce }]),
    fc
      .bigInt({ min: 1n, max: 2n ** 64n })
      .filter((k) => k !== tx.nonceKey)
      .map((nonceKey) => ['nonceKey', { nonceKey }]),
    // A signer only produces a window that closes after it opens.
    fc
      .integer({ min: (tx.validAfter ?? 0) + 1, max: 2 ** 32 - 1 })
      .filter((v) => v !== tx.validBefore)
      .map((validBefore) => ['validBefore', { validBefore }]),
    fc
      .option(
        fc.integer({ min: 1, max: tx.validBefore! - 1 }).filter((v) => v !== tx.validAfter),
        { nil: undefined },
      )
      .map((validAfter) => ['validAfter', { validAfter }]),
    bigDifferent(tx.gas)
      .filter((g) => g > 0n)
      .map((gas) => ['gas', { gas }]),
    // A signer only produces a tip at most the fee cap.
    bigDifferent(tx.maxFeePerGas)
      .filter((g) => g > 0n && g >= (tx.maxPriorityFeePerGas ?? 0n))
      .map((maxFeePerGas) => ['maxFeePerGas', { maxFeePerGas }]),
    fc
      .bigInt({ min: 0n, max: tx.maxFeePerGas! })
      .filter((g) => g !== tx.maxPriorityFeePerGas)
      .map((maxPriorityFeePerGas) => ['maxPriorityFeePerGas', { maxPriorityFeePerGas }]),
    addressArb.map((feeToken) => ['feeToken', { feeToken }]),
    fc
      .integer({ min: 2, max: 3 })
      .map((n) => ['repeated calls', { calls: Array.from({ length: n }, () => tx.calls).flat() }]),
    fc
      .bigInt({ min: 1n, max: 2n ** 128n })
      .map((value) => ['call value', { calls: tx.calls.map((c) => ({ ...c, value })) }]),
    addressArb
      .filter((to) => to.toLowerCase() !== call.to!.toLowerCase())
      .map((to) => ['call target', { calls: [{ ...call, to }, ...tx.calls.slice(1)] }]),
    fc
      .array(fc.record({ address: addressArb, storageKeys: fc.constant([] as Hex[]) }), {
        minLength: 1,
        maxLength: 2,
      })
      .map((accessList) => ['accessList', { accessList }]),
    addressArb.map((address) => [
      'authorizationList',
      {
        authorizationList: [{ address, chainId: tx.chainId, nonce: 0n, signature: assertion(tx) }],
      } as Partial<Envelope>,
    ]),
    addressArb.map((address) => [
      'keyAuthorization',
      {
        keyAuthorization: { address, chainId: 1n, type: 'p256', signature: assertion(tx) },
      } as unknown as Partial<Envelope>,
    ]),
  ]

  if (action.kind === 'transfer') {
    const transfer = (to: Address, units: bigint) => ({
      calls: [
        {
          ...call,
          data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, units] }),
        },
      ],
    })
    return fc.oneof(
      ...common,
      addressArb
        .filter((to) => to.toLowerCase() !== action.recipient.toLowerCase())
        .map((to) => ['transfer recipient', transfer(to, action.units)]),
      bigDifferent(action.units).map((units) => [
        'transfer amount',
        transfer(action.recipient, units),
      ]),
    ) as unknown as fc.Arbitrary<[string, Partial<Envelope>]>
  }

  const [approve, redeem] = tx.calls as [Envelope['calls'][number], Envelope['calls'][number]]
  const ref = operationRef(policy.chainId, policy.controller, 'redemption', action.id)
  const approval = (spender: Address, units: bigint) => ({
    ...approve,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, units] }),
  })
  const redemption = (r: Hex, units: bigint) => ({
    ...redeem,
    data: encodeFunctionData({ abi: redeemAbi, functionName: 'redeem', args: [r, units] }),
  })
  return fc.oneof(
    ...common,
    fc.constant(['swapped calls', { calls: [redeem, approve] }] as [string, Partial<Envelope>]),
    fc.constant(['approval only', { calls: [approve] }] as [string, Partial<Envelope>]),
    fc.constant(['redeem only', { calls: [redeem] }] as [string, Partial<Envelope>]),
    fc
      .oneof(fc.constant((1n << 256n) - 1n), bigDifferent(action.units))
      .filter((u) => u !== action.units)
      .map((units) => ['approval amount', { calls: [approval(policy.controller, units), redeem] }]),
    addressArb
      .filter((s) => s.toLowerCase() !== policy.controller.toLowerCase())
      .map((spender) => ['approval spender', { calls: [approval(spender, action.units), redeem] }]),
    fc
      .uint8Array({ minLength: 32, maxLength: 32 })
      .map((b) => toHex(b))
      .filter((r) => r !== ref)
      .map((r) => ['redeemed reference', { calls: [approve, redemption(r, action.units)] }]),
    bigDifferent(action.units).map((units) => [
      'redeemed amount',
      { calls: [approve, redemption(ref, units)] },
    ]),
  ) as unknown as fc.Arbitrary<[string, Partial<Envelope>]>
}

test('a validly signed change to any reviewed field never reaches the sponsor', async () => {
  await fc.assert(
    fc.asyncProperty(
      actionArb.chain((action) =>
        fc.tuple(
          fc.constant(action),
          quoteArb,
          // The mutation is drawn against the action's own reviewed envelope (built below).
          fc.nat(),
        ),
      ),
      async ([action, q, pick]) => {
        const f = relayFor(action)
        quoted(f, q)
        const tx = unsigned(await f.prepare(owner, action.id))
        const [name, patch] = fc.sample(mutationArb(tx, action), { seed: pick, numRuns: 1 })[0]!
        const raw = handoff({ ...tx, ...patch } as Envelope)
        await refused(f, () => f.signature(owner, action.id, raw), /Rejected signed action/, name)
        assert.equal(f.store.builds, 0)
      },
    ),
    { seed: 0x7e1a02, numRuns: runs(12, 400) },
  )
})

// --------------------------------------------------------------------------- credentials

/** WebAuthn flag bits: user present, user verified, backup eligible and state, AT and ED. */
const flagModel = (f: number) =>
  (f & 0x01) !== 0 &&
  (f & 0x04) !== 0 &&
  (f & 0xc0) === 0 &&
  !((f & 0x10) !== 0 && (f & 0x08) === 0)

test('only a user-verified assertion with plain authenticator data is co-signed', async () => {
  await fc.assert(
    // The honest authenticator sets UP and UV (0x05). Each run judges every single-bit change of
    // that byte and a generated byte against the model.
    fc.asyncProperty(actionArb, fc.integer({ min: 0, max: 255 }), async (action, random) => {
      for (const flag of [...Array.from({ length: 8 }, (_, bit) => 0x05 ^ (1 << bit)), random]) {
        const f = relayFor(action)
        const tx = unsigned(await f.prepare(owner, action.id))
        const raw = handoff(tx, assertion(tx, { flag }))

        if (flagModel(flag)) {
          await f.signature(owner, action.id, raw)
          assert.equal(f.store.attempts.size, 1, `flags 0x${flag.toString(16)} must bind`)
          continue
        }

        await refused(
          f,
          () => f.signature(owner, action.id, raw),
          /Rejected signed action/,
          `flags 0x${flag.toString(16)}`,
        )
      }
    }),
    { seed: 0x7e1a03, numRuns: runs(3, 256) },
  )
})

const domainArb = fc.domain().filter((d) => d !== policy.rpId)

/** A generated credential fault: wrong key, relying party, origin, data, signature or wrapper. */
const credentialArb = (tx: Envelope): fc.Arbitrary<[string, Hex | { session: Address }]> => {
  const good = assertion(tx)
  return fc.oneof(
    keyArb.map((key) => ['another passkey', handoff(tx, assertion(tx, { key }))]),
    domainArb.map((rpId) => ['another relying party', handoff(tx, assertion(tx, { rpId }))]),
    domainArb.map((d) => [
      'another origin',
      handoff(tx, assertion(tx, { origin: `https://${d}` })),
    ]),
    fc
      .uint8Array({ minLength: 1, maxLength: 16 })
      .map((b) => ['padded authenticator data', handoff(tx, assertion(tx, { padding: toHex(b) }))]),
    fc.constantFrom(' ', '\n', '\t').chain((ws) =>
      fc.boolean().map((lead) => {
        const json = good.metadata.clientDataJSON
        const clientDataJSON = lead ? `${ws}${json}` : `${json}${ws}`
        return ['client data whitespace', handoff(tx, assertion(tx, { clientDataJSON }))] as [
          string,
          Hex,
        ]
      }),
    ),
    fc.constantFrom<[string, Hex]>(
      [
        'r replaced by s',
        handoff(tx, { ...good, signature: { ...good.signature, r: good.signature.s } }),
      ],
      ['unsigned envelope', TxEnvelopeTempo.serialize(tx)],
      [
        'delegated keychain signature',
        TxEnvelopeTempo.serialize(tx, {
          format: 'feePayer',
          sender: owner,
          signature: { type: 'keychain', userAddress: owner, inner: good } as never,
        }),
      ],
    ),
    fc.bigInt({ min: 1n, max: 2n ** 255n }).map((bit) => [
      's perturbed',
      handoff(tx, {
        ...good,
        signature: { ...good.signature, s: toHex(BigInt(good.signature.s) ^ bit, { size: 32 }) },
      }),
    ]),
    addressArb
      .filter((a) => a.toLowerCase() !== owner.toLowerCase())
      .map((sender) => [
        'another declared sender',
        TxEnvelopeTempo.serialize(tx, { format: 'feePayer', sender, signature: good }),
      ]),
    addressArb
      .filter((a) => a.toLowerCase() !== owner.toLowerCase())
      .map((session) => ['another session', { session }]),
  ) as unknown as fc.Arbitrary<[string, Hex | { session: Address }]>
}

test('invalid, unsigned and delegated credentials never reach the sponsor', async () => {
  await fc.assert(
    fc.asyncProperty(actionArb, fc.nat(), async (action, pick) => {
      const f = relayFor(action)
      const tx = unsigned(await f.prepare(owner, action.id))
      const [name, fault] = fc.sample(credentialArb(tx), { seed: pick, numRuns: 1 })[0]!

      if (typeof fault === 'object') {
        await refused(
          f,
          () => f.signature(fault.session, action.id, handoff(tx)),
          /Operation not found/,
          name,
        )
        return
      }

      await refused(f, () => f.signature(owner, action.id, fault), /Rejected signed action/, name)
    }),
    { seed: 0x7e1a04, numRuns: runs(12, 400) },
  )
})

// --------------------------------------------------------------------------- client data

/** Rewrites of the signed client data that keep its meaning to a lenient parser. */
function clientDataArb(json: string): fc.Arbitrary<[string, string]> {
  const challenge: string = JSON.parse(json).challenge
  const escape = (c: string) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`
  const append = (member: string) => `${json.slice(0, -1)},${member}}`
  const structural = [...json].flatMap((c, i) =>
    '{:,'.includes(c) ? [i + 1] : c === '}' ? [i] : [],
  )
  const keys = ['type', 'challenge', 'origin', 'crossOrigin']
  return fc.oneof(
    fc
      .uint8Array({ minLength: 1, maxLength: 64 })
      .map((b) => Buffer.from(b).toString('base64url'))
      .filter((c) => c !== challenge)
      .map((c) => ['another challenge', json.replace(challenge, c)]),
    fc
      .constantFrom('=', '==')
      .map((pad) => ['padded challenge', json.replace(challenge, `${challenge}${pad}`)]),
    fc.constant([
      'standard alphabet or padded',
      /[-_]/.test(challenge)
        ? json.replace(challenge, challenge.replaceAll('-', '+').replaceAll('_', '/'))
        : json.replace(challenge, `${challenge}=`),
    ] as [string, string]),
    // One character of a member name or string value spelled as a JSON escape.
    fc.nat().map((n) => {
      const letters = [...json].flatMap((c, i) => (/[A-Za-z0-9.]/.test(c) ? [i] : []))
      const at = letters[n % letters.length]!
      return ['escaped character', json.slice(0, at) + escape(json[at]!) + json.slice(at + 1)]
    }),
    fc.tuple(fc.constantFrom(...keys), fc.boolean(), fc.boolean()).map(([key, escaped, same]) => {
      const name = escaped ? key.slice(0, -1) + escape(key.at(-1)!) : key
      const value = JSON.stringify(JSON.parse(json)[key])
      const other = key === 'crossOrigin' ? 'false' : JSON.stringify(`${JSON.parse(json)[key]}x`)
      return ['duplicate member', append(`"${name}":${same ? value : other}`)]
    }),
    fc.tuple(fc.nat(), fc.constantFrom(' ', '\n', '\t', '\r')).map(([n, ws]) => {
      const at = structural[n % structural.length]!
      return ['inner whitespace', json.slice(0, at) + ws + json.slice(at)]
    }),
    fc
      .constantFrom('webauthn.create', 'payment.get', 'WEBAUTHN.GET')
      .map((type) => [
        'another ceremony type',
        json.replace('"webauthn.get"', JSON.stringify(type)),
      ]),
    fc.constant(['cross-origin', json.replace('"crossOrigin":false', '"crossOrigin":true')] as [
      string,
      string,
    ]),
  ) as unknown as fc.Arbitrary<[string, string]>
}

test('signed client data that is not exactly the canonical browser JSON is refused', async () => {
  await fc.assert(
    fc.asyncProperty(actionArb, quoteArb, fc.nat(), async (action, q, pick) => {
      const f = relayFor(action)
      quoted(f, q)
      const tx = unsigned(await f.prepare(owner, action.id))
      const json = assertion(tx).metadata.clientDataJSON
      const [name, clientDataJSON] = fc.sample(clientDataArb(json), { seed: pick, numRuns: 1 })[0]!
      assert.notEqual(clientDataJSON, json, name)
      const raw = handoff(tx, assertion(tx, { clientDataJSON }))
      await refused(f, () => f.signature(owner, action.id, raw), /Rejected signed action/, name)
    }),
    { seed: 0x7e1a05, numRuns: runs(12, 400) },
  )
})

// --------------------------------------------------------------------------- freshness, capacity

/** Capacity faults at signing time, each with a generated value (a stale read is `age` old). */
const faultArbs = {
  'capacity block before the quote': fc
    .bigInt({ min: 0n, max: 4n })
    .map((blockNumber) => ({ blockNumber })),
  'issuer gas unavailable': fc.constant({ issuerGasReady: false }),
  'simulation failed': fc.constant({ simulationPassed: false }),
  'sponsor balance short': fc.nat({ max: 2 }).map((n) => ({ sponsorUnits: BigInt(n) })),
  'route capacity short': fc.nat({ max: 2 }).map((n) => ({ routeCapacityUnits: BigInt(n) })),
  'stale capacity read': fc
    .oneof(fc.integer({ min: 60, max: 100_000 }), fc.integer({ min: -100_000, max: -1 }))
    .map((age) => ({ age })),
}
const faultsArb = fc.record(faultArbs)

test('a handoff binds only while its quote, capacity and signing window hold', async () => {
  await fc.assert(
    fc.asyncProperty(
      actionArb,
      fc.integer({ min: 0, max: 59 }),
      // Seconds of signing window left when the handoff arrives, mostly near the minimum.
      fc.oneof(
        { weight: 3, arbitrary: fc.integer({ min: -2, max: policy.minSigningSeconds + 2 }) },
        { weight: 1, arbitrary: fc.integer({ min: -60, max: 60 }) },
      ),
      faultsArb,
      async (action, age, slack, faults) => {
        // The quote was observed `age` seconds ago; the capacity read is fresh.
        const relay = async () => {
          const f = relayFor(action)
          f.q.observedAt = f.clock.time - age
          const r = await f.prepare(owner, action.id)
          return { f, r, raw: handoff(unsigned(r)) }
        }
        const { f, r, raw } = await relay()
        const wait = r.transaction.validBefore - slack - f.clock.time
        fc.pre(wait >= 0)
        f.clock.time += wait

        // Model: at least the minimum signing window left.
        if (slack >= policy.minSigningSeconds) {
          await f.signature(owner, action.id, raw)
          assert.equal(f.store.attempts.size, 1, `slack ${slack}, age ${age}`)
        } else
          await refused(
            f,
            () => f.signature(owner, action.id, raw),
            /./,
            `slack ${slack}, age ${age}`,
          )

        // Any capacity fault refuses a handoff that would otherwise bind.
        for (const [name, fault] of Object.entries(faults)) {
          const { f, raw } = await relay()
          Object.assign(
            f.capacity,
            'age' in fault ? { observedAt: f.clock.time - fault.age } : fault,
          )
          await refused(f, () => f.signature(owner, action.id, raw), /./, name)
        }
      },
    ),
    { seed: 0x7e1a06, numRuns: runs(12, 400) },
  )
})

test('a review over the per-operation fee budget is never prepared', async () => {
  // Fees near the policy caps give ceilings of 1 to 3 units; the budget sits around the ceiling.
  const high = (max: bigint) =>
    fc.oneof(fc.bigInt({ min: max - max / 10n, max }), fc.bigInt({ min: 1n, max }))
  await fc.assert(
    fc.asyncProperty(
      actionArb,
      high(policy.gasLimit),
      high(policy.feePerGasLimit),
      fc.integer({ min: -2, max: 1 }),
      async (action, gas, maxFeePerGas, delta) => {
        const scale = 10n ** 12n
        const ceiling = (gas * maxFeePerGas + scale - 1n) / scale
        const budget = ceiling + BigInt(delta)
        fc.pre(budget >= 1n)
        const f = relayFor(action, { ...policy, perOperation: feeUnits(budget) })
        Object.assign(f.q, { gas, maxFeePerGas, maxPriorityFeePerGas: 0n })

        if (ceiling <= budget) {
          assert.equal((await f.prepare(owner, action.id)).ceiling, ceiling)
          return
        }

        await refused(f, () => f.prepare(owner, action.id), /budget/, `ceiling ${ceiling}`)
        assert.equal(f.store.intents.size, 0)
      },
    ),
    { seed: 0x7e1a07, numRuns: runs(8, 300) },
  )
})

// --------------------------------------------------------------------------- stored preparations

test('preparation seals its first review whatever later quotes say', async () => {
  await fc.assert(
    fc.asyncProperty(
      actionArb,
      fc.array(
        fc.record({
          nonce: fc.integer({ min: 0, max: 2 ** 31 - 1 }),
          // Later quotes may be invalid too: over the gas cap, the fee cap or stale.
          gas: fc.bigInt({ min: 1n, max: policy.gasLimit * 2n }),
          maxFeePerGas: fc.bigInt({ min: 1n, max: policy.feePerGasLimit * 2n }),
          age: fc.integer({ min: 0, max: 200 }),
        }),
        { minLength: 1, maxLength: 4 },
      ),
      fc.uuid({ version: 4 }),
      async (action, later, other) => {
        const f = relayFor(action)
        const first = await f.prepare(owner, action.id)

        for (const q of later) {
          f.q.nonce = q.nonce
          f.q.gas = q.gas
          f.q.maxFeePerGas = q.maxFeePerGas
          f.q.observedAt = f.clock.time - q.age
          assert.deepEqual(await f.prepare(owner, action.id), first)
        }

        // The sealed review holds the signing lane: no other operation prepares in it, even
        // with a valid quote.
        fc.pre(other !== action.id)
        Object.assign(f.q, { nonce: 4, gas: 100_000n, maxFeePerGas: 20_000_001n })
        f.q.observedAt = f.clock.time
        await refused(f, () => f.prepare(owner, other), /lane occupied/, 'second operation')
        assert.equal(f.store.attempts.size, 0)
      },
    ),
    { seed: 0x7e1a08, numRuns: runs(8, 300) },
  )
})

// Stored preparation fields the handlers re-derive before serving or co-signing it.
const tamperArb = fc.oneof(
  fc.integer({ min: 0, max: 2 ** 31 - 1 }).map((nonce) => ['quote nonce', { quote: { nonce } }]),
  fc.bigInt({ min: 21_000n, max: policy.gasLimit }).map((gas) => ['quote gas', { quote: { gas } }]),
  fc.integer({ min: 2, max: 9 }).map((generation) => ['generation', { generation }]),
  fc.integer({ min: 1, max: 2 ** 31 }).map((chainId) => ['chainId', { chainId }]),
  fc.bigInt({ min: 2n, max: 2n ** 64n }).map((nonceKey) => ['nonceKey', { nonceKey }]),
  fc.integer({ min: 1, max: 2 ** 31 }).map((validBefore) => ['validBefore', { validBefore }]),
  fc.uint8Array({ minLength: 32, maxLength: 32 }).map((b) => ['digest', { digest: toHex(b) }]),
) as fc.Arbitrary<[string, Record<string, unknown>]>

test('a stored preparation whose terms changed is never served or co-signed', async () => {
  await fc.assert(
    fc.asyncProperty(actionArb, quoteArb, tamperArb, async (action, q, [name, change]) => {
      const f = relayFor(action)
      quoted(f, q)
      const r = await f.prepare(owner, action.id)
      const stored = f.store.intents.get(action.id)!
      const { quote, ...rest } = change as { quote?: Record<string, unknown> }
      const tampered = { ...stored, ...rest, quote: { ...stored.quote, ...quote } }
      fc.pre(
        JSON.stringify(tampered, (_, v) => (typeof v === 'bigint' ? `${v}n` : v)) !==
          JSON.stringify(stored, (_, v) => (typeof v === 'bigint' ? `${v}n` : v)),
      )
      f.store.intents.set(action.id, tampered)
      await refused(f, () => f.prepare(owner, action.id), /./, `prepare after ${name}`)
      await refused(
        f,
        () => f.signature(owner, action.id, handoff(unsigned(r))),
        /./,
        `sign after ${name}`,
      )
      assert.equal(f.store.builds, 0)
    }),
    { seed: 0x7e1a09, numRuns: runs(8, 300) },
  )
})

test('an unsupported stored preparation format is never served, co-signed or swept', async () => {
  await fc.assert(
    fc.asyncProperty(
      actionArb,
      fc.oneof(
        fc.constant(undefined),
        fc.anything().filter((v) => v !== intentFormatVersion),
      ),
      async (action, version) => {
        const f = relayFor(action)
        const reviewed = await f.prepare(owner, action.id)
        const stored = f.store.intents.get(action.id)!

        if (version === undefined) Reflect.deleteProperty(stored, 'formatVersion')
        else Reflect.set(stored, 'formatVersion', version)

        const before = structuredClone(stored)
        await refused(
          f,
          () => f.prepare(owner, action.id),
          /Unsupported preparation format/,
          'prepare',
        )
        await refused(
          f,
          () => f.signature(owner, action.id, handoff(unsigned(reviewed))),
          /Unsupported preparation format/,
          'sign',
        )
        f.clock.time = stored.validBefore
        assert.equal(await f.store.expireUnsigned(20), 0)
        assert.deepEqual(f.store.intents.get(action.id), before)
        assert.equal(f.store.builds, 0)
      },
    ),
    { seed: 0x7e1a0a, numRuns: runs(6, 200) },
  )
})

// --------------------------------------------------------------------------- generations

test('the unsigned sweep releases only expired, unbound generations', async () => {
  await fc.assert(
    fc.asyncProperty(
      actionArb,
      // Per generation: seconds waited before the sweep, and whether it is signed first.
      fc.array(fc.record({ wait: fc.integer({ min: 0, max: 120 }), sign: fc.boolean() }), {
        minLength: 1,
        maxLength: 4,
      }),
      async (action, script) => {
        const f = relayFor(action)
        let generation = 1
        const stale: Hex[] = []

        for (const { wait, sign } of script) {
          f.q.observedAt = f.clock.time
          f.capacity.observedAt = f.clock.time
          const r = await f.prepare(owner, action.id, generation)
          const raw = handoff(unsigned(r))

          if (generation > 1) {
            await refused(f, () => f.prepare(owner, action.id, generation - 1), /generation/, 'old')
            await refused(
              f,
              () => f.signature(owner, action.id, stale.at(-1)!, generation - 1),
              /generation/,
              'old generation',
            )

            for (const old of stale)
              await refused(
                f,
                () => f.signature(owner, action.id, old, generation),
                /Rejected signed action/,
                'old handoff',
              )
          }

          if (sign) {
            await f.signature(owner, action.id, raw, generation)
            f.clock.time += wait
            assert.equal(await f.store.expireUnsigned(20), 0, 'a bound generation is kept')
            return
          }

          f.clock.time += wait
          const expired = f.clock.time >= r.transaction.validBefore
          assert.equal(await f.store.expireUnsigned(20), expired ? 1 : 0, `wait ${wait}`)

          if (!expired) return

          stale.push(raw)
          generation++
        }
      },
    ),
    { seed: 0x7e1a0b, numRuns: runs(6, 200) },
  )
})

test('two lanes racing for one wallet-day budget bind within it', async () => {
  await fc.assert(
    fc.asyncProperty(
      actionArb,
      fc.uuid({ version: 4 }),
      fc.bigInt({ min: 3n, max: 9n }),
      fc.boolean(),
      async (first, secondId, daily, ordered) => {
        fc.pre(secondId !== first.id)
        // A second lane on the same store, for a redemption of the same owner.
        const second: Action = { ...first, kind: 'redemption', id: secondId, units: 1_000_000n }
        const day = feeUnits(daily)
        const a = relayFor([first, second], { ...policy, perWalletDay: day })
        const b = fixture({ ...policy, nonceKey: 2n, perWalletDay: day }, a.store)
        const [one, two] = [await a.prepare(owner, first.id), await b.prepare(owner, secondId)]
        const sign = [
          () => a.signature(owner, first.id, handoff(unsigned(one))),
          () => b.signature(owner, secondId, handoff(unsigned(two))),
        ]
        const results = ordered
          ? [await sign[0]!().then(ok, bad), await sign[1]!().then(ok, bad)]
          : await Promise.all(sign.map((s) => s().then(ok, bad)))
        const bound = results.filter((r) => r === 'bound').length
        const fits = daily / 3n >= 2n ? 2 : 1
        assert.equal(bound, fits, `daily ${daily}`)
        assert.ok(a.store.walletUsed <= daily)
        assert.equal(a.store.walletUsed, BigInt(bound) * 3n)
        assert.equal(a.store.attempts.size, bound)

        for (const r of results)
          if (r !== 'bound') assert.match(r, /Daily budget exceeded/, `daily ${daily}`)
      },
    ),
    { seed: 0x7e1a0c, numRuns: runs(6, 200) },
  )
})

const ok = () => 'bound'
const bad = (error: unknown) => String(error)
