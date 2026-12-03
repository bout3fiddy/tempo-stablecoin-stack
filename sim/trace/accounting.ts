// Deterministic MintRedemptionAccounting trace observer for real DST runs (sim/workload/world.ts).
//
// Observes committed PostgreSQL state immediately after each COMMIT and on-chain block transitions
// immediately after each simulated Tempo block is produced, cross-checking every tracked balance,
// supply, and cash position against ground truth from PostgreSQL and block.world. Emits canonical
// NDJSON records for pure-TLC trace validation against tla/trace/MintRedemptionAccountingTrace.tla.
import { Client as PgClient } from 'pg'
import { decodeEventLog, zeroAddress, type Address, type Hex } from 'viem'
import { Abis, Addresses } from 'viem/tempo'
import { requireThat } from '../../chain/deploy/network.ts'
import { controllerAbi } from '../../chain/protocol.ts'
import type { Block } from '../chain/chain.ts'
import { internallyAsync } from '../guard.ts'
import type { Cluster } from '../storage.ts'
import type { WorkloadObserver } from '../workload/world.ts'

const CENT_UNITS = 10_000n
const FEE_MANAGER = Addresses.feeManager.toLowerCase() as Address
const ZERO = zeroAddress.toLowerCase() as Address

export const TRACE_CALL_CAP = 100_000_000
export const TRACE_SUPPLY_CAP = 2_000_000_000
export const TRACE_MAX_REVERTS = 3

export type DepState =
  | 'none'
  | 'funded'
  | 'minted_unposted'
  | 'settled'
  | 'quarantined'
  | 'refunded'
export type AppState = 'none' | 'burned_unsettled' | 'payable' | 'paid_unlinked' | 'settled'
export type DirState = 'none' | 'burned' | 'paid'

export type TraceAction =
  | 'Init'
  | 'CreateDeposit'
  | 'MintOnChainSuccess'
  | 'MintOnChainRevert'
  | 'PostMint'
  | 'TransferBetweenWallets'
  | 'PayFeeToFeeManager'
  | 'AppRedeemOnChain'
  | 'SettleRedemption'
  | 'BankPayCommit'
  | 'LinkPayoutReceipt'
  | 'DirectRedeemOnChain'
  | 'AdvancePin'

export interface RawStep {
  action: TraceAction
  args: Record<string, string | number>
  headBlock: number
  pinBlock: number
  totalSupply: bigint
  feeManagerBal: bigint
  cash: bigint
  totalDeposited: bigint
  totalPaidOut: bigint
  bal: Map<string, bigint>
  depState: Map<number, DepState>
  appState: Map<number, AppState>
  dirState: Map<number, DirState>
}

export interface TraceMeta {
  kind: 'meta'
  spec: 'MintRedemptionAccounting'
  seed: string
  crashes: boolean
  dbFaults: boolean
  callCap: number
  supplyCap: number
  maxDeposits: number
  maxAppRedeems: number
  maxDirectRedeems: number
  maxReverts: number
  wallets: string[]
  walletMap: Record<string, string>
  steps: number
  actionCounts: Record<string, number>
}

export interface TraceStepRecord {
  kind: 'step'
  seq: number
  action: TraceAction
  args: Record<string, string | number>
  state: {
    headBlock: number
    pinBlock: number
    totalSupply: number
    feeManagerBal: number
    cash: number
    totalDeposited: number
    totalPaidOut: number
    bal: Record<string, number>
    depState: Record<string, DepState>
    appState: Record<string, AppState>
    dirState: Record<string, DirState>
  }
}

interface DepositRow {
  id: string
  owner: string
  reference: string
  units: string
  posted: boolean
  reverts: number
  quarantined: boolean
}

interface PayableRow {
  id: string
  owner: string
  reference: string
  units: string
  paid: boolean
  linked: boolean
}

const lower = (s: string) => s.toLowerCase()

function toSafeInt(value: bigint, label: string): number {
  requireThat(value >= 0n, `${label} must be non-negative`)
  requireThat(value <= BigInt(TRACE_SUPPLY_CAP), `${label} exceeds TLC 32-bit trace cap`)
  return Number(value)
}

function decodeTxLogs(
  tx: Block['txs'][number],
  token: string,
  controller: string,
): {
  minted: { ref: string; to: string; units: bigint }[]
  redeemed: { ref: string; from: string; units: bigint }[]
  transfers: { from: string; to: string; units: bigint }[]
} {
  const minted: { ref: string; to: string; units: bigint }[] = []
  const redeemed: { ref: string; from: string; units: bigint }[] = []
  const transfers: { from: string; to: string; units: bigint }[] = []

  for (const log of tx.logs) {
    const emitter = lower(log.address)
    const topics = log.topics as [Hex, ...Hex[]]

    if (emitter === controller) {
      const decoded = decodeEventLog({ abi: controllerAbi, topics, data: log.data })

      if (decoded.eventName === 'Minted') {
        const a = decoded.args as { ref: Hex; account: Address; units: bigint }
        minted.push({ ref: lower(a.ref), to: lower(a.account), units: a.units })
      } else if (decoded.eventName === 'Redeemed') {
        const a = decoded.args as { ref: Hex; account: Address; units: bigint }
        redeemed.push({ ref: lower(a.ref), from: lower(a.account), units: a.units })
      }
    } else if (emitter === token) {
      try {
        const decoded = decodeEventLog({ abi: Abis.tip20, topics, data: log.data })

        if (decoded.eventName === 'Transfer') {
          const a = decoded.args as { from: Address; to: Address; amount: bigint }
          transfers.push({ from: lower(a.from), to: lower(a.to), units: a.amount })
        }
      } catch {
        // Ignore non-Transfer TIP-20 logs such as Approval or TransferWithMemo.
      }
    }
  }

  return { minted, redeemed, transfers }
}

/**
 * Observes a real DST run at PostgreSQL COMMIT and Tempo block boundaries, cross-checking every
 * transition against real database and chain state and formatting canonical NDJSON for TLC.
 */
export class AccountingTracer implements WorkloadObserver {
  #client: PgClient | undefined
  #chainId = 0
  #token = ''
  #controller = ''
  #sponsor = ''
  #ready = false
  #processedBlocks = 0

  #headBlock = 1
  #pinBlock = 1
  #lastRealPin = 0n
  #totalSupply = 0n
  #feeManagerBal = 0n
  #cash = 0n
  #totalDeposited = 0n
  #totalPaidOut = 0n

  readonly #bal = new Map<string, bigint>()
  readonly #wallets = new Set<string>()
  readonly #realBlockOf = new Map<number, bigint>([[1, 0n]])

  #depSeq = 0
  readonly #depByOp = new Map<string, number>()
  readonly #depByRef = new Map<string, number>()
  readonly #depState = new Map<number, DepState>()
  readonly #depAmt = new Map<number, bigint>()
  readonly #depReverts = new Map<number, number>()

  #appSeq = 0
  readonly #appByKey = new Map<string, number>()
  readonly #appByOp = new Map<string, number>()
  readonly #appState = new Map<number, AppState>()
  readonly #appAmt = new Map<number, bigint>()

  readonly #dirState = new Map<number, DirState>()
  readonly #steps: RawStep[] = []

  async attach(context: {
    cluster: Cluster
    database: string
    chainId: number
    token: Address
    controller: Address
    sponsor: Address
  }): Promise<void> {
    requireThat(!this.#client, 'AccountingTracer already attached')
    this.#chainId = context.chainId
    this.#token = lower(context.token)
    this.#controller = lower(context.controller)
    this.#sponsor = lower(context.sponsor)
    this.#wallets.add(this.#sponsor)
    const client = new PgClient({
      connectionString: context.cluster.connectionString(context.database),
    })
    await internallyAsync(() => client.connect())
    this.#client = client
    this.#record('Init', {})
  }

  async close(): Promise<void> {
    const client = this.#client
    this.#client = undefined

    if (client) await client.end()
  }

  onBlocks(blocks: readonly Block[]): void {
    requireThat(this.#token.length > 0, 'AccountingTracer not attached')

    for (; this.#processedBlocks < blocks.length; this.#processedBlocks++) {
      const block = blocks[this.#processedBlocks]!

      for (const tx of block.txs) this.#applyTx(block.number, tx)

      this.#verifyChainWorld(block)
    }
  }

  async onCommit(): Promise<void> {
    const client = this.#client

    if (!client) return

    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')

    try {
      if (!this.#ready) {
        const check = await client.query<{ ready: boolean }>(
          "SELECT to_regclass('public.burn_payables') IS NOT NULL AS ready",
        )
        this.#ready = Boolean(check.rows[0]?.ready)

        if (!this.#ready) {
          await client.query('COMMIT')
          return
        }
      }

      await this.#syncPostgres(client)
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      throw error
    }
  }

  /** Serializes canonical NDJSON lines (1 meta header + N step records) for TLC validation. */
  toNdjson(meta: { seed: bigint; crashes: boolean; dbFaults: boolean }): string {
    requireThat(this.#steps.length > 0, 'Trace must contain at least Init')
    const sortedAddresses = [...this.#wallets].sort()
    const addrToLabel = new Map<string, string>()
    const walletMap: Record<string, string> = {}

    for (let i = 0; i < sortedAddresses.length; i++) {
      const addr = sortedAddresses[i]!
      const label = addr === this.#sponsor ? 'sponsor' : `w${i + 1}`
      addrToLabel.set(addr, label)
      walletMap[label] = addr
    }

    const walletLabels = [...addrToLabel.values()].sort()
    const actionCounts: Record<string, number> = {}

    for (const s of this.#steps) actionCounts[s.action] = (actionCounts[s.action] ?? 0) + 1

    const header: TraceMeta = {
      kind: 'meta',
      spec: 'MintRedemptionAccounting',
      seed: String(meta.seed),
      crashes: meta.crashes,
      dbFaults: meta.dbFaults,
      callCap: TRACE_CALL_CAP,
      supplyCap: TRACE_SUPPLY_CAP,
      maxDeposits: this.#depSeq,
      maxAppRedeems: this.#appSeq,
      maxDirectRedeems: 0,
      maxReverts: TRACE_MAX_REVERTS,
      wallets: walletLabels,
      walletMap,
      steps: this.#steps.length,
      actionCounts,
    }
    const lines = [JSON.stringify(header)]

    for (let i = 0; i < this.#steps.length; i++) {
      const record = this.#formatStep(i + 1, this.#steps[i]!, addrToLabel, walletLabels)
      lines.push(JSON.stringify(record))
    }

    return `${lines.join('\n')}\n`
  }

  #applyTx(blockNumber: bigint, tx: Block['txs'][number]): void {
    const { minted, redeemed, transfers } = decodeTxLogs(tx, this.#token, this.#controller)

    if (tx.status === 'success') {
      for (const m of minted) this.#onMintSuccess(blockNumber, m.ref, m.to, m.units)

      for (const r of redeemed) this.#onRedeemSuccess(blockNumber, r.ref, r.from, r.units)

      for (const t of transfers) this.#onTransfer(t.from, t.to, t.units)

      return
    }

    // Reverted transactions still transfer TIP-20 fees to FeeManager when feeToken is demoUSD.
    for (const t of transfers) {
      if (t.to === FEE_MANAGER && t.units > 0n) this.#onFee(t.from, t.units)
    }
  }

  #onMintSuccess(blockNumber: bigint, ref: string, to: string, units: bigint): void {
    const d = this.#depByRef.get(ref)
    requireThat(d !== undefined, `On-chain Minted ref ${ref} has no committed CreateDeposit`)
    requireThat(this.#depState.get(d) === 'funded', `Deposit ${d} not in funded state before mint`)
    requireThat(this.#depAmt.get(d) === units, `Mint units mismatch for deposit ${d}`)
    this.#wallets.add(to)
    this.#headBlock += 1
    this.#realBlockOf.set(this.#headBlock, blockNumber)
    this.#bal.set(to, (this.#bal.get(to) ?? 0n) + units)
    this.#totalSupply += units
    this.#depState.set(d, 'minted_unposted')
    this.#record('MintOnChainSuccess', { d })
  }

  #onRedeemSuccess(blockNumber: bigint, ref: string, from: string, units: bigint): void {
    const key = `${from}:${ref}`
    requireThat(!this.#appByKey.has(key), `Duplicate on-chain Redeemed for ${key}`)
    const r = ++this.#appSeq
    this.#appByKey.set(key, r)
    this.#appAmt.set(r, units)
    this.#wallets.add(from)
    this.#headBlock += 1
    this.#realBlockOf.set(this.#headBlock, blockNumber)
    const before = this.#bal.get(from) ?? 0n
    requireThat(before >= units, `Redeem exceeds tracked balance for ${from}`)
    this.#bal.set(from, before - units)
    this.#totalSupply -= units
    this.#appState.set(r, 'burned_unsettled')
    this.#record('AppRedeemOnChain', { r, w: from, amt: toSafeInt(units, 'redeem units') })
  }

  #onTransfer(from: string, to: string, units: bigint): void {
    if (units === 0n || from === ZERO || to === ZERO || to === this.#controller) return

    if (to === FEE_MANAGER) {
      this.#onFee(from, units)
      return
    }

    if (from === to) return

    this.#wallets.add(from)
    this.#wallets.add(to)
    const before = this.#bal.get(from) ?? 0n
    requireThat(before >= units, `Transfer exceeds tracked balance for ${from}`)
    this.#bal.set(from, before - units)
    this.#bal.set(to, (this.#bal.get(to) ?? 0n) + units)
    this.#record('TransferBetweenWallets', {
      from,
      to,
      amt: toSafeInt(units, 'transfer units'),
    })
  }

  #onFee(payer: string, units: bigint): void {
    this.#wallets.add(payer)
    const before = this.#bal.get(payer) ?? 0n
    requireThat(before >= units, `Fee debit exceeds tracked balance for ${payer}`)
    this.#bal.set(payer, before - units)
    this.#feeManagerBal += units
    this.#record('PayFeeToFeeManager', { payer, amt: toSafeInt(units, 'fee units') })
  }

  #verifyChainWorld(block: Block): void {
    const world = block.world
    const realSupply = world.totalSupply(this.#token as Address)
    requireThat(
      this.#totalSupply === realSupply,
      `Block ${block.number} supply drift: shadow=${this.#totalSupply} chain=${realSupply}`,
    )
    const realFee = world.balance(this.#token as Address, FEE_MANAGER)
    requireThat(
      this.#feeManagerBal === realFee,
      `Block ${block.number} feeManager drift: shadow=${this.#feeManagerBal} chain=${realFee}`,
    )

    for (const addr of this.#wallets) {
      const tracked = this.#bal.get(addr) ?? 0n
      const actual = world.balance(this.#token as Address, addr as Address)
      requireThat(
        tracked === actual,
        `Block ${block.number} balance drift for ${addr}: shadow=${tracked} chain=${actual}`,
      )
    }
  }

  async #syncPostgres(client: PgClient): Promise<void> {
    const posRes = await client.query<{ cents: string }>('SELECT cents::text FROM cash_position')
    const depRes = await client.query<DepositRow>(
      `SELECT o.id, o.owner, o.reference, o.units::text,
              f.minted_event_id IS NOT NULL AS posted,
              (SELECT count(*)::int FROM issuance_attempts ia
               JOIN signed_attempts sa ON sa.id = ia.attempt_id
               WHERE ia.operation_id = o.id AND sa.state = 'reverted'
                 AND sa.closed_at IS NOT NULL) AS reverts,
              EXISTS (SELECT 1 FROM incompatible_funding inf
                      WHERE inf.operation_id = o.id) AS quarantined
       FROM funded_obligations f
       JOIN operations o ON o.id = f.operation_id
       ORDER BY o.created_at, o.id`,
    )
    const payRes = await client.query<PayableRow>(
      `SELECT o.id, o.owner, o.reference, o.units::text,
              p.receipt_id IS NOT NULL AS linked,
              EXISTS (SELECT 1 FROM bank_movements b
                      WHERE b.operation_id = o.id AND b.kind = 'redemption') AS paid
       FROM burn_payables p
       JOIN operations o ON o.id = p.operation_id
       ORDER BY o.created_at, o.id`,
    )
    const curRes = await client.query<{ block: string }>(
      `SELECT block_number::text AS block FROM scan_cursors
       WHERE chain_id = $1 AND emitter = $2 AND stream = 'settlement'`,
      [this.#chainId, this.#controller],
    )

    for (const row of depRes.rows) this.#syncDepositRow(row)

    for (const row of payRes.rows) this.#syncPayableRow(row)

    const pinRow = curRes.rows[0]

    if (pinRow) this.#syncSettlementPin(BigInt(pinRow.block))

    const realCash = BigInt(posRes.rows[0]?.cents ?? '0') * CENT_UNITS
    requireThat(
      this.#cash === realCash,
      `Cash position drift after COMMIT: shadow=${this.#cash} db=${realCash}`,
    )
  }

  #syncDepositRow(row: DepositRow): void {
    let d = this.#depByOp.get(row.id)

    if (d === undefined) {
      d = ++this.#depSeq
      const units = BigInt(row.units)
      const owner = lower(row.owner)
      this.#depByOp.set(row.id, d)
      this.#depByRef.set(lower(row.reference), d)
      this.#depAmt.set(d, units)
      this.#depReverts.set(d, 0)
      this.#wallets.add(owner)
      this.#cash += units
      this.#totalDeposited += units
      this.#depState.set(d, 'funded')
      this.#record('CreateDeposit', { d, w: owner, amt: toSafeInt(units, 'deposit units') })
    }

    const prevReverts = this.#depReverts.get(d) ?? 0

    for (let k = prevReverts + 1; k <= row.reverts; k++) {
      this.#depReverts.set(d, k)

      if (k >= TRACE_MAX_REVERTS || row.quarantined) this.#depState.set(d, 'quarantined')

      this.#record('MintOnChainRevert', { d })
    }

    if (row.posted && this.#depState.get(d) === 'minted_unposted') {
      this.#depState.set(d, 'settled')
      this.#record('PostMint', { d })
    }
  }

  #syncPayableRow(row: PayableRow): void {
    let r = this.#appByOp.get(row.id)

    if (r === undefined) {
      const key = `${lower(row.owner)}:${lower(row.reference)}`
      r = this.#appByKey.get(key)
      requireThat(r !== undefined, `burn_payables row ${row.id} has no matching on-chain Redeemed`)
      requireThat(this.#appState.get(r) === 'burned_unsettled', `Redemption ${r} already settled`)
      this.#appByOp.set(row.id, r)
      this.#appState.set(r, 'payable')
      this.#record('SettleRedemption', { r })
    }

    if (row.paid && this.#appState.get(r) === 'payable') {
      const units = this.#appAmt.get(r)!
      requireThat(this.#cash >= units, `BankPayCommit exceeds cash for redemption ${r}`)
      this.#cash -= units
      this.#totalPaidOut += units
      this.#appState.set(r, 'paid_unlinked')
      this.#record('BankPayCommit', { r })
    }

    if (row.linked && this.#appState.get(r) === 'paid_unlinked') {
      this.#appState.set(r, 'settled')
      this.#record('LinkPayoutReceipt', { r })
    }
  }

  #syncSettlementPin(realPin: bigint): void {
    if (realPin <= this.#lastRealPin) return

    let targetPin = this.#pinBlock

    for (let h = this.#pinBlock + 1; h <= this.#headBlock; h++) {
      const blockNum = this.#realBlockOf.get(h)

      if (blockNum !== undefined && blockNum <= realPin) targetPin = h
    }

    while (this.#pinBlock < targetPin) {
      this.#pinBlock += 1
      this.#record('AdvancePin', {})
    }

    this.#lastRealPin = realPin
  }

  #record(action: TraceAction, args: Record<string, string | number>): void {
    this.#steps.push({
      action,
      args,
      headBlock: this.#headBlock,
      pinBlock: this.#pinBlock,
      totalSupply: this.#totalSupply,
      feeManagerBal: this.#feeManagerBal,
      cash: this.#cash,
      totalDeposited: this.#totalDeposited,
      totalPaidOut: this.#totalPaidOut,
      bal: new Map(this.#bal),
      depState: new Map(this.#depState),
      appState: new Map(this.#appState),
      dirState: new Map(this.#dirState),
    })
  }

  #formatStep(
    seq: number,
    step: RawStep,
    addrToLabel: Map<string, string>,
    walletLabels: string[],
  ): TraceStepRecord {
    const mapAddr = (v: string | number) =>
      typeof v === 'string' && addrToLabel.has(v) ? addrToLabel.get(v)! : v
    const args: Record<string, string | number> = {}

    for (const [k, v] of Object.entries(step.args)) args[k] = mapAddr(v)

    const bal: Record<string, number> = {}

    for (const label of walletLabels) bal[label] = 0

    for (const [addr, amount] of step.bal) {
      const label = addrToLabel.get(addr)
      requireThat(label !== undefined, `Unmapped wallet address ${addr}`)
      bal[label] = toSafeInt(amount, `bal[${label}]`)
    }

    const depState: Record<string, DepState> = {}

    for (let d = 1; d <= this.#depSeq; d++) depState[String(d)] = step.depState.get(d) ?? 'none'

    const appState: Record<string, AppState> = {}

    for (let r = 1; r <= this.#appSeq; r++) appState[String(r)] = step.appState.get(r) ?? 'none'

    const dirState: Record<string, DirState> = {}
    return {
      kind: 'step',
      seq,
      action: step.action,
      args,
      state: {
        headBlock: step.headBlock,
        pinBlock: step.pinBlock,
        totalSupply: toSafeInt(step.totalSupply, 'totalSupply'),
        feeManagerBal: toSafeInt(step.feeManagerBal, 'feeManagerBal'),
        cash: toSafeInt(step.cash, 'cash'),
        totalDeposited: toSafeInt(step.totalDeposited, 'totalDeposited'),
        totalPaidOut: toSafeInt(step.totalPaidOut, 'totalPaidOut'),
        bal,
        depState,
        appState,
        dirState,
      },
    }
  }
}
