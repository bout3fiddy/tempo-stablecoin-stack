import { Secp256k1 } from 'ox'
import { TxEnvelopeTempo } from 'ox/tempo'
import {
  isAddressEqual,
  keccak256,
  parseEventLogs,
  TransactionReceiptNotFoundError,
  type Address,
  type Hex,
} from 'viem'
import { Abis, Addresses } from 'viem/tempo'
import { feeCeiling } from './fees.ts'
import { feeUnits, type FeeUnits } from '../../shared/units.ts'
import { chainSnapshot, type Client, type Snapshot } from '../../chain/deploy/network.ts'
import { replacement } from '../../chain/recovery/plan.ts'
import { inclusionBlock } from '../../chain/recovery/inclusion.ts'
import {
  verifyConfig,
  verifyLimitedKey,
  verifyRetiredKey,
  verifyRevokedKey,
} from '../../chain/recovery/state.ts'
import type { Clock } from '../../shared/runtime/index.ts'
import { updateIntent, updatePlan, type RecoveryUpdate } from '../relay/recovery-update.ts'
import { requirePolicy } from '../relay/prepare.ts'
import { rawNetwork } from './broadcast.ts'
import { chainId } from '../../chain/protocol.ts'

export const recoverySendLimit = 3
export interface SavedUpdate {
  update: RecoveryUpdate
  reviewed: Hex
  bytes: Hex
  hash: Hex
}
export interface RecoveryQueue {

  // Only a committed, unresolved binding can be read. Never substitute a newly built envelope.
  read(id: string): Promise<SavedUpdate | null>

  // Atomically charge one send against the permanent send count; fence concurrent attempts and
  // expired, superseded or settled rows. A lost acknowledgement consumes this slot too.
  claimSend(id: string, hash: Hex, limit: number): Promise<boolean>
  settleOnce(
    id: string,
    hash: Hex,
    evidence: {
      status: 'success' | 'reverted'
      blockNumber: bigint
      blockHash: Hex
      timestamp: bigint
      debitUnits: FeeUnits
      logIndex: number
    },
  ): Promise<void>
}

function verifySaved(id: string, s: SavedUpdate) {
  const { update, bytes, hash } = s
  const plan = updatePlan(update)
  requirePolicy(
    update.id === id &&
      updateIntent(update, plan) === s.reviewed &&
      bytes.startsWith('0x76') &&
      bytes.length <= 32770 &&
      keccak256(bytes) === hash,
    'Corrupt recovery binding',
  )
  const final = TxEnvelopeTempo.deserialize(bytes as `0x76${string}`)
  const { signature, feePayerSignature } = final
  requirePolicy(
    signature &&
      feePayerSignature &&
      final.from &&
      isAddressEqual(final.from, update.wallet.owners.a) &&
      TxEnvelopeTempo.serialize(plan.transaction, {
        signature,
        feePayerSignature,
      }).toLowerCase() === bytes &&
      Secp256k1.verify({
        address: update.sponsor,
        signature: feePayerSignature,
        payload: TxEnvelopeTempo.getFeePayerSignPayload(final, { sender: update.wallet.owners.a }),
      }),
    'Invalid saved recovery transaction',
  )
  return plan
}

// One pass per submitted ID. No retry loop, signer, rebuilt transaction or wall-clock finality.
// A failed state proof leaves the binding unresolved; it never authorizes signing a replacement.
export function recoveryDelivery(
  client: Client,
  clock: Pick<Clock, 'now'>,
  queue: RecoveryQueue,
  pins: { sponsor: Address; token: Address; policyVersion: string },
) {
  const network = rawNetwork(client, chainId)
  return async (id: string) => {
    const saved = await queue.read(id)

    if (!saved) return

    const plan = verifySaved(id, saved)
    const { update: u, hash } = saved
    const account = u.wallet.owners.a
    requirePolicy(
      isAddressEqual(u.sponsor, pins.sponsor) && isAddressEqual(u.fee.feeToken, pins.token),
      'Recovery delivery deployment mismatch',
    )
    const head = await chainSnapshot(client, clock)
    const receipt = await client.getTransactionReceipt({ hash }).catch((error: unknown) => {
      if (error instanceof TransactionReceiptNotFoundError) return null

      throw new Error('Recovery receipt unavailable')
    })

    if (!receipt) {
      if (
        head.timestamp < BigInt(u.window.validAfter) ||
        head.timestamp >= BigInt(u.window.validBefore) ||
        (await network.lookup(hash)) !== 'absent'
      )
        return

      requirePolicy(u.wallet.policyVersion === pins.policyVersion, 'Superseded recovery policy')
      const [nonce] = await Promise.all([
        client.getTransactionCount({ address: account, blockNumber: head.number }),
        verifyConfig(client, account, head.number, plan.current),
      ])

      if (u.purpose.kind === 'replace') await verifyRetiredKey(client, account, head.number)

      requirePolicy(
        (await client.getBlock({ blockNumber: head.number })).hash === head.hash,
        'Finalized head changed',
      )
      requirePolicy(BigInt(nonce) === u.fee.nonce, 'Recovery nonce no longer current')

      if (!(await queue.claimSend(id, hash, recoverySendLimit))) return

      const sent = await client
        .request({ method: 'eth_sendRawTransaction', params: [saved.bytes] }, { retryCount: 0 })
        .catch(() => {
          throw new Error('Recovery broadcast outcome unknown')
        })
      requirePolicy(sent === hash, 'Recovery broadcast hash mismatch')
      return
    }

    if (receipt.blockNumber > head.number) return

    const proof = await evidence(client, saved, plan, receipt, head)
    await queue.settleOnce(id, hash, proof)
  }
}

type Receipt = Awaited<ReturnType<Client['getTransactionReceipt']>>

async function evidence(
  client: Client,
  saved: SavedUpdate,
  plan: ReturnType<typeof updatePlan>,
  receipt: Receipt,
  head: Snapshot,
) {
  const { update: u, hash } = saved
  const account = u.wallet.owners.a
  const { blockNumber, blockHash, status } = receipt

  const block = await inclusionBlock(client, head.number, hash, receipt)
  requirePolicy(
    receipt.transactionHash === hash &&
      block.hash === blockHash &&
      block.timestamp >= BigInt(u.window.validAfter) &&
      block.timestamp < BigInt(u.window.validBefore) &&
      isAddressEqual(receipt.from, account) &&
      receipt.feePayer &&
      isAddressEqual(receipt.feePayer, u.sponsor) &&
      receipt.feeToken &&
      isAddressEqual(receipt.feeToken, u.fee.feeToken) &&
      receipt.gasUsed > 0n &&
      receipt.gasUsed <= u.fee.gas &&
      receipt.effectiveGasPrice > 0n &&
      receipt.effectiveGasPrice <= u.fee.maxFeePerGas &&
      (status === 'success' || status === 'reverted'),
    'Mismatched recovery receipt',
  )
  await verifyConfig(client, account, head.number, status === 'success' ? plan.next : plan.current)

  if (u.purpose.kind === 'replace' && status === 'success') {
    const grant = u.purpose.grant
    const { expiry } = replacement(u.wallet.owners, grant, u.window)
    await verifyLimitedKey(client, account, grant, expiry, null, head.number)
  }

  if (u.purpose.kind === 'promote' && status === 'success') {
    await verifyRevokedKey(client, account, u.purpose.grant.b, head.number)
  }

  requirePolicy(
    (await client.getBlock({ blockNumber: head.number })).hash === head.hash,
    'Finalized head changed',
  )
  return { status, blockNumber, blockHash, timestamp: block.timestamp, ...feeDebit(receipt, saved) }
}

function feeDebit(receipt: Receipt, { update: u, hash }: SavedUpdate) {
  const { blockNumber, blockHash } = receipt
  const debits = parseEventLogs({
    abi: Abis.tip20,
    eventName: 'Transfer',
    logs: receipt.logs,
  }).filter(
    (log) =>
      isAddressEqual(log.address, u.fee.feeToken) &&
      isAddressEqual(log.args.from, u.sponsor) &&
      isAddressEqual(log.args.to, Addresses.feeManager),
  )
  const debit = debits[0]
  requirePolicy(
    debits.length === 1 &&
      debit &&
      !debit.removed &&
      debit.transactionHash === hash &&
      debit.blockHash === blockHash &&
      debit.blockNumber === blockNumber &&
      Number.isSafeInteger(debit.logIndex) &&
      debit.logIndex >= 0 &&
      debit.args.amount > 0n &&
      debit.args.amount <= feeCeiling(u.fee.gas, u.fee.maxFeePerGas),
    'Unverified recovery fee debit',
  )
  return { debitUnits: feeUnits(debit.args.amount), logIndex: debit.logIndex }
}
