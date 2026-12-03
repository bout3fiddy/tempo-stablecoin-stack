import { TransactionReceiptNotFoundError, type Hex } from 'viem'
import type { Client } from '../deploy/network.ts'
import { check, Stop } from './policy.ts'

export async function lookupReceipt(client: Client, hash: Hex) {
  try {
    const r = await client.getTransactionReceipt({ hash })
    check(r && r.transactionHash === hash, 'Unexpected receipt identity')
    return r
  } catch (e) {
    if (e instanceof TransactionReceiptNotFoundError) return null

    if (e instanceof Stop) throw e

    throw new Stop('Receipt lookup failed: RPC unavailable or invalid response; do not send')
  }
}

export async function canonicalReceipt(client: Client, height: bigint, hash: Hex) {
  const r = await lookupReceipt(client, hash)
  check(r, 'Receipt not found: verify again; absence alone does not permit replacement')
  check(r.blockNumber <= height, 'Receipt pending finality: wait and verify')
  const block = await client.getBlock({ blockNumber: r.blockNumber }).catch(() => {
    throw new Stop('Receipt block lookup failed: check RPC; do not send')
  })
  check(block.hash === r.blockHash, 'Noncanonical receipt: reconcile')
  check(r.status !== 'reverted', 'Finalized transaction reverted: reconcile; do not retry')
  check(r.status === 'success', 'Unknown receipt status')
  return r
}
