import type { Hex } from 'viem'
import type { Client } from '../../chain/deploy/network.ts'
import { successfulInclusion } from '../../chain/recovery/inclusion.ts'
import { requireBridge } from './protocol.ts'

export type SourceLink = {
  transactionHash: Hex
  settled: Hex
  anchor: { hash: Hex; number: bigint }
}

// Activation can observe a later finalized block than settlement. Verify both coordinates on
// the canonical chain by number; looking up a block by its asserted hash would accept a fork.
export async function verifySourceAnchor(client: Client, head: bigint, link: SourceLink) {
  const { anchor, settled, transactionHash } = link
  requireBridge(anchor.number >= 0n)
  requireBridge(anchor.number <= head)
  const [{ receipt }, block] = await Promise.all([
    successfulInclusion(client, head, transactionHash),
    client.getBlock({ blockNumber: anchor.number }),
  ])
  requireBridge(receipt.blockHash === settled)
  requireBridge(receipt.blockNumber <= anchor.number)
  requireBridge(block.number === anchor.number)
  requireBridge(block.hash === anchor.hash)
}
