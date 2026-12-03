import {
  isAddressEqual,
  keccak256,
  parseEventLogs,
  TransactionReceiptNotFoundError,
  type Hex,
} from 'viem'
import { Abis, Addresses } from 'viem/tempo'
import { chainSnapshot, type Client } from '../../chain/deploy/network.ts'
import {
  preparePromotion,
  reviewPromotion,
  verifyPromotionReceipt,
} from '../../chain/recovery/promotion.ts'
import { inclusionBlock } from '../../chain/recovery/inclusion.ts'
import type { Database } from '../../db/index.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import { feeCeiling } from '../submission/fees.ts'
import { recoverySendLimit } from '../submission/recovery.ts'
import { rawNetwork } from '../submission/broadcast.ts'
import { lockWallet } from '../payments/operations.ts'
import type { Policy } from '../relay/prepare.ts'
import { approvedPromotion } from '../recovery-promotion/packet.ts'
import { verifyCutover } from '../recovery-promotion/identity.ts'
import { checkPromotionPolicy } from '../relay/recovery-update.ts'
import { settle } from './fee-budget.ts'
import { promotionEvidence } from './promotion-evidence.ts'
import { data, requireBridge, type PublicPins } from './protocol.ts'

export function promotionDelivery(
  db: Database,
  client: Client,
  runtime: Runtime,
  pins: PublicPins,
  policy: Policy,
) {
  const clock = runtime.clock
  const network = rawNetwork(client, 42431)
  const identityPins = { ...pins, capUnits: BigInt(pins.capUnits), origin: policy.origin }

  async function saved(hash: Hex) {
    const result = await db.transaction((tx) =>
      tx.query(
        `SELECT id,bytes,evidence,day,nonce_key,settled,lapsed
      FROM recovery_bridge.packet WHERE hash=$1 AND generation=$2 AND nonce_key<>0`,
        [hash, pins.generation],
      ),
    )
    const row = result.rows[0]
    requireBridge(row)
    requireBridge(result.rows.length === 1)
    const e = promotionEvidence(row.evidence)
    const bytes = data(row.bytes, 1, 16384)
    requireBridge(keccak256(bytes) === hash)
    requireBridge(String(preparePromotion(e.intent).transaction.nonceKey) === row.nonce_key)
    approvedPromotion(e.intent, policy.origin, e.proofs).verify(bytes, pins.sponsor)
    return {
      ...e,
      id: String(row.id),
      bytes,
      hash,
      day: Number(row.day),
      settled: row.settled as Hex | null,
      lapsed: row.lapsed !== null,
    }
  }

  async function broadcastMissing(
    s: Awaited<ReturnType<typeof saved>>,
    headTimestamp: bigint,
    signal: AbortSignal,
  ) {
    const { intent, hash } = s

    if (headTimestamp >= BigInt(intent.window.validBefore)) return

    if ((await network.lookup(hash)) !== 'absent') return

    checkPromotionPolicy(intent, policy, policy.origin)
    await reviewPromotion(client, clock, intent)
    const claimed = await db.transaction((tx) =>
      tx.query(
        `UPDATE recovery_bridge.packet SET sends=sends+1
      WHERE hash=$1 AND generation=$2 AND settled IS NULL AND lapsed IS NULL AND sends<$3
      AND clock_timestamp()<to_timestamp($4) RETURNING id`,
        [hash, pins.generation, recoverySendLimit, intent.window.validBefore],
      ),
    )
    signal.throwIfAborted()

    if (!claimed.rows.length) return

    const sent = await client.request(
      { method: 'eth_sendRawTransaction', params: [s.bytes] },
      { retryCount: 0 },
    )
    requireBridge(sent === hash)
  }

  function verifyFeeDebit(
    receipt: Awaited<ReturnType<Client['getTransactionReceipt']>>,
    block: Awaited<ReturnType<typeof inclusionBlock>>,
    hash: Hex,
    fee: { gas: bigint; maxFeePerGas: bigint },
  ) {
    const debits = parseEventLogs({
      abi: Abis.tip20,
      eventName: 'Transfer',
      logs: receipt.logs,
    }).filter(
      (log) =>
        isAddressEqual(log.address, pins.token) &&
        isAddressEqual(log.args.from, pins.sponsor) &&
        isAddressEqual(log.args.to, Addresses.feeManager),
    )
    const debit = debits[0]
    requireBridge(debits.length === 1)
    requireBridge(debit)
    requireBridge(!debit.removed)
    requireBridge(debit.transactionHash === hash)
    requireBridge(debit.blockHash === block.hash)
    requireBridge(debit.blockNumber === block.number)
    requireBridge(Number.isSafeInteger(debit.logIndex))
    requireBridge(debit.logIndex >= 0)
    requireBridge(debit.args.amount > 0n)
    requireBridge(debit.args.amount <= feeCeiling(fee.gas, fee.maxFeePerGas))
    return debit.args.amount
  }

  async function deliver(hash: Hex, signal: AbortSignal) {
    const s = await saved(hash)

    if (s.settled !== null || s.lapsed) return

    const { intent } = s
    const { owners, fee, window } = intent
    const receipt = await client.getTransactionReceipt({ hash }).catch((error: unknown) => {
      if (error instanceof TransactionReceiptNotFoundError) return null

      throw new Error('Promotion receipt unavailable')
    })
    const head = await chainSnapshot(client, clock)
    signal.throwIfAborted()

    if (!receipt) return broadcastMissing(s, head.timestamp, signal)

    if (receipt.blockNumber > head.number) return

    const block = await inclusionBlock(client, head.number, hash, receipt)
    requireBridge(block.hash === receipt.blockHash)
    requireBridge(receipt.transactionHash === hash)
    requireBridge(block.timestamp >= BigInt(window.validAfter))
    requireBridge(block.timestamp < BigInt(window.validBefore))
    requireBridge(isAddressEqual(receipt.from, owners.a))
    requireBridge(receipt.feePayer)
    requireBridge(isAddressEqual(receipt.feePayer, pins.sponsor))
    requireBridge(receipt.feeToken)
    requireBridge(isAddressEqual(receipt.feeToken, pins.token))
    requireBridge(receipt.gasUsed > 0n)
    requireBridge(receipt.gasUsed <= fee.gas)
    requireBridge(receipt.effectiveGasPrice > 0n)
    requireBridge(receipt.effectiveGasPrice <= fee.maxFeePerGas)

    if (receipt.status === 'success') {
      const final = await verifyPromotionReceipt(client, clock, intent, {
        ...s,
        sponsor: pins.sponsor,
      })
      requireBridge(final.blockHash === block.hash)
    } else {
      requireBridge(receipt.status === 'reverted')
    }

    const debitUnits = verifyFeeDebit(receipt, block, hash, fee)
    await db.transaction(async (tx) => {
      await lockWallet(tx, owners.a)
      signal.throwIfAborted()
      const done = await tx.query(
        `UPDATE recovery_bridge.packet SET settled=$2
         WHERE hash=$1 AND generation=$3 AND settled IS NULL AND lapsed IS NULL RETURNING id`,
        [hash, block.hash, pins.generation],
      )

      if (done.rows.length) {
        await settle(tx, { ...intent, wallet: { owners }, sponsor: pins.sponsor }, s.day, {
          blockNumber: block.number,
          debitUnits,
        })
      }

      signal.throwIfAborted()
    })
  }

  // Only a canonical, independently charged sponsor row may reach ledger identity.
  // Cache at most two verified plans without holding SQL locks until the fenced commit.
  type Apply = Awaited<ReturnType<typeof verifyCutover>>
  const plans = new Map<Hex, { apply: Apply; block: Hex; expires: number }>()

  async function prepareOwner(hash: Hex, block: Hex, signal: AbortSignal) {
    for (const [key, plan] of plans) if (plan.expires <= clock.monotonic()) plans.delete(key)

    requireBridge(plans.size < 2 || plans.has(hash))
    const s = await saved(hash)
    requireBridge(s.settled === block)
    const apply = await verifyCutover({ client, clock }, identityPins, s, block)
    signal.throwIfAborted()
    requireBridge(plans.size < 2 || plans.has(hash))
    plans.set(hash, { apply, block, expires: clock.monotonic() + 10000 })
  }

  async function commitOwner(hash: Hex, block: Hex, signal: AbortSignal) {
    const plan = plans.get(hash)
    plans.delete(hash)
    requireBridge(plan)
    requireBridge(plan.block === block)
    requireBridge(plan.expires > clock.monotonic())
    return plan.apply(
      db,
      async () => {
        signal.throwIfAborted()
        requireBridge(clock.monotonic() < plan.expires)
      },
      client,
    )
  }

  return { deliver, prepareOwner, commitOwner }
}
