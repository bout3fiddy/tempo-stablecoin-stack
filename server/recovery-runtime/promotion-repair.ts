import { keccak256, type Hex } from 'viem'
import type { Context } from '../recovery-service/context.ts'
import { changed } from '../recovery-service/context.ts'
import type { Journal } from '../recovery-promotion/journal.ts'
import { approvedPromotion } from '../recovery-promotion/packet.ts'
import type { LedgerBridge } from '../recovery-bridge/protocol.ts'
import { requireRecovery as check } from '../recovery-store/database.ts'

// A lost fee reply can leave a committed ledger reservation after the recovery process exits.
// Repair by lookup only. Do not request C again, reserve another fee, or broadcast from repair.
export function promotionRepair(
  ctx: Context,
  journal: Journal,
  sealed: LedgerBridge['promotionSealed'],
) {
  let cursor: string | null = null
  return async () => {
    const result = await ctx.tx((tx) =>
      tx.query<{ id: string; source: string; claim: string; digest: Hex }>(
        `SELECT p.id,p.source,p.claim,p.digest FROM recovery.promotion p JOIN recovery.intent i
       ON p.source=i.id WHERE p.phase='signing' AND i.generation=$1
       AND ($2::uuid IS NULL OR p.id>$2)
       ORDER BY p.id LIMIT 1`,
        [ctx.settings.generation, cursor],
      ),
    )
    const r = result.rows[0]
    cursor = r?.id ?? null

    if (!r) return

    const bytes = await ctx.external((signal) => sealed(r.id, r.claim, r.digest, signal))

    if (!bytes) return

    await journal.locked(r.source, r.id, async (tx, e, intent) => {
      if (e.phase === 'sealed' && e.final_bytes === bytes) return

      check(e.phase === 'signing')
      check(e.claim === r.claim)
      check(e.digest === r.digest)
      check(e.b)
      check(e.h)
      approvedPromotion(intent, ctx.settings.origin, { b: e.b, h: e.h }).verify(
        bytes,
        ctx.settings.sponsor,
      )
      changed(
        await tx.query(
          `UPDATE recovery.promotion SET phase='sealed',final_bytes=$2,tx_hash=$3
        WHERE id=$1 AND phase='signing' AND claim=$4`,
          [r.id, bytes, keccak256(bytes), r.claim],
        ),
      )
    })
  }
}
