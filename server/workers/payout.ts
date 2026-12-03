import type { Database } from '../../db/index.ts'
import type { createBank } from '../payments/bank.ts'
import { payoutPage } from '../redemption/payout.ts'

// A payout the bank has not confirmed keeps its place: every pass asks the bank for the
// original payment ID before paying (payRedemption), so retrying is always safe and an outage
// of any length ends in one debit. Retries back off to every five minutes and never give up.
// Only conflicting terms set a payout aside (`stalled`) for reconciliation: that one obligation
// waits, and neither startup nor any other payout does (server/main/protected.ts).
export function payouts(db: Database, bank: ReturnType<typeof createBank>) {
  let after: string | null = null
  return async () => {
    const page = await payoutPage(db, bank, after, async (id) =>
      db.transaction(async (tx) => {
        const { rows } = await tx.query(
          `INSERT INTO payout_retries AS w(operation_id,failures,due)
        VALUES($1,1,clock_timestamp()+interval '60 seconds') ON CONFLICT(operation_id) DO UPDATE
        SET failures=least(w.failures+1,10),due=clock_timestamp()+interval '60 seconds'
        WHERE NOT w.stalled
          AND (w.due<=clock_timestamp() OR w.due>clock_timestamp()+interval '300 seconds')
        RETURNING operation_id`,
          [id],
        )
        return rows.length === 1
      }),
    )
    await db.transaction(async (tx) => {
      await tx.query(`UPDATE payout_retries SET stalled=true WHERE operation_id=ANY($1::uuid[])`, [
        page.reconcile,
      ])
      await tx.query(
        `UPDATE payout_retries
        SET due=clock_timestamp()+least(300,power(2,failures))*interval '1 second'
        WHERE operation_id=ANY($1::uuid[])`,
        [page.retry],
      )
    })
    after = page.after
  }
}
