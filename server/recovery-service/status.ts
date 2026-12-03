import { limitedExpiry } from '../../chain/recovery/plan.ts'
import type { RecoveryStatus } from '../../shared/protocol/recovery-service.ts'
import { requireRecovery as check } from '../recovery-store/database.ts'
import type { Context } from './context.ts'
import type { Operation } from './model.ts'

async function enrolledStatus(ctx: Context, op: Operation): Promise<RecoveryStatus> {
  const { rows } = await ctx.tx((tx) =>
    tx.query(
      `SELECT 1 FROM recovery.enrollment
      WHERE wallet=$1 AND generation=$2 AND epoch=$3 AND config=$4 AND verified`,
      [op.wallet, ctx.settings.generation, op.epoch, op.config],
    ),
  )
  check(rows.length === 1)
  check((await ctx.external((s) => ctx.ports.currentConfig(op.wallet, s))) === op.config)
  check(op.tx_hash)
  return { phase: 'enrolled', transactionHash: op.tx_hash }
}

async function limitedStatus(ctx: Context, op: Operation): Promise<RecoveryStatus> {
  check(op.review)
  const expiresMs = limitedExpiry(op.review) * 1000

  if (ctx.now() >= expiresMs) return { phase: 'expired', expiresMs }

  // A short wait may be over before the requester checks again. Return the original deadline
  // and finalized packet from the journal; never reconstruct them from the current deployment
  // or clock.
  const { rows } = await ctx.tx((tx) =>
    tx.query(
      `SELECT not_before_ms, tx_hash FROM recovery.intent WHERE id=$1 AND generation=$2
       AND state='finalized' AND digest=$3`,
      [op.id, op.generation, op.review!.digest],
    ),
  )
  check(rows.length === 1)
  check(rows[0].not_before_ms)
  check(rows[0].tx_hash)
  return {
    phase: 'limited',
    expiresMs,
    notBeforeMs: Number(rows[0].not_before_ms),
    transactionHash: rows[0].tx_hash,
  }
}

async function intentStatus(ctx: Context, op: Operation): Promise<RecoveryStatus> {
  const state = await ctx.tx(
    async (tx) =>
      (
        await tx.query(
          `SELECT state,not_before_ms,expires_ms
      FROM recovery.intent WHERE id=$1 AND generation=$2`,
          [op.id, ctx.settings.generation],
        )
      ).rows[0],
  )

  if (state?.state === 'vetoed') return { phase: 'vetoed' }

  if (op.phase === 'refused' || state?.state === 'superseded' || state?.state === 'reverted') {
    return { phase: 'refused' }
  }

  if (state?.state === 'expired' || state?.state === 'lapsed') return { phase: 'expired' }

  if (state?.state === 'waiting') {
    return {
      phase: 'waiting',
      notBeforeMs: Number(state.not_before_ms),
      expiresMs: Number(state.expires_ms),
    }
  }

  if (state?.state === 'signing') return { phase: 'uncertain' }

  if (state?.state === 'notice' || state?.state === 'delivering') {
    return { phase: 'awaiting-delivery' }
  }

  return { phase: 'pending' }
}

export async function status(ctx: Context, op: Operation): Promise<RecoveryStatus> {
  if (op.phase === 'enrolled') return enrolledStatus(ctx, op)

  if (op.phase === 'limited') return limitedStatus(ctx, op)

  if (op.phase === 'notice' || (op.source && op.phase === 'refused')) return intentStatus(ctx, op)

  switch (op.phase) {
    case 'used':
      return { phase: 'refused' }
    case 'opening':
    case 'sealed':
    case 'activate':
    case 'sign-upgrade':
      return { phase: 'pending' }
    case 'uncertain':
    case 'refused':
      return { phase: op.phase }
    default:
      return { phase: ctx.now() >= Number(op.expires_ms) ? 'expired' : op.phase }
  }
}
