import { operationRef } from '../../shared/protocol/reference.ts'
import type { Address, Hex } from 'viem'
import { lock, type Database, type Sql } from '../../db/index.ts'
import { requireThat } from '../../chain/deploy/network.ts'
import { issuerEntry, type Attempt, type Bound, type FundedMint } from '../submission/outbox.ts'
import type { Deployment, Hooks, MintTerms } from '../main/ports.ts'
import { cashLock } from '../payments/bank.ts'
import { tokenUnits } from '../../shared/units.ts'

export interface MintQuote {
  nonce: number
  sign(work: FundedMint): Promise<Hex>
}
export type MintPricing = (terms: MintTerms) => Promise<MintQuote>

/** Serializes signing and retirement on one issuer nonce lane. */
export const issuerLock = (chainId: number, issuer: string, nonceKey: bigint) =>
  `issuer:${chainId}:${issuer.toLowerCase()}:${nonceKey}`

// Shared with protected admission: only these funded jobs are eligible for an issuance retry.
export const openMintJobs = `FROM mint_jobs j JOIN funded_obligations f USING(operation_id)
  JOIN bank_movements b ON b.id=f.credit_id AND b.operation_id=f.operation_id
  JOIN operations o ON o.id=f.operation_id AND o.kind=b.kind
  WHERE j.state='ready' AND f.minted_event_id IS NULL AND o.state='funded'
  AND o.kind IN ('deposit','corporate_deposit') AND o.chain_id=$1 AND o.controller=$2
  AND o.token=$3 AND o.units=b.cents::bigint*10000 AND o.recipient=o.owner
  AND NOT EXISTS (SELECT FROM incompatible_funding q WHERE q.operation_id=o.id)`

async function persist(tx: Sql, a: Attempt, id: () => string) {
  const attemptId = id()
  await tx.exec('SET LOCAL synchronous_commit=on')
  await tx.query(
    `INSERT INTO signed_attempts(id,operation_id,chain_id,sender,nonce_key,nonce,
    signed_bytes,network_hash,expires_at) VALUES($1,$2,$3,$4,$5,$6,decode($7,'hex'),$8,
    to_timestamp($9))`,
    [
      attemptId,
      a.operationId,
      a.chainId,
      a.sender.toLowerCase(),
      String(a.nonceKey),
      a.nonce,
      a.bytes.slice(2),
      a.hash,
      a.validBefore,
    ],
  )
  await tx.query(`INSERT INTO issuance_attempts VALUES ($1,$2,$3,$4,$5)`, [
    attemptId,
    a.operationId,
    a.payer.toLowerCase(),
    a.feeToken.toLowerCase(),
    String(a.ceiling),
  ])
  await tx.query(`UPDATE operations SET state='queued' WHERE id=$1`, [a.operationId])
  await tx.query(
    `UPDATE mint_jobs SET state='bound',lease_until=NULL,lease_owner=NULL
    WHERE operation_id=$1`,
    [a.operationId],
  )
  return {
    operationId: a.operationId,
    generation: a.generation,
    hash: a.hash,
    status: 'queued',
  } as const
}

export function issuance(
  db: Database,
  p: Deployment,
  price: MintPricing,
  now: () => number,
  hooks: Hooks = {},
  id: () => string,
) {
  const deployment = [p.chainId, p.controller.toLowerCase(), p.token.toLowerCase()]
  const lane = [p.chainId, p.issuer.toLowerCase(), String(p.nonceKey)]
  const active = `SELECT 1 FROM signed_attempts WHERE chain_id=$1 AND sender=$2
    AND nonce_key=$3 AND closed_at IS NULL LIMIT 1`

  async function claim(onlyOperation: string | null) {
    return db.transaction(async (tx) => {
      if ((await tx.query(active, lane)).rows.length) return null

      const {
        rows: [job],
      } = await tx.query(
        `SELECT o.id,o.reference,o.recipient,o.units,j.failures
        ${openMintJobs}
        AND (j.next_run_at<=now() OR j.next_run_at>now()+interval '60 seconds')
        AND (j.lease_until IS NULL OR j.lease_until<=now()
          OR j.lease_until>now()+interval '60 seconds')
        AND ($4::uuid IS NULL OR o.id=$4)
        ORDER BY j.next_run_at,o.id LIMIT 1 FOR UPDATE OF j SKIP LOCKED`,
        [...deployment, onlyOperation],
      )

      if (!job) return null

      if (job.reference !== operationRef(p.chainId, p.controller, 'deposit', job.id)) {
        await tx.query(
          'INSERT INTO incompatible_funding(operation_id) VALUES($1) ON CONFLICT DO NOTHING',
          [job.id],
        )
        return null
      }

      const lease = id()
      await tx.query(
        `UPDATE mint_jobs SET failures=failures+1,lease_owner=$2,
        lease_until=now()+interval '60 seconds' WHERE operation_id=$1`,
        [job.id, lease],
      )
      return {
        id: String(job.id),
        lease,
        ref: job.reference as Hex,
        recipient: job.recipient as Address,
        units: tokenUnits(BigInt(job.units)),
      }
    })
  }

  // One sequential issuer lane: at most one new signature per tick. The broadcast batch is 20.

  return async function issue(onlyOperation: string | null = null) {
    const job = await claim(onlyOperation)

    if (!job) return

    try {
      const quote = await price(job)
      const enqueue = issuerEntry(
        {
          bindMint: (operationId, generation, build) =>
            db.transaction(async (tx) => {
              await lock(tx, issuerLock(p.chainId, p.issuer, p.nonceKey))
              // An attempt proven absent past its validity, or finalized as reverted (nothing
              // minted, its reference unconsumed), is retired; any other is the binding.
              const {
                rows: [prior],
              } = await tx.query(
                `SELECT network_hash,state FROM signed_attempts a WHERE operation_id=$1
          AND NOT EXISTS (SELECT FROM issuer_absences x WHERE x.attempt_id=a.id)
          AND NOT (a.state='reverted' AND a.closed_at IS NOT NULL) ORDER BY a.id LIMIT 1`,
                [operationId],
              )

              if (prior)
                return {
                  operationId,
                  generation,
                  hash: prior.network_hash,
                  status: prior.state,
                } as Bound

              requireThat(!(await tx.query(active, lane)).rows.length, 'Issuer lane busy')
              const {
                rows: [row],
              } = await tx.query(
                `SELECT o.reference,o.recipient,o.units ${openMintJobs}
          AND j.operation_id=$4 AND j.lease_owner=$5 AND j.lease_until>clock_timestamp()
          FOR UPDATE OF j,o,f`,
                [...deployment, operationId, job.lease],
              )
              requireThat(
                row &&
                  row.reference === job.ref &&
                  row.recipient === job.recipient &&
                  tokenUnits(BigInt(row.units)) === job.units &&
                  generation === 1,
                'Funded lease changed',
              )
              // A nonce proven unconsumed after its attempt's validity may be signed again.
              const conflict = await tx.query(
                `SELECT 1 FROM signed_attempts a WHERE chain_id=$1
          AND sender=$2 AND nonce_key=$3 AND nonce >= $4 AND NOT EXISTS (SELECT FROM
          issuer_absences x WHERE x.attempt_id=a.id AND x.finalized_nonce=$4) LIMIT 1`,
                [...lane, quote.nonce],
              )
              requireThat(!conflict.rows.length, 'Nonce needs reconciliation')
              const a = await build({
                depositId: operationId,
                generation,
                ref: row.reference,
                recipient: row.recipient,
                units: tokenUnits(BigInt(row.units)),
                nonce: quote.nonce,
              })
              return persist(tx, a, id)
            }),
        },
        p,
        now,
        quote.sign,
      )
      await enqueue(job.id, 1)
    } catch {
      // Nothing was signed for this lease: the funded job retries, backing off to once a
      // minute, until it mints. It never stalls for a count of failures (an underfunded issuer
      // or an RPC outage ends); issuer_health holds new deposits while it keeps failing.
      await db.transaction(async (tx) => {
        await lock(tx, cashLock)
        await tx.query(
          `UPDATE mint_jobs SET lease_owner=NULL,lease_until=NULL,
        next_run_at=now()+least(60,power(2,least(failures,6)))*interval '1 second'
        WHERE operation_id=$1 AND lease_owner=$2`,
          [job.id, job.lease],
        )
      })
      return
    }

    await hooks.afterBindBeforeSubmit?.(job.id)
  }
}
