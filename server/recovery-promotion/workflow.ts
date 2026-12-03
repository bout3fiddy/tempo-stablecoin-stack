import { AccountConfig } from 'ox/tempo'
import { keccak256, type Hex } from 'viem'
import { packetLapseTerms } from '../../chain/recovery/lapse.ts'
import { replacedConfig } from '../../chain/recovery/plan.ts'
import { changed, type Context } from '../recovery-service/context.ts'
import { requireRecovery as check } from '../recovery-store/database.ts'
import type { PromotionIdentity, SealedPromotion } from './identity.ts'
import type { Journal } from './journal.ts'
import { approvedPromotion } from './packet.ts'
import type { Entry, ReviewedPromotion } from './source.ts'

// Mount open and claim behind the existing same-origin recovery POST parser. Return the browser
// challenge/terms only. The result of claim belongs to the private common review worker, NOT the
// HTTP response. A missing signing reply cannot be claimed again; wait out the native window and
// start another explicit operation. A sealed packet is never superseded on an ambiguous receipt;
// only a finalized block past its window with its lane's nonce unconsumed lapses it.
export function promotionWorkflow(ctx: Context, journal: Journal, identity: PromotionIdentity) {
  const { origin, sponsor } = ctx.settings

  async function claim(operation: string, id: string, proofs: { b: Hex; h: Hex }) {
    const op = await ctx.read(operation)
    const intent = await journal.locked(op.id, id, async (_, e, intent) => {
      check(e.phase === 'review')
      approvedPromotion(intent, origin, proofs)
      return intent
    })
    await journal.review(intent)
    const claimId = ctx.runtime.entropy.uuid()
    const result = await journal.locked(op.id, id, async (tx, e, _current, _b, fresh) => {
      check(e.phase === 'review')
      await fresh()
      changed(
        await tx.query(
          `UPDATE recovery.promotion SET phase='claimed',claim=$2,b=$3,h=$4
        WHERE id=$1 AND phase='review'`,
          [id, claimId, proofs.b, proofs.h],
        ),
      )
      return { id, source: op.id, claimId, generation: ctx.settings.generation }
    })
    await ctx.fence()
    return result
  }

  // Common review worker only. Reload proofs rather than accepting signing material from its
  // caller. Commit consumption before KMS I/O; a duplicate worker cannot retrieve the claim.
  async function takeClaim(ref: Awaited<ReturnType<typeof claim>>) {
    check(ref.generation === ctx.settings.generation)
    const intent = await journal.locked(ref.source, ref.id, async (_, e, current) => {
      check(e.phase === 'claimed')
      check(e.claim === ref.claimId)
      return current
    })
    await journal.review(intent)
    const work = await journal.locked(ref.source, ref.id, async (tx, e, current, _b, fresh) => {
      check(e.phase === 'claimed')
      check(e.claim === ref.claimId)
      check(e.h)
      check(e.b)
      approvedPromotion(current, origin, { h: e.h, b: e.b })
      await fresh()
      changed(
        await tx.query(
          `UPDATE recovery.promotion SET phase='signing'
        WHERE id=$1 AND phase='claimed' AND claim=$2`,
          [ref.id, ref.claimId],
        ),
      )
      return { ...ref, intent: current, digest: e.digest, holderSignature: e.h, possession: e.b }
    })
    await ctx.fence()
    return work
  }

  function seal(source: string, id: string, claimId: string, bytes: Hex) {
    return journal.locked(source, id, async (tx, e, intent, _b, fresh) => {
      check(e.phase === 'signing')
      check(e.claim === claimId)
      check(e.b)
      check(e.h)
      approvedPromotion(intent, origin, { b: e.b, h: e.h }).verify(bytes, sponsor)
      await fresh()
      const hash = keccak256(bytes)
      changed(
        await tx.query(
          `UPDATE recovery.promotion SET phase='sealed',final_bytes=$2,tx_hash=$3
        WHERE id=$1 AND claim=$4 AND phase='signing'`,
          [id, bytes, hash, claimId],
        ),
      )
      return hash
    })
  }

  function sealed(e: Entry, intent: ReviewedPromotion, credentialId: string): SealedPromotion {
    check(e.phase === 'sealed')
    check(e.tx_hash)
    check(e.final_bytes)
    check(e.b)
    check(e.h)
    check(keccak256(e.final_bytes) === e.tx_hash)
    approvedPromotion(intent, origin, { b: e.b, h: e.h }).verify(e.final_bytes, sponsor)
    return {
      id: e.id,
      source: e.source,
      credentialId,
      intent,
      bytes: e.final_bytes,
      hash: e.tx_hash,
      proofs: { h: e.h, b: e.b },
    }
  }

  async function advance(source: string, id: string) {
    const saved = await journal.locked(source, id, async (_, e, intent, b) => sealed(e, intent, b))
    const receipt = await ctx.external((s) => ctx.ports.receipt(saved.hash, s))

    if (!receipt) {
      const expectedConfig = AccountConfig.getCommitment(replacedConfig(saved.intent.owners))
      const terms = { ...packetLapseTerms(saved.bytes, saved.intent.owners.a), expectedConfig }
      check(terms.hash === saved.hash)
      check(terms.nonceKey !== 0n)

      if (ctx.now() >= terms.validBefore * 1000) {
        const proof = await ctx.external((s) => ctx.ports.lapse(terms, s))

        if (!proof) return 'pending' as const

        await journal.locked(source, id, async (tx, e, intent, b) => {
          check(sealed(e, intent, b).hash === saved.hash)
          changed(
            await tx.query(
              `UPDATE recovery.promotion SET phase='lapsed',block_hash=$2
            WHERE id=$1 AND phase='sealed' AND tx_hash=$3`,
              [id, proof.blockHash, saved.hash],
            ),
          )
        })
        return 'lapsed' as const
      }

      await journal.review(saved.intent)
      await journal.locked(source, id, async (_, e, intent, b, fresh) => {
        const exact = sealed(e, intent, b)
        await fresh()
        check((await ctx.external((s) => ctx.ports.broadcast(exact.bytes, s))) === exact.hash)
      })
      return 'pending' as const
    }

    const head = await ctx.external((s) => ctx.ports.finalizedHeight(s))
    check(receipt.transactionHash === saved.hash)
    check(receipt.number >= 0n)
    check(head.chainId === 42431)

    if (receipt.number > head.number) return 'pending' as const

    check((await ctx.external((s) => ctx.ports.blockHash(receipt.number, s))) === receipt.blockHash)
    const phase = receipt.status === 'reverted' ? 'reverted' : 'recorded'
    check(phase === 'reverted' || receipt.status === 'success')
    const apply =
      phase === 'recorded'
        ? await journal.finalizedRead((_, signal) => identity(saved, receipt.blockHash, signal))
        : null
    await journal.locked(source, id, async (tx, e, intent, b) => {
      const exact = sealed(e, intent, b)
      check(exact.hash === saved.hash)
      check(exact.credentialId === saved.credentialId)

      if (apply) {
        const blockHash = await ctx.external((signal) =>
          apply(async () => {
            await ctx.fence()
            check((await tx.query('SELECT 1')).rowCount === 1)
          }, signal),
        )
        check(blockHash === receipt.blockHash)
      }

      changed(
        await tx.query(
          `UPDATE recovery.promotion SET phase=$2,block_hash=$3
        WHERE id=$1 AND phase='sealed' AND tx_hash=$4`,
          [id, phase, receipt.blockHash, saved.hash],
        ),
      )
    })
    return phase
  }

  // Scheduling cannot open a promotion or invoke a signer. The lease selects only sealed bytes.
  // A lost broadcast or identity commit reply leaves exactly the same work for the next process.
  async function advanceNext() {
    const result = await ctx.tx((tx) =>
      tx.query<{ source: string; id: string }>(
        `UPDATE recovery.promotion p SET next_ms=$1::bigint+60000 WHERE p.id=(
         SELECT s.id FROM recovery.promotion s JOIN recovery.intent i ON i.id=s.source
         JOIN recovery.enrollment e USING(wallet,generation,epoch,config,chain_id)
         WHERE s.phase='sealed' AND s.next_ms<=$1 AND i.generation=$2 AND NOT e.verified
         ORDER BY s.next_ms,s.id LIMIT 1 FOR UPDATE OF s SKIP LOCKED) RETURNING p.source,p.id`,
        [ctx.now(), ctx.settings.generation],
      ),
    )
    const e = result.rows[0]

    if (!e) return false

    await advance(e.source, e.id)
    return true
  }

  return { claim, takeClaim, seal, advance, advanceNext }
}
