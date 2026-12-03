import {
  createPublicClient,
  isAddressEqual,
  keccak256,
  TransactionReceiptNotFoundError,
  zeroHash,
  type Address,
  type Hex,
} from 'viem'
import { http } from 'viem'
import { tempoModerato } from 'viem/chains'
import { Abis, Addresses } from 'viem/tempo'
import { chainSnapshot, type Client } from '../../chain/deploy/network.ts'
import {
  replacement,
  requireRecovery,
  type Owners,
  type LimitedKey,
  type Window,
} from '../../chain/recovery/plan.ts'
import { inclusionBlock } from '../../chain/recovery/inclusion.ts'
import { verifyConfig, verifyLimitedKey } from '../../chain/recovery/state.ts'
import type { RecoveryAuthority } from '../recovery-store/contract.ts'
import type { PrivateTransport } from './transport.ts'

export function moderato(io: PrivateTransport, signal: AbortSignal): Client {
  const url = tempoModerato.rpcUrls.default.http[0]
  return createPublicClient({
    chain: tempoModerato,
    cacheTime: 0,
    transport: http(url, {
      retryCount: 0,
      timeout: 3000,
      maxResponseBodySize: 262144,
      fetchFn: (_url, init) =>
        io.fetch(url, {
          ...init,
          redirect: 'error',
          signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
        }),
    }),
  })
}

export type Installation = Readonly<{
  owners: Owners
  grant: LimitedKey
  window: Window
  hash: Hex
}>

// The journal owns exact sealed bytes. An installation record comes from the authenticated
// enrollment + sealed intent, never the RPC or the request.
export function tempoAuthority(
  io: PrivateTransport,
  load: (wallet: Address, replacement: Hex, signal: AbortSignal) => Promise<Installation>,
) {
  const ports: Pick<
    RecoveryAuthority,
    'receipt' | 'finalizedHeight' | 'blockHash' | 'currentConfig' | 'installedKey' | 'broadcast'
  > = {
    async receipt(hash, signal) {
      try {
        const r = await moderato(io, signal).getTransactionReceipt({ hash })
        requireRecovery(r.transactionHash === hash, 'Unexpected receipt')
        requireRecovery(r.status === 'success' || r.status === 'reverted', 'Unexpected receipt')
        return {
          transactionHash: hash,
          number: r.blockNumber,
          blockHash: r.blockHash,
          status: r.status,
        }
      } catch (error) {
        if (error instanceof TransactionReceiptNotFoundError) return null

        throw new Error('Recovery receipt unavailable')
      }
    },
    async finalizedHeight(signal) {
      const head = await chainSnapshot(moderato(io, signal), io.clock)
      return { chainId: tempoModerato.id, number: head.number }
    },
    async blockHash(height, signal) {
      const block = await moderato(io, signal).getBlock({ blockNumber: height })
      requireRecovery(block.number === height, 'Unexpected canonical block height')
      return block.hash
    },
    async currentConfig(wallet, signal) {
      const client = moderato(io, signal)
      const head = await chainSnapshot(client, io.clock)
      const blockNumber = head.number
      const [commitment, primitive] = await Promise.all([
        client.readContract({
          address: Addresses.configurableAccount,
          abi: Abis.configurableAccount,
          functionName: 'getConfigCommitment',
          args: [wallet],
          blockNumber,
        }),
        client.readContract({
          address: Addresses.accountKeychain,
          abi: Abis.accountKeychain,
          functionName: 'isAdminKey',
          args: [wallet, wallet],
          blockNumber,
        }),
      ])
      requireRecovery(commitment !== zeroHash, 'Missing finalized recovery config')
      requireRecovery(!primitive, 'Missing finalized recovery config')
      const canonical = await client.getBlock({ blockNumber })
      requireRecovery(canonical.hash === head.hash, 'Recovery config block changed')
      return commitment
    },
    async installedKey(wallet, b, blockHash, signal) {
      const trusted = await load(wallet, b, signal)
      const { owners, grant, window, hash } = trusted
      requireRecovery(isAddressEqual(wallet, owners.a), 'Unexpected recovery installation')
      requireRecovery(isAddressEqual(b, grant.b), 'Unexpected recovery installation')
      const plan = replacement(owners, grant, window)
      const client = moderato(io, signal)
      const head = await chainSnapshot(client, io.clock)
      const receipt = await client.getTransactionReceipt({ hash })
      const blockNumber = receipt.blockNumber
      requireRecovery(receipt.transactionHash === hash, 'Recovery installation receipt mismatch')
      requireRecovery(receipt.status === 'success', 'Recovery installation receipt mismatch')
      requireRecovery(receipt.blockHash === blockHash, 'Recovery installation receipt mismatch')
      requireRecovery(blockNumber <= head.number, 'Recovery installation receipt mismatch')
      requireRecovery(
        isAddressEqual(receipt.from, wallet),
        'Recovery installation receipt mismatch',
      )
      const block = await inclusionBlock(client, head.number, hash, receipt)
      requireRecovery(block.hash === blockHash, 'Recovery installation block mismatch')
      requireRecovery(
        block.timestamp >= BigInt(window.validAfter),
        'Recovery installation block mismatch',
      )
      requireRecovery(
        block.timestamp < BigInt(window.validBefore),
        'Recovery installation block mismatch',
      )

      await Promise.all([
        verifyConfig(client, wallet, head.number, plan.nextConfig),
        verifyLimitedKey(client, wallet, grant, plan.expiry, null, head.number),
      ])
      const canonical = await client.getBlock({ blockNumber: head.number })
      requireRecovery(canonical.hash === head.hash, 'Recovery installation block changed')

      requireRecovery(head.timestamp < plan.expiry, 'Recovery installation expired')
      signal.throwIfAborted()
      return { wallet, replacement: b }
    },
    async broadcast(bytes, signal) {
      requireRecovery(bytes.length <= 131074, 'Oversized recovery envelope')
      const client = moderato(io, signal)
      await chainSnapshot(client, io.clock)
      const hash = await client.sendRawTransaction({ serializedTransaction: bytes })
      requireRecovery(hash === keccak256(bytes), 'Unexpected recovery hash')
      return hash
    },
  }
  return ports
}
