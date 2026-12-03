import type { Address } from 'viem'
import { controllerAbi, operationRef } from '../protocol.ts'
import type { Client } from './network.ts'
import type { TokenUnits } from '../../shared/units.ts'

// eth_call only. Exercise both the real native caller and the recipient's policy at this block.
export async function simulateMint(
  client: Client,
  blockNumber: bigint,
  controller: Address,
  issuer: Address,
  depositId: string,
  recipient: Address,
  units: TokenUnits,
) {
  const ref = operationRef(controller, 'deposit', depositId)
  await client.simulateContract({
    blockNumber,
    account: issuer,
    address: controller,
    abi: controllerAbi,
    functionName: 'mint',
    args: [ref, recipient, units],
  })
  return ref
}
