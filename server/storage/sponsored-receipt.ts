import { isAddressEqual, parseEventLogs, zeroHash, type Address, type Hex } from 'viem'
import { Abis, Addresses, ReceivePolicyReceipt } from 'viem/tempo'
import type { Sql } from '../../db/index.ts'
import { requireThat } from '../../chain/deploy/network.ts'
import type { Deployment, Receipt, MintTerms } from '../main/ports.ts'
import { recordVerifiedDelivery, type VerifiedDelivery } from '../payments/delivery.ts'
import { settleRedemption } from '../redemption/settle.ts'
import { settlement, type FinalizedEvidence } from '../submission/broadcast.ts'
import type { Attempt } from '../submission/outbox.ts'
import { feeUnits } from '../../shared/units.ts'

export interface SponsoredEvidence extends FinalizedEvidence {
  receipt: Receipt
}

/** An app attempt's fee is paid by Demo Issuer's sponsor, or explicitly by its own sender. */
export function walletPaid(attempt: Pick<Attempt, 'payer' | 'sender'>) {
  return isAddressEqual(attempt.payer, attempt.sender)
}

function assertSponsoredReceipt(
  deployment: Deployment,
  attempt: Attempt,
  receipt: Receipt,
): 'success' | 'reverted' {
  requireThat(attempt.kind !== 'mint', 'Unexpected sponsored transaction')
  requireThat(attempt.chainId === deployment.chainId, 'Unexpected sponsored transaction')
  const validPayer = isAddressEqual(attempt.payer, deployment.sponsor) || walletPaid(attempt)
  requireThat(validPayer, 'Unexpected sponsored transaction')
  requireThat(isAddressEqual(attempt.feeToken, deployment.token), 'Unexpected sponsored tx')
  requireThat(isAddressEqual(receipt.from, attempt.sender), 'Unexpected sponsored tx')
  requireThat(receipt.blockNumber >= deployment.startBlock, 'Unexpected sponsored tx')
  requireThat(receipt.transactionHash === attempt.hash, 'Unexpected sponsored tx')
  requireThat(
    receipt.status === 'success' || receipt.status === 'reverted',
    'Unexpected sponsored tx',
  )
  if (receipt.feePayer) {
    requireThat(isAddressEqual(receipt.feePayer, attempt.payer), 'Unexpected sponsored tx')
  }
  if (receipt.feeToken) {
    requireThat(isAddressEqual(receipt.feeToken, deployment.token), 'Unexpected sponsored tx')
  }
  return receipt.status
}

export function sponsoredEvidence(
  deployment: Deployment,
  attempt: Attempt,
  receipt: Receipt,
): SponsoredEvidence {
  const result = assertSponsoredReceipt(deployment, attempt, receipt)

  // The receipt's actual payer debit. A wallet-paid sender's principal never goes to the fee
  // manager (review refuses that recipient), so this stays unique for either payer.
  const fees = parseEventLogs({
    abi: Abis.tip20,
    eventName: 'Transfer',
    logs: receipt.logs.filter((l) => isAddressEqual(l.address, deployment.token)),
  }).filter(
    (l) =>
      isAddressEqual(l.args.from, attempt.payer) &&
      isAddressEqual(l.args.to, Addresses.feeManager),
  )
  const fee = fees[0]
  requireThat(fees.length === 1, 'Missing unique sponsor debit')
  requireThat(fee, 'Missing unique sponsor debit')

  if (result === 'reverted') {
    const appAddresses: readonly Address[] = [
      deployment.token,
      deployment.controller,
      Addresses.receivePolicyGuard,
    ]
    const cleanRevert = receipt.logs.every(
      (l) =>
        l.logIndex === fee.logIndex || !appAddresses.some((a) => isAddressEqual(l.address, a)),
    )
    requireThat(cleanRevert, 'Conflicting application effect on revert')
  }

  const evidence: SponsoredEvidence = {
    receipt,
    chainId: attempt.chainId,
    hash: attempt.hash,
    blockNumber: receipt.blockNumber,
    blockHash: receipt.blockHash,
    result,
    debit: {
      token: fee.address,
      from: fee.args.from,
      to: fee.args.to,
      units: feeUnits(fee.args.amount),
      logIndex: fee.logIndex,
    },
  }
  requireThat(settlement(attempt, evidence).state === 'terminal', 'Unverified fee')
  return evidence
}

// A scanner observation may acquire an owner, but its facts and any existing owner are immutable.
// For a pre-bind wallet-paid 0x76 fee Transfer, `acceptableKinds` allows reconciling an unowned
// `'transfer'` observation to the verified operation without modifying immutable `event_type`.
export async function linkEvent(
  tx: Sql,
  chain: number,
  receipt: Pick<Receipt, 'transactionHash' | 'blockHash' | 'blockNumber'>,
  emitter: Address,
  index: number,
  kind: string,
  fields: object,
  owner: string | null,
  acceptableKinds?: readonly string[],
) {
  requireThat(Number.isSafeInteger(chain), 'Invalid event chain')
  requireThat(chain > 0, 'Invalid event chain')
  requireThat(Number.isSafeInteger(index), 'Invalid event log index')
  requireThat(index >= 0, 'Invalid event log index')
  const args = [
    chain,
    emitter.toLowerCase(),
    receipt.transactionHash,
    index,
    String(receipt.blockNumber),
    receipt.blockHash,
    kind,
    JSON.stringify(fields),
    owner,
  ]
  const inserted = await tx.query(
    `INSERT INTO finalized_events
    (chain_id,emitter,tx_hash,log_index,block_number,block_hash,event_type,fields,operation_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(chain_id,tx_hash,log_index) DO NOTHING
    RETURNING id`,
    args,
  )

  if (inserted.rows.length) return inserted.rows[0]!.id

  const allowedKinds = acceptableKinds ? [...acceptableKinds] : [kind]
  const {
    rows: [event],
  } = await tx.query(
    `SELECT id, operation_id FROM finalized_events WHERE
    (chain_id,emitter,tx_hash,log_index,block_number,block_hash,fields)=
    ($1,$2,$3,$4,$5,$6,$7::jsonb) AND event_type=ANY($9::text[]) AND
    ($8::uuid IS NULL OR operation_id IS NULL OR operation_id=$8) FOR UPDATE`,
    [
      chain,
      emitter.toLowerCase(),
      receipt.transactionHash,
      index,
      String(receipt.blockNumber),
      receipt.blockHash,
      JSON.stringify(fields),
      owner,
      allowedKinds,
    ],
  )
  requireThat(event, 'Conflicting finalized evidence')

  if (owner && !event.operation_id) {
    await tx.query('UPDATE finalized_events SET operation_id=$2 WHERE id=$1', [event.id, owner])
  }

  return event.id
}

type CommonDelivery = {
  operationId: string
  chainId: number
  txHash: Hex
  blockHash: Hex
  blockNumber: string
  units: string
  evmStatus: 'success'
  requestedAddress: Address
  resolvedReceiver: Address
}

function directDeliveryFact(
  common: CommonDelivery,
  attempt: Attempt,
  terms: MintTerms,
  credit: { logIndex: number; args: { to: Address } },
): VerifiedDelivery {
  requireThat(isAddressEqual(credit.args.to, terms.recipient), 'Missing recipient delivery')
  requireThat(
    !isAddressEqual(credit.args.to, Addresses.receivePolicyGuard),
    'Missing recipient delivery',
  )
  return {
    ...common,
    disposition: 'delivered',
    actualCreditedAddress: credit.args.to,
    emitter: attempt.feeToken,
    logIndex: credit.logIndex,
    reason: null,
    guardWitness: null,
    recoveryAuthority: null,
  }
}

async function heldDeliveryFact(
  tx: Sql,
  common: CommonDelivery,
  attempt: Attempt,
  terms: MintTerms,
  evidence: SponsoredEvidence,
  credit: { args: { to: Address } },
  guardLogs: Receipt['logs'],
): Promise<VerifiedDelivery> {
  const guard = Addresses.receivePolicyGuard
  const [blocked] = parseEventLogs({
    abi: Abis.receivePolicyGuard,
    eventName: 'TransferBlocked',
    logs: guardLogs,
  })
  requireThat(guardLogs.length === 1, 'Ambiguous guard event')
  requireThat(blocked, 'Ambiguous guard event')
  requireThat(isAddressEqual(credit.args.to, guard), 'Ambiguous guard event')
  requireThat(isAddressEqual(blocked.args.receiver, terms.recipient), 'Ambiguous guard event')
  requireThat(isAddressEqual(blocked.args.token, attempt.feeToken), 'Ambiguous guard event')
  requireThat(blocked.args.amount === terms.units, 'Ambiguous guard event')
  requireThat(blocked.args.receiptVersion === 1, 'Ambiguous guard event')

  const raw = blocked.args.receipt as Hex
  const witness = ReceivePolicyReceipt.decode(raw)
  const expectedMemo = (terms.memo ?? zeroHash).toLowerCase()
  requireThat(ReceivePolicyReceipt.encode(witness) === raw, 'Guard witness mismatch')
  requireThat(witness.version === 1, 'Guard witness mismatch')
  requireThat(witness.kind === 'transfer', 'Guard witness mismatch')
  requireThat(witness.memo.toLowerCase() === expectedMemo, 'Guard witness mismatch')
  requireThat(witness.blockedReason !== 'none', 'Guard witness mismatch')
  requireThat(witness.blockedNonce === blocked.args.blockedNonce, 'Guard witness mismatch')
  requireThat(isAddressEqual(witness.originator, attempt.sender), 'Guard witness mismatch')
  requireThat(isAddressEqual(witness.recipient, terms.recipient), 'Guard witness mismatch')
  requireThat(isAddressEqual(witness.token, attempt.feeToken), 'Guard witness mismatch')

  await linkEvent(
    tx,
    evidence.chainId,
    evidence.receipt,
    guard,
    blocked.logIndex,
    'TransferBlocked',
    { amount: String(terms.units), receipt: raw },
    attempt.operationId,
  )
  return {
    ...common,
    disposition: 'held',
    actualCreditedAddress: guard,
    emitter: guard,
    logIndex: blocked.logIndex,
    reason: witness.blockedReason,
    guardWitness: raw,
    recoveryAuthority: witness.recoveryAuthority,
  }
}

async function postTransfer(
  tx: Sql,
  attempt: Attempt,
  terms: MintTerms,
  evidence: SponsoredEvidence,
) {
  const receipt = evidence.receipt
  const guard = Addresses.receivePolicyGuard
  const principal = parseEventLogs({
    abi: Abis.tip20,
    eventName: 'Transfer',
    logs: receipt.logs.filter(
      (l) => isAddressEqual(l.address, attempt.feeToken) && l.logIndex !== evidence.debit.logIndex,
    ),
  })
  const credit = principal[0]
  requireThat(principal.length === 1, 'Unexpected transfer')
  requireThat(credit, 'Unexpected transfer')
  requireThat(isAddressEqual(credit.args.from, attempt.sender), 'Unexpected transfer')
  requireThat(credit.args.amount === terms.units, 'Unexpected transfer')

  const guardLogs = receipt.logs.filter((l) => isAddressEqual(l.address, guard))
  const common: CommonDelivery = {
    operationId: attempt.operationId,
    chainId: evidence.chainId,
    txHash: attempt.hash,
    blockHash: evidence.blockHash,
    blockNumber: String(evidence.blockNumber),
    units: String(terms.units),
    evmStatus: 'success',
    requestedAddress: terms.recipient,
    resolvedReceiver: terms.recipient,
  }
  const fact = guardLogs.length
    ? await heldDeliveryFact(tx, common, attempt, terms, evidence, credit, guardLogs)
    : directDeliveryFact(common, attempt, terms, credit)

  await linkEvent(
    tx,
    evidence.chainId,
    receipt,
    attempt.feeToken,
    credit.logIndex,
    'transfer',
    {
      from: attempt.sender.toLowerCase(),
      to: credit.args.to.toLowerCase(),
      amount: String(terms.units),
    },
    attempt.operationId,
  )
  await recordVerifiedDelivery(tx, fact)
}

async function releaseSponsorReservation(
  tx: Sql,
  attempt: Attempt,
  day: number,
  evidence: SponsoredEvidence,
) {
  const float = await tx.query(
    `UPDATE sponsor_budget SET reserved=reserved-$3,
    settled_block=greatest(settled_block,$4) WHERE payer=$1 AND token=$2 RETURNING reserved`,
    [
      attempt.payer.toLowerCase(),
      attempt.feeToken.toLowerCase(),
      String(attempt.ceiling),
      String(evidence.blockNumber),
    ],
  )
  const wallet = await tx.query(
    `UPDATE wallet_budget SET reserved=reserved-$3,spent=spent+$4
    WHERE owner=$1 AND day=$2 RETURNING spent`,
    [attempt.sender.toLowerCase(), day, String(attempt.ceiling), String(evidence.debit.units)],
  )
  requireThat(float.rows.length === 1, 'Missing reserved budget')
  requireThat(wallet.rows.length === 1, 'Missing reserved budget')
}

// Caller holds the registered attempt lock and obtained this receipt through canonical finality.
export async function postSponsored(
  tx: Sql,
  attempt: Attempt,
  terms: MintTerms,
  day: number,
  evidence: SponsoredEvidence,
) {
  requireThat(settlement(attempt, evidence).state === 'terminal', 'Incomplete fee evidence')
  const debit = evidence.debit
  const receipt = evidence.receipt
  const feeKinds = walletPaid(attempt) ? (['fee', 'transfer'] as const) : undefined
  await linkEvent(
    tx,
    attempt.chainId,
    receipt,
    attempt.feeToken,
    debit.logIndex,
    'fee',
    { from: attempt.payer.toLowerCase(), to: debit.to.toLowerCase(), amount: String(debit.units) },
    attempt.operationId,
    feeKinds,
  )

  if (evidence.result === 'success') {
    if (attempt.kind === 'transfer') {
      await postTransfer(tx, attempt, terms, evidence)
    } else {
      requireThat(attempt.kind === 'redemption', 'Unexpected settlement kind')
      requireThat(receipt.status === 'success', 'Unexpected settlement kind')
      await settleRedemption(tx, {
        chainId: attempt.chainId,
        operationId: attempt.operationId,
        receipt: { ...receipt, status: 'success' },
        finalizedHead: evidence.blockNumber,
        canonicalHashAtReceiptHeight: evidence.blockHash,
      })
    }
  }

  const closed = await tx.query(
    `UPDATE signed_attempts SET state=$3,closed_at=now(),lease_owner=NULL,
    lease_until=NULL WHERE operation_id=$1 AND network_hash=$2 AND closed_at IS NULL RETURNING id`,
    [attempt.operationId, attempt.hash, evidence.result === 'success' ? 'finalized' : 'reverted'],
  )

  if (!closed.rows.length) return // Verified replay, no second release or payout.

  if (!walletPaid(attempt)) await releaseSponsorReservation(tx, attempt, day, evidence)

  await settleOperation(tx, attempt, evidence)
}

async function settleOperation(tx: Sql, attempt: Attempt, evidence: SponsoredEvidence) {
  if (evidence.result === 'reverted' || attempt.kind === 'transfer') {
    await tx.query(`UPDATE operations SET state=$2 WHERE id=$1`, [
      attempt.operationId,
      evidence.result === 'reverted' ? 'failed' : 'finalized',
    ])
  }
}
