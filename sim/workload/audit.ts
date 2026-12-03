// The final ledger of a workload run, read once the simulation has stopped (nothing else runs, so
// a plain connection sees the state the service left). Only append-only facts and final states
// are read; the checkers (checkers.ts) compare them with the history and the chain.
import { Client } from 'pg'
import type { Ledger } from '../checkers.ts'
import type { Cluster } from '../storage.ts'

export async function readLedger(
  cluster: Cluster,
  database: string,
  d: { chainId: number; token: string },
): Promise<Ledger> {
  const client = new Client({ connectionString: cluster.connectionString(database) })
  await client.connect()

  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const q = async <T>(sql: string, args: unknown[] = []) =>
      (await client.query(sql, args)).rows as T[]
    const token = d.token.toLowerCase()
    const operations = await q<Ledger['operations'][number]>(
      `SELECT id,owner,kind,request_key AS "requestKey",state,units::text,cents,alias,recipient,
      reference FROM operations ORDER BY created_at,id`,
    )
    const bank = await q<Ledger['bank'][number]>(
      `SELECT b.id,b.operation_id AS operation,b.kind,b.cents,c.delta_cents AS delta
      FROM bank_movements b LEFT JOIN cash_movements c ON c.bank_id=b.id ORDER BY b.posted_at,b.id`,
    )
    const [position] = await q<{ cents: number }>('SELECT cents FROM cash_position')
    const funded = await q<Ledger['funded'][number]>(
      `SELECT f.operation_id AS operation,f.credit_id AS credit,e.block_number::text AS "mintBlock"
      FROM funded_obligations f LEFT JOIN finalized_events e ON e.id=f.minted_event_id
      ORDER BY f.operation_id`,
    )
    const payables = await q<Ledger['payables'][number]>(
      `SELECT p.operation_id AS operation,p.cents,e.block_number::text AS "burnBlock",
      p.receipt_id AS receipt FROM burn_payables p JOIN finalized_events e ON e.id=p.burn_event_id
      ORDER BY p.operation_id`,
    )
    const supplyEvents = await q<Ledger['supplyEvents'][number]>(
      `SELECT event_type AS type,block_number::text AS block,
      coalesce(fields->>'amount',fields->>'units') AS units FROM finalized_events
      WHERE chain_id=$1 AND emitter=$2 AND event_type IN ('mint','burn') ORDER BY id`,
      [d.chainId, token],
    )
    const activity = await q<Ledger['activity'][number]>(
      `SELECT block_number::text AS block,sender,recipient,units::text FROM token_activity
      WHERE chain_id=$1 AND token=$2 ORDER BY block_number,tx_hash,log_index`,
      [d.chainId, token],
    )
    const finalizedAttempts = await q<Ledger['finalizedAttempts'][number]>(
      `SELECT operation_id AS operation,count(*)::int AS count FROM signed_attempts
      WHERE state='finalized' GROUP BY operation_id ORDER BY operation_id`,
    )
    const paymentAttempts = await q<Ledger['paymentAttempts'][number]>(
      `SELECT a.operation_id AS operation,a.state FROM signed_attempts a
      JOIN operations o ON o.id=a.operation_id WHERE o.kind IN ('transfer','redemption')
      ORDER BY a.operation_id,a.id`,
    )
    const issuerAttempts = await q<Ledger['issuerAttempts'][number]>(
      `SELECT a.operation_id AS operation,a.network_hash AS hash,a.state,
      EXISTS (SELECT FROM issuer_absences x WHERE x.attempt_id=a.id) AS proven
      FROM signed_attempts a JOIN issuance_attempts i ON i.attempt_id=a.id
      ORDER BY a.operation_id,a.id`,
    )
    const [cursor] = await q<{ block: string; hash: string }>(
      `SELECT block_number::text AS block,block_hash AS hash FROM scan_cursors
      WHERE chain_id=$1 AND emitter=$2 AND stream='activity'`,
      [d.chainId, token],
    )
    await client.query('COMMIT')
    return {
      operations,
      bank,
      cashPosition: position?.cents ?? 0,
      funded,
      payables,
      supplyEvents,
      activity,
      finalizedAttempts,
      paymentAttempts,
      issuerAttempts,
      cursor: cursor ?? null,
    }
  } finally {
    await client.end()
  }
}
