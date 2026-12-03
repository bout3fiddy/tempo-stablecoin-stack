import { linkEvent } from './sponsored-receipt.ts'
import type { Address } from 'viem'
import { lock, type Sql } from '../../db/index.ts'
import { cashLock } from '../payments/bank.ts'
import { requireThat } from '../../chain/deploy/network.ts'
import type { Deployment, Hooks, MintTerms } from '../main/ports.ts'
import type { MintEvidence } from '../chain/finality.ts'
import { recordVerifiedDelivery } from '../payments/delivery.ts'
import type { Attempt } from '../submission/outbox.ts'
import { settlement } from '../submission/broadcast.ts'

async function recordMintSuccess(
  tx: Sql,
  p: Deployment,
  a: Attempt,
  terms: MintTerms,
  e: MintEvidence,
  event: (emitter: Address, index: number, kind: string, fields: object) => Promise<unknown>,
) {
  const mint = e.mint!
  const fields = { ref: terms.ref, recipient: terms.recipient, units: String(terms.units) }
  await event(p.controller, mint.controllerIndex, 'Minted', fields)
  const mintEvent = await event(p.token, mint.mintIndex, 'mint', {
    to: terms.recipient.toLowerCase(),
    amount: String(terms.units),
  })
  await event(p.token, mint.memoIndex, 'TransferWithMemo', fields)
  await recordVerifiedDelivery(tx, {
    operationId: a.operationId,
    chainId: e.chainId,
    txHash: e.hash,
    emitter: p.token,
    logIndex: mint.mintIndex,
    blockNumber: String(e.blockNumber),
    blockHash: e.blockHash,
    requestedAddress: terms.recipient,
    resolvedReceiver: terms.recipient,
    units: String(terms.units),
    evmStatus: 'success',
    disposition: 'delivered',
    actualCreditedAddress: terms.recipient,
    reason: null,
    recoveryAuthority: null,
    guardWitness: null,
  })
  const funded = await tx.query(
    `UPDATE funded_obligations SET minted_event_id=$2
    WHERE operation_id=$1 AND minted_event_id IS NULL RETURNING credit_id`,
    [a.operationId, mintEvent],
  )
  requireThat(funded.rows.length === 1, 'Not an open funded obligation')
}

// Caller holds the attempt lock. Events, obligation replacement, fee, and receipt checkpoint
// become visible together. A receipt checkpoint is NOT the contiguous activity scan cursor.
export async function postMint(
  tx: Sql,
  p: Deployment,
  a: Attempt,
  terms: MintTerms,
  e: MintEvidence,
  hooks: Hooks,
) {
  requireThat(settlement(a, e).state === 'terminal', 'Incomplete canonical mint evidence')
  requireThat((e.result === 'success') === !!e.mint, 'Incomplete canonical mint evidence')

  if (!e.mint) await lock(tx, cashLock)

  await hooks.afterFinalityBeforeSettlement?.(a.operationId)
  const locator = { transactionHash: e.hash, blockHash: e.blockHash, blockNumber: e.blockNumber }
  const event = (emitter: Address, index: number, kind: string, fields: object) =>
    linkEvent(tx, e.chainId, locator, emitter, index, kind, fields, a.operationId)
  await tx.query(
    `DELETE FROM settlement_gaps g USING signed_attempts a
    WHERE a.id=g.attempt_id AND a.network_hash=$1 AND g.block_hash=$2 AND g.block_number=$3`,
    [e.hash, e.blockHash, String(e.blockNumber)],
  )
  await event(a.feeToken, e.debit.logIndex, 'fee', {
    payer: a.payer.toLowerCase(),
    units: String(e.debit.units),
  })

  if (e.mint) await recordMintSuccess(tx, p, a, terms, e, event)

  await tx.query(
    `UPDATE signed_attempts SET state=$2,closed_at=now(),lease_until=NULL,lease_owner=NULL
    WHERE network_hash=$1`,
    [a.hash, e.mint ? 'finalized' : 'reverted'],
  )

  if (e.mint) {
    await tx.query(`UPDATE operations SET state='finalized' WHERE id=$1`, [a.operationId])
    await tx.query(`UPDATE mint_jobs SET state='settled' WHERE operation_id=$1`, [a.operationId])
  } else {
    await afterRevert(tx, a.operationId) // A revert doesn't cancel the funded obligation.
  }

  // One receipt checkpoint per deposit: a later attempt's receipt moves it.
  await tx.query(
    `INSERT INTO scan_cursors VALUES ($1,$2,$3,$4,$5) ON CONFLICT(chain_id,emitter,stream)
    DO UPDATE SET block_number=excluded.block_number,block_hash=excluded.block_hash`,
    [
      p.chainId,
      p.controller.toLowerCase(),
      'receipt:' + a.operationId,
      String(e.blockNumber),
      e.blockHash,
    ],
  )
  await hooks.beforeCursorCommit?.()
}

/** Finalized reverts a funded deposit may take before it is set aside. */
export const maxMintReverts = 3

// A finalized revert minted nothing, and the controller rolled back its replay guard with it,
// so the deposit's reference is still unconsumed: the funded job signs again after a minute
// (issuance retires the reverted attempt). After `maxMintReverts` the deposit is quarantined:
// still owed and reported, never retried, and it holds up neither startup nor other deposits.
async function afterRevert(tx: Sql, operationId: string) {
  const {
    rows: [reverts],
  } = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM issuance_attempts i JOIN signed_attempts a ON a.id=i.attempt_id
    WHERE i.operation_id=$1 AND a.state='reverted' AND a.closed_at IS NOT NULL`,
    [operationId],
  )
  requireThat(reverts, 'Missing revert count')

  if (reverts.n < maxMintReverts) {
    await tx.query(`UPDATE operations SET state='funded' WHERE id=$1`, [operationId])
    await tx.query(
      `UPDATE mint_jobs SET state='ready',failures=0,lease_owner=NULL,lease_until=NULL,
      next_run_at=now()+interval '60 seconds' WHERE operation_id=$1`,
      [operationId],
    )
    return
  }

  await tx.query(`UPDATE operations SET state='unknown' WHERE id=$1`, [operationId])
  await tx.query(`UPDATE mint_jobs SET state='stalled' WHERE operation_id=$1`, [operationId])
  await tx.query(
    'INSERT INTO incompatible_funding(operation_id) VALUES($1) ON CONFLICT DO NOTHING',
    [operationId],
  )
}
