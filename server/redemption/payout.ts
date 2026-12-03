import type { Database } from '../../db/index.ts'
import type { createBank } from '../payments/bank.ts'
import { PaymentError } from '../payments/terms.ts'
import { cents } from '../../shared/units.ts'

class PayoutMismatch extends Error {}

type Bank = ReturnType<typeof createBank>

/** No transaction spans the bank call. A lost response leaves the same payable on the work list. */
export async function payRedemption(db: Database, bank: Bank, id: string) {
  const terms = await db.transaction(
    async (tx) =>
      (
        await tx.query<{
          cents: string
          alias: string
          receipt_id: string | null
        }>('SELECT cents::text,alias,receipt_id FROM burn_payables WHERE operation_id=$1', [id])
      ).rows[0],
  )

  if (!terms) throw new PayoutMismatch('No matched redemption')

  if (terms.receipt_id) return terms.receipt_id

  // The ledger's payable and the bank's receipt both carry cents as text: parse them here.
  const owed = cents(BigInt(terms.cents))
  const receipt = (await bank.lookup(id)) ?? (await bank.pay(id, owed, terms.alias))

  if (receipt.operationId !== id || receipt.cents !== String(owed) || receipt.alias !== terms.alias)
    throw new PayoutMismatch('Bank returned conflicting payout terms')

  await db.transaction(async (tx) => {

    // Same lock order as scan replay: operation first, then its payable.
    await tx.query('SELECT id FROM operations WHERE id=$1 FOR NO KEY UPDATE', [id])
    const linked = await tx.query(
      `UPDATE burn_payables p SET receipt_id=b.id
      FROM bank_movements b WHERE p.operation_id=$1 AND b.id=$2 AND b.kind='redemption'
      AND b.operation_id=p.operation_id AND b.cents=p.cents AND b.alias=p.alias
      AND (p.receipt_id IS NULL OR p.receipt_id=b.id) RETURNING p.operation_id`,
      [id, receipt.id],
    )

    if (!linked.rows.length)
      throw new PayoutMismatch('Missing or conflicting committed bank receipt')

    await tx.query("UPDATE operations SET state='settled' WHERE id=$1", [id])
  })
  return receipt.id
}

/** Bounded pass. Use the returned key for the next page so one failed bank cannot starve others.
 * Each item is idempotent across concurrent workers; uniqueness and locking are inside the bank. */
export async function payoutPage(
  db: Database,
  bank: Bank,
  after: string | null = null,
  eligible: (id: string) => Promise<boolean> = async () => true,
) {
  const ids = await db.transaction(
    async (tx) =>
      (
        await tx.query<{ id: string }>(
          `SELECT operation_id
    AS id FROM burn_payables WHERE receipt_id IS NULL AND ($1::uuid IS NULL OR operation_id>$1)
    ORDER BY operation_id LIMIT 20`,
          [after],
        )
      ).rows,
  )
  const retry: string[] = []
  const reconcile: string[] = []

  for (const { id } of ids) {
    if (!(await eligible(id))) continue

    try {
      await payRedemption(db, bank, id)
    } catch (error) {
      if (error instanceof PayoutMismatch || (error instanceof PaymentError && error.status < 429))
        reconcile.push(id)
      else retry.push(id)
    }
  }

  return { after: ids.length === 20 ? ids[19]!.id : null, retry, reconcile }
}
