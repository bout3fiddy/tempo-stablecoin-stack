import type { Address, Hex, Log } from 'viem'
import type { Sql } from '../../db/index.ts'
import type { Client } from '../../chain/deploy/network.ts'
import type { IssuerPolicy, FundedMint } from '../submission/outbox.ts'

export interface Deployment extends IssuerPolicy {
  token: Address
  sponsor: Address
  startBlock: bigint
  feeSymbol: string
}
export interface Hooks {
  afterCreditBeforeJob?(id: string): Promise<void>
  afterBindBeforeSubmit?(id: string): Promise<void>
  afterFinalityBeforeSettlement?(id: string): Promise<void>
  beforeCursorCommit?(): Promise<void>
}
export type MintTerms = Pick<FundedMint, 'ref' | 'recipient' | 'units'> & { memo?: Hex }
export type Receipt = Awaited<ReturnType<Client['getTransactionReceipt']>>
export interface HistorySource {
  block(height: bigint): Promise<{
    number: bigint
    hash: Hex
    parentHash: Hex
    timestamp: bigint
    transactions: readonly Hex[]
  }>
  count(hash: Hex): Promise<number>
  nonce(sender: Address, key: bigint, height: bigint): Promise<bigint>
}
export interface ReceiptSource {
  history?: HistorySource
  chainId(): Promise<number>
  head(): Promise<bigint>
  blockHash(height: bigint): Promise<Hex>
  receipt(hash: Hex): Promise<Receipt | null>
}

// 06 runs inside the page transaction. A callback may open a verified payable, never call bank.pay.
export interface BurnConsumer {
  onCanonicalBurn(tx: Sql, receipt: Receipt, candidate: Log): Promise<void>
}
