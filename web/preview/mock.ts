// Design preview and UI test double: in-memory wallets behind the browser's own DTO validators.
// Product code never imports this directory and `vite build web` never sees it. No chain, bank
// or database. Each "world" (selected by cookie) is an isolated wallet with its own clock, so
// parallel browser tests never share state, and ids/hashes are deterministic per world.
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Plugin } from 'vite'
import {
  encodeFunctionData,
  formatUnits,
  getAddress,
  keccak256,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem'
import { Account, Addresses } from 'viem/tempo'
import type { HolderEvent, HolderHistory } from '../../server/admin/ledger'
import type { HolderDirectory, Report } from '../../server/admin/report'
import type { Observation, Source } from '../../server/admin/snapshot'
import { intentFormatVersion } from '../../shared/protocol/intent'
import {
  TOKEN_UNITS_PER_CENT,
  cents,
  centsToUnits,
  feeUnits,
  tokenUnits,
  unitsToCents,
  type FeeUnits,
  type TokenUnits,
} from '../../shared/units'
import { Backing, HolderDirectoryPage, railStatus, roleName, type Live } from '../admin/Backing'
import { fingerprint } from '../admin/format'
import { HolderDetail } from '../admin/HolderDetail'
import { adminDocument, csp, css, liveScript, signIn, tabsScript } from '../admin/page'
import type { ServiceBalance } from '../admin/services'
import { deployment } from '../deployment'
import { terminal, type State } from '../payments/api'
import { paymentAbi, reference } from '../payments/review'
import { parseTerms, sameTerms, units, type Kind, type Terms } from '../payments/terms'

// Same public pin as web/tests/samples.ts; the preview config compiles it into the bundle too.
export const pin = {
  chainId: 42431,
  decimals: 6,
  token: '0x2000000000000000000000000000000000000001',
  controller: '0x2000000000000000000000000000000000000002',
  sponsor: '0x2000000000000000000000000000000000000003',
  explorer: 'https://explore.testnet.tempo.xyz',
  maxFeeUnits: '100000',
}
const m = deployment(pin)

// The P-256 generator point: private key 1, so a WebAuthn virtual authenticator can hold it.
export const fixedPasskey = {
  credentialId: 'AA',
  privateKey: 1n,
  publicKey: ('0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296' +
    '4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5') as Hex,
}
const walletOf = (credentialId: string, publicKey: Hex) =>
  getAddress(
    Account.fromWebAuthnP256({ id: credentialId, publicKey }, { rpId: 'localhost' }).address,
  )
export const fixedWallet = walletOf(fixedPasskey.credentialId, fixedPasskey.publicKey)
export const journalKeyFor = (wallet: Address) =>
  `demousd:operation:v1:${m.chainId}:${m.token}:${wallet}`
const guard = getAddress(Addresses.receivePolicyGuard)
export const peers = {
  ada: getAddress('0x8a3f5b1c2d4e6f708192a3b4c5d6e7f8091a2b3c'),
  ben: getAddress('0x5e0c1d2b3a4f5e6d7c8b9a0f1e2d3c4b5a697887'),
  shop: getAddress('0x4b7d9e2c1a3f5b6d8e0f1a2b3c4d5e6f7a8b9c0d'),
}
const issuer = getAddress('0x9c4e7a1b3d5f2e6a8c0b4d6f1e3a5c7b9d2f4e60')
const pathUsd = getAddress('0x20c0000000000000000000000000000000000000')
const fees: Record<Kind, FeeUnits> = {
  deposit: feeUnits(3_184n),
  transfer: feeUnits(1_873n),
  redemption: feeUnits(2_316n),
}
const startBlock = 4_812_300n

type Tx = { block: bigint; hash: Hex; blockHash: Hex; logIndex: number }
type Step = [State, number]
type Op = {
  id: string
  key: string
  seq: number
  terms: Terms
  units: TokenUnits
  state: State
  created: number
  steps: Step[]
  hold?: boolean
  quote?: { id: string; after: number; before: number; ceiling: FeeUnits } | undefined
  nonce: number
  tx?: Tx
  bank?: string | undefined
}
type Move = Tx & {
  id: string | null
  direction: 'incoming' | 'outgoing'
  units: TokenUnits
  counterparty: Address
}
type Identity = { credentialId: string; publicKey: Hex; wallet: Address }

// A payment link in the preview: terms stored before sharing, like server/links/store.ts.
type MockLink = {
  id: string
  key: string
  recipient: Address
  units: TokenUnits
  memo: Hex
  created: number
  expires: number
}
export type ClockMode = 'real' | 'manual'

function blank(id: string, signedIn: boolean, clock: ClockMode, base: number) {
  return {
    id,
    seed: keccak256(toHex(id)).slice(2, 10),
    signedIn,
    failReads: false,
    operator: false,

    // Service float, base units: the sponsor's demoUSD, the issuer's and treasury's fee token.
    sponsorUnits: feeUnits(250_000_000n),
    issuerUnits: feeUnits(100_000_000n),
    treasuryUnits: feeUnits(60_000_000n),
    reportState: null as 'chain unavailable' | null,
    unmatched: [] as { block: bigint; hash: Hex }[],
    scenario: '',
    identity: {
      credentialId: fixedPasskey.credentialId,
      publicKey: fixedPasskey.publicKey,
      wallet: fixedWallet,
    } as Identity,
    ops: new Map<string, Op>(),
    moves: [] as Move[],
    links: new Map<string, MockLink>(),
    nonce: 0,
    counter: 0,
    feeBump: 0n,
    clock: { mode: clock, base, offset: 0 },
  }
}

type World = ReturnType<typeof blank>
const worlds = new Map<string, World>()
const cookieName = 'demousd-preview-world'
let world = blank('default', true, 'real', Date.now())
worlds.set(world.id, world)

const now = () => (world.clock.mode === 'real' ? Date.now() : world.clock.base) + world.clock.offset
const head = () => startBlock + BigInt(Math.floor((now() - world.clock.base) / 1000)) // 1 block/s
const uid = () => `${world.seed}-0000-4000-8000-${(++world.counter).toString(16).padStart(12, '0')}`
const fresh = () => keccak256(toHex(`${world.id}:${++world.counter}`))

function add(input: Terms, state: State, ago = 0) {
  const terms = parseTerms(input)
  const op: Op = {
    id: uid(),
    key: uid(),
    seq: world.counter,
    terms,
    units: units(terms.amount, terms.kind),
    state,
    created: now() - ago * 1000,
    steps: [],
    nonce: world.nonce++,
    bank: terms.kind === 'deposit' ? uid() : undefined, // fake bank credit receipt
  }
  world.ops.set(op.id, op)
  return op
}

// Token effects land when the movement finalizes; a redemption's burn precedes its bank payout.
function enter(op: Op, state: State, blocksAgo = 0) {
  op.state = state
  const t = op.terms

  if (t.kind === 'redemption' ? state === 'burned' : state === 'finalized') {
    op.tx = {
      block: head() - BigInt(blocksAgo),
      hash: fresh(),
      blockHash: fresh(),
      logIndex: t.kind === 'deposit' ? 1 : 0,
    }
    world.moves.push({
      ...op.tx,
      id: op.id,
      units: op.units,
      direction: t.kind === 'deposit' ? 'incoming' : 'outgoing',
      counterparty:
        t.kind === 'deposit' ? zeroAddress : t.kind === 'transfer' ? t.recipient : m.controller,
    })
  }

  if (t.kind === 'redemption' && state === 'finalized') op.bank ??= uid()
}

function later(op: Op, ...steps: Step[]) {
  op.steps = steps.map(([state, ms]) => [state, now() + ms])
  return op
}

function advance() {
  const at = now()

  for (const op of world.ops.values()) {
    for (let next = op.steps[0]; next && next[1] <= at; next = op.steps[0]) {
      op.steps.shift()
      enter(op, next[0])
    }
  }
}

function settled(terms: Terms, blocksAgo: number) {
  const op = add(terms, 'submitted', blocksAgo + 20)

  if (terms.kind === 'redemption') enter(op, 'burned', blocksAgo)

  enter(op, 'finalized', blocksAgo)
  return op
}

function accept(op: Op) {
  op.quote = undefined
  enter(op, 'queued')
  later(
    op,
    ['submitted', 2_000],
    ...(op.terms.kind === 'transfer'
      ? ([['finalized', 7_000]] as Step[])
      : ([
          ['burned', 6_000],
          ['finalized', 12_000],
        ] as Step[])),
  )
}

const balance = () =>
  world.moves.reduce((sum, a) => (a.direction === 'incoming' ? sum + a.units : sum - a.units), 0n)
const send = (amount = '5', recipient = peers.ada): Terms => ({
  kind: 'transfer',
  amount,
  recipient,
})
const bank = (kind: 'deposit' | 'redemption', amount: string, savings = false): Terms => ({
  kind,
  amount,
  alias: savings ? 'fake:savings' : 'fake:checking',
})

// 50 in, 7.5 and 2 sent, 12 received from outside, 10 redeemed: 42.5 demousd.
function history() {
  settled(bank('deposit', '50.00'), 9_120)
  settled(send('7.5'), 7_340)
  world.moves.push({
    id: null,
    direction: 'incoming',
    units: tokenUnits(12_000_000n),
    counterparty: peers.shop,
    block: head() - 5_210n,
    hash: fresh(),
    blockHash: fresh(),
    logIndex: 0,
  })
  add(send('1'), 'failed', 4_000)
  settled(bank('redemption', '10.00', true), 3_020)
  add(bank('redemption', '5.00'), 'expired', 2_200)
  settled(send('2', peers.ben), 1_480)
}

// Fills the 50-row windows so long lists and their layout can be exercised.
function busyHistory() {
  history()

  // Enough backing for the extra sends below (each at most 6.25), so the balance stays positive.
  for (let i = 0; i < 3; i++) settled(bank('deposit', '100.00'), 9_500 + i)

  for (let i = 0; i < 46; i++) {
    const op = settled(send(String((i % 7) + 0.25), i % 2 ? peers.ada : peers.ben), 900 - i * 10)
    op.created -= 1
  }

  for (let i = 0; i < 46; i++) add(bank('deposit', '1.00'), 'failed', 800 - i)
}

type Scenario = {
  label: string
  run: () => Op | null
  handedOff?: boolean
  signedIn?: boolean
  empty?: boolean
  busy?: boolean
}
const scenarios: Record<string, Scenario> = {
  'signed-out': { label: 'Signed out · landing', signedIn: false, run: () => null },
  'new-wallet': { label: 'New wallet · zero balance', empty: true, run: () => null },
  funded: { label: 'Funded wallet with history', run: () => null },
  'long-history': { label: 'Full 50-row history windows', busy: true, run: () => null },
  'deposit-pending': {
    label: 'Deposit in progress (auto-advances)',
    run: () =>
      later(add(bank('deposit', '25.00'), 'funded'), ['submitted', 5_000], ['finalized', 12_000]),
  },
  'deposit-receipt': {
    label: 'Deposit finalized · receipt',
    run: () => settled(bank('deposit', '25.00'), 0),
  },
  'send-review': { label: 'Send · awaiting review', run: () => add(send(), 'prepared') },
  'send-hold': {
    label: 'Send · predicted hold (signing blocked)',
    run: () => Object.assign(add(send('5', peers.ben), 'prepared'), { hold: true }),
  },
  'send-handed-off': {
    label: 'Send · signature delivery uncertain',
    handedOff: true,
    run: () => add(send(), 'prepared'),
  },
  'send-submitted': {
    label: 'Send · submitted, awaiting finality',
    handedOff: true,
    run: () => add(send(), 'submitted'),
  },
  'send-receipt': {
    label: 'Send finalized · receipt',
    handedOff: true,
    run: () => settled(send(), 0),
  },
  'send-failed': {
    label: 'Send · failed, not settled',
    handedOff: true,
    run: () => add(send(), 'failed'),
  },
  uncertain: {
    label: 'Send · outcome uncertain',
    handedOff: true,
    run: () => add(send(), 'unknown'),
  },
  'redeem-review': {
    label: 'Redeem · awaiting review',
    run: () => add(bank('redemption', '20.00'), 'prepared'),
  },
  'redeem-payout-pending': {
    label: 'Redeem burned · payout pending',
    handedOff: true,
    run: () => {
      const op = add(bank('redemption', '20.00'), 'submitted')
      enter(op, 'burned')
      return op
    },
  },
  'redeem-paid': {
    label: 'Redeem paid · receipt',
    handedOff: true,
    run: () => settled(bank('redemption', '20.00'), 0),
  },
  'redeem-expired': {
    label: 'Redeem · expired unsigned',
    run: () => add(bank('redemption', '20.00'), 'expired'),
  },
  shortfall: { label: 'Operator: shortfall (unbacked mint)', run: () => unbackedMint() },
  'service-low': {
    label: 'Operator: sponsor balance low',
    run: () => {
      world.sponsorUnits = feeUnits(15_000_000n) // 150 sponsored transactions at the fee cap
      return null
    },
  },
  'report-unavailable': {
    label: 'Operator: report unavailable',
    run: () => {
      world.reportState = 'chain unavailable'
      return null
    },
  },
}

// A $25 mint with no bank credit behind it, and the chain event nobody matched to it.
function unbackedMint() {
  const op = settled(bank('deposit', '25.00'), 600)
  op.bank = undefined
  world.unmatched.push({ block: head() - 590n, hash: fresh() })
  return null
}

export const scenarioNames = Object.keys(scenarios)

export type LoadOptions = {
  world?: string | undefined
  clock?: ClockMode | undefined
  epoch?: number | undefined
}

/** Resets one world; returns the browser journal record for the scenario's saved instruction. */
export function load(name: string, options: LoadOptions = {}) {
  const s = Object.hasOwn(scenarios, name) ? scenarios[name] : undefined

  if (!s) return null

  const id = options.world ?? 'default'
  world = blank(id, s.signedIn ?? true, options.clock ?? 'real', options.epoch ?? Date.now())
  worlds.set(id, world)
  world.scenario = name

  if (s.busy) busyHistory()
  else if (!s.empty) history()

  const op = s.run()
  const entry = op && { key: op.key, terms: op.terms, id: op.id, handedOff: !!s.handedOff }
  return { key: journalKeyFor(world.identity.wallet), entry: entry && JSON.stringify(entry) }
}

function quote(op: Op) {
  const at = Math.floor(now() / 1000)
  const ceiling = feeUnits(2400n + world.feeBump * 100n)

  // Immutable per quoteId; reissue (new quoteId) as the 300-second window runs down or when
  // a test forces a revision.
  if (!op.quote || at >= op.quote.before - 120 || op.quote.ceiling !== ceiling)
    op.quote = { id: uid(), after: at - 1, before: at + 299, ceiling }

  const t = op.terms
  const call = (to: Address, data: Hex) => ({ to, data, value: '0' })
  const calls =
    t.kind === 'transfer' && t.link !== undefined
      ? [
          call(
            m.token,
            encodeFunctionData({
              abi: paymentAbi,
              functionName: 'transferWithMemo',
              args: [t.recipient, op.units, t.memo],
            }),
          ),
        ]
      : t.kind === 'transfer'
        ? [
            call(
              m.token,
              encodeFunctionData({
                abi: paymentAbi,
                functionName: 'transfer',
                args: [t.recipient, op.units],
              }),
            ),
          ]
        : [
            call(
              m.token,
              encodeFunctionData({
                abi: paymentAbi,
                functionName: 'approve',
                args: [m.controller, op.units],
              }),
            ),
            call(
              m.controller,
              encodeFunctionData({
                abi: paymentAbi,
                functionName: 'redeem',
                args: [reference(m, op.id, 'redemption'), op.units],
              }),
            ),
          ]
  const wallet = world.identity.wallet
  return {
    formatVersion: intentFormatVersion,
    operationId: op.id,
    quoteId: op.quote.id,
    from: wallet,
    chainId: m.chainId,
    calls,
    feeToken: m.token,
    sponsor: m.sponsor,
    gas: '120000',
    maxFeePerGas: '20000000000',
    maxPriorityFeePerGas: '1000000000',
    feeCeilingUnits: String(op.quote.ceiling), // ≥ ceil(120000 * 20 gwei / 10^12) = 2400
    nonce: String(op.nonce),
    nonceKey: '7',
    validAfter: String(op.quote.after),
    validBefore: String(op.quote.before),
    ...(t.kind === 'transfer' && {
      route: {
        outcome: op.hold ? 'hold' : 'credit',
        entered: t.recipient,
        master: t.recipient,
        expectedAddress: op.hold ? guard : t.recipient,
        claimAuthority: op.hold ? wallet : null,
      },
    }),
  }
}

function receipt(op: Op, tx: Tx) {
  const t = op.terms
  const credited = (to: Address) => ({
    outcome: 'credited',
    entered: to,
    master: to,
    actualAddress: to,
    logIndex: String(tx.logIndex),
  })
  return {
    reference: reference(m, op.id, t.kind),
    units: String(op.units),
    block: String(tx.block),
    blockHash: tx.blockHash,
    hash: tx.hash,
    payer: t.kind === 'deposit' ? issuer : m.sponsor,
    feeToken: t.kind === 'deposit' ? pathUsd : m.token,
    feeUnits: String(fees[t.kind]),
    feeSymbol: 'pathUSD', // Issuer gas only; the wallet labels demousd fees itself.
    bankReceipt: op.bank ?? null,
    ...(t.kind === 'transfer' && { delivery: credited(t.recipient) }),
    ...(t.kind === 'deposit' && { delivery: credited(world.identity.wallet) }),
  }
}

function dto(op: Op) {
  const t = op.terms
  const base = {
    id: op.id,
    owner: world.identity.wallet,
    chainId: m.chainId,
    token: m.token,
    terms: {
      kind: t.kind,
      amount: formatUnits(op.units, 6),
      ...(t.kind === 'transfer'
        ? {
            recipient: t.recipient,
            ...(t.link !== undefined && { link: t.link, memo: t.memo }),
          }
        : { alias: t.alias }),
    },
    state: op.state,
  }

  if (op.state === 'prepared') return { ...base, quote: quote(op) }

  return op.state === 'finalized' && op.tx ? { ...base, receipt: receipt(op, op.tx) } : base
}

// The unified feed in the server's order (server/payments/history.ts): open requests, then
// movements by (block, log) with their linked request, each resolved request without a movement
// directly below the next linked request created after it. The mock's link is its ground truth.
type FeedKey = [tier: number, block: bigint, log: number, rank: number, created: number, id: string]
const zeroId = '00000000-0000-0000-0000-000000000000'

function compareFeed(a: FeedKey, b: FeedKey) {
  const order = [a[0] - b[0], Number(b[1] - a[1]), b[2] - a[2], a[3] - b[3], b[4] - a[4]]
  return order.find((n) => n !== 0) ?? (a[5] < b[5] ? -1 : a[5] > b[5] ? 1 : 0)
}

function feed(at = head()) {
  const request = (o: Op) => ({
    id: o.id,
    kind: o.terms.kind,
    units: String(o.units),
    state: o.state,
    createdAt: new Date(o.created).toISOString(),
  })
  const moves = world.moves.filter((a) => a.block <= at)
  const linked = new Map(moves.flatMap((a) => (a.id ? [[a.id, a] as const] : [])))
  const entries: { sort: FeedKey; item: object }[] = moves.map((a) => {
    const op = a.id ? world.ops.get(a.id) : undefined
    const movement = {
      hash: a.hash,
      logIndex: String(a.logIndex),
      block: String(a.block),
      direction: a.direction,
      units: String(a.units),
      counterparty: a.counterparty,
    }
    return {
      sort: [1, a.block, a.logIndex, 0, 0, zeroId],
      item: {
        key: op ? `op:${op.id}` : `log:${a.hash}:${a.logIndex}`,
        request: op ? request(op) : null,
        movement,
      },
    }
  })
  const byTime = [...world.ops.values()].sort((a, b) => a.created - b.created || a.seq - b.seq)

  for (const [n, o] of byTime.entries()) {
    if (linked.has(o.id)) continue

    const next = byTime.slice(n + 1).find((later) => linked.has(later.id))
    const anchor = next && linked.get(next.id)!
    const open = !terminal(o.state)
    entries.push({
      sort: open
        ? [0, 0n, 0, 1, o.created, o.id]
        : [
            1,
            anchor ? anchor.block : 2n ** 63n - 1n,
            anchor ? anchor.logIndex : 2 ** 31 - 1,
            1,
            o.created,
            o.id,
          ],
      item: { key: `op:${o.id}`, request: request(o), movement: null },
    })
  }

  return entries.sort((a, b) => compareFeed(a.sort, b.sort))
}

const pageSize = 25

/** Like the server's order fingerprint: which requests are terminal or linked at `at`. */
function feedOrder(at: bigint) {
  const linked = world.moves.filter((a) => a.id && a.block <= at).map((a) => `${a.id}:${a.hash}`)
  const ended = [...world.ops.values()].filter((o) => terminal(o.state)).map((o) => o.id)
  return keccak256(toHex(`${ended.sort().join()}|${linked.sort().join()}`)).slice(2, 18)
}

/**
 * One page; the cursor is the last entry's position plus the walk's pinned block and order
 * fingerprint, so older pages never shift. A changed fingerprint refuses the cursor (409).
 */
function historyPage(before: string | null) {
  const parts = before?.split('.') ?? []

  if (before !== null && (parts.length !== 8 || !/^[\d.a-fn-]+$/.test(before))) return null

  const at = before ? (parts[6] === 'n' ? -1n : BigInt(parts[6]!)) : head()

  if (at > head()) return null

  const order = feedOrder(at)

  if (before && parts[7] !== order) return 'changed' as const

  const from: FeedKey | null = before
    ? [+parts[0]!, BigInt(parts[1]!), +parts[2]!, +parts[3]!, +parts[4]! / 1000, parts[5]!]
    : null
  const rest = feed(at).filter((e) => !from || compareFeed(e.sort, from) > 0)
  const shown = rest.slice(0, pageSize)
  return {
    block: String(at),
    items: shown.map((e) => e.item),
    next: rest.length > pageSize ? cursorOf(shown.at(-1)!.sort, at, order) : null,
  }
}

const cursorOf = (k: FeedKey, at: bigint, order: string) =>
  [k[0], k[1], k[2], k[3], k[4] * 1000, k[5], at, order].join('.')

function snapshot() {
  const ops = [...world.ops.values()].sort((a, b) => b.created - a.created || b.seq - a.seq)
  const row = (o: Op) => ({ id: o.id, kind: o.terms.kind, units: String(o.units), state: o.state })
  const open = ops.filter((o) => !terminal(o.state))
  return {
    owner: world.identity.wallet,
    chainId: m.chainId,
    token: m.token,
    finalized: { block: String(head()), balanceUnits: String(balance()) },
    pending: open.slice(0, 50).map(row),
    pendingMore: open.length > 50,
    history: historyPage(null) as Exclude<ReturnType<typeof historyPage>, 'changed'>,
  }
}

type Reply = [status: number, body?: unknown]
const refuse = (status: number, error: string): Reply => [status, { error }]
const same = sameTerms

function create(kind: Kind, body: unknown, key: unknown): Reply {
  if (typeof key !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(key))
    return refuse(400, 'Idempotency-Key required')

  let terms: Terms

  try {
    terms = parseTerms({ ...(body as object), kind })
  } catch (error) {
    return refuse(422, error instanceof Error ? error.message : 'Invalid terms')
  }

  const prior = [...world.ops.values()].find((o) => o.key === key)

  if (prior)
    return same(prior.terms, terms)
      ? [200, dto(prior)]
      : refuse(409, 'Idempotency-Key reused with different terms')

  if (kind !== 'deposit' && units(terms.amount, kind) > balance())
    return refuse(422, 'Insufficient finalized balance')

  const op = add(terms, kind === 'deposit' ? 'funded' : 'prepared')
  op.key = key

  if (kind === 'deposit') later(op, ['submitted', 4_000], ['finalized', 10_000])

  return [200, dto(op)]
}

// Payment links. A sample link from another wallet lets the preview show checkout at
// /pay/previewPaymentLink0000; links the user creates pay the user's own wallet.
const sampleLinkId = 'previewPaymentLink0000'
const linkSeconds: Record<string, number> = { '1h': 3600, '24h': 86_400, '7d': 604_800 }

function linkFor(id: string) {
  if (id === sampleLinkId && !world.links.has(id))
    world.links.set(id, {
      id,
      key: 'sample',
      recipient: peers.shop,
      units: tokenUnits(4_200_000n),
      memo: keccak256(toHex(`memo:${world.id}`)),
      created: now(),
      expires: now() + 86_400_000,
    })

  return world.links.get(id)
}

function linkStatus(l: MockLink) {
  const ops = [...world.ops.values()].filter(
    (o) => o.terms.kind === 'transfer' && o.terms.link === l.id,
  )

  if (ops.some((o) => o.state === 'finalized')) return 'filled'

  if (ops.some((o) => o.state !== 'failed' && o.state !== 'expired')) return 'pending'

  return now() >= l.expires ? 'expired' : 'open'
}

function linkDto(l: MockLink) {
  return {
    id: l.id,
    path: `/pay/${l.id}`,
    chainId: m.chainId,
    token: m.token,
    recipient: l.recipient,
    units: String(l.units),
    memo: l.memo,
    createdAt: new Date(l.created).toISOString(),
    expiresAt: new Date(l.expires).toISOString(),
    status: linkStatus(l),
    reviewCount: '0',
  }
}

function publicLinkDto(l: MockLink) {
  const { path: _path, createdAt: _created, reviewCount: _review, status, ...rest } = linkDto(l)
  return { ...rest, status: status === 'filled' ? 'paid' : status }
}

function createLink(body: unknown, key: unknown): Reply {
  if (typeof key !== 'string' || !/^[\da-f-]{36}$/.test(key))
    return refuse(400, 'Idempotency-Key required')

  const b = (body ?? {}) as { amount?: unknown; expiresIn?: unknown }
  const seconds = typeof b.expiresIn === 'string' ? linkSeconds[b.expiresIn] : undefined
  let n: TokenUnits

  try {
    n = units(String(b.amount), 'transfer')
  } catch (error) {
    return refuse(400, error instanceof Error ? error.message : 'Invalid amount')
  }

  if (!seconds) return refuse(400, 'Invalid expiry')

  const prior = [...world.links.values()].find((l) => l.key === key)

  if (prior) return prior.units === n ? [200, linkDto(prior)] : refuse(409, 'Key reused')

  const id = `p${fresh().slice(2, 23)}`
  const link = {
    id,
    key,
    recipient: world.identity.wallet,
    units: n,
    memo: fresh(),
    created: now(),
    expires: now() + seconds * 1000,
  }
  world.links.set(id, link)
  return [200, linkDto(link)]
}

function envelope() {
  return { owner: world.identity.wallet, chainId: m.chainId, token: m.token }
}

function linkPage(before: string | null) {
  const mine = [...world.links.values()]
    .filter((l) => l.recipient === world.identity.wallet)
    .sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1))
  const start = before ? mine.findIndex((l) => `${l.created}.${l.id}` === before) + 1 : 0
  const items = mine.slice(start, start + 20)
  const last = items.at(-1)
  const next = last && mine.length > start + 20 ? `${last.created}.${last.id}` : null
  return { ...envelope(), items: items.map(linkDto), next }
}

// Like the service (server/links/store.ts): payments from others, never Demo Issuer's own mints.
function receivedPage() {
  const items = world.moves
    .filter((v) => v.direction === 'incoming' && v.counterparty !== zeroAddress && v.block <= head())
    .sort((a, b) => Number(b.block - a.block) || b.logIndex - a.logIndex)
    .slice(0, 20)
    .map((v) => ({
      hash: v.hash,
      logIndex: String(v.logIndex),
      block: String(v.block),
      sender: v.counterparty,
      units: String(v.units),
      linkId: null,
      outcome: null,
    }))
  return { ...envelope(), items, next: null }
}

function payLink(id: string, key: unknown, body: unknown): Reply {
  const fields = Object.keys((body ?? {}) as Record<string, unknown>)

  // Like the service: the stored row supplies every term; only a fee choice may be sent.
  if (fields.some((f) => f !== 'feePayment')) return refuse(400, 'Invalid payment fields')

  const link = linkFor(id)

  if (!link) return refuse(404, 'Payment link not found')

  if (link.recipient === world.identity.wallet) return refuse(409, 'This is your own payment link')

  const terms = {
    amount: formatUnits(link.units, 6),
    recipient: link.recipient,
    link: link.id,
    memo: link.memo,
  }
  const prior = [...world.ops.values()].find((o) => o.key === key)

  if (!prior && linkStatus(link) !== 'open') return refuse(409, 'Payment link is not open')

  return create('transfer', terms, key)
}

function signable() {
  const open = [...world.ops.values()].filter((o) => o.state === 'prepared')
  return open.sort((a, b) => b.created - a.created || b.seq - a.seq)[0]
}

// Real passkey assertions (e.g. a WebAuthn virtual authenticator in tests) bind or reopen the
// world's identity. The browser itself verifies the assertion against the returned key.
function session(body: unknown): Reply {
  const b = (body ?? {}) as { assertion?: { id?: unknown }; publicKey?: unknown; address?: unknown }
  const id = b.assertion?.id

  if (typeof id !== 'string') return refuse(400, 'Expected an assertion')

  if (typeof b.publicKey === 'string' && typeof b.address === 'string') {
    const wallet = walletOf(id, b.publicKey as Hex)

    if (wallet !== getAddress(b.address)) return refuse(409, 'Conflicting binding')

    if (wallet !== world.identity.wallet) {
      world.identity = { credentialId: id, publicKey: b.publicKey as Hex, wallet }
      world.ops.clear()
      world.moves = []
    }
  } else if (id !== world.identity.credentialId) return refuse(401, 'Unknown credential')

  world.signedIn = true
  return [200, world.identity]
}

// ------------------------------------------------------------- operator pages (/operator, /admin)
// server/admin/routes.ts serves these behind an operator credential, from a ledger snapshot and
// chain reads. Here any non-empty credential opens them, and the balance sheet and Fee AMM pool are
// derived from this world's mock history. Nothing here is evidence of backing.

type Available = Extract<Report, { state: 'available' }>
const treasury = getAddress('0x2000000000000000000000000000000000000004')
const ammValidator = getAddress('0x4f2c8e1a9b3d5c7e6f8a0b1c2d3e4f5a6b7c8d9e')
const poolId = keccak256(toHex('demousd-preview:fee-pool'))
const checkpointHash = (block: bigint) => keccak256(toHex(`${world.id}:block:${block}`))
const checkpoint = () => head() - 2n // the indexer's checkpoint trails the head

const ordered = () => [...world.ops.values()].sort((a, b) => a.seq - b.seq)
const indexed = (op: Op, block: bigint) => (op.tx && op.tx.block <= block ? op.tx : undefined)
const feeTotal = (block: bigint) =>
  ordered().reduce((sum, op) => (indexed(op, block) ? sum + fees[op.terms.kind] : sum), 0n)

/** The fewest whole cents worth at least `u` (u ≥ 0): posted cash rounds up to the cent. */
function centsCovering(u: TokenUnits) {
  const part = u % TOKEN_UNITS_PER_CENT
  return unitsToCents(tokenUnits(part > 0n ? u - part + TOKEN_UNITS_PER_CENT : u))
}

function operatorReport(): Report {
  const block = checkpoint(),
    owner = world.identity.wallet

  if (world.reportState)
    return { state: world.reportState, pin: { number: String(block), hash: checkpointHash(block) } }

  const sources: Source[] = [],
    observations: Observation[] = []
  let funded = 0n,
    unpaid = 0n,
    unbacked = 0n

  for (const op of ordered()) {
    const t = op.terms,
      tx = indexed(op, block)

    if (tx)
      observations.push({
        id: String(1_000 + op.seq),
        operationId: op.id,
        type: 'fee',
        hash: tx.hash,
        units: String(fees[t.kind]),
      })

    if (t.kind === 'transfer') continue

    const amount = unitsToCents(op.units)
    const base = {
      id: op.id,
      kind: t.kind,
      owner,
      reference: keccak256(toHex(`${world.id}:reference:${op.id}`)),
      alias: t.alias,
      cents: String(amount),
      discrepancy: false,
    }

    if (t.kind === 'deposit') {
      if (!op.bank) {

        // Minted with no bank credit: a discrepancy, and supply nothing backs.
        if (tx) {
          unbacked += op.units
          sources.push({
            ...base,
            bankId: null,
            deltaCents: null,
            funded: false,
            mintBlock: String(tx.block),
            mintHash: tx.hash,
            burnBlock: null,
            burnHash: null,
            acknowledged: false,
            openAtCheckpoint: false,
            discrepancy: true,
          })
        }

        continue
      }

      if (!tx) funded += amount

      sources.push({
        ...base,
        bankId: op.bank,
        deltaCents: String(amount),
        funded: true,
        mintBlock: op.tx ? String(op.tx.block) : null,
        mintHash: op.tx?.hash ?? null,
        burnBlock: null,
        burnHash: null,
        acknowledged: false,
        openAtCheckpoint: !tx,
      })
    } else if (op.tx) {
      const paid = op.state === 'finalized' && !!op.bank

      if (!paid && tx) unpaid += amount

      sources.push({
        ...base,
        bankId: paid ? op.bank! : null,
        deltaCents: paid ? String(-amount) : null,
        funded: false,
        mintBlock: null,
        mintHash: null,
        burnBlock: String(op.tx.block),
        burnHash: op.tx.hash,
        acknowledged: paid,
        openAtCheckpoint: !paid,
      })
    }
  }

  let userUnits = 0n
  const external = new Map<Address, bigint>()

  for (const move of world.moves) {
    if (move.block > block) continue

    userUnits += move.direction === 'incoming' ? move.units : -move.units

    if (move.direction === 'outgoing' && move.counterparty !== m.controller)
      external.set(move.counterparty, (external.get(move.counterparty) ?? 0n) + move.units)
  }

  const paidFees = feeTotal(block)
  const company = { treasury: 250_000_000n, sponsor: world.sponsorUnits }
  const holdings: Available['holdings'] = [
    { wallet: treasury, role: 'treasury', units: String(company.treasury) },
    { wallet: getAddress(pin.sponsor), role: 'sponsor', units: String(company.sponsor) },
    { wallet: owner, role: 'user', units: String(userUnits) },
    ...[...external].map(([wallet, units]) => ({
      wallet,
      role: 'external' as const,
      units: String(units),
    })),
    { wallet: getAddress(Addresses.feeManager), role: 'fee pool', units: String(paidFees) },
  ]
  const supply = tokenUnits(holdings.reduce((sum, h) => sum + BigInt(h.units), 0n))
  const liabilities = tokenUnits(centsToUnits(cents(funded + unpaid)) + supply)

  for (const u of world.unmatched)
    if (u.block <= block)
      observations.unshift({
        id: String(900 + observations.length),
        operationId: null,
        type: 'mint',
        hash: u.hash,
        units: '25000000',
      })

  // Posted cash covers every backed obligation to the cent; an unbacked mint has no cash behind it.
  const cash = centsCovering(tokenUnits(liabilities - unbacked))
  const open = sources.filter((s) => s.openAtCheckpoint).length
  const issues = sources.filter((s) => s.discrepancy).map((s) => s.id)
  return {
    state: 'available',
    pin: { number: String(block), hash: checkpointHash(block) },
    chainId: m.chainId,
    token: m.token,
    explorerBase: pin.explorer,
    head: String(head()),
    lag: String(head() - block),
    sources,
    sourceCounts: {
      total: String(sources.length),
      open: String(open),
      openListed: open,
      discrepancies: String(issues.length),
    },
    observations,
    holdings,
    sourcesNext: null,
    truncated: { sources: false, observations: false, holdings: false },
    cashCents: String(cash),
    postPinDebitCents: '0',
    fundedCents: String(funded),
    unpaidCents: String(unpaid),
    unclaimedCents: '0',
    exceptionCount: String(
      observations.filter((o) => ['mint', 'Minted', 'redeem', 'burn'].includes(o.type)).length,
    ),
    supplyUnits: String(supply),
    liabilityUnits: String(liabilities),
    differenceUnits: String(centsToUnits(cash) - liabilities),
    externalLiabilityUnits: String(supply - company.treasury - company.sponsor),
    unattributedUnits: '0',
    feeUnits: String(paidFees),
    issues,
    lp: {
      poolId,
      shares: '12499000',
      totalShares: '12500000',
      owner: treasury,
      validatorToken: pathUsd,
    },
  }
}

function holderHistory(wallet: Address): HolderHistory {
  const block = checkpoint()
  const owner = wallet.toLowerCase(),
    user = world.identity.wallet.toLowerCase(),
    controller = m.controller.toLowerCase()
  const events: HolderEvent[] = []
  const moves = [...world.moves].sort((a, b) =>
    a.block === b.block ? 0 : a.block < b.block ? 1 : -1,
  )

  for (const move of moves) {
    if (move.block > block) continue

    const party = move.counterparty.toLowerCase()
    const incoming = move.direction === 'incoming'
    const type =
      incoming && party === zeroAddress
        ? 'mint'
        : !incoming && party === controller
          ? 'burn'
          : 'transfer'
    const from = incoming ? party : user,
      to = incoming ? user : party

    if (from !== owner && to !== owner) continue

    events.push({
      id: `${move.block}-${move.logIndex}`,
      type,
      block: String(move.block),
      hash: move.hash,
      from: type === 'mint' ? null : from,
      to: type === 'burn' ? null : to,
      units: String(move.units),
      operationId: move.id,
    })
  }

  const operations =
    owner === user
      ? ordered()
          .reverse()
          .flatMap((o) =>
            o.terms.kind === 'transfer'
              ? []
              : [
                  {
                    id: o.id,
                    kind: o.terms.kind,
                    cents: String(unitsToCents(o.units)),
                    alias: o.terms.alias,
                    reference: keccak256(toHex(`${world.id}:reference:${o.id}`)),
                    state: o.state,
                    createdAt: new Date(o.created).toISOString(),
                    bankId: o.bank ?? null,
                    deltaCents: o.bank
                      ? String((o.terms.kind === 'redemption' ? -1n : 1n) * unitsToCents(o.units))
                      : null,
                  },
                ],
          )
      : []
  return {
    wallet: owner as Address,
    pin: { number: String(block), hash: checkpointHash(block) },
    events,
    operations,
    truncated: false,
  }
}

function ammPool() {
  const block = checkpoint()
  return {
    at: {
      block: String(block),
      blockHash: checkpointHash(block),
      timestamp: Math.floor(now() / 1000),
      validator: ammValidator,
      userUnits: String(feeTotal(block)),
      validatorUnits: '25000000',
      shares: '12499000',
      totalShares: '12500000',
      m: '9970',
      n: '9985',
      scale: '10000',
    },
    token: m.token,
    validatorToken: pathUsd,
    treasury,
    poolId,
    chainId: m.chainId,
    writable: true,
  }
}

const feeSymbol = 'pathUSD'

/** The deployment's fee payers and float holders, as server/admin/services.ts reads them. */
function mockLive(): Live {
  const perTx = m.maxFeeUnits
  const services: ServiceBalance[] = [
    {
      key: 'sponsor',
      name: 'Sponsor',
      role: 'pays users’ network fees',
      token: 'demoUSD',
      units: world.sponsorUnits,
      perTx,
    },
    {
      key: 'issuer',
      name: 'Issuer',
      role: 'signs mints',
      token: feeSymbol,
      units: world.issuerUnits,
      perTx,
    },
    {
      key: 'treasury',
      name: 'Treasury',
      role: 'funds pool top ups',
      token: feeSymbol,
      units: world.treasuryUnits,
      perTx,
    },
  ]
  return { services, pool: ammPool(), maxFeeUnits: perTx, feeSymbol }
}

function operator(method: string, path: string, body: unknown): Reply {
  if (method === 'POST' && path === '/api/operator/session') {
    const credential = (body as { credential?: unknown } | undefined)?.credential

    if (typeof credential !== 'string' || !credential.trim()) return refuse(401, 'Request refused')

    world.operator = true
    return [204]
  }

  if (method === 'POST' && path === '/api/operator/logout') {
    world.operator = false
    return [204]
  }

  if (!path.startsWith('/api/admin/')) return refuse(404, 'Not found')

  if (!world.operator) return refuse(401, 'Operator session required')

  if (method === 'GET' && path === '/api/admin/backing') return [200, operatorReport()]

  const wallet = /^\/api\/admin\/holders\/(0x[\da-fA-F]{40})$/.exec(path)?.[1]

  if (method === 'GET' && wallet) return [200, holderHistory(getAddress(wallet))]

  return refuse(404, 'Not found')
}

const operatorFiles = new Set([
  '/operator',
  '/operator/page.css',
  '/admin/page.css',
  '/operator/sign-in.js',
  '/admin',
  '/admin/report',
  '/admin/tabs.js',
  '/admin/live.js',
  '/admin/holders',
])
const holderPage = /^\/admin\/holders\/(0x[\da-fA-F]{40})$/
const operatorPath = (path: string) => operatorFiles.has(path) || holderPage.test(path)

/** The holder directory over the mock report's holders, pinned to its block like the server. */
function mockDirectory(report: Report, query: URLSearchParams) {
  const at = query.get('at') ?? ''
  const after = query.get('after')

  if (
    report.state !== 'available' ||
    at !== `${report.pin.number}.${report.pin.hash}` ||
    (after !== null && !/^0x[\da-f]{40}$/.test(after)) ||
    [...query.keys()].some((k) => k !== 'at' && k !== 'after')
  )
    return null

  const size = 100
  const all = report.holdings
    .map((h) => ({ ...h, wallet: h.wallet.toLowerCase() as Address }))
    .sort((a, b) => (a.wallet < b.wallet ? -1 : a.wallet > b.wallet ? 1 : 0))
  const rest = all.filter((h) => after === null || h.wallet > after)
  const holdings = rest.slice(0, size)
  const page: HolderDirectory = {
    state: 'available',
    pin: report.pin,
    latest: report.pin,
    total: String(all.length),
    offset: String(all.length - rest.length),
    holdings,
    next: rest.length > size ? holdings.at(-1)!.wallet : null,
    supplyUnits: report.supplyUnits,
  }
  return renderToStaticMarkup(createElement(HolderDirectoryPage, { page, after }))
}

/** GET documents and assets for the operator pages: [status, headers, body]. */
function operatorDocument(
  path: string,
  query = new URLSearchParams(),
): [number, Record<string, string>, string] {
  const type = (t: string) => ({ 'Content-Type': `${t}; charset=utf-8` })
  const page = { ...type('text/html'), 'Content-Security-Policy': csp }
  const refused = (status: number, error: string): [number, Record<string, string>, string] => [
    status,
    type('application/json'),
    JSON.stringify({ error }),
  ]

  // Preview only: one click in and out. Production keeps its credential form (web/admin/page.ts
  // `login`, served by server/admin/routes.ts behind server/identity/admin.ts).
  // Operators come from the signed-out landing: a signed-in wallet user is sent back to the
  // wallet, never granted the operator session.
  if (path === '/operator') {
    if (world.signedIn) return [302, { Location: '/' }, '']

    world.operator = true
    return [302, { Location: '/admin' }, '']
  }

  // The admin page links /admin/page.css; /operator/page.css is its alias (server/admin/routes.ts).
  if (path === '/operator/page.css' || path === '/admin/page.css') return [200, type('text/css'), css]

  if (path === '/operator/sign-in.js') return [200, type('text/javascript'), signIn('/')]

  if (path === '/admin/tabs.js') return [200, type('text/javascript'), tabsScript]

  if (path === '/admin/live.js') return [200, type('text/javascript'), liveScript]

  const report = operatorReport(),
    live = mockLive()
  const backing = () => renderToStaticMarkup(createElement(Backing, { report, live }))

  if (path === '/admin')
    return [200, page, adminDocument(backing(), railStatus(report, live), world.operator)]

  if (path === '/admin/report') return [200, type('text/html'), backing()]

  if (path === '/admin/holders') {
    const directory = mockDirectory(report, query)
    return directory
      ? [200, type('text/html'), directory]
      : [400, type('text/html'), '<p class="empty">Unknown holder page.</p>']
  }

  const holder = holderPage.exec(path)?.[1]

  if (holder) {
    const wallet = getAddress(holder)
    const listed =
      report.state === 'available'
        ? report.holdings.find((h) => h.wallet.toLowerCase() === wallet.toLowerCase())
        : undefined
    const detail = createElement(HolderDetail, {
      history: holderHistory(wallet),
      role: listed ? roleName(listed.role) : null,
      units: listed ? tokenUnits(BigInt(listed.units)) : null,
      supply: tokenUnits(report.state === 'available' ? BigInt(report.supplyUnits) : 0n),
      explorerBase: pin.explorer,
      block: report.state === 'available' ? report.pin.number : null,
      unavailable: listed ? null : 'unavailable',
    })
    return [200, type('text/html'), renderToStaticMarkup(detail)]
  }

  return refused(404, 'Not found')
}

function route(
  method: string,
  path: string,
  body: unknown,
  h: IncomingMessage['headers'],
  query = new URLSearchParams(),
): Reply {
  const wallet = world.identity.wallet

  if (path === '/__preview/state')
    return [
      200,
      {
        world: world.id,
        scenario: world.scenario,
        signedIn: world.signedIn,
        failReads: world.failReads,
        journalKey: journalKeyFor(wallet),
        wallet,
        block: String(head()),
        prepared: signable()?.id ?? null,
        scenarios: Object.entries(scenarios).map(([name, s]) => [name, s.label]),
      },
    ]

  if (method === 'POST' && path === '/__preview/sign') {
    const wanted = (body as { id?: unknown } | undefined)?.id
    const op = typeof wanted === 'string' ? world.ops.get(wanted) : signable()

    if (op && op.state !== 'prepared')
      return refuse(409, 'That operation is not awaiting a signature.')

    if (!op) return refuse(409, 'No operation is awaiting a signature.')

    if (op.hold) return refuse(409, 'The predicted route holds funds; the wallet blocks signing.')

    accept(op)
    return [200, { id: op.id }]
  }

  if (method === 'POST' && path === '/__preview/session') {
    world.signedIn = true
    return [204]
  }

  if (method === 'POST' && path === '/__preview/expire') {
    world.signedIn = false
    return [204]
  }

  if (method === 'POST' && path === '/__preview/outage') {
    world.failReads = (body as { on?: unknown } | undefined)?.on === true
    return [204]
  }

  if (method === 'POST' && path === '/__preview/advance') {
    const ms = Number((body as { ms?: unknown } | undefined)?.ms ?? 0)

    if (!Number.isFinite(ms) || ms < 0) return refuse(400, 'Expected { ms } ≥ 0')

    world.clock.offset += ms
    advance()
    return [200, { block: String(head()) }]
  }

  if (method === 'POST' && path === '/__preview/requote') {
    world.feeBump += 1n
    return [204]
  }

  if (method === 'POST' && path === '/__preview/pending') {
    const given = body as Partial<Terms> | undefined
    const terms = given?.kind ? (given as Terms) : bank('deposit', '1.00')
    const op = later(add(terms, 'funded'), ['submitted', 4_000], ['finalized', 10_000])
    return [200, { id: op.id }]
  }

  if (method === 'GET' && path === '/api/deployment') return [200, pin]

  if (path === '/api/diagnostics/wallet-failure') return [204]

  if (path === '/api/identity/challenge') {
    const challenge = Buffer.from(crypto.getRandomValues(new Uint8Array(48))).toString('base64url')

    // HTTPS previews (PREVIEW_LAN) speak HTTP/2, which carries the host as :authority.
    const host = h.host ?? (h[':authority'] as string | undefined) ?? 'localhost'
    const rpId = host.replace(/:\d+$/, '')
    return [200, { challenge, rpId, timeout: 60_000, userVerification: 'required' }]
  }

  if (path === '/api/identity/session') {
    if (method === 'POST') return session(body)

    return world.signedIn ? [200, world.identity] : refuse(401, 'Session required')
  }

  if (path === '/api/identity/logout') {
    world.signedIn = false
    return [204]
  }

  if (path.startsWith('/api/operator/') || path.startsWith('/api/admin/'))
    return operator(method, path, body)

  if (!path.startsWith('/api/')) return refuse(404, 'Not found')

  // Public: a payment link's payable terms and status, signed in or not.
  const shared = /^\/api\/links\/([A-Za-z0-9_-]{22})$/.exec(path)?.[1]

  if (method === 'GET' && shared) {
    const link = linkFor(shared)
    return link ? [200, publicLinkDto(link)] : refuse(404, 'Payment link not found')
  }

  if (!world.signedIn) return refuse(401, 'Session required')

  if (String(h['x-expected-wallet']).toLowerCase() !== wallet.toLowerCase())
    return refuse(403, 'Session or origin mismatch')

  // Preview sessions have no original-session issuer and must never mint a bridge.
  if (method === 'GET' && path === '/api/identity/recovery-bridge')
    return [200, { available: false }]

  if (method === 'GET' && path === '/api/wallet')
    return world.failReads ? refuse(503, 'Preview outage') : [200, snapshot()]

  if (method === 'GET' && path === '/api/wallet/history') {
    const page = world.failReads ? null : historyPage(query.get('before'))
    const envelope = { owner: world.identity.wallet, chainId: m.chainId, token: m.token }
    return world.failReads
      ? refuse(503, 'Preview outage')
      : page === 'changed'
        ? refuse(409, 'History changed while paging; open the newest page')
        : page
          ? [200, { ...envelope, ...page }]
          : refuse(400, 'Invalid history cursor')
  }

  if (method === 'POST' && path === '/api/links') return createLink(body, h['idempotency-key'])

  if (method === 'GET' && path === '/api/wallet/links')
    return world.failReads ? refuse(503, 'Preview outage') : [200, linkPage(query.get('before'))]

  if (method === 'GET' && path === '/api/wallet/received')
    return world.failReads ? refuse(503, 'Preview outage') : [200, receivedPage()]

  const ownLink = /^\/api\/wallet\/links\/([A-Za-z0-9_-]{22})$/.exec(path)?.[1]

  if (method === 'GET' && ownLink) {
    const link = world.links.get(ownLink)
    return link && link.recipient === world.identity.wallet
      ? [200, { ...envelope(), ...linkDto(link), deliveries: [] }]
      : refuse(404, 'Payment link not found')
  }

  const paying = /^\/api\/links\/([A-Za-z0-9_-]{22})\/payments$/.exec(path)?.[1]

  if (method === 'POST' && paying) return payLink(paying, h['idempotency-key'], body)

  const kind = /^\/api\/(deposit|transfer|redemption)s$/.exec(path)?.[1] as Kind | undefined

  if (method === 'POST' && kind) return create(kind, body, h['idempotency-key'])

  const [, id, action] =
    /^\/api\/operations\/([\da-f-]{36})(?:\/(signature|cancel))?$/.exec(path) ?? []
  const op = id === undefined ? undefined : world.ops.get(id)

  if (!op) return refuse(404, 'Not found')

  if (method === 'GET' && !action) return [200, dto(op)]

  // Cancel an unsigned review (server/payments/operations.ts `cancel`): an early expiry that
  // only an unsigned transfer or redemption allows; an expired one replays as is.
  if (method === 'POST' && action === 'cancel') {
    if (op.state === 'expired') return [200, dto(op)]

    if (op.state !== 'prepared' || op.terms.kind === 'deposit')
      return refuse(409, 'Operation is not open for cancellation')

    op.quote = undefined
    op.steps = []
    enter(op, 'expired')
    return [200, dto(op)]
  }

  const signature = action === 'signature'

  if (method !== 'POST' || !signature) return refuse(404, 'Not found')

  if (op.state !== 'prepared' || op.hold) return refuse(409, 'Not awaiting a signature')

  if ((body as { quoteId?: unknown } | undefined)?.quoteId !== op.quote?.id)
    return refuse(412, 'Stale quote')

  accept(op)
  return [204]
}

function select(req: IncomingMessage) {
  const id = new RegExp(`(?:^|; )${cookieName}=([\\w-]{1,80})`).exec(req.headers.cookie ?? '')?.[1]
  world = (id && worlds.get(id)) || worlds.get('default')!
}

/**
 * The operator console's live stream for one world: a "ledger" event whenever its report
 * changes (each block, and every operation state change). No Connection header: HTTP/2 refuses it.
 */
function events(req: IncomingMessage, res: ServerResponse, publicView: boolean) {
  const mine = world

  if (!publicView && !mine.operator) {
    res.statusCode = 401
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.end(JSON.stringify({ error: 'Operator session required' }))
    return true
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.write('retry: 3000\n\n')
  let last = ''
  const tick = () => {
    world = mine
    advance()
    const version = fingerprint([operatorReport(), mockLive()])

    if (version === last) return

    last = version
    res.write(`event: ledger\ndata: ${version}\n\n`)
  }
  tick()
  const timer = setInterval(tick, 1_000)
  req.on('close', () => clearInterval(timer))
  return true
}

/** Handles /api/*, /__preview/* and the operator pages for the world named by the cookie. */
export async function respond(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const path = url.pathname

  if (req.method === 'GET' && (path === '/admin/events' || path === '/api/admin/events')) {
    select(req)
    return events(req, res, path === '/admin/events')
  }

  if (req.method === 'GET' && operatorPath(path)) {
    select(req)
    advance()
    const [status, headers, body] = operatorDocument(path, url.searchParams)
    res.statusCode = status
    res.setHeader('Cache-Control', 'no-store')

    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value)

    res.end(body)
    return true
  }

  if (!path.startsWith('/api/') && !path.startsWith('/__preview/')) return false

  let reply: Reply

  try {
    let raw = ''

    for await (const chunk of req) raw += String(chunk)

    select(req)
    advance()
    const query = new URL(req.url ?? '/', 'http://localhost').searchParams
    reply = route(req.method ?? 'GET', path, raw ? JSON.parse(raw) : undefined, req.headers, query)
  } catch {
    reply = refuse(400, 'Malformed preview request')
  }

  const [status, body] = reply
  res.statusCode = status
  res.setHeader('Cache-Control', 'no-store')

  if (body === undefined) res.end()
  else {
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.end(JSON.stringify(body))
  }

  return true
}

const params = ['scenario', 'world', 'clock', 'epoch', 'toolbar']

/**
 * For a document request: `?scenario=` resets a world before the app boots (`&world=` picks an
 * isolated one and sets its cookie; `&clock=manual` stops time until /__preview/advance;
 * `&epoch=<ms>` fixes the start time). Returns the cookie to set and an inline classic script
 * that seeds the saved-instruction journal ahead of the module entry, then cleans the URL.
 */
export function worldCookie(rawUrl: string) {
  const id = new URL(rawUrl, 'http://localhost').searchParams.get('world')
  return id && /^[\w-]{1,80}$/.test(id) ? `${cookieName}=${id}; Path=/; SameSite=Lax` : undefined
}

export function prepareDocument(rawUrl: string) {
  const url = new URL(rawUrl, 'http://localhost')
  const name = url.searchParams.get('scenario')
  const id = url.searchParams.get('world')
  const cookie = worldCookie(rawUrl)
  const toolbar = url.searchParams.get('toolbar') !== '0'

  if (!name) return { cookie, script: undefined, toolbar }

  const clock = url.searchParams.get('clock') === 'manual' ? 'manual' : 'real'
  const epoch = Number(url.searchParams.get('epoch')) || undefined
  const seeded = load(name, { world: cookie ? id! : 'default', clock, epoch })
  const data = JSON.stringify({
    seeded,
    name,
    params,
    clear: ['demousd:last-passkey:v1', 'demousd:first-use:v1', seeded?.key ?? ''],
  }).replaceAll('<', '\\u003c')
  const script = `(() => {
  const s = ${data}
  if (!s.seeded) document.documentElement.dataset.previewError = 'Unknown scenario: ' + s.name
  else try {
    for (const key of s.clear) localStorage.removeItem(key)
    if (s.seeded.entry) localStorage.setItem(s.seeded.key, s.seeded.entry)
  } catch {}
  const url = new URL(location.href)
  for (const p of s.params) url.searchParams.delete(p)
  history.replaceState(null, '', url)
})()`
  return { cookie, script, toolbar }
}

export function preview(): Plugin {
  return {
    name: 'demousd-design-preview',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const cookie = worldCookie(req.url ?? '/')

        if (cookie && req.headers.accept?.includes('text/html')) res.setHeader('Set-Cookie', cookie)

        respond(req, res).then(
          (handled) => handled || next(),
          (error: unknown) => next(error),
        )
      })
    },
    transformIndexHtml(_html, ctx) {
      const { script, toolbar } = prepareDocument(ctx.originalUrl ?? ctx.path)
      return [
        ...(script ? [{ tag: 'script', children: script, injectTo: 'head-prepend' as const }] : []),
        ...(toolbar
          ? [
              {
                tag: 'script',
                attrs: { type: 'module', src: '/preview/toolbar.ts' },
                injectTo: 'head' as const,
              },
            ]
          : []),
      ]
    },
  }
}

load('funded')
