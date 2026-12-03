import { parseEventLogs, type Address, type Hex, type Log, type TransactionReceipt } from 'viem'
import { Abis, Addresses } from 'viem/tempo'
import { controllerAbi } from '../../chain/protocol.ts'
import type { Sql } from '../../db/index.ts'
import { recordVerifiedDelivery } from '../payments/delivery.ts'
import { tokenUnits } from '../../shared/units.ts'

/** Internal 05 callback input. Both checkpoint reads come from the verified deployment RPC;
 * receipt.logs is the complete mined receipt, never a filtered getLogs page or client JSON. */
export interface RedemptionEvidence {
  operationId: string
  chainId: number
  finalizedHead: bigint
  canonicalHashAtReceiptHeight: Hex
  receipt: Pick<
    TransactionReceipt,
    'transactionHash' | 'from' | 'blockHash' | 'blockNumber' | 'status' | 'logs'
  >
}

function requireMatch(ok: unknown, why: string): asserts ok {
  if (!ok) throw new Error(`Unmatched redemption: ${why}`)
}

interface Terms {
  owner: Address
  token: Address
  controller: Address
  reference: Hex
  units: string
}

function matchReceipt(e: RedemptionEvidence, o: Terms) {
  const r = e.receipt
  requireMatch(r.status === 'success' && r.from.toLowerCase() === o.owner, 'status or sender')
  requireMatch(
    typeof e.finalizedHead === 'bigint' &&
      typeof r.blockNumber === 'bigint' &&
      /^0x[\da-f]{64}$/i.test(r.blockHash) &&
      r.blockNumber >= 0n &&
      r.blockNumber <= e.finalizedHead &&
      r.blockHash === e.canonicalHashAtReceiptHeight,
    'not canonical and finalized',
  )
  requireMatch(r.logs.length <= 1024, 'oversize receipt')
  const positions = new Set<number>()

  for (const l of r.logs) {
    requireMatch(
      l.removed === false &&
        l.transactionHash === r.transactionHash &&
        l.blockHash === r.blockHash &&
        l.blockNumber === r.blockNumber &&
        l.logIndex !== null &&
        Number.isSafeInteger(l.logIndex) &&
        l.logIndex >= 0 &&
        !positions.has(l.logIndex),
      'log outside receipt or duplicate position',
    )
    positions.add(l.logIndex)
  }

  const from = (a: Address) => r.logs.filter((l) => l.address.toLowerCase() === a.toLowerCase())
  const tokenLogs = from(o.token)
  const units = tokenUnits(BigInt(o.units))

  // This allowlisted batch has no guard action. Even an undecodable guard log is uncertain.
  requireMatch(from(Addresses.receivePolicyGuard).length === 0, 'guard activity in receipt')
  const pulls = parseEventLogs({ logs: tokenLogs, abi: Abis.tip20, eventName: 'Transfer' }).filter(
    ({ args }) =>
      args.from.toLowerCase() === o.owner &&
      args.to.toLowerCase() === o.controller &&
      args.amount === units,
  )
  const burns = parseEventLogs({ logs: tokenLogs, abi: Abis.tip20, eventName: 'Burn' })
  const redemptions = parseEventLogs({
    logs: from(o.controller),
    abi: controllerAbi,
    eventName: 'Redeemed',
  })
  const [pull] = pulls,
    [burn] = burns,
    [redeem] = redemptions
  requireMatch(
    pulls.length === 1 && pull && burns.length === 1 && burn && redemptions.length === 1 && redeem,
    'expected one pull, burn and redemption',
  )
  requireMatch(
    burn.args.from.toLowerCase() === o.controller &&
      burn.args.amount === units &&
      redeem.args.ref === o.reference &&
      redeem.args.account.toLowerCase() === o.owner &&
      redeem.args.units === units,
    'burn or controller terms',
  )
  requireMatch(pull.logIndex < burn.logIndex && burn.logIndex < redeem.logIndex, 'event order')
  return { pull, burn, redeem }
}

/** Link an identical scanner observation; never overwrite conflicting fields or steal a log. */
async function link(
  tx: Sql,
  e: RedemptionEvidence,
  log: Log,
  type: string,
  fields: Record<string, string>,
) {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO finalized_events AS f
    (chain_id,emitter,tx_hash,log_index,block_number,block_hash,event_type,fields,operation_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (chain_id,tx_hash,log_index)
    DO UPDATE SET operation_id=excluded.operation_id WHERE
    (f.operation_id IS NULL OR f.operation_id=excluded.operation_id) AND
    (f.emitter,f.block_number,f.block_hash,f.event_type,f.fields)=
    (excluded.emitter,excluded.block_number,excluded.block_hash,excluded.event_type,excluded.fields)
    RETURNING id`,
    [
      e.chainId,
      log.address.toLowerCase(),
      log.transactionHash!.toLowerCase(),
      log.logIndex,
      String(log.blockNumber),
      log.blockHash!.toLowerCase(),
      type,
      JSON.stringify(fields),
      e.operationId,
    ],
  )
  requireMatch(rows[0], 'conflicting stored event')
  return rows[0].id
}

/** Call inside the scanner/cursor transaction. Throw => roll back, never advance as settled. */
export async function settleRedemption(tx: Sql, e: RedemptionEvidence) {
  const r = e.receipt
  const {
    rows: [o],
  } = await tx.query<Terms>(
    `SELECT o.owner,o.token,o.controller,o.reference,
    o.units::text FROM operations o JOIN signed_attempts a ON a.operation_id=o.id
    AND a.chain_id=o.chain_id AND a.sender=o.owner WHERE o.id=$1 AND o.kind='redemption'
    AND o.chain_id=$2 AND a.network_hash=$3 AND o.intent->>'reference'=o.reference
    AND o.intent->>'kind'=o.kind AND o.intent->>'operationId'=o.id::text
    AND o.intent->>'wallet'=o.owner AND o.intent->>'units'=o.units::text
    AND o.intent->>'chainId'=o.chain_id::text AND o.intent->>'token'=o.token
    AND o.intent->>'controller'=o.controller
    AND o.reviewed_route->>'expectedDisposition'='delivered'
    AND o.reviewed_route->>'resolvedReceiver'=o.controller FOR NO KEY UPDATE OF o`,
    [e.operationId, e.chainId, r.transactionHash.toLowerCase()],
  )
  requireMatch(o, 'no registered intent and signed hash')
  const { pull, burn, redeem } = matchReceipt(e, o)
  await link(tx, e, pull, 'transfer', { from: o.owner, to: o.controller, amount: o.units })
  const burnId = await link(tx, e, burn, 'burn', { from: o.controller, amount: o.units })
  const redeemId = await link(tx, e, redeem, 'redeem', {
    ref: o.reference,
    account: o.owner,
    units: o.units,
  })
  await recordVerifiedDelivery(tx, {
    operationId: e.operationId,
    chainId: e.chainId,
    txHash: r.transactionHash,
    blockHash: r.blockHash,
    blockNumber: String(r.blockNumber),
    emitter: o.token,
    logIndex: burn.logIndex,
    units: o.units,
    evmStatus: 'success',
    disposition: 'burned',
    requestedAddress: o.controller,
    resolvedReceiver: o.controller,
    actualCreditedAddress: null,
    guardWitness: null,
    reason: null,
    recoveryAuthority: null,
  })
  const result = await tx.query(
    `INSERT INTO burn_payables AS p
    (operation_id,cents,alias,burn_event_id,redeem_event_id)
    SELECT id,cents,alias,$2,$3 FROM operations WHERE id=$1
    ON CONFLICT(operation_id) DO UPDATE SET operation_id=excluded.operation_id
    WHERE p.burn_event_id=excluded.burn_event_id AND p.redeem_event_id=excluded.redeem_event_id
    RETURNING receipt_id`,
    [e.operationId, burnId, redeemId],
  )
  requireMatch(result.rows[0], 'conflicting payable')

  if (!result.rows[0].receipt_id) {
    await tx.query("UPDATE operations SET state='burned' WHERE id=$1", [e.operationId])
  }
}
