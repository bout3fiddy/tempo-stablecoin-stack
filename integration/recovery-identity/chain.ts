import { AccountConfig } from 'ox/tempo'
import { Selectors } from 'viem/tempo'
import { zeroAddress, type Hex } from 'viem'
import type { Client } from '../../chain/deploy/network.ts'
import {
  replacement,
  type Owners,
  type LimitedKey,
  type Window,
} from '../../chain/recovery/plan.ts'

export const txHash = `0x${'aa'.repeat(32)}` as Hex
const blockHash = `0x${'bb'.repeat(32)}` as Hex
export const faults = [
  'pending',
  'noncanonical',
  'stale',
  'config',
  'admin',
  'scope',
  'active daily key',
  'cap',
  'call',
  'offline',
] as const
type Fault = (typeof faults)[number] | 'none'

// Replace RPC I/O, not the verifier. The production reads still have to compare the canonical
// receipt, calldata, finalized commitment, retired native key, scoped calls and cumulative cap.
export function rpc(owners: Owners, grant: LimitedKey, window: Window) {
  const plan = replacement(owners, grant, window)
  let fault: Fault = 'none'
  let headTime = BigInt(window.validAfter)
  const client = {
    getChainId: async () => 42431,
    async getBlock({ blockTag, blockNumber }: { blockTag?: string; blockNumber?: bigint }) {
      if (fault === 'offline') throw new Error('RPC unavailable')

      if (blockTag !== 'finalized' && blockNumber !== 75n && blockNumber !== 74n) {
        throw new Error('Unexpected block')
      }

      const time = blockNumber === 74n ? BigInt(window.validAfter) : headTime
      return {
        number: blockNumber ?? 75n,
        transactions: blockNumber === 74n ? [txHash] : [],
        timestamp: time - (fault === 'stale' ? 121n : 0n),
        hash: blockHash,
      }
    },
    async getTransactionReceipt() {
      return {
        status: 'success',
        transactionHash: txHash,
        transactionIndex: 0,
        from: owners.a,
        blockNumber: fault === 'pending' ? 76n : 74n,
        blockHash: fault === 'noncanonical' ? txHash : blockHash,
      }
    },
    async getTransaction() {
      return {
        type: 'tempo',
        hash: txHash,
        blockHash,
        from: owners.a,
        ...window,
        calls: fault === 'call' ? [plan.calls[0], plan.calls[0]] : plan.calls,
      }
    },
    async readContract(req: { functionName: string; blockNumber: bigint; args: string[] }) {
      if (req.blockNumber !== 75n || req.args[0] !== owners.a) throw new Error('Unpinned read')

      switch (req.functionName) {
        case 'getConfigCommitment':
          return AccountConfig.getCommitment(
            fault === 'config' ? plan.currentConfig : plan.nextConfig,
          )
        case 'isAdminKey':
          return fault === 'admin' && req.args[1] === grant.b
        case 'getKey':
          if (req.args[1] === owners.a)
            return {
              keyId: fault === 'active daily key' ? owners.a : zeroAddress,
              expiry: 0n,
              isRevoked: false,
            }

          return {
            keyId: grant.b,
            signatureType: 2,
            enforceLimits: true,
            isRevoked: false,
            expiry: plan.expiry,
          }
        case 'getAllowedCalls':
          return [
            true,
            [
              {
                target: grant.token,
                selectorRules: [
                  {
                    selector: fault === 'scope' ? '0x00000000' : Selectors.tip20.transfer,
                    recipients: [],
                  },
                ],
              },
            ],
          ]
        case 'getRemainingLimitWithPeriod':
          return [grant.capUnits + (fault === 'cap' ? 1n : 0n), 0n]
        default:
          throw new Error('Unexpected read')
      }
    },
  }
  return {
    client: client as unknown as Client,
    expire() {
      headTime = plan.expiry
    },
    set(next: Fault) {
      fault = next
    },
    plan,
  }
}
