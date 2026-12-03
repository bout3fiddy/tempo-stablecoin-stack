import { Signature } from 'ox'
import type { Hex } from 'viem'
import { chainSnapshot } from '../../chain/deploy/network.ts'
import { preparePromotion } from '../../chain/recovery/promotion.ts'
import { verifyOwners } from '../../chain/recovery/verify.ts'
import { promotionJournal, type ClientFactory } from '../recovery-promotion/journal.ts'
import { approvedPromotion } from '../recovery-promotion/packet.ts'
import type { Context } from '../recovery-service/context.ts'
import type { PromotionClaim, PromotionPorts } from '../recovery-service/model.ts'
import { requireRecovery as check } from '../recovery-store/database.ts'
import type { DurableBindings } from './production.ts'

export function privatePromotion(
  ctx: Context,
  connect: ClientFactory,
  business: DurableBindings,
  sign: (digest: Hex, signal: AbortSignal) => Promise<Hex>,
) {
  const journal = promotionJournal(ctx, connect)
  const { origin, cosigner, sponsor, generation } = ctx.settings

  async function load(ref: PromotionClaim, signal: AbortSignal) {
    signal.throwIfAborted()
    check(ref.generation === generation)
    return journal.locked(ref.source, ref.id, async (_, e, intent, credentialId, fresh) => {
      check(e.claim === ref.claimId)
      check(e.phase === 'signing')
      check(e.b)
      check(e.h)
      check(intent.owners.c === cosigner)
      check(e.sponsor === sponsor)
      const proofs = { b: e.b, h: e.h }
      approvedPromotion(intent, origin, proofs)
      await fresh()
      signal.throwIfAborted()
      return { source: ref.source, credentialId, intent, proofs }
    })
  }

  const ports: PromotionPorts = {
    connect,
    async cosign(ref, signal) {
      const { intent, proofs } = await load(ref, signal)
      const plan = await journal.review(intent)
      const current = await load(ref, signal)
      check(preparePromotion(current.intent).digest === plan.digest)
      const c = await sign(plan.digest, signal)
      const approval = approvedPromotion(intent, origin, proofs).sender(c)
      const client = connect(signal)
      const head = await chainSnapshot(client, ctx.runtime.clock)
      check(head.timestamp >= BigInt(intent.window.validAfter))
      check(head.timestamp < BigInt(intent.window.validBefore))
      check(await verifyOwners(client, intent.owners.a, plan.payload, approval, head.number))
      await ctx.fence(signal)
      return Signature.toDerBytes(Signature.fromHex(c))
    },
    async sponsor(ref, sender, signal) {
      const evidence = await load(ref, signal)
      const sig = await business.promotionSponsor(ref.id, ref.claimId, sender, evidence, signal)
      return Signature.fromHex(sig)
    },
    async activate(saved, block, signal) {

      // The ledger selects the independently sealed and charged packet by hash only, not by a
      // caller-provided owner, credential or asserted receipt. Recheck the source under lock.
      await business.prepareOwner(saved.hash, block, signal)
      return async (fresh, deadline) => {
        await fresh()
        const applied = await business.commitOwner(saved.hash, block, deadline)
        check(applied === block)
        await fresh()
        return applied
      }
    },
  }
  return { ports, journal }
}
