import { lock, type Database, type Sql } from '../../db/index.ts'
import {
  globalPerDay,
  limits,
  proposalSeconds,
  proposalsPerHour,
  type Target,
  type TopUpTerms,
} from './demo.ts'

/** A refusal with the HTTP status the public routes answer; the message is safe to show. */
export class TopUpRefused extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 429 | 503,
    message: string,
  ) {
    super(message)
  }
}

export type TopUpState =
  'proposed' | 'confirmed' | 'executing' | 'submitted' | 'settled' | 'failed' | 'uncertain'

export type TopUpRow = {
  id: string
  target: Target
  recipient: string
  units: string | null
  confirmation: string
  state: TopUpState
  proposedAt: Date
  confirmedAt: Date | null
  claimedAt: Date | null
  reference: string | null
  notice: string | null
}

/** A claimed execution older than this is presumed crashed and may be reclaimed. */
export const leaseSeconds = 120

const columns = `id::text, target, recipient, units::text AS units, confirmation, state,
  proposed_at AS "proposedAt", confirmed_at AS "confirmedAt", claimed_at AS "claimedAt",
  reference, notice`

// Rows whose execution never left this service (refused before any chain or ledger effect)
// return their slot; everything else, including an uncertain faucet request, keeps it.
const spent = `confirmed_at > $1 AND NOT (state = 'failed' AND reference IS NULL)`

const seconds = (at: Date, s: number) => new Date(at.getTime() - s * 1000)

async function read(tx: Sql, id: string, forUpdate = false) {
  const { rows } = await tx.query<TopUpRow>(
    `SELECT ${columns} FROM demo_top_ups WHERE id = $1${forUpdate ? ' FOR UPDATE' : ''}`,
    [id],
  )
  return rows[0] ?? null
}

/**
 * The durable, shared journal and limits for public top-ups. Every write takes the same
 * transaction-scoped advisory lock, so limits hold across processes and restarts.
 */
export function topUpJournal(db: Database) {
  const locked = <T>(work: (tx: Sql) => Promise<T>) =>
    db.transaction(async (tx) => {
      await lock(tx, 'demousd:demo-top-ups')
      return work(tx)
    })

  async function propose(id: string, terms: TopUpTerms, confirmation: string, now: Date) {
    return locked(async (tx) => {
      const existing = await read(tx, id)

      if (existing) {
        if (existing.target !== terms.target || existing.confirmation !== confirmation)
          throw new TopUpRefused(409, 'This request ID already has different terms')

        return existing
      }

      // Bounded growth: expired unconfirmed proposals go after proposalSeconds; at most a fixed
      // number of proposals per hour (F5).
      await tx.query(`DELETE FROM demo_top_ups WHERE state = 'proposed' AND proposed_at < $1`, [
        seconds(now, proposalSeconds),
      ])
      const { rows } = await tx.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM demo_top_ups WHERE proposed_at > $1`,
        [seconds(now, 3600)],
      )

      if (Number(rows[0]!.n) >= proposalsPerHour)
        throw new TopUpRefused(429, 'Too many top-up requests this hour. Try again later.')

      await tx.query(
        `INSERT INTO demo_top_ups(id, target, recipient, units, confirmation, state, proposed_at)
        VALUES ($1, $2, $3, $4, $5, 'proposed', $6)`,
        [
          id,
          terms.target,
          terms.recipient.toLowerCase(),
          terms.units?.toString() ?? null,
          confirmation,
          now,
        ],
      )
      return (await read(tx, id))!
    })
  }

  /** Consumes the target's and the global limits exactly once; repeats return the same row. */
  async function confirm(id: string, confirmation: string, now: Date) {
    return locked(async (tx) => {
      const row = await read(tx, id, true)

      if (!row) throw new TopUpRefused(404, 'Unknown top-up request')

      if (row.confirmation !== confirmation)
        throw new TopUpRefused(409, 'Confirmation does not match the reviewed terms')

      if (row.state !== 'proposed') return row

      if (row.proposedAt.getTime() + proposalSeconds * 1000 <= now.getTime())
        throw new TopUpRefused(409, 'This review expired. Start a new top-up.')

      const limit = limits[row.target]
      const day = seconds(now, 86_400)
      const { rows } = await tx.query<{ mine: string; last: Date | null; total: string }>(
        `SELECT count(*) FILTER (WHERE target = $2)::text AS mine,
          max(confirmed_at) FILTER (WHERE target = $2) AS last, count(*)::text AS total
        FROM demo_top_ups WHERE ${spent}`,
        [day, row.target],
      )
      const usage = rows[0]!

      if (usage.last && usage.last.getTime() + limit.cooldownSeconds * 1000 > now.getTime())
        throw new TopUpRefused(429, 'This wallet was just topped up. Try again in a minute.')

      if (Number(usage.mine) >= limit.perDay || Number(usage.total) >= globalPerDay)
        throw new TopUpRefused(429, 'Daily demo top-up limit reached. Try again tomorrow.')

      await tx.query(
        `UPDATE demo_top_ups SET state = 'confirmed', confirmed_at = $2
        WHERE id = $1 AND state = 'proposed'`,
        [id, now],
      )
      return (await read(tx, id))!
    })
  }

  /**
   * Claims a confirmed row for execution, or reclaims one whose lease lapsed. Returns the state
   * the row held before the claim (so a reclaimed faucet request is never repeated), or null
   * when another execution holds it or it already finished.
   */
  async function claim(id: string, now: Date) {
    return db.transaction(async (tx) => {
      const row = await read(tx, id, true)

      if (!row) return null

      const lapsed =
        row.state === 'executing' &&
        (row.claimedAt?.getTime() ?? 0) + leaseSeconds * 1000 <= now.getTime()

      if (row.state !== 'confirmed' && !lapsed) return null

      await tx.query(`UPDATE demo_top_ups SET state = 'executing', claimed_at = $2 WHERE id = $1`, [
        id,
        now,
      ])
      return { row, reclaimed: lapsed }
    })
  }

  /**
   * Records an outcome; only forward transitions from the expected state apply. A pool top-up
   * may also settle straight from executing, refresh a submitted row (its transaction appears)
   * and turn uncertain after submission when its broker halts.
   */
  async function record(
    id: string,
    from: 'executing' | 'submitted',
    to: 'submitted' | 'settled' | 'failed' | 'uncertain',
    reference: string | null,
    notice: string | null,
  ) {
    const allowed = ['submitted', 'settled', 'failed', 'uncertain']

    if (!allowed.includes(to)) throw new Error(`Invalid top-up transition ${from} to ${to}`)

    return db.transaction(async (tx) => {
      await tx.query(
        `UPDATE demo_top_ups SET state = $3, reference = coalesce($4, reference),
          notice = $5 WHERE id = $1 AND state = $2`,
        [id, from, to, reference, notice],
      )
      return read(tx, id)
    })
  }

  return {
    propose,
    confirm,
    claim,
    record,
    find: (id: string) => db.transaction((tx) => read(tx, id)),

    /** The latest confirmed top-ups, newest first; a fixed, small page. */
    recent: () =>
      db.transaction(async (tx) => {
        const { rows } = await tx.query<TopUpRow>(
          `SELECT ${columns} FROM demo_top_ups WHERE confirmed_at IS NOT NULL
          ORDER BY confirmed_at DESC, id LIMIT 10`,
        )
        return rows
      }),

    /** Confirmed top-ups per target in the last 24 hours, counted as the limits count them. */
    usage: (now: Date) =>
      db.transaction(async (tx) => {
        const { rows } = await tx.query<{ target: Target; n: string }>(
          `SELECT target, count(*)::text AS n FROM demo_top_ups WHERE ${spent} GROUP BY target`,
          [seconds(now, 86_400)],
        )
        return new Map(rows.map((r) => [r.target, Number(r.n)]))
      }),
  }
}

export type TopUpJournal = ReturnType<typeof topUpJournal>
