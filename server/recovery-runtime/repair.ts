import { keccak256 } from 'viem'
import { changed, type Context } from '../recovery-service/context.ts'
import { journal } from '../recovery-service/journal.ts'
import type { Operation } from '../recovery-service/model.ts'
import { packet, verifiedUpdate } from '../recovery-service/packet.ts'
import type { LedgerBridge } from '../recovery-bridge/protocol.ts'
import { requireRecovery as check } from '../recovery-store/database.ts'

// The remote fee journal can commit just before the caller loses its reply. Repair only that
// split commit: absence is uncertainty, never permission to repeat a KMS or sponsor signature.
export function repairSeals(
  ctx: Context,
  sealed: LedgerBridge['sealed'],
  promotion: () => Promise<void>,
) {
  const { runtime, settings } = ctx
  let promotionNext = false
  let cursor: string | null = null
  let pending: Promise<void> | null = null
  let failed = false
  let closed = false

  async function repair() {
    const result = await ctx.tx((tx) =>
      tx.query<Operation & { claim: string | null }>(
        `SELECT o.*,i.claim FROM recovery.operation o LEFT JOIN recovery.intent i
        USING(id,wallet,generation,epoch,config) WHERE o.generation=$1 AND o.expires_ms>$2
        AND o.approval IS NOT NULL AND o.final_bytes IS NULL AND o.possession IS NOT NULL
        AND ((o.source IS NULL AND o.phase='uncertain') OR
          (o.source IS NOT NULL AND o.phase='notice' AND i.state='signing'))
        AND ($3::uuid IS NULL OR o.id>$3) ORDER BY o.id LIMIT 1`,
        [settings.generation, ctx.now(), cursor],
      ),
    )
    const op = result.rows[0]
    cursor = op?.id ?? null

    if (!op) return

    check(op.review)
    check((op.source === null) === (op.claim === null))
    const bytes = await ctx.external((signal) => sealed(op.id, op.claim, op.review!.intent, signal))

    if (bytes === null) return

    await verifiedUpdate(op, settings)
    const signed = packet(op, settings)
    signed.verifyEnvelope(bytes)

    if (op.claim !== null) {

      // seal() takes the wallet lock, verifies config, generation, delay, claim and exact terms.
      const store = journal(ctx, op)

      try {
        await store.seal(signed.scope, op.claim, bytes)
      } finally {
        await store.close()
      }

      return
    }

    await ctx.tx(async (tx) =>
      changed(
        await tx.query(
          `UPDATE recovery.operation SET phase='sealed',final_bytes=$2,tx_hash=$3,next_ms=$4
       WHERE id=$1 AND generation=$5 AND source IS NULL AND phase='uncertain' AND review=$6
       AND final_bytes IS NULL AND approval=$7 AND possession=$8 AND expires_ms>$4`,
          [
            op.id,
            bytes,
            keccak256(bytes),
            ctx.now(),
            settings.generation,
            op.review,
            op.approval,
            op.possession,
          ],
        ),
      ),
    )
  }

  // Independent of the signer's lease. At most one read-only lookup per tick, no unbounded
  // promise queue. A busy or unreachable peer delays repair; it does not rewind either journal.

  const timer = runtime.scheduler.every(2000, () => {
    if (closed || pending) return

    promotionNext = !promotionNext
    pending = (promotionNext ? promotion() : repair())
      .then(
        () => {
          failed = false
        },
        () => {
          failed = true
        },
      )
      .finally(() => {
        pending = null
      })
  })
  return {
    failed: () => failed,
    async close() {
      closed = true
      timer.cancel()
      await pending
    },
  }
}
