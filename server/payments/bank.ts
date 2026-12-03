import { lock, type Database, type Sql } from '../../db/index.ts'
import { invalid, PaymentError, uuidPattern } from './terms.ts'
import { MAX_BANK_CENTS, cents, type Cents } from '../../shared/units.ts'

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

export interface Receipt {
  id: string
  operationId: string
  cents: string
  alias: string
}
export type IdSource = () => string
export const cashLock = 'payments:cash'

export async function cashCents(tx: Sql): Promise<Cents> {
  const { rows } = await tx.query('SELECT cents FROM cash_position WHERE singleton')
  check(rows[0], 'Missing cash control account')
  const position = cents(BigInt(rows[0].cents))
  check(position >= 0n, 'Negative cash control account')
  return position
}

/** Called only inside the funding transaction. The insert trigger posts the cash leg. */
export async function postCredit(tx: Sql, receipt: Receipt, kind: 'deposit' | 'corporate_deposit') {
  check(uuidPattern.test(receipt.id), 'Invalid bank receipt UUID')
  check(uuidPattern.test(receipt.operationId), 'Invalid operation UUID')
  const creditCents = cents(BigInt(receipt.cents))
  check(creditCents > 0n, 'Bank credit must be positive')
  check(creditCents <= MAX_BANK_CENTS, 'Bank credit exceeds call cap')
  await tx.query(
    `INSERT INTO bank_movements(id,operation_id,kind,cents,alias)
    VALUES ($1,$2,$3,$4,$5)`,
    [receipt.id, receipt.operationId, kind, receipt.cents, receipt.alias],
  )
}

async function payout(tx: Sql, id: string) {
  return (
    (
      await tx.query<Receipt>(
        `SELECT id,operation_id AS "operationId",cents::text,alias
    FROM bank_movements WHERE operation_id=$1 AND kind='redemption'`,
        [id],
      )
    ).rows[0] ?? null
  )
}

export function createBank(
  db: Database,
  config: {
    id: IdSource
    afterPayoutCommit?: (receipt: Readonly<Receipt>) => Promise<void>
  },
) {
  return {
    async lookup(redemptionId: string) {
      if (!uuidPattern.test(redemptionId)) throw invalid('redemption UUID')

      return db.transaction((tx) => payout(tx, redemptionId))
    },
    async pay(redemptionId: string, amount: Cents, alias: string): Promise<Receipt> {
      if (!uuidPattern.test(redemptionId) || amount <= 0n || amount > MAX_BANK_CENTS)
        throw invalid('payout terms')

      const { receipt, posted } = await db.transaction(async (tx) => {
        const {
          rows: [payable],
        } = await tx.query(
          `SELECT cents::text,alias FROM burn_payables
          WHERE operation_id=$1 FOR UPDATE`,
          [redemptionId],
        )

        if (!payable) throw new PaymentError(409, 'No matched finalized burn payable')

        if (cents(BigInt(payable.cents)) !== amount || payable.alias !== alias) {
          throw new PaymentError(409, 'Payout terms differ')
        }

        const original = await payout(tx, redemptionId)

        if (original) return { receipt: original, posted: false }

        await lock(tx, cashLock)

        if ((await cashCents(tx)) < amount) throw new PaymentError(503, 'Cash shortfall')

        const receipt: Receipt = {
          id: config.id(),
          operationId: redemptionId,
          cents: String(amount),
          alias,
        }
        await tx.query(
          `INSERT INTO bank_movements(id,operation_id,kind,cents,alias)
          VALUES ($1,$2,'redemption',$3,$4)`,
          [receipt.id, redemptionId, receipt.cents, alias],
        )
        return { receipt, posted: true }
      })

      // A thrown fault here loses the reply, not the debit. Never acknowledge the payable here.

      if (posted) await config.afterPayoutCommit?.(receipt)

      return receipt
    },
  }
}
