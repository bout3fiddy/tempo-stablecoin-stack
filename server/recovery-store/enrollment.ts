import type { Address, Hex } from 'viem'
import { activeStates, expirable, type Context, type IntentRow } from './context.ts'
import {
  digest,
  keyId,
  material,
  timestamp,
  validateScope,
  walletId,
  type IntentTerms,
  type VerifiedTerms,
} from './contract.ts'
import { requireRecovery } from './database.ts'

export function matchTerms(
  verified: VerifiedTerms,
  terms: Omit<IntentTerms, 'material'>,
  config: Hex,
  chainId: number,
) {
  requireRecovery(walletId(verified.wallet) === walletId(terms.wallet))
  requireRecovery(verified.config === digest(config))
  requireRecovery(verified.chainId === chainId)
  requireRecovery(verified.replacement === keyId(terms.replacement))
  requireRecovery(verified.earliestMs === terms.earliestMs)
  requireRecovery(verified.digest === digest(terms.digest))
  requireRecovery(verified.expiresMs === terms.expiresMs)
}

export function enrollments(ctx: Context) {

  // expectedEpoch=0 inserts; refresh is a CAS. A restored row cannot verify itself. The adapter
  // must independently authenticate wallet ownership, both keys, inbox and current configuration.
  function enroll(wallet: Address, expectedEpoch: number) {
    const key = walletId(wallet)
    requireRecovery(Number.isSafeInteger(expectedEpoch))
    requireRecovery(expectedEpoch >= 0)
    return ctx.walletTransaction(key, async (tx, old) => {
      requireRecovery((old?.epoch ?? 0) === expectedEpoch)
      requireRecovery(expectedEpoch < 2147483647)
      requireRecovery(!old || BigInt(old.generation) <= ctx.generation)
      const proof = await ctx.external((s) =>
        ctx.authority.verifyEnrollment(key, ctx.generation, s),
      )
      requireRecovery(walletId(proof.wallet) === key)
      requireRecovery(proof.holder !== proof.cosigner)
      requireRecovery(typeof proof.inbox === 'string')
      requireRecovery(Buffer.byteLength(proof.inbox) <= 320)
      requireRecovery(proof.inbox.length > 0)
      requireRecovery(!/[\r\n]/.test(proof.inbox))
      const epoch = expectedEpoch + 1
      await tx.query(
        `INSERT INTO recovery.enrollment
        (wallet, epoch, generation, chain_id, holder, cosigner, config, inbox, verified)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true) ON CONFLICT (wallet) DO UPDATE SET
        (epoch,generation,chain_id,holder,cosigner,config,inbox,verified) =
        (EXCLUDED.epoch,EXCLUDED.generation,EXCLUDED.chain_id,EXCLUDED.holder,
         EXCLUDED.cosigner,EXCLUDED.config,EXCLUDED.inbox,true)`,
        [
          key,
          epoch,
          ctx.generation,
          ctx.chainId,
          keyId(proof.holder),
          keyId(proof.cosigner),
          digest(proof.config),
          proof.inbox,
        ],
      )

      // Never discard a sealed (possibly broadcast) transaction. It still occupies the lane.
      await tx.query(
        `UPDATE recovery.intent SET state='superseded', veto_hash=NULL, claim=NULL
        WHERE wallet=$1 AND state=ANY($2)`,
        [key, expirable],
      )
      return epoch
    })
  }

  function open(input: IntentTerms) {
    const terms = { ...input, wallet: walletId(input.wallet) }
    validateScope(terms)
    requireRecovery(timestamp(terms.earliestMs) < timestamp(terms.expiresMs))
    return ctx.walletTransaction(terms.wallet, async (tx, enrolled) => {
      const enrollment = ctx.verified(enrolled)
      requireRecovery(enrollment.epoch === terms.epoch)
      requireRecovery(![enrollment.holder, enrollment.cosigner].includes(terms.replacement))
      const proof = ctx.authority.verifyMaterial(material(terms.material))
      matchTerms(proof, terms, enrollment.config, ctx.chainId)
      const now = await ctx.now(tx)
      requireRecovery(now + ctx.waitMs < terms.expiresMs)
      await tx.query(
        `UPDATE recovery.intent SET state='expired', veto_hash=NULL, claim=NULL
        WHERE wallet=$1 AND state=ANY($2) AND expires_ms <= $3`,
        [terms.wallet, expirable, now],
      )
      await tx.query(
        `INSERT INTO recovery.intent
        (wallet,epoch,id,digest,replacement,expires_ms,material,generation,config,chain_id,
         requested_ms,wait_ms,earliest_ms,state)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'notice')`,
        [
          terms.wallet,
          terms.epoch,
          terms.id,
          terms.digest,
          terms.replacement,
          terms.expiresMs,
          terms.material,
          ctx.generation,
          enrollment.config,
          ctx.chainId,
          now,
          ctx.waitMs,
          terms.earliestMs,
        ],
      )
    })
  }

  function active(wallet: Address) {
    return ctx.walletTransaction(wallet, async (tx, enrollment) => {
      ctx.verified(enrollment)
      const r = await tx.query<IntentRow>(
        `SELECT wallet, epoch, id, digest, state, not_before_ms,
        expires_ms FROM recovery.intent WHERE wallet=$1 AND state=ANY($2)`,
        [walletId(wallet), activeStates],
      )
      const row = r.rows[0]
      return row
        ? {
            wallet: row.wallet,
            epoch: row.epoch,
            id: row.id,
            digest: row.digest,
            state: row.state,
            expiresMs: Number(row.expires_ms),
            notBeforeMs: row.not_before_ms === null ? null : Number(row.not_before_ms),
          }
        : null
    })
  }

  // Epoch is only an optimistic concurrency token, never evidence of a usable enrollment.

  function enrollmentEpoch(wallet: Address) {
    return ctx.walletTransaction(wallet, async (_, row) => row?.epoch ?? 0)
  }

  function expire(wallet: Address) {
    return ctx.walletTransaction(wallet, async (tx, row) => {
      ctx.verified(row)
      const result = await tx.query(
        `UPDATE recovery.intent SET state='expired',
        veto_hash=NULL, claim=NULL WHERE wallet=$1 AND state=ANY($2) AND expires_ms <= $3`,
        [walletId(wallet), expirable, await ctx.now(tx)],
      )
      requireRecovery(result.rowCount === 0 || result.rowCount === 1)
      return result.rowCount
    })
  }

  return { enroll, enrollmentEpoch, open, active, expire }
}
