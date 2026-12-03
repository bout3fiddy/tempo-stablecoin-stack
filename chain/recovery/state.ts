import { AccountConfig } from 'ox/tempo'
import { isAddressEqual, zeroAddress, zeroHash, type Address } from 'viem'
import { Abis, Addresses, Selectors } from 'viem/tempo'
import type { Client } from '../deploy/network.ts'
import { requireRecovery, type LimitedKey } from './plan.ts'

export async function verifyConfig(
  client: Client,
  account: Address,
  blockNumber: bigint,
  config: AccountConfig.Config | null,
) {

  // Unlike getConfigCommitment's zero-data fallback, an absent precompile must fail enrollment.
  const [commitment, primitiveRoot] = await Promise.all([
    client.readContract({
      address: Addresses.configurableAccount,
      abi: Abis.configurableAccount,
      functionName: 'getConfigCommitment',
      args: [account],
      blockNumber,
    }),
    client.readContract({
      address: Addresses.accountKeychain,
      abi: Abis.accountKeychain,
      functionName: 'isAdminKey',
      args: [account, account],
      blockNumber,
    }),
  ])
  requireRecovery(
    commitment === (config ? AccountConfig.getCommitment(config) : zeroHash),
    'Unexpected configurable account commitment',
  )
  requireRecovery(primitiveRoot === (config === null), 'Unexpected primitive root authority')

  if (config && !config.owners.some(({ owner }) => isAddressEqual(owner, account))) {
    await verifyRetiredKey(client, account, blockNumber)
  }
}

// Check only A's known native key identity. Other keys and token allowances are independent.
export async function verifyRetiredKey(client: Client, account: Address, blockNumber: bigint) {
  const key = await client.readContract({
    address: Addresses.accountKeychain,
    abi: Abis.accountKeychain,
    functionName: 'getKey',
    args: [account, account],
    blockNumber,
  })

  if (isAddressEqual(key.keyId, zeroAddress)) return

  requireRecovery(isAddressEqual(key.keyId, account), 'Wrong retired key identity')

  if (key.isRevoked) return

  const block = await client.getBlock({ blockNumber })
  requireRecovery(key.expiry > 0n, 'Retired key remains active')
  requireRecovery(key.expiry <= block.timestamp, 'Retired key remains active')
}

export async function verifyRevokedKey(
  client: Client,
  account: Address,
  b: Address,
  blockNumber: bigint,
) {
  const read = {
    address: Addresses.accountKeychain,
    abi: Abis.accountKeychain,
    args: [account, b],
    blockNumber,
  } as const
  const [key, admin] = await Promise.all([
    client.readContract({ ...read, functionName: 'getKey' }),
    client.readContract({ ...read, functionName: 'isAdminKey' }),
  ])
  requireRecovery(key.isRevoked, 'Wrapped B not revoked')
  requireRecovery(!admin, 'Wrapped B not revoked')
}

export async function verifyLimitedKey(
  client: Client,
  account: Address,
  grant: LimitedKey,
  expiry: bigint,
  remainingUnits: bigint | null,
  blockNumber: bigint,
) {
  const read = {
    address: Addresses.accountKeychain,
    abi: Abis.accountKeychain,
    blockNumber,
  } as const
  const args = [account, grant.b] as const
  const [key, admin, [scoped, calls], [remaining, periodEnd]] = await Promise.all([
    client.readContract({ ...read, functionName: 'getKey', args }),
    client.readContract({ ...read, functionName: 'isAdminKey', args }),
    client.readContract({ ...read, functionName: 'getAllowedCalls', args }),
    client.readContract({
      ...read,
      functionName: 'getRemainingLimitWithPeriod',
      args: [...args, grant.token],
    }),
  ])
  requireRecovery(!admin, 'Unexpected access-key authority')
  requireRecovery(isAddressEqual(key.keyId, grant.b), 'Unexpected access-key authority')
  requireRecovery(key.signatureType === 2, 'Unexpected access-key authority')
  requireRecovery(key.enforceLimits, 'Unexpected access-key authority')
  requireRecovery(!key.isRevoked, 'Unexpected access-key authority')
  requireRecovery(key.expiry === expiry, 'Unexpected access-key authority')
  const [call] = calls
  requireRecovery(scoped, 'Unexpected B call scope')
  requireRecovery(calls.length === 1, 'Unexpected B call scope')
  requireRecovery(call, 'Unexpected B call scope')
  requireRecovery(isAddressEqual(call.target, grant.token), 'Unexpected B call scope')
  requireRecovery(call.selectorRules.length === 1, 'Unexpected B call scope')
  requireRecovery(
    call.selectorRules[0]?.selector === Selectors.tip20.transfer,
    'Unexpected B call scope',
  )
  requireRecovery(call.selectorRules[0].recipients.length === 0, 'Unexpected B call scope')
  requireRecovery(
    remainingUnits === null || remaining === remainingUnits,
    'Unexpected B cumulative budget',
  )
  requireRecovery(remaining >= 0n, 'Unexpected B cumulative budget')
  requireRecovery(remaining <= grant.capUnits, 'Unexpected B cumulative budget')
  requireRecovery(periodEnd === 0n, 'Unexpected B cumulative budget')
}
