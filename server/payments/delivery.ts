import { isDeepStrictEqual } from 'node:util'
import { zeroAddress, type Address, type Hex } from 'viem'
import type { Sql } from '../../db/index.ts'
import { address, invalid, PaymentError, SUPPLY_UNITS, uuidPattern, type Kind } from './terms.ts'
import { tokenUnits } from '../../shared/units.ts'

function check(ok: unknown, label: string): asserts ok {
  if (!ok) throw invalid(label)
}

export type ReviewedRoute = Readonly<{
  requestedAddress: Address
  resolvedReceiver: Address
  blockHash: Hex
  expectedDisposition: 'delivered' | 'held'
}>

/** Read-only adapter; the caller supplies the deployment, sender and exact incoming leg. */
export type RouteReview = (
  terms: Readonly<{
    operationId: string
    kind: Kind
    owner: Address
    chainId: number
    token: Address
    controller: Address
    requestedAddress: Address
    units: string

    /** Present only for a payment-link checkout: the transfer carries this memo. */
    memo?: Hex
  }>,
  signal: AbortSignal,
) => Promise<ReviewedRoute>

function hash(value: unknown): Hex {
  check(typeof value === 'string', 'hash')
  check(/^0x[0-9a-fA-F]{64}$/.test(value), 'hash')
  return value.toLowerCase() as Hex
}

export function validateReview(route: ReviewedRoute, requestedAddress: Address): ReviewedRoute {
  try {
    check(route, 'review')
    check(address(route.requestedAddress) === requestedAddress, 'review')
    const validDisposition =
      route.expectedDisposition === 'delivered' || route.expectedDisposition === 'held'
    check(validDisposition, 'review')
    return {
      requestedAddress,
      resolvedReceiver: address(route.resolvedReceiver),
      blockHash: hash(route.blockHash),
      expectedDisposition: route.expectedDisposition,
    }
  } catch {
    throw new PaymentError(503, 'Missing or invalid route review')
  }
}

type Outcome =
  | {
      disposition: 'held'
      actualCreditedAddress: Address
      guardWitness: Hex
      reason: 'tokenFilter' | 'receivePolicy'
      recoveryAuthority: Address
    }
  | ((
      | { disposition: 'burned'; actualCreditedAddress: null }
      | { disposition: 'delivered'; actualCreditedAddress: Address }
    ) & {
      guardWitness: null
      reason: null
      recoveryAuthority: null
    })

/** Internal handoff only. The verifier must have matched the operation and the entire receipt. */
export type VerifiedDelivery = Outcome & {
  evmStatus: 'success'
  operationId: string
  chainId: number
  txHash: Hex
  logIndex: number
  blockNumber: string
  blockHash: Hex
  emitter: Address
  requestedAddress: Address
  resolvedReceiver: Address
  units: string
}

// `d` is a row from delivery_receipts. Encode large integers as strings on the wire.
export const deliveryJson = `CASE WHEN d.event_id IS NOT NULL THEN jsonb_build_object(
  'evmStatus',d.evm_status,'operationId',d.operation_id,'chainId',d.chain_id,
  'txHash',d.tx_hash,'logIndex',d.log_index,
  'blockNumber',d.block_number::text,'blockHash',d.block_hash,'emitter',d.emitter,
  'requestedAddress',d.requested_address,'resolvedReceiver',d.resolved_receiver,
  'units',d.units::text,
  'disposition',d.disposition,'actualCreditedAddress',d.actual_credited_address,
  'guardWitness',d.guard_witness,'reason',d.reason,'recoveryAuthority',d.recovery_authority) END`

function normalizeCommon(f: VerifiedDelivery) {
  check(f.evmStatus === 'success', 'delivery')
  check(uuidPattern.test(f.operationId), 'delivery')
  check(Number.isSafeInteger(f.chainId), 'delivery')
  check(f.chainId > 0, 'delivery')
  check(Number.isInteger(f.logIndex), 'delivery')
  check(f.logIndex >= 0, 'delivery')
  check(f.logIndex <= 2 ** 31 - 1, 'delivery')
  check(typeof f.blockNumber === 'string', 'delivery')
  check(/^(0|[1-9]\d{0,18})$/.test(f.blockNumber), 'delivery')
  check(BigInt(f.blockNumber) < 2n ** 63n, 'delivery')
  check(typeof f.units === 'string', 'delivery')
  check(/^[1-9]\d{0,10}$/.test(f.units), 'delivery')
  check(tokenUnits(BigInt(f.units)) <= SUPPLY_UNITS, 'delivery')
  return {
    evmStatus: f.evmStatus,
    operationId: f.operationId.toLowerCase(),
    chainId: f.chainId,
    logIndex: f.logIndex,
    blockNumber: f.blockNumber,
    units: f.units,
    txHash: hash(f.txHash),
    blockHash: hash(f.blockHash),
    emitter: address(f.emitter),
    requestedAddress: address(f.requestedAddress),
    resolvedReceiver: address(f.resolvedReceiver),
  }
}

function normalize(f: VerifiedDelivery): VerifiedDelivery {
  const common = normalizeCommon(f)

  if (f.disposition === 'held') {
    const validReason = f.reason === 'receivePolicy' || f.reason === 'tokenFilter'
    check(validReason, 'hold evidence')
    check(typeof f.guardWitness === 'string', 'hold evidence')
    check(f.guardWitness.length <= 8194, 'hold evidence')
    check(/^0x(?:[0-9a-fA-F]{2})+$/.test(f.guardWitness), 'hold evidence')
    check(address(f.actualCreditedAddress) === common.emitter, 'hold evidence')
    check(common.emitter !== common.resolvedReceiver, 'hold evidence')
    return {
      ...common,
      disposition: 'held',
      actualCreditedAddress: common.emitter,
      reason: f.reason,
      guardWitness: f.guardWitness.toLowerCase() as Hex,
      recoveryAuthority:
        f.recoveryAuthority === zeroAddress ? zeroAddress : address(f.recoveryAuthority),
    }
  }

  check(f.reason === null, 'unexpected hold fields')
  check(f.guardWitness === null, 'unexpected hold fields')
  check(f.recoveryAuthority === null, 'unexpected hold fields')
  const noHold = { reason: null, guardWitness: null, recoveryAuthority: null }

  if (f.disposition === 'burned' && f.actualCreditedAddress === null) {
    return { ...common, ...noHold, disposition: 'burned', actualCreditedAddress: null }
  }

  check(f.disposition === 'delivered', 'credited address')
  check(address(f.actualCreditedAddress) === common.resolvedReceiver, 'credited address')
  return {
    ...common,
    ...noHold,
    disposition: 'delivered',
    actualCreditedAddress: common.resolvedReceiver,
  }
}

/** Caller transaction includes the verified source log(s), cursor and any state transitions.
 * No settlement, balance posting, or bank instruction follows from EVM success alone. */
export async function recordVerifiedDelivery(tx: Sql, input: VerifiedDelivery): Promise<void> {
  const f = normalize(input)
  const { rows } = await tx.query(
    `SELECT id FROM finalized_events WHERE operation_id=$1 AND
    chain_id=$2 AND tx_hash=$3 AND log_index=$4 AND emitter=$5 AND
    block_hash=$6 AND block_number=$7`,
    [f.operationId, f.chainId, f.txHash, f.logIndex, f.emitter, f.blockHash, f.blockNumber],
  )

  if (!rows[0]) throw new PaymentError(409, 'Missing matching finalized log')

  const inserted = await tx.query(
    `INSERT INTO finalized_deliveries(operation_id,event_id,
    requested_address,resolved_receiver,units,disposition,actual_credited_address,guard_witness,
    reason,recovery_authority) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    ON CONFLICT DO NOTHING RETURNING event_id`,
    [
      f.operationId,
      rows[0].id,
      f.requestedAddress,
      f.resolvedReceiver,
      f.units,
      f.disposition,
      f.actualCreditedAddress,
      f.guardWitness,
      f.reason,
      f.recoveryAuthority,
    ],
  )

  if (inserted.rows.length) return

  const prior = await tx.query(
    `SELECT ${deliveryJson} AS fact FROM delivery_receipts d WHERE d.operation_id=$1`,
    [f.operationId],
  )

  if (!isDeepStrictEqual(prior.rows[0]?.fact, f)) {
    throw new PaymentError(409, 'Conflicting delivery')
  }
}
