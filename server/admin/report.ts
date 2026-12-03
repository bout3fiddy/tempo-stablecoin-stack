import { VirtualAddress } from 'ox/tempo'
import { Addresses } from 'viem/tempo'
import { cents, centsToUnits, tokenUnits } from '../../shared/units.ts'
import type { Database } from '../../db/index.ts'
import type { Clock } from '../../shared/runtime/index.ts'
import { address } from '../payments/terms.ts'
import type { Address } from 'viem'
import { CheckpointMismatch, type Inventory, type ReadInventory } from './chain.ts'
import {
  holderDirectoryPage,
  ledgerSnapshot,
  registeredWallet,
  type Checkpoint,
  type Deployment,
} from './snapshot.ts'

/** Concurrent directory and single-holder chain reads per operator service; more are refused. */
export const maxHolderReads = 2

/** Hard upper bounds for whole-directory startup reconciliation (`holderTotal`, TS-03). */
export const holderPagesMax = 1_000
export const holderTotalDeadlineMs = 30_000

type ChainFailure = 'chain unavailable' | 'checkpoint mismatch' | 'invalid inventory'
type IndexedSnapshot = Extract<Awaited<ReturnType<typeof ledgerSnapshot>>, { state: 'indexed' }>

function assembleReport(
  d: Deployment,
  explorerOrigin: string,
  treasury: Address,
  sponsor: Address,
  snapshot: IndexedSnapshot,
  chain: Inventory,
  holdings: { wallet: Address; role: string; units: string }[],
) {
  const { pin, bank, sources, observations } = snapshot
  const block = BigInt(pin.number)
  const company = tokenUnits(chain.balances.get(treasury)! + chain.balances.get(sponsor)!)

  // A holder's own controller burn without an app intent is still owed: awaiting payout.
  const unpaid = cents(BigInt(bank.unpaid) + BigInt(snapshot.unclaimedCents))
  const liabilities = tokenUnits(
    centsToUnits(cents(BigInt(bank.funded) + unpaid)) + chain.supply,
  )
  const difference = tokenUnits(
    centsToUnits(cents(BigInt(bank.cash) + BigInt(bank.laterDebits))) - liabilities,
  )
  const unattributed = tokenUnits(
    chain.supply - holdings.reduce((n, h) => n + BigInt(h.units), 0n),
  )
  return {
    state: 'available' as const,
    pin,
    chainId: d.chainId,
    token: d.token,
    explorerBase: explorerOrigin,
    head: String(chain.head),
    lag: String(chain.head - block),
    sources,
    sourcesNext: snapshot.sourcesNext,
    sourceCounts: {
      total: bank.sourceCount,
      open: bank.openCount,
      openListed: sources.filter((s) => s.openAtCheckpoint).length,
      discrepancies: bank.discrepancyCount,
    },
    observations,
    holdings,
    truncated: {
      sources: BigInt(bank.sourceCount) > sources.length,
      observations: BigInt(snapshot.observationCount) > observations.length,
      holdings: snapshot.holdersTruncated,
    },
    cashCents: bank.cash,
    postPinDebitCents: bank.laterDebits,
    fundedCents: bank.funded,
    unpaidCents: String(unpaid),
    unclaimedCents: snapshot.unclaimedCents,
    exceptionCount: snapshot.exceptionCount,
    supplyUnits: String(chain.supply),
    liabilityUnits: String(liabilities),
    differenceUnits: String(difference),
    externalLiabilityUnits: String(chain.supply - company),
    unattributedUnits: String(unattributed),
    feeUnits: snapshot.fees,
    issues: sources.filter((s) => s.discrepancy).map((s) => s.id),
    lp: {
      poolId: chain.poolId,
      shares: String(chain.lpShares),
      totalShares: String(chain.lpSupply),
      owner: treasury,
      validatorToken: d.validatorToken,
    },
  }
}

export function createReport(
  db: Database,
  d: Deployment,
  read: ReadInventory,
  clock?: Pick<Clock, 'monotonic'>,
) {
  const sponsor = address(d.sponsor)
  const treasury = address(d.treasury)
  const explorer = new URL(d.explorerBase)

  if (explorer.protocol !== 'https:' || explorer.origin !== d.explorerBase) {
    throw new Error('Expected verified HTTPS explorer origin')
  }

  if (
    sponsor === treasury ||
    [sponsor, treasury].some(
      (a) =>
        VirtualAddress.isVirtual(a) ||
        a === address(Addresses.receivePolicyGuard) ||
        a === address(Addresses.feeManager),
    )
  ) {
    throw new Error('Company inventory requires distinct direct wallets')
  }

  function roleOf(wallet: string, registered: boolean) {
    return wallet === sponsor
      ? 'sponsor'
      : wallet === treasury
        ? 'treasury'
        : wallet === address(Addresses.receivePolicyGuard)
          ? 'guard'
          : wallet === address(Addresses.feeManager)
            ? 'fee pool'
            : registered
              ? 'user'
              : 'external'
  }

  async function build() {
    const snapshot = await ledgerSnapshot(db, d)

    if (snapshot.state !== 'indexed') return snapshot

    const { pin } = snapshot
    const block = BigInt(pin.number)
    const holders = snapshot.holders.filter((h) => !VirtualAddress.isVirtual(h.wallet))
    const accounts = holders.map((h) => address(h.wallet))
    let chain: Inventory

    try {
      chain = await read(d, pin, accounts)
    } catch (error) {
      if (error instanceof CheckpointMismatch) return { state: 'checkpoint mismatch' as const, pin }

      return { state: 'chain unavailable' as const, pin }
    }

    if (chain.blockHash !== pin.hash || chain.head < block) {
      return { state: 'checkpoint mismatch' as const, pin }
    }

    if (chain.supply < 0n || chain.lpSupply < chain.lpShares || chain.lpShares < 0n) {
      return { state: 'invalid inventory' as const, pin }
    }

    const holdings = []

    for (const h of holders) {
      const units = chain.balances.get(address(h.wallet))

      if (units === undefined || units < 0n) return { state: 'invalid inventory' as const, pin }

      holdings.push({
        wallet: h.wallet,
        role: roleOf(h.wallet, h.registered),
        units: String(units),
      })
    }

    return assembleReport(d, explorer.origin, treasury, sponsor, snapshot, chain, holdings)
  }

  // Directory pages and single-holder reads: bounded, each pinned to its own checkpoint hash.
  let holderReads = 0

  async function pinned(pin: Checkpoint, accounts: Address[]): Promise<Inventory | ChainFailure> {
    let chain

    try {
      chain = await read(d, pin, accounts)
    } catch (error) {
      return error instanceof CheckpointMismatch ? 'checkpoint mismatch' : 'chain unavailable'
    }

    if (chain.blockHash !== pin.hash || chain.head < BigInt(pin.number)) {
      return 'checkpoint mismatch'
    }

    const balances = accounts.map((a) => chain.balances.get(address(a)))

    if (chain.supply < 0n || balances.some((units) => units === undefined || units < 0n)) {
      return 'invalid inventory'
    }

    return chain
  }

  async function limited<T>(pin: Checkpoint, work: () => Promise<T>) {
    if (holderReads >= maxHolderReads) return { state: 'busy' as const, pin }

    holderReads++

    try {
      return await work()
    } finally {
      holderReads--
    }
  }

  /**
   * One page of every holder at `at`, by address, with balances read at that block hash. The
   * report's bounded list and totals are unchanged; a page never feeds any total.
   */
  function directory(at: Checkpoint, after: Address | null) {
    return limited(at, async () => {
      const page = await holderDirectoryPage(db, d, at, after)

      if (page.state !== 'indexed') return { ...page, pin: at }

      const accounts = page.holders.map((h) => address(h.wallet))
      const chain = await pinned(at, accounts)

      if (typeof chain === 'string') return { state: chain, pin: at }

      const holdings = page.holders.map((h) => ({
        wallet: h.wallet,
        role: roleOf(h.wallet, h.registered),
        units: String(chain.balances.get(address(h.wallet))!),
      }))
      return {
        state: 'available' as const,
        pin: at,
        latest: page.latest,
        total: page.total,
        offset: page.before,
        holdings,
        next: page.next,
        supplyUnits: String(chain.supply),
      }
    })
  }

  /**
   * The balance of every holder at `pin`, read page by page through the directory: the whole
   * set the report's bounded list may truncate. Bounded by `pagesMax` and an aggregate monotonic
   * deadline so a cursor bug or oversized directory fails fast rather than hanging startup (TS-03).
   */
  async function holderTotal(
    pin: Checkpoint,
    options?: { pagesMax?: number; deadlineMs?: number; clock?: Pick<Clock, 'monotonic'> },
  ) {
    const pagesMax = options?.pagesMax ?? holderPagesMax
    const deadlineMs = options?.deadlineMs ?? holderTotalDeadlineMs
    const timer = options?.clock ?? clock
    const deadline = timer ? timer.monotonic() + deadlineMs : null
    let after: Address | null = null
    let units = 0n

    for (let pageCount = 0; pageCount < pagesMax; pageCount++) {
      if (deadline !== null && timer!.monotonic() > deadline) {
        throw new Error('Holder directory deadline exceeded')
      }

      const page = await holderDirectoryPage(db, d, pin, after)

      if (page.state !== 'indexed') return { state: page.state }

      const accounts = page.holders.map((h) => address(h.wallet))
      const chain = await pinned(pin, accounts)

      if (typeof chain === 'string') return { state: chain }

      for (const a of accounts) units += chain.balances.get(a)!

      if (page.next && after && page.next <= after) {
        throw new Error('Non-monotonic holder directory cursor')
      }

      after = page.next

      if (!after) return { state: 'available' as const, units }
    }

    throw new Error('Holder directory page limit exceeded')
  }

  /** One holder's balance, role and the supply, all at `pin`; never a latest-state read. */
  function balance(wallet: Address, pin: Checkpoint) {
    const owner = address(wallet)
    return limited(pin, async () => {
      if (VirtualAddress.isVirtual(owner)) return { state: 'virtual' as const, pin }

      const role = roleOf(owner, await registeredWallet(db, owner))
      const chain = await pinned(pin, [owner])

      if (typeof chain === 'string') return { state: chain, pin, role }

      return {
        state: 'available' as const,
        pin,
        role,
        units: String(chain.balances.get(owner)!),
        supplyUnits: String(chain.supply),
      }
    })
  }

  // At most one bounded portfolio read per operator service; concurrent refreshes share it.
  let inFlight: ReturnType<typeof build> | undefined
  const report = () =>
    (inFlight ??= build().finally(() => {
      inFlight = undefined
    }))
  const pool = () => read.pool?.(d) ?? Promise.resolve(null)
  return Object.assign(report, { directory, balance, pool, holderTotal })
}

export type Report = Awaited<ReturnType<ReturnType<typeof createReport>>>

/** Pinned holder reads beside the report: the address directory and one holder's balance. */
export type HolderReads = Pick<ReturnType<typeof createReport>, 'directory' | 'balance'>

/** Holder reads a report may lack: each absent or undefined. */
export type SomeHolderReads = { [K in keyof HolderReads]?: HolderReads[K] | undefined }
export type HolderDirectory = Awaited<ReturnType<HolderReads['directory']>>
export type HolderBalance = Awaited<ReturnType<HolderReads['balance']>>
