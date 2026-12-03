import type { Hex } from 'viem'
import { Addresses } from 'viem/tempo'
import { lock, type Database, type Sql } from '../../db/index.ts'
import { cashLock } from '../payments/bank.ts'
import { requireThat } from '../../chain/deploy/network.ts'
import {
  canonical,
  mintEvidence,
  UnverifiedIssuerFee,
  validateLogs,
  type MintEvidence,
} from '../chain/finality.ts'
import type { Deployment, Hooks, ReceiptSource, MintTerms } from '../main/ports.ts'
import type { WorkerPorts, WorkerStore } from '../submission/broadcast.ts'
import type { Attempt } from '../submission/outbox.ts'
import {
  postSponsored,
  sponsoredEvidence,
  walletPaid,
  type SponsoredEvidence,
} from './sponsored-receipt.ts'
import { retireIssuer, retirementPage } from './retirement.ts'
import { postMint } from './receipts.ts'
import { feeUnits, tokenUnits } from '../../shared/units.ts'

const select = `SELECT a.id,a.operation_id,a.chain_id,a.sender,a.nonce_key,a.nonce,a.expires_at,
  a.network_hash,a.closed_at,a.state,a.failures,a.expires_at<=clock_timestamp() AS expired,
  encode(a.signed_bytes,'hex') AS bytes,
  o.reference,o.units,o.recipient,o.intent->>'memo' AS memo,
  CASE WHEN s.attempt_id IS NULL THEN 'mint' ELSE o.kind END AS kind,
  coalesce(s.generation,1) AS generation,s.budget_day,coalesce(s.payer,i.payer) AS payer,
  coalesce(s.fee_token,i.fee_token) AS fee_token,coalesce(s.ceiling,i.ceiling) AS ceiling
  FROM signed_attempts a LEFT JOIN issuance_attempts i ON i.attempt_id=a.id
  LEFT JOIN sponsored_attempts s ON s.attempt_id=a.id JOIN operations o ON o.id=a.operation_id
  WHERE o.chain_id=$1 AND o.controller=$2 AND o.token=$3 AND a.chain_id=o.chain_id
  AND (s.attempt_id IS NOT NULL OR i.attempt_id IS NOT NULL)`
const notQuarantined = `NOT EXISTS(SELECT FROM incompatible_funding q
  WHERE q.operation_id=a.operation_id)`
// A backward NTP wall-clock step can leave next_run_at or lease_until beyond its maximum
// legitimate horizon; treat far-future timestamps as expired so workers never wedge (DST-02).
const due = `a.closed_at IS NULL AND a.state IN ('queued','unknown','submitted')
  AND (a.next_run_at<=clock_timestamp() OR a.next_run_at>clock_timestamp()+interval '60 seconds')
  AND (a.lease_until IS NULL OR a.lease_until<=clock_timestamp()
    OR a.lease_until>clock_timestamp()+interval '90 seconds')`

function decode(row: Record<string, any>) {
  const attempt: Attempt = {
    generation: row.generation,
    kind: row.kind,
    operationId: row.operation_id,
    chainId: Number(row.chain_id),
    sender: row.sender,
    nonceKey: BigInt(row.nonce_key),
    nonce: Number(row.nonce),
    validBefore: Math.floor(+new Date(row.expires_at) / 1000),
    payer: row.payer,
    feeToken: row.fee_token,
    ceiling: feeUnits(BigInt(row.ceiling)),
    bytes: `0x${row.bytes}`,
    hash: row.network_hash,
  }
  const terms: MintTerms = {
    ref: row.reference,
    recipient: row.recipient,
    units: tokenUnits(BigInt(row.units)),
    ...(row.memo ? { memo: row.memo as Hex } : {}),
  }
  return { attempt, terms }
}

async function verifySettledFee(tx: Sql, attempt: Attempt, e: SponsoredEvidence) {
  const feeKinds = walletPaid(attempt) ? ['fee', 'transfer'] : ['fee']
  const fee = await tx.query(
    `SELECT FROM finalized_events WHERE operation_id=$1 AND chain_id=$2
    AND tx_hash=$3 AND log_index=$4 AND event_type=ANY($9::text[]) AND emitter=$5
    AND block_hash=$6 AND block_number=$7 AND fields->>'amount'=$8
    AND lower(fields->>'to')=$10`,
    [
      attempt.operationId,
      e.chainId,
      e.hash,
      e.debit.logIndex,
      attempt.feeToken,
      e.blockHash,
      String(e.blockNumber),
      String(e.debit.units),
      feeKinds,
      Addresses.feeManager.toLowerCase(),
    ],
  )
  requireThat(fee.rows.length === 1, 'Contradictory settled fee')
}

async function recordSettlementGap(
  tx: Sql,
  row: Record<string, any>,
  r: NonNullable<Awaited<ReturnType<typeof canonical>>>,
) {
  await lock(tx, cashLock)
  const gap = await tx.query(
    `INSERT INTO settlement_gaps AS g VALUES($1,$2,$3)
    ON CONFLICT(attempt_id) DO UPDATE SET block_hash=excluded.block_hash
    WHERE (g.block_hash,g.block_number)=(excluded.block_hash,excluded.block_number)
    RETURNING attempt_id`,
    [row.id, String(r.blockNumber), r.blockHash],
  )
  requireThat(gap.rows.length === 1, 'Conflicting settlement checkpoint')
  await tx.query(
    `UPDATE signed_attempts SET state='stalled',lease_until=NULL,lease_owner=NULL WHERE id=$1`,
    [row.id],
  )
  await tx.query(`UPDATE operations SET state='unknown' WHERE id=$1`, [row.operation_id])
}

// `retryIssuer: false` keeps a stalled issuer attempt for reconciliation even once proven absent:
// the first-run seed path holds exactly one issuer signature and never signs a second.
export function outbox(
  db: Database,
  p: Deployment,
  source: ReceiptSource,
  hooks: Hooks = {},
  id: () => string,
  { retryIssuer = true }: { retryIssuer?: boolean } = {},
) {
  const scope = [p.chainId, p.controller.toLowerCase(), p.token.toLowerCase()]

  async function get(tx: Sql, hash: Hex, locked = false) {
    const {
      rows: [row],
    } = await tx.query(`${select} AND a.network_hash=$4 ${locked ? 'FOR UPDATE OF a' : ''}`, [
      ...scope,
      hash,
    ])
    return row
  }

  const finalized: WorkerPorts['finalized'] = async (key, hint) => {
    const row = await db.transaction((tx) => get(tx, key.hash))
    requireThat(row, 'Attempt key changed')
    requireThat(row.operation_id === key.operationId, 'Attempt key changed')
    requireThat(key.generation === row.generation, 'Attempt key changed')
    requireThat(key.chainId === p.chainId, 'Attempt key changed')
    const { attempt, terms } = decode(row)
    const r = await canonical(source, p.chainId, attempt.hash, hint)
    return (
      r &&
      (attempt.kind === 'mint'
        ? mintEvidence(p, attempt, terms, r)
        : sponsoredEvidence(p, attempt, r))
    )
  }
  const store: WorkerStore = {
    due: () =>
      db.transaction(async (tx) =>
        (
          await tx.query(
            `SELECT a.id FROM signed_attempts a
      JOIN operations o ON o.id=a.operation_id
      WHERE (EXISTS(SELECT FROM issuance_attempts i WHERE i.attempt_id=a.id) OR
        EXISTS(SELECT FROM sponsored_attempts s WHERE s.attempt_id=a.id)) AND
        ${notQuarantined} AND o.chain_id=$1 AND o.controller=$2 AND o.token=$3 AND ${due}
      ORDER BY a.next_run_at,a.id LIMIT 20`,
            scope,
          )
        ).rows.map((r) => String(r.id)),
      ),
    claim: (attemptId, maxFailures) =>
      db.transaction(async (tx) => {
        const {
          rows: [row],
        } = await tx.query(
          `${select} AND a.id=$4 AND ${due} AND ${notQuarantined} FOR UPDATE OF a SKIP LOCKED`,
          [...scope, attemptId],
        )

        if (!row) return null

        if (row.failures >= maxFailures || row.expired) {
          await lock(tx, cashLock)
          await tx.query(`UPDATE signed_attempts SET state='stalled' WHERE id=$1`, [attemptId])
          await tx.query(`UPDATE operations SET state='unknown' WHERE id=$1`, [row.operation_id])
          return null
        }

        const token = id()
        await tx.query(
          `UPDATE signed_attempts SET failures=failures+1,lease_owner=$2,
        lease_until=clock_timestamp()+interval '90 seconds' WHERE id=$1`,
          [attemptId, token],
        )
        return { token, attempt: decode(row).attempt, failures: row.failures + 1 }
      }),
    maySend: (l) =>
      db.transaction(
        async (tx) =>
          (
            await tx.query(
              `SELECT FROM signed_attempts a LEFT JOIN sponsored_attempts s ON s.attempt_id=a.id
      LEFT JOIN issuance_attempts i ON i.attempt_id=a.id
      WHERE a.network_hash=$1 AND a.operation_id=$2
      AND a.lease_owner=$3 AND a.lease_until>clock_timestamp() AND a.expires_at>clock_timestamp()
      AND a.closed_at IS NULL AND a.state IN ('queued','unknown','submitted') AND a.chain_id=$4
      AND (s.generation=$5 OR (i.attempt_id IS NOT NULL AND $5=1)) AND ${notQuarantined}`,
              [
                l.attempt.hash,
                l.attempt.operationId,
                l.token,
                l.attempt.chainId,
                l.attempt.generation,
              ],
            )
          ).rows.length === 1,
      ),
    finish: (l, result) =>
      db.transaction(async (tx) => {
        const {
          rows: [row],
        } = await tx.query(
          `${select} AND a.network_hash=$4 AND a.operation_id=$5
        AND a.lease_owner=$6 AND a.lease_until>clock_timestamp() AND a.closed_at IS NULL
        FOR UPDATE OF a`,
          [...scope, l.attempt.hash, l.attempt.operationId, l.token],
        )

        if (
          !row ||
          row.generation !== l.attempt.generation ||
          Number(row.chain_id) !== l.attempt.chainId
        )
          return

        if (result.state === 'terminal') {
          const { attempt, terms } = decode(row)
          return attempt.kind === 'mint'
            ? postMint(tx, p, attempt, terms, result.evidence as MintEvidence, hooks)
            : postSponsored(
                tx,
                attempt,
                terms,
                row.budget_day,
                result.evidence as SponsoredEvidence,
              )
        }

        if (result.state !== 'submitted') await lock(tx, cashLock)

        const delay = result.state === 'stalled' ? 0 : result.retryDelaySeconds
        await tx.query(
          `UPDATE signed_attempts SET state=$2,next_run_at=now()+$3*interval '1 second',
        lease_owner=NULL,lease_until=NULL,failures=CASE WHEN $2='submitted' THEN 0 ELSE failures END
        WHERE id=$1`,
          [row.id, result.state, delay],
        )
        await tx.query('UPDATE operations SET state=$2 WHERE id=$1', [
          row.operation_id,
          result.state === 'stalled' ? 'unknown' : result.state,
        ])
      }),
  }

  // The scanner can find a late finalized receipt after the broadcaster stalled. Same verifier
  // and posting transaction, but use the full hash binding rather than resurrecting a send lease.

  async function reconcile(tx: Sql, r: NonNullable<Awaited<ReturnType<typeof canonical>>>) {
    const row = await get(tx, r.transactionHash, true)

    if (!row) return

    const { attempt, terms } = decode(row)
    validateLogs(r)

    if (attempt.kind !== 'mint') {
      const e = sponsoredEvidence(p, attempt, r)
      const expected = e.result === 'success' ? 'finalized' : 'reverted'
      requireThat(!row.closed_at || row.state === expected, 'Conflicting canonical status')

      if (row.closed_at) await verifySettledFee(tx, attempt, e)

      return postSponsored(tx, attempt, terms, row.budget_day, e)
    }

    // A receipt for an attempt retired as proven absent contradicts the proof.
    requireThat(row.state !== 'expired', 'Conflicting canonical status')
    let evidence: MintEvidence

    try {
      evidence = mintEvidence(p, attempt, terms, r)
    } catch (e) {
      if (
        !(e instanceof UnverifiedIssuerFee) ||
        p.token.toLowerCase() === p.feeToken.toLowerCase() ||
        r.feeToken?.toLowerCase() === p.token.toLowerCase()
      ) {
        throw e
      }

      if (row.closed_at) return

      // Fence a concurrent sender. Keep the original bytes, nonce and hash open for read-only
      // recovery. Only fee verification failed; this is NOT a gap in token activity.
      await recordSettlementGap(tx, row, r)
      return
    }

    if (!row.closed_at) await postMint(tx, p, attempt, terms, evidence, hooks)
  }

  // A poll reservation is only a rate limit. It never acquires a send lease, changes the
  // attempt generation or releases its nonce. A crash before posting just delays the next read.
  async function pollStalled(onlyOperation: string | null = null) {
    const hashes = await db.transaction(async (tx) => {
      const { rows } = await tx.query(
        `WITH batch AS (SELECT a.id,a.next_run_at AS due FROM signed_attempts a
         JOIN operations o ON o.id=a.operation_id WHERE
         (EXISTS(SELECT FROM issuance_attempts i WHERE i.attempt_id=a.id) OR
          EXISTS(SELECT FROM sponsored_attempts s WHERE s.attempt_id=a.id))
         AND o.chain_id=$1 AND o.controller=$2 AND o.token=$3 AND a.closed_at IS NULL
         AND ($4::uuid IS NULL OR a.operation_id=$4)
         AND (a.state='stalled' OR (NOT (${notQuarantined}) AND
           a.state IN ('queued','unknown','submitted')))
         AND (a.next_run_at<=clock_timestamp()
           OR a.next_run_at>clock_timestamp()+interval '60 seconds')
         ORDER BY a.next_run_at,a.id LIMIT 20 FOR UPDATE OF a SKIP LOCKED),
         polled AS (UPDATE signed_attempts a
         SET next_run_at=clock_timestamp()+interval '60 seconds' FROM batch WHERE a.id=batch.id
         RETURNING a.network_hash,batch.due,a.id)
         SELECT network_hash FROM polled ORDER BY due,id`,
        [...scope, onlyOperation],
      )
      return rows.map((r) => r.network_hash as Hex)
    })

    let failed = false

    for (const hash of hashes) {
      try {
        const r = await canonical(source, p.chainId, hash)

        if (r) await db.transaction((tx) => reconcile(tx, r))
        else if (source.history) {
          const row = await db.transaction((tx) => get(tx, hash))

          if (row && !row.closed_at && row.state === 'stalled') {
            const { attempt } = decode(row)

            if (row.kind !== 'mint')
              await retirementPage(db, p, source, source.history, attempt)
            else if (retryIssuer) await retireIssuer(db, p, source, source.history, attempt)
          }
        }
      } catch {

        // One unavailable history must not starve the rest of the reserved batch.
        failed = true
      }
    }

    if (failed) throw new Error('Stalled receipt poll incomplete')
  }

  return { store, finalized, reconcile, pollStalled }
}
