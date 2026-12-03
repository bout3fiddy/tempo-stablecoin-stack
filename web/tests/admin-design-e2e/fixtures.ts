// Fixture inputs for the admin design suite: invented reports, service balances and holder
// history rendered through this checkout's web/admin components. Every figure here is made up for
// layout and is not evidence of backing, a balance or a payment.
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Hex } from 'viem'
import type { HolderEvent, HolderHistory } from '../../../server/admin/ledger'
import type { HolderDirectory, Report } from '../../../server/admin/report'
import type { Observation, Source } from '../../../server/admin/snapshot'
import { Backing, HolderDirectoryPage, railStatus, type Live } from '../../admin/Backing'
import { HolderDetail } from '../../admin/HolderDetail'
import { adminDocument } from '../../admin/page'
import { feeUnits, tokenUnits } from '../../../shared/units'

export type ReportKind = 'backed' | 'shortfall' | 'unavailable'
export type LiveKind = 'healthy' | 'strained'
export type Audience = 'operator' | 'public'

const block = 4_812_300
const word = (n: number, bytes: number) => `0x${n.toString(16).padStart(bytes * 2, '0')}` as Hex
const wallet = (n: number) => word(n, 20)
const pin = { number: String(block), hash: word(0xb10c, 32) }

/** Listed holders: role, address and balance in base units (6 decimals). */
export const holders = [
  { wallet: wallet(0x2004), role: 'treasury', units: '2000000000' },
  { wallet: wallet(0x1001), role: 'user', units: '1250000000' },
  { wallet: wallet(0x2003), role: 'sponsor', units: '500000000' },
  { wallet: wallet(0x1002), role: 'user', units: '310500000' },
  { wallet: wallet(0x3001), role: 'external', units: '75250000' },
  { wallet: wallet(0x1003), role: 'user', units: '42000000' },
]
const supplyUnits = holders.reduce((n, h) => n + BigInt(h.units), 0n)

function source(
  n: number,
  kind: 'deposit' | 'redemption',
  cents: number,
  state: 'done' | 'open',
): Source {
  const deposit = kind === 'deposit'
  const done = state === 'done'
  return {
    id: `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`,
    kind,
    owner: wallet(0x1001),
    reference: word(0xae00 + n, 32),
    alias: 'fake:checking',
    cents: String(cents),
    bankId: done || deposit ? `bank-${n}` : null,
    deltaCents: done || deposit ? String(deposit ? cents : -cents) : null,
    funded: deposit,
    mintBlock: deposit && done ? String(block - 40 * n) : null,
    mintHash: deposit && done ? word(0x7a00 + n, 32) : null,
    burnBlock: deposit ? null : String(block - 12 * n),
    burnHash: deposit ? null : word(0x7b00 + n, 32),
    acknowledged: !deposit && done,
    openAtCheckpoint: !done,
    discrepancy: false,
  }
}

const sources = [
  source(1, 'deposit', 300_000, 'done'),
  source(2, 'deposit', 2_500, 'open'),
  source(3, 'redemption', 1_000, 'open'),
  source(4, 'redemption', 7_500, 'done'),
]

const fees: Observation[] = [1, 2, 3].map((n) => ({
  id: String(900 + n),
  operationId: sources[0]!.id,
  type: 'fee',
  hash: word(0xfe00 + n, 32),
  units: String(600 + 20 * n),
}))

/** One report state. Cash and obligations follow server/admin/report.ts's arithmetic. */
export function report(kind: ReportKind): Report {
  if (kind === 'unavailable') return { state: 'chain unavailable', pin }

  const shortfall = kind === 'shortfall'
  const funded = 2_500n
  const unpaid = 1_000n
  const cash = shortfall ? 410_000n : 425_000n
  const liability = supplyUnits + (funded + unpaid) * 10_000n
  const difference = cash * 10_000n - liability
  const flagged: Observation = {
    id: '977',
    operationId: null,
    type: 'transfer',
    hash: word(0xbad, 32),
    units: '1000000',
  }
  return {
    state: 'available',
    pin,
    chainId: 42431,
    token: wallet(0x2001),
    explorerBase: 'https://explore.testnet.tempo.xyz',
    head: String(block + (shortfall ? 44 : 2)),
    lag: shortfall ? '44' : '2',
    sources,
    sourceCounts: {
      total: String(sources.length),
      open: '2',
      openListed: 2,
      discrepancies: shortfall ? '1' : '0',
    },
    observations: shortfall ? [...fees, flagged] : fees,
    holdings: holders,
    sourcesNext: null,
    truncated: { sources: false, observations: false, holdings: false },
    cashCents: String(cash),
    postPinDebitCents: '0',
    fundedCents: String(funded),
    unpaidCents: String(unpaid),
    unclaimedCents: '0',
    exceptionCount: '0',
    supplyUnits: String(supplyUnits),
    liabilityUnits: String(liability),
    differenceUnits: String(difference),
    externalLiabilityUnits: String(supplyUnits - 2_500_000_000n),
    unattributedUnits: '0',
    feeUnits: '1860',
    issues: shortfall ? [sources[1]!.id] : [],
    lp: {
      poolId: word(0xf001, 32),
      shares: '14000',
      totalShares: '15000',
      owner: wallet(0x2004),
      validatorToken: wallet(0x20c0),
    },
  }
}

/** Service wallets and the Fee AMM pool: all funded, or one low and one needing a top up. */
export function live(kind: LiveKind): Live {
  const perTx = feeUnits(100_000n)
  const strained = kind === 'strained'
  const treasuryUnits = strained ? 2_000_000n : 64_000_000n
  const service = (key: string, name: string, role: string, token: string, units: bigint) => ({
    key,
    name,
    role,
    token,
    units: feeUnits(units),
    perTx,
  })
  return {
    services: [
      service('sponsor', 'Sponsor', 'pays users’ network fees', 'demoUSD', 250_000_000n),
      service('issuer', 'Issuer', 'signs mints', 'pathUSD', strained ? 12_000_000n : 90_000_000n),
      service('treasury', 'Treasury', 'funds pool top ups', 'pathUSD', treasuryUnits),
    ],
    pool: {
      at: {
        block: String(block),
        userUnits: '1860',
        validatorUnits: strained ? '14000000' : '180000000',
        shares: '14000',
        totalShares: '15000',
        m: '9970',
        n: '9985',
        scale: '10000',
      },
    },
    maxFeeUnits: perTx,
    feeSymbol: 'pathUSD',
  }
}

export const backing = (r: Report, l: Live) =>
  renderToStaticMarkup(createElement(Backing, { report: r, live: l }))

/** The operator or read-only dashboard document, as server/admin/routes.ts serves it. */
export function dashboard(audience: Audience, r: Report, l: Live) {
  return adminDocument(backing(r, l), railStatus(r, l), audience === 'operator')
}

/** One holder's finalized history page, as /admin/holders/<wallet> renders it. */
export function holderDetail(address: string) {
  const listed = holders.find((h) => h.wallet === address.toLowerCase())

  if (!/^0x[0-9a-f]{40}$/i.test(address)) throw new Error('Expected a wallet address')

  const self = address.toLowerCase()
  const events: HolderEvent[] = Array.from({ length: 8 }, (_, i) => {
    const mint = i === 7
    const out = i % 2 === 1 && !mint
    return {
      id: String(500 - i),
      type: mint ? 'mint' : i % 3 === 2 ? 'fee' : 'transfer',
      block: String(block - 90 * i),
      hash: word(0xe000 + i, 32),
      from: mint ? null : out ? self : wallet(0x1002),
      to: out ? wallet(0x3001) : self,
      units: String(1_250_000 * (i + 1)),
      operationId: null,
    }
  })
  const history: HolderHistory = {
    wallet: self as Hex,
    pin,
    events,
    operations: [
      {
        id: sources[0]!.id,
        kind: 'deposit',
        cents: '300000',
        alias: 'fake:checking',
        reference: word(0xae01, 32),
        state: 'finalized',
        createdAt: '2026-11-20T10:00:00.000Z',
        bankId: 'bank-1',
        deltaCents: '300000',
      },
    ],
    truncated: true,
    page: { events: null, operations: null },
    next: { events: '420.4812000', operations: null },
    totals: { events: '31', operations: '1', received: '52500000', sent: '17500000' },
  }
  return renderToStaticMarkup(
    createElement(HolderDetail, {
      history,
      role: listed ? 'Users' : null,
      units: listed ? tokenUnits(BigInt(listed.units)) : null,
      supply: tokenUnits(supplyUnits),
      explorerBase: 'https://explore.testnet.tempo.xyz',
      block: pin.number,
      unavailable: listed ? null : 'unavailable',
    }),
  )
}

/** Every listed holder at the report block, one page, as /admin/holders?at= renders it. */
export function directory(after: string | null) {
  const sorted = [...holders].sort((a, b) => (a.wallet < b.wallet ? -1 : 1))
  const page: HolderDirectory = {
    state: 'available',
    pin,
    latest: pin,
    total: String(sorted.length),
    offset: '0',
    holdings: sorted,
    next: null,
    supplyUnits: String(supplyUnits),
  }
  return renderToStaticMarkup(createElement(HolderDirectoryPage, { page, after }))
}
