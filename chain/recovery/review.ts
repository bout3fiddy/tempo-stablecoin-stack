import { Abis, Addresses } from 'viem/tempo'
import { chainSnapshot, type Client, type Snapshot } from '../deploy/network.ts'
import type { Clock } from '../../shared/runtime/index.ts'
import {
  prepareReplacement,
  requireRecovery,
  type Owners,
  type LimitedKey,
  type Window,
  type FeeTerms,
} from './plan.ts'
import { verifyConfig, verifyRetiredKey } from './state.ts'

// Supply token, cap and identities from trusted service state, not the requester.
export async function reviewReplacement(
  client: Client,
  clock: Pick<Clock, 'now'>,
  owners: Owners,
  grant: LimitedKey,
  window: Window,
  fee: FeeTerms,
) {
  const head = await chainSnapshot(client, clock)
  return reviewReplacementAt(client, head, owners, grant, window, fee)
}

export async function reviewReplacementAt(
  client: Client,
  head: Snapshot,
  owners: Owners,
  grant: LimitedKey,
  window: Window,
  fee: FeeTerms,
) {
  requireRecovery(
    BigInt(window.validAfter) <= head.timestamp,
    'Recovery review outside the native time window',
  )
  requireRecovery(
    head.timestamp < BigInt(window.validBefore),
    'Recovery review outside the native time window',
  )
  const plan = prepareReplacement(owners, grant, window, fee)
  const blockNumber = head.number
  const [native, decimals, currency, nonce] = await Promise.all([
    client.readContract({
      address: Addresses.tip20Factory,
      abi: Abis.tip20Factory,
      functionName: 'isTIP20',
      args: [grant.token],
      blockNumber,
    }),
    client.readContract({
      address: grant.token,
      abi: Abis.tip20,
      functionName: 'decimals',
      blockNumber,
    }),
    client.readContract({
      address: grant.token,
      abi: Abis.tip20,
      functionName: 'currency',
      blockNumber,
    }),
    client.getTransactionCount({ address: owners.a, blockNumber }),
    verifyConfig(client, owners.a, blockNumber, plan.currentConfig),
    verifyRetiredKey(client, owners.a, blockNumber),
  ])
  requireRecovery(native, 'Token or nonce mismatch at finalized review')
  requireRecovery(decimals === 6, 'Token or nonce mismatch at finalized review')
  requireRecovery(currency === 'USD', 'Token or nonce mismatch at finalized review')
  requireRecovery(BigInt(nonce) === fee.nonce, 'Token or nonce mismatch at finalized review')
  const canonical = await client.getBlock({ blockNumber })
  requireRecovery(canonical.hash === head.hash, 'Finalized review head changed')
  return plan
}
