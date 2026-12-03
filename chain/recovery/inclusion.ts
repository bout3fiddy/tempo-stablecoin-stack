import type { Hex } from 'viem'
import type { Client } from '../deploy/network.ts'
import { requireRecovery } from './plan.ts'

type Receipt = Awaited<ReturnType<Client['getTransactionReceipt']>>

// A canonical block hash alone does not prove this transaction was in that block. Use the
// receipt's index, not a range scan. Both successful and reverted packets need fee reconciliation.
export async function inclusionBlock(
  client: Client,
  finalized: bigint,
  hash: Hex,
  receipt: Receipt,
) {
  const { blockNumber, transactionIndex } = receipt
  requireRecovery(blockNumber >= 0n, 'Unfinalized recovery receipt')
  requireRecovery(blockNumber <= finalized, 'Unfinalized recovery receipt')
  const block = await client.getBlock({ blockNumber })
  requireRecovery(block.number === blockNumber, 'noncanonical recovery receipt inclusion')
  requireRecovery(block.hash === receipt.blockHash, 'noncanonical recovery receipt inclusion')
  requireRecovery(receipt.transactionHash === hash, 'noncanonical recovery receipt inclusion')
  requireRecovery(Number.isSafeInteger(transactionIndex), 'noncanonical recovery receipt inclusion')
  requireRecovery(transactionIndex >= 0, 'noncanonical recovery receipt inclusion')
  requireRecovery(
    block.transactions[transactionIndex] === hash,
    'noncanonical recovery receipt inclusion',
  )
  return block
}

export async function successfulInclusion(client: Client, finalized: bigint, hash: Hex) {
  const receipt = await client.getTransactionReceipt({ hash })
  requireRecovery(receipt.status === 'success', 'Unsuccessful recovery receipt')
  const block = await inclusionBlock(client, finalized, hash, receipt)
  return { receipt, block }
}
