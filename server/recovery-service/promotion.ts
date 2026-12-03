import { AccountConfig, SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import type { Hex } from 'viem'
import { kmsApproval } from '../../chain/recovery/approvals.ts'
import { preparePromotion } from '../../chain/recovery/promotion.ts'
import type { RecoveryKey } from '../../shared/protocol/recovery-credential.ts'
import type { PromotionReview, PromotionStatus } from '../../shared/protocol/recovery-service.ts'
import { migratePromotion, promotionJournal } from '../recovery-promotion/journal.ts'
import { approvedPromotion } from '../recovery-promotion/packet.ts'
import type { ReviewedPromotion } from '../recovery-promotion/source.ts'
import { promotionWorkflow } from '../recovery-promotion/workflow.ts'
import { requireRecovery as check } from '../recovery-store/database.ts'
import type { Context } from './context.ts'
import { isId } from './intake.ts'
import type { PromotionPorts } from './model.ts'

function review(
  id: string,
  intent: ReviewedPromotion,
  sponsor: string,
  b: RecoveryKey,
  h: RecoveryKey,
): PromotionReview {
  const plan = preparePromotion(intent)
  const key = ({ id, publicKey, address }: RecoveryKey) => ({ id, publicKey, address })
  return {
    id,
    wallet: intent.owners.a,
    cosigner: intent.owners.c,
    sponsor,
    b: key(b),
    h: key(h),
    originalTransactionHash: intent.original.transactionHash,
    epoch: intent.currentEpoch,
    intentNonce: intent.intentNonce,
    originalValidAfter: intent.replacementWindow.validAfter,
    originalFinalizedAt: String(intent.original.finalizedAt),
    ...(intent.replacementWindow.recoveryPeriodSeconds !== undefined && {
      recoveryPeriodSeconds: intent.replacementWindow.recoveryPeriodSeconds,
    }),
    limitedExpiry: String(intent.original.expiry),
    limitedCapUnits: String(intent.grant.capUnits),
    fee: {
      gas: String(intent.fee.gas),
      maxFeePerGas: String(intent.fee.maxFeePerGas),
      maxPriorityFeePerGas: String(intent.fee.maxPriorityFeePerGas),
    },
    token: intent.fee.feeToken,
    ...intent.window,
    unsignedTransaction: TxEnvelopeTempo.serialize(plan.transaction),
    currentConfig: AccountConfig.getCommitment(plan.currentConfig),
    nextConfig: AccountConfig.getCommitment(plan.nextConfig),
    digest: plan.digest,
    possession: plan.possession,
  }
}

export async function mountPromotion(ctx: Context, ports: PromotionPorts) {
  check(typeof ctx.ports.reviewPolicy === 'function')
  check(typeof ports.connect === 'function')
  check(typeof ports.activate === 'function')
  check(typeof ports.cosign === 'function')
  check(typeof ports.sponsor === 'function')
  await migratePromotion(ctx)
  const journal = promotionJournal(ctx, ports.connect)
  const flow = promotionWorkflow(ctx, journal, ports.activate)
  const { sponsor, origin, cosigner } = ctx.settings

  async function open(operation: string) {
    const r = await journal.open(operation)
    return review(r.id, r.intent, sponsor, r.b, r.h)
  }

  async function status(operation: string): Promise<PromotionStatus> {
    const latest = await journal.latest(operation)

    if (!latest) return { phase: 'none' }

    const op = await ctx.read(operation)
    return journal.locked(op.id, latest.id, async (_, e, intent) => {
      const { id, phase } = e

      if (phase === 'recorded' || phase === 'reverted') return { id, phase }

      if (phase === 'sealed') return { id, phase: 'pending' }

      const expired =
        phase === 'expired' || phase === 'lapsed' || ctx.now() >= intent.window.validBefore * 1000

      if (expired) {
        return { id, phase: 'expired' }
      }

      // Never retry signing on a lost reply. Only another deliberate open after expiry may
      // supersede this attempt, with new terms and new B and H proofs.
      if (phase === 'claimed' || phase === 'signing') return { id, phase: 'uncertain' }

      check(phase === 'review')
      check(op.keys.B)
      check(op.keys.H)
      return { phase, review: review(id, intent, sponsor, op.keys.B, op.keys.H) }
    })
  }

  async function approve(operation: string, id: string, b: Hex, h: Hex) {
    check(isId(id))
    const ref = await flow.claim(operation, id, { b, h })
    const work = await flow.takeClaim(ref)
    const packet = approvedPromotion(work.intent, origin, {
      b: work.possession,
      h: work.holderSignature,
    })
    const der = await ctx.external((signal) => ports.cosign(ref, signal))
    const c = kmsApproval(work.digest, cosigner, der)
    const sender = SignatureEnvelope.serialize(packet.sender(c))
    const fee = await ctx.external((signal) => ports.sponsor(ref, sender, signal))
    await flow.seal(ref.source, id, ref.claimId, packet.envelope(c, fee, sponsor))
    return { id, phase: 'pending' as const }
  }

  return { open, status, approve, advanceNext: flow.advanceNext }
}
