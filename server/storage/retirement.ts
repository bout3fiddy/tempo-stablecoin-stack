import { isAddressEqual, type Hex } from 'viem'
import { Addresses } from 'viem/tempo'
import { requireThat } from '../../chain/deploy/network.ts'
import { lock, type Database, type Sql } from '../../db/index.ts'
import { absencePage, type Anchor } from '../chain/absence.ts'
import type { Deployment, HistorySource, ReceiptSource } from '../main/ports.ts'
import { lockWallet } from '../payments/operations.ts'
import type { Attempt } from '../submission/outbox.ts'
import { reconcileOne, type RetryProof } from '../submission/reconcile.ts'
import { issuerLock } from '../workers/issuance.ts'
import { walletPaid } from './sponsored-receipt.ts'

interface Candidate extends Anchor {
  id: string
  reference: string
  units: string
  budget_day: number
}

async function snapshot(tx: Sql, a: Attempt, p: Deployment, locked = false) {
  const { rows } = await tx.query<Candidate>(
    `SELECT a.id,o.intent->'validAfter' AS start,o.reference,o.units::text,
    r.route_height::text,r.route_hash,s.budget_day,c.block_number::text AS pin,
    c.block_hash AS pin_hash,g.next_block::text,g.first_block::text,g.parent_hash
    FROM signed_attempts a JOIN sponsored_attempts s ON s.attempt_id=a.id
    JOIN sponsored_reviews r ON r.operation_id=s.operation_id AND r.generation=s.generation
    JOIN operations o ON o.id=a.operation_id JOIN scan_cursors c ON c.chain_id=a.chain_id
    AND c.emitter=o.controller AND c.stream='settlement'
    LEFT JOIN retirement_pages g ON g.attempt_id=a.id WHERE a.operation_id=$1 AND s.generation=$2
    AND a.network_hash=$3 AND a.chain_id=$4 AND a.closed_at IS NULL AND a.state='stalled'
    AND o.state='unknown' AND o.owner=a.sender AND o.chain_id=a.chain_id AND o.controller=$5
    AND NOT EXISTS (SELECT FROM retirement_conflicts x WHERE x.attempt_id=a.id)
    AND o.token=$6 AND o.expires_at=a.expires_at ${locked ? 'FOR UPDATE OF a,o' : ''}`,
    [
      a.operationId,
      a.generation,
      a.hash,
      a.chainId,
      p.controller.toLowerCase(),
      p.token.toLowerCase(),
    ],
  )
  return rows[0]
}

async function effectEvent(
  tx: Sql,
  p: Deployment,
  a: Attempt,
  row: Candidate,
  first: bigint,
  last: bigint,
) {

  // Plain transfers have no ref. An ambiguous same-size principal or escrow in the validity
  // interval is not absence. Check linked facts and controller refs even under other hashes.
  const effects = await tx.query(
    `SELECT e.id FROM finalized_events e WHERE e.chain_id=$1 AND
    (e.operation_id=$2 OR e.tx_hash=$3 OR (e.emitter=$4 AND e.fields ? 'ref' AND
     e.fields->>'ref'=$5) OR
    (e.emitter=$6 AND e.block_number BETWEEN $7 AND $8 AND e.event_type='transfer'
     AND e.fields->>'from'=$9 AND e.fields->>'amount'=$10 AND NOT EXISTS (
       SELECT FROM operations o JOIN signed_attempts a ON a.operation_id=o.id
       JOIN sponsored_attempts s ON s.attempt_id=a.id
       JOIN finalized_deliveries d ON d.operation_id=o.id
       WHERE o.id=e.operation_id AND o.id<>$2 AND o.chain_id=e.chain_id AND o.token=e.emitter
       AND o.controller=$4 AND o.kind='transfer' AND o.kind=$12 AND o.owner=$9
       AND o.state='finalized'
       AND a.network_hash=e.tx_hash AND a.sender=o.owner AND a.chain_id=o.chain_id
       AND a.state='finalized' AND a.closed_at IS NOT NULL AND s.payer IN ($11,o.owner)
       AND s.fee_token=o.token
       AND d.event_id=e.id AND d.disposition='delivered' AND d.units=o.units
       AND d.units::text=e.fields->>'amount' AND d.requested_address=o.recipient
       AND d.resolved_receiver=o.recipient AND d.actual_credited_address=e.fields->>'to'
     ))) ORDER BY e.id LIMIT 1`,
    [
      a.chainId,
      a.operationId,
      a.hash,
      p.controller.toLowerCase(),
      row.reference,
      p.token.toLowerCase(),
      String(first),
      String(last),
      a.sender.toLowerCase(),
      row.units,
      p.sponsor.toLowerCase(),
      a.kind,
    ],
  )
  return effects.rows[0]?.id
}

// Fee debits of this payer in the validity window ($5..$6) under hashes no attempt signed.
const unsignedDebits = `FROM finalized_events f WHERE f.chain_id=$1 AND f.emitter=$2
  AND f.event_type IN ('fee','transfer') AND f.fields->>'from'=$3 AND f.fields->>'to'=$4
  AND f.block_number BETWEEN $5 AND $6
  AND NOT EXISTS (SELECT FROM signed_attempts y WHERE y.network_hash=f.tx_hash)`
const debitArgs = (a: Attempt, span: [bigint, bigint]) => [
  a.chainId,
  a.feeToken.toLowerCase(),
  a.payer.toLowerCase(),
  Addresses.feeManager.toLowerCase(),
  String(span[0]),
  String(span[1]),
]

const strangerPageSize = 32
const strangerPagesMax = 128

/**
 * The unsigned fee debits in the window whose transaction another sender sent: another service of
 * this payer, never a twin of these bytes. Read before the page's transaction (the window is at or
 * below the indexed cut, so its debits are already final). Paginates beyond 32 debits up to a
 * bounded page cap (`strangerPagesMax`, failing closed only beyond 4,096 unsigned debits).
 */
async function strangers(db: Database, source: ReceiptSource, a: Attempt, span: [bigint, bigint]) {
  const cleared: Hex[] = []
  let after = ''

  for (let page = 0; page < strangerPagesMax; page++) {
    const { rows } = await db.transaction((tx) =>
      tx.query<{ hash: Hex }>(
        `SELECT DISTINCT f.tx_hash AS hash ${unsignedDebits} AND f.tx_hash > $7
        ORDER BY 1 LIMIT $8`,
        [...debitArgs(a, span), after, strangerPageSize],
      ),
    )

    for (const { hash } of rows) {
      requireThat(hash > after, 'Non-monotonic stranger cursor')
      after = hash
      const r = await source.receipt(hash)

      if (r && r.transactionHash === hash && !isAddressEqual(r.from, a.sender)) cleared.push(hash)
    }

    if (rows.length < strangerPageSize) return cleared
  }

  return []
}

/**
 * Whether bytes proven never to land may give back what they hold. Not while the index contradicts
 * the walk: an event carrying this hash, or one linked to the operation under a hash no other
 * attempt of it signed. Nor, once the nonce moved (`cleared` is then not null), while a fee debit
 * of this payer in the window has a hash no attempt signed and its sender is not cleared as
 * another: the fee payer signs the fields and the sender, not the sender's signature, so a twin of
 * these bytes under a fresh signature may have consumed the nonce and spent the reservation.
 */
async function releasable(
  tx: Sql,
  a: Attempt,
  id: string,
  span: [bigint, bigint],
  cleared: Hex[] | null,
) {
  const {
    rows: [held],
  } = await tx.query<{ contradiction: boolean; twin: boolean }>(
    `SELECT EXISTS (SELECT FROM finalized_events e WHERE e.chain_id=$1 AND (e.tx_hash=$9 OR
      (e.operation_id=$8 AND NOT EXISTS (SELECT FROM signed_attempts x WHERE x.operation_id=$8
      AND x.network_hash=e.tx_hash AND x.id<>$10)))) AS contradiction,
    $7::boolean AND EXISTS (SELECT ${unsignedDebits}
      AND f.tx_hash<>ALL($11::text[])) AS twin`,
    [
      ...debitArgs(a, span),
      cleared !== null && !walletPaid(a),
      a.operationId,
      a.hash,
      id,
      cleared ?? [],
    ],
  )
  return !held!.contradiction && !held!.twin
}

/** Gives back what an attempt that can never land holds: its reservations and its wallet's lane.
 * The caller decides the operation's state. */
async function release(tx: Sql, a: Attempt, row: Candidate) {

  // A wallet-paid attempt reserved no sponsor float or sponsored day budget.
  if (!walletPaid(a)) {
    const float = await tx.query(
      `UPDATE sponsor_budget SET reserved=reserved-$3
      WHERE payer=$1 AND token=$2 RETURNING payer`,
      [a.payer.toLowerCase(), a.feeToken.toLowerCase(), String(a.ceiling)],
    )
    const wallet = await tx.query(
      `UPDATE wallet_budget SET reserved=reserved-$3 WHERE owner=$1
      AND day=$2 RETURNING owner`,
      [a.sender.toLowerCase(), row.budget_day, String(a.ceiling)],
    )
    requireThat(float.rows.length === 1, 'Missing original reservation')
    requireThat(wallet.rows.length === 1, 'Missing original reservation')
  }

  await tx.query(
    `UPDATE signed_attempts SET state='expired',closed_at=now(),lease_owner=NULL,
    lease_until=NULL WHERE id=$1`,
    [row.id],
  )
  await tx.query(`DELETE FROM retirement_pages WHERE attempt_id=$1`, [row.id])
}

type Absence = Pick<
  RetryProof,
  'blockNumber' | 'blockHash' | 'finalizedTimestamp' | 'finalizedNonce'
>

// The proof that lets a fresh review sign the same unconsumed nonce again (sponsored.ts bind).
async function recordAbsence(
  tx: Sql,
  a: Attempt,
  row: Candidate,
  first: bigint,
  proof: Absence,
  nextGeneration: number,
) {
  await tx.query(`INSERT INTO absent_attempts VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [
    row.id,
    a.generation,
    nextGeneration,
    String(first),
    String(proof.blockNumber),
    proof.blockHash,
    proof.finalizedTimestamp,
    String(proof.finalizedNonce),
    row.pin,
    row.pin_hash,
  ])
}

async function retire(tx: Sql, a: Attempt, row: Candidate, first: bigint, proof: RetryProof) {

  // snapshot just re-read and locked the full immutable attempt key. No newer attempt or receipt
  // can be closed with this proof. A committed terminal decision is ineligible on a replay.
  await reconcileOne(
    {
      readAttempt: async () => a,
      resolve: async (_, decision) => {
        requireThat(decision.state === 'expired', 'Unexpected retirement decision')
        requireThat(decision.releaseUnits === a.ceiling, 'Unexpected retirement decision')
        await recordAbsence(tx, a, row, first, proof, decision.nextGeneration)
        await release(tx, a, row)
        await tx.query(`UPDATE operations SET state='expired' WHERE id=$1`, [a.operationId])
      },
    },
    a,
    proof,
  )
}

type AbsencePage = NonNullable<Awaited<ReturnType<typeof absencePage>>>

async function finishAbsentPage(
  tx: Sql,
  p: Deployment,
  a: Attempt,
  row: Candidate,
  page: Extract<AbsencePage, { state: 'absent' }>,
  last: bigint,
) {
  const effect = await effectEvent(tx, p, a, row, page.first, last)

  if (effect != null) {
    await tx.query(
      `INSERT INTO retirement_effects VALUES($1,$2) ON CONFLICT(attempt_id)
      DO UPDATE SET event_id=excluded.event_id WHERE retirement_effects.event_id<>$2`,
      [row.id, effect],
    )

    // Proven absent, yet something like the payment happened elsewhere. These bytes can never
    // land: give back the lane and the reservation, record the absence for the nonce's reuse,
    // and leave the operation unknown, since that effect may be this payment. Evidence that
    // contradicts the walk keeps the last page eligible for recheck instead.
    if (!(await releasable(tx, a, row.id, [page.first, last], null))) return

    requireThat(page.timestamp >= a.validBefore, 'Insufficient retry proof')
    requireThat(page.nonce === BigInt(a.nonce), 'Insufficient retry proof')
    requireThat(Number.isSafeInteger(a.generation + 1), 'Insufficient retry proof')
    const proof = {
      blockNumber: last,
      blockHash: page.hash,
      finalizedTimestamp: page.timestamp,
      finalizedNonce: page.nonce,
    }
    await recordAbsence(tx, a, row, page.first, proof, a.generation + 1)
    await release(tx, a, row)
    return
  }

  await retire(tx, a, row, page.first, {
    operationId: a.operationId,
    generation: a.generation,
    hash: a.hash,
    chainId: a.chainId,
    sender: a.sender,
    nonceKey: a.nonceKey,
    blockNumber: last,
    blockHash: page.hash,
    finalizedTimestamp: page.timestamp,
    finalizedNonce: page.nonce,
    history: 'absent',
    events: 'no-operation-effect',
  })
}

export async function retirementPage(
  db: Database,
  p: Deployment,
  source: ReceiptSource,
  history: HistorySource,
  a: Attempt,
) {
  const prior = await db.transaction((tx) => snapshot(tx, a, p))

  if (!prior) return

  const page = await absencePage(source, history, a, prior)

  if (!page) return

  const last = page.next - 1n
  const moved = page.state === 'conflict' && page.reason === 'nonce' && !walletPaid(a)
  const cleared = moved ? await strangers(db, source, a, [page.first, last]) : []
  await db.transaction(async (tx) => {
    await lockWallet(tx, a.sender)
    const row = await snapshot(tx, a, p, true)

    if (
      !row ||
      row.next_block !== prior.next_block ||
      row.parent_hash !== prior.parent_hash ||
      row.pin !== prior.pin ||
      row.pin_hash !== prior.pin_hash
    ) {
      return
    }

    if (page.state === 'conflict') {
      await tx.query(`INSERT INTO retirement_conflicts VALUES ($1,$2,$3,$4)`, [
        row.id,
        String(last),
        page.hash,
        page.reason,
      ])

      // An inclusion is positive evidence: its receipt settles the attempt, which stays open until
      // then. A nonce consumed by other bytes, with these in no walked block up to one at or past
      // validBefore, means they can never land. Free the wallet's lane and the reservation; the
      // operation stays unknown, since the transaction that moved the nonce may carry the payment.
      if (
        page.reason === 'nonce' &&
        (await releasable(tx, a, row.id, [page.first, last], cleared))
      ) {
        await release(tx, a, row)
      }
    } else if (page.state === 'more') {
      await tx.query(
        `INSERT INTO retirement_pages VALUES($1,$2,$3,$4) ON CONFLICT(attempt_id)
        DO UPDATE SET next_block=excluded.next_block,parent_hash=excluded.parent_hash`,
        [row.id, String(page.first), String(page.next), page.hash],
      )
      await tx.query(
        `UPDATE signed_attempts SET next_run_at=now()+interval '1 second' WHERE id=$1`,
        [row.id],
      )
    } else {
      await finishAbsentPage(tx, p, a, row, page, last)
    }
  })
}

interface IssuerCandidate {
  id: string
  reference: string
  pin: string
  pin_hash: Hex
}

// A stalled, bound issuer attempt and the settlement cut that certifies the event index.
async function issuerSnapshot(tx: Sql, a: Attempt, p: Deployment, locked = false) {
  const { rows } = await tx.query<IssuerCandidate>(
    `SELECT a.id,o.reference,c.block_number::text AS pin,c.block_hash AS pin_hash
    FROM signed_attempts a JOIN issuance_attempts i ON i.attempt_id=a.id
    JOIN operations o ON o.id=a.operation_id JOIN mint_jobs j ON j.operation_id=o.id
    JOIN funded_obligations f ON f.operation_id=o.id JOIN scan_cursors c
    ON c.chain_id=a.chain_id AND c.emitter=o.controller AND c.stream='settlement'
    WHERE a.operation_id=$1 AND a.network_hash=$2 AND a.chain_id=$3 AND a.sender=$4
    AND a.nonce_key=$5 AND a.nonce=$6 AND a.closed_at IS NULL AND a.state='stalled'
    AND o.state='unknown' AND o.chain_id=a.chain_id AND o.controller=$7 AND o.token=$8
    AND j.state='bound' AND f.minted_event_id IS NULL
    AND NOT EXISTS (SELECT FROM settlement_gaps g WHERE g.attempt_id=a.id)
    AND NOT EXISTS (SELECT FROM incompatible_funding q WHERE q.operation_id=a.operation_id)
    ${locked ? 'FOR UPDATE OF a,o,j' : ''}`,
    [
      a.operationId,
      a.hash,
      a.chainId,
      a.sender.toLowerCase(),
      String(a.nonceKey),
      a.nonce,
      p.controller.toLowerCase(),
      p.token.toLowerCase(),
    ],
  )
  return rows[0]
}

/**
 * Retires an expired issuer attempt once it is proven absent, so that issuance signs again for
 * the same deposit reference. The proof, as for sponsored attempts: at a finalized, indexed cut
 * whose block is at or past validBefore (no later block can include the attempt), the attempt
 * has no receipt and its lane nonce is still unconsumed, and the indexed events show no effect
 * of the operation or its reference. Anything else leaves it stalled for reconciliation.
 */
export async function retireIssuer(
  db: Database,
  p: Deployment,
  source: ReceiptSource,
  history: HistorySource,
  a: Attempt,
) {
  const prior = await db.transaction((tx) => issuerSnapshot(tx, a, p))

  if (!prior) return

  const pin = BigInt(prior.pin)
  requireThat((await source.chainId()) === a.chainId, 'Unverified event checkpoint')
  requireThat(pin <= (await source.head()), 'Unverified event checkpoint')
  requireThat((await source.blockHash(pin)) === prior.pin_hash, 'Unverified event checkpoint')
  const cut = await history.block(pin)
  requireThat(cut.number === pin, 'Unverified event checkpoint')
  requireThat(cut.hash === prior.pin_hash, 'Unverified event checkpoint')

  if (cut.timestamp < BigInt(a.validBefore) || (await source.receipt(a.hash))) return

  const nonce = await history.nonce(a.sender, a.nonceKey, pin)

  if (nonce !== BigInt(a.nonce)) return

  requireThat((await source.blockHash(pin)) === prior.pin_hash, 'Historical block changed')
  await db.transaction(async (tx) => {
    await lock(tx, issuerLock(a.chainId, a.sender, a.nonceKey))
    const row = await issuerSnapshot(tx, a, p, true)

    if (!row || row.pin !== prior.pin || row.pin_hash !== prior.pin_hash) return

    const effects = await tx.query(
      `SELECT FROM finalized_events e WHERE e.chain_id=$1 AND (e.operation_id=$2 OR
      e.tx_hash=$3 OR (e.emitter IN ($4,$5) AND e.fields ? 'ref' AND e.fields->>'ref'=$6))
      LIMIT 1`,
      [
        a.chainId,
        a.operationId,
        a.hash,
        p.controller.toLowerCase(),
        p.token.toLowerCase(),
        row.reference,
      ],
    )

    if (effects.rows.length) return

    await reconcileOne(
      {
        readAttempt: async () => a,
        resolve: async (_, decision) => {
          requireThat(decision.state === 'expired', 'Unexpected retirement decision')
          await tx.query(`INSERT INTO issuer_absences VALUES ($1,$2,$3,$4,$5,$6)`, [
            row.id,
            a.operationId,
            String(pin),
            prior.pin_hash,
            decision.proof.finalizedTimestamp,
            String(decision.proof.finalizedNonce),
          ])
          await tx.query(
            `UPDATE signed_attempts SET state='expired',closed_at=now(),lease_owner=NULL,
            lease_until=NULL WHERE id=$1`,
            [row.id],
          )
          const job = await tx.query(
            `UPDATE mint_jobs SET state='ready',failures=0,lease_owner=NULL,lease_until=NULL,
            next_run_at=now() WHERE operation_id=$1 AND state='bound' RETURNING operation_id`,
            [a.operationId],
          )
          requireThat(job.rows.length === 1, 'Missing bound mint job')
          await tx.query(`UPDATE operations SET state='funded' WHERE id=$1`, [a.operationId])
        },
      },
      a,
      {
        operationId: a.operationId,
        generation: a.generation,
        hash: a.hash,
        chainId: a.chainId,
        sender: a.sender,
        nonceKey: a.nonceKey,
        blockNumber: pin,
        blockHash: prior.pin_hash,
        finalizedTimestamp: Number(cut.timestamp),
        finalizedNonce: nonce,
        history: 'absent',
        events: 'no-operation-effect',
      },
    )
  })
}
