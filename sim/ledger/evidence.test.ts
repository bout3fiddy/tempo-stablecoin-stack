// Finality evidence and the reference gate as properties (S8a-1: the pure checks of
// integration/finality.database.test.ts). Three production functions, each pure over its ports:
//   - referenceGate (server/main/config.ts): every canonical (lower-case) deposit id is admitted on
//     Moderato, as a personal and as a corporate deposit; any other id, and any other chain, is
//     refused;
//   - canonical (server/chain/finality.ts) over a ReceiptSource that answers from generated state:
//     an RPC on another chain is refused before any other read; a missing, pending or unfinalized
//     receipt is null; a receipt whose block is not the canonical one is refused; a receipt with an
//     inconsistent log set is refused; anything else is the receipt itself;
//   - mintEvidence (the same module) over generated issuer receipts: the true receipt (its logs in
//     any order, at any indices, with or without the token's zero-address Transfer and the fee
//     fields) is evidence of a success naming each matched log and the fee debit; a reverted one
//     is evidence of a revert with no mint; every corruption of the true receipt is refused: a
//     missing, moved or duplicated log, another reference, amount or recipient in any one log, a
//     memo not from the zero address, another fee payer, fee token, fee sender or fee recipient, a
//     fee above the attempt's ceiling, another sender or hash, a block before the deployment, a
//     pending status.
// The outbox (server/storage/outbox.ts `finalized`) composes the last two with the attempt's
// stored terms; sim/scanner/settle.ts runs that composition on real PostgreSQL.
//
// Mutations (documented one-off patches, each reverted; every one fails within the push budget):
//   - matchedMint (server/chain/finality.ts) without `ctl[0]!.args.ref === terms.ref`: "refuses
//     every corruption" fails at run 18 of seed 0x1ed2 ("minted-ref was accepted");
//   - mintEvidence without the fee payer check (`r.feePayer && ...`): the same property fails at
//     run 5 ("fee-payer was accepted");
//   - canonicalHeader without `|| r.blockNumber > (await source.head())`: "canonical" fails at run
//     10 of seed 0x1ed1 (an unfinalized receipt is answered);
//   - canonicalHeader without its chain check: "canonical" fails at run 1;
//   - matchedMint naming the Mint log as the controller's: "the true issuer receipt" fails at run 1
//     of seed 0x1ed3;
//   - mintEvidence matching a mint on a revert too: "a reverted issuer receipt" fails at run 1 of
//     seed 0x1ed4 (a revert without token logs is refused);
//   - referenceGate (server/main/config.ts) comparing with the redemption reference: "admits"
//     fails at run 1 of seed 0x1ed0 ("Issuance paused: immutable reference formats disagree").
import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import {
  encodeAbiParameters,
  encodeEventTopics,
  zeroAddress,
  type Address,
  type Hex,
  type Log,
} from 'viem'
import { Abis, Addresses } from 'viem/tempo'
import { controllerAbi } from '../../chain/protocol.ts'
import { canonical, mintEvidence } from '../../server/chain/finality.ts'
import { referenceGate } from '../../server/main/config.ts'
import type { Deployment, Receipt, ReceiptSource } from '../../server/main/ports.ts'
import type { Attempt } from '../../server/submission/outbox.ts'
import { runs } from '../budget.ts'
import { feeUnits, tokenUnits } from '../../shared/units.ts'

const hex = (bytes: Uint8Array) => `0x${Buffer.from(bytes).toString('hex')}` as Hex
const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address
const p: Deployment = {
  chainId: 42431,
  token: addr(0x11),
  controller: addr(0x22),
  issuer: addr(0x33),
  sponsor: addr(0x44),
  feeToken: addr(0x55),
  feeSymbol: 'test',
  maxFeeUnits: feeUnits(100_000n),
  nonceKey: 2n,
  startBlock: 7n,
}
const reserved = new Set([p.token, p.controller, p.issuer, p.sponsor, p.feeToken, zeroAddress])
const addressArb = fc
  .uint8Array({ minLength: 20, maxLength: 20 })
  .map((b) => hex(b) as Address)
  .filter((a) => !reserved.has(a) && a !== Addresses.feeManager.toLowerCase())
const wordArb = fc.uint8Array({ minLength: 32, maxLength: 32 }).map(hex)
const uuidArb = fc.uint8Array({ minLength: 16, maxLength: 16 }).map((b) => {
  const h = Buffer.from(b).toString('hex')
  return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join('-')
})
const options = (seed: number) => ({ seed, numRuns: runs(200, 5000) })

// ------------------------------------------------------------------ reference gate

test('the reference gate admits every canonical deposit id on Moderato, and nothing else', () => {
  const others = fc.oneof(
    fc.string({ maxLength: 40 }),
    uuidArb.map((u) => u.replaceAll('-', '')),
    uuidArb.map((u) => `${u}0`),
    uuidArb.map((u) => ` ${u}`),
  )
  fc.assert(
    fc.property(
      addressArb,
      uuidArb,
      others,
      fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }),
      (controller, id, other, chainId) => {
        const at = { ...p, controller }

        for (const kind of ['deposit', 'corporate_deposit'] as const) {
          assert.doesNotThrow(() => referenceGate(at, kind, id), `admits ${kind} ${id}`)
          assert.throws(() => referenceGate(at, kind, other), `refuses ${kind} ${other}`)

          if (chainId !== p.chainId)
            assert.throws(() => referenceGate({ ...at, chainId }, kind, id), `chain ${chainId}`)
        }
      },
    ),
    options(0x1ed0),
  )
})

// ------------------------------------------------------------------ issuer receipts

interface Entry {
  name: string
  address: Address
  topics: Log['topics']
  data: Hex
}

const amount = (units: bigint) => encodeAbiParameters([{ type: 'uint256' }], [units])
const topics = (t: unknown) => t as Log['topics']
const tip20 = (name: string, eventName: string, args: object, data: bigint, at = p.token) => ({
  name,
  address: at,
  topics: topics(encodeEventTopics({ abi: Abis.tip20, eventName, args } as never)),
  data: amount(data),
})

interface Case {
  recipient: Address
  other: Address
  ref: Hex
  otherRef: Hex
  units: bigint
  delta: bigint
  fee: bigint
  slack: bigint
  hash: Hex
  otherHash: Hex
  block: bigint
  blockHash: Hex
  base: number
  /** Sort keys of the logs: any order a provider may answer in. */
  order: number[]
  /** The token's zero-address Transfer the chain emits beside the memo and the Mint. */
  transfer: boolean
  feeFields: boolean
}

// Biased draws repeat edge values: the "other" values must really differ.
const caseArb: fc.Arbitrary<Case> = fc
  .record({
    recipient: addressArb,
    other: addressArb,
    ref: wordArb,
    otherRef: wordArb,
    units: fc.bigInt({ min: 1n, max: 10n ** 15n }),
    delta: fc.bigInt({ min: 1n, max: 10n ** 6n }),
    fee: fc.bigInt({ min: 1n, max: 50_000n }),
    slack: fc.bigInt({ min: 0n, max: 50_000n }),
    hash: wordArb,
    otherHash: wordArb,
    block: fc.bigInt({ min: p.startBlock, max: 10n ** 12n }),
    blockHash: wordArb,
    base: fc.nat({ max: 1000 }),
    order: fc.array(fc.nat(), { minLength: 5, maxLength: 5 }),
    transfer: fc.boolean(),
    feeFields: fc.boolean(),
  })
  .filter((c) => c.other !== c.recipient && c.otherRef !== c.ref && c.otherHash !== c.hash)

function entries(c: Case, ref = c.ref): Entry[] {
  const logs = [
    tip20('mint', 'Mint', { to: c.recipient }, c.units),
    tip20('memo', 'TransferWithMemo', { from: zeroAddress, to: c.recipient, memo: ref }, c.units),
    {
      name: 'minted',
      address: p.controller,
      topics: topics(
        encodeEventTopics({
          abi: controllerAbi,
          eventName: 'Minted',
          args: { ref, account: c.recipient },
        }),
      ),
      data: amount(c.units),
    },
    tip20('fee', 'Transfer', { from: p.issuer, to: Addresses.feeManager }, c.fee, p.feeToken),
  ]

  if (c.transfer)
    logs.push(tip20('transfer', 'Transfer', { from: zeroAddress, to: c.recipient }, c.units))

  return logs
    .map((l, i) => ({ l, k: c.order[i]! }))
    .sort((a, b) => a.k - b.k)
    .map(({ l }) => l)
}

function receipt(c: Case, logs: Entry[], fields: Record<string, unknown> = {}): Receipt {
  const at = {
    blockNumber: c.block,
    blockHash: c.blockHash,
    transactionHash: c.hash,
    transactionIndex: 0,
  }
  const fee = c.feeFields ? { feePayer: p.issuer, feeToken: p.feeToken } : {}
  return {
    ...at,
    status: 'success',
    from: p.issuer,
    ...fee,
    logs: logs.map((l, i) => ({
      ...at,
      address: l.address,
      topics: l.topics,
      data: l.data,
      logIndex: c.base + i,
      removed: false,
    })),
    ...fields,
  } as unknown as Receipt
}

const attempt = (c: Case): Attempt => ({
  generation: 1,
  kind: 'mint',
  operationId: '00000000-0000-4000-8000-000000000001',
  chainId: p.chainId,
  sender: p.issuer,
  nonceKey: p.nonceKey,
  nonce: 0,
  validBefore: 0,
  payer: p.issuer,
  feeToken: p.feeToken,
  ceiling: feeUnits(c.fee + c.slack),
  bytes: '0x76',
  hash: c.hash,
})
const terms = (c: Case) => ({ ref: c.ref, recipient: c.recipient, units: tokenUnits(c.units) })

const fee = (c: Case, from: Address, to: Address, units: bigint) =>
  tip20('fee', 'Transfer', { from, to }, units, p.feeToken)
/** Replaces the log named `name` by `change` of it. */
const edit = (logs: Entry[], name: string, change: (l: Entry) => Entry | Entry[]) =>
  logs.flatMap((l) => (l.name === name ? change(l) : [l]))
const rebuilt = (c: Case, name: string, patch: Partial<Case>) =>
  entries({ ...c, ...patch }).find((l) => l.name === name)!
/** The true receipt with the log named `name` changed. */
const changed = (c: Case, name: string, change: (l: Entry) => Entry | Entry[]) =>
  receipt(c, edit(entries(c), name, change))
/** The true receipt with the log named `name` as it would be for `patch` of the case. */
const swapped = (c: Case, name: string, patch: Partial<Case>) =>
  changed(c, name, () => rebuilt(c, name, patch))

/** Every corruption of the true receipt; each must be refused. */
const corruptions: Record<string, (c: Case) => Receipt> = {
  'drop-mint': (c) => changed(c, 'mint', () => []),
  'drop-memo': (c) => changed(c, 'memo', () => []),
  'drop-minted': (c) => changed(c, 'minted', () => []),
  'drop-fee': (c) => changed(c, 'fee', () => []),
  'move-minted': (c) => changed(c, 'minted', (l) => ({ ...l, address: p.token })),
  'move-mint': (c) => changed(c, 'mint', (l) => ({ ...l, address: p.controller })),
  'move-memo': (c) => changed(c, 'memo', (l) => ({ ...l, address: p.feeToken })),
  'move-fee': (c) => changed(c, 'fee', (l) => ({ ...l, address: p.token })),
  'minted-ref': (c) => swapped(c, 'minted', { ref: c.otherRef }),
  'memo-ref': (c) => swapped(c, 'memo', { ref: c.otherRef }),
  'every-ref': (c) => receipt(c, entries(c, c.otherRef)),
  ...Object.fromEntries(
    ['mint', 'memo', 'minted'].flatMap((name) => [
      [`${name}-units`, (c: Case) => swapped(c, name, { units: c.units + c.delta })],
      [`${name}-recipient`, (c: Case) => swapped(c, name, { recipient: c.other })],
      [`${name}-twice`, (c: Case) => changed(c, name, (l) => [l, l])],
    ]),
  ),
  'memo-from': (c) =>
    changed(c, 'memo', () =>
      tip20('memo', 'TransferWithMemo', { from: c.other, to: c.recipient, memo: c.ref }, c.units),
    ),
  'fee-twice': (c) => changed(c, 'fee', (l) => [l, l]),
  'fee-sender': (c) => changed(c, 'fee', () => fee(c, c.other, Addresses.feeManager, c.fee)),
  'fee-recipient': (c) => changed(c, 'fee', () => fee(c, p.issuer, c.other, c.fee)),
  'fee-over-ceiling': (c) =>
    changed(c, 'fee', () => fee(c, p.issuer, Addresses.feeManager, c.fee + c.slack + c.delta)),
  'fee-payer': (c) => receipt(c, entries(c), { feePayer: c.other }),
  'fee-token': (c) => receipt(c, entries(c), { feeToken: p.token }),
  sender: (c) => receipt(c, entries(c), { from: c.other }),
  hash: (c) => receipt(c, entries(c), { transactionHash: c.otherHash }),
  early: (c) => receipt(c, entries(c), { blockNumber: p.startBlock - 1n - (c.block % 7n) }),
  pending: (c) => receipt(c, entries(c), { status: 'pending' }),
}

test('the true issuer receipt, in any log order, is evidence of its mint and fee', () => {
  fc.assert(
    fc.property(caseArb, (c) => {
      const r = receipt(c, entries(c))
      const e = mintEvidence(p, attempt(c), terms(c), r)
      const index = (name: string) =>
        r.logs[entries(c).findIndex((l) => l.name === name)]!.logIndex
      assert.equal(e.result, 'success')
      assert.deepEqual(e.mint, {
        controllerIndex: index('minted'),
        mintIndex: index('mint'),
        memoIndex: index('memo'),
      })
      assert.equal(e.debit.units, c.fee)
      assert.equal(e.debit.logIndex, index('fee'))
      assert.equal(e.hash, c.hash)
      assert.equal(e.blockNumber, c.block)
    }),
    options(0x1ed3),
  )
})

test('a reverted issuer receipt is evidence of a revert and its fee, never of a mint', () => {
  fc.assert(
    fc.property(caseArb, fc.boolean(), (c, effects) => {
      // A revert's receipt keeps the fee debit; the provider may or may not echo the logs.
      const logs = effects ? entries(c) : entries(c).filter((l) => l.name === 'fee')
      const e = mintEvidence(p, attempt(c), terms(c), receipt(c, logs, { status: 'reverted' }))
      assert.equal(e.result, 'reverted')
      assert.equal(e.mint, null)
      assert.equal(e.debit.units, c.fee)
      const unpaid = receipt(c, edit(logs, 'fee', () => []), { status: 'reverted' })
      assert.throws(() => mintEvidence(p, attempt(c), terms(c), unpaid))
    }),
    options(0x1ed4),
  )
})

test('mintEvidence refuses every corruption of the true receipt', () => {
  fc.assert(
    fc.property(caseArb, fc.constantFrom(...Object.keys(corruptions)), (c, name) => {
      const r = corruptions[name]!(c)
      assert.throws(() => mintEvidence(p, attempt(c), terms(c), r), `${name} was accepted`)
    }),
    options(0x1ed2),
  )
})

// ------------------------------------------------------------------ canonical receipts

const logFaults = ['none', 'removed', 'other-block', 'same-index'] as const

test('canonical: the expected chain, a finalized, canonical block, or nothing', async () => {
  await fc.assert(
    fc.asyncProperty(
      caseArb,
      fc.record({
        chain: fc.oneof(fc.constant(p.chainId), fc.integer({ min: 1, max: 2 ** 40 })),
        present: fc.constantFrom('receipt', 'pending', 'missing'),
        headDelta: fc.bigInt({ min: -3n, max: 3n }),
        forked: fc.boolean(),
        fork: wordArb,
        logs: fc.constantFrom(...logFaults),
      }),
      async (c, s) => {
        const reads: string[] = []
        const head = c.block + s.headDelta
        let r: Receipt | null = receipt(c, entries(c))

        if (s.present === 'missing') r = null
        else if (s.present === 'pending') r = { ...r, status: 'pending' } as unknown as Receipt
        else if (s.logs === 'removed')
          r = { ...r, logs: r.logs.map((l) => ({ ...l, removed: true })) }
        else if (s.logs === 'other-block')
          r = { ...r, logs: r.logs.map((l, i) => (i ? l : { ...l, blockHash: s.fork })) }
        else if (s.logs === 'same-index')
          r = { ...r, logs: r.logs.map((l) => ({ ...l, logIndex: c.base })) }

        const answer = r
        const forked = s.forked && s.fork !== c.blockHash
        const source: ReceiptSource = {
          chainId: async () => (reads.push('chainId'), s.chain),
          head: async () => (reads.push('head'), head),
          blockHash: async () => (reads.push('blockHash'), forked ? s.fork : c.blockHash),
          receipt: async () => (reads.push('receipt'), answer),
        }
        const result = canonical(source, p.chainId, c.hash)
        const final = answer && s.present === 'receipt' && c.block <= head

        if (s.chain !== p.chainId) {
          await assert.rejects(result, /Unexpected RPC chain/)
          assert.deepEqual(reads, ['chainId'], 'a receipt from another chain is never inspected')
        } else if (!final) assert.equal(await result, null)
        else if (forked) await assert.rejects(result, /not canonical/)
        else if (s.logs !== 'none') await assert.rejects(result, /Invalid receipt log set/)
        else assert.equal(await result, answer)
      },
    ),
    options(0x1ed1),
  )
})
