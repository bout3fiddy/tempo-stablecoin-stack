import type { PoolClient } from 'pg'
import { isAddressEqual, keccak256, type Address, type Hex } from 'viem'
import { limitedExpiry } from '../../chain/recovery/plan.ts'
import type { PromotionIntent } from '../../chain/recovery/promotion.ts'
import type { Context } from '../recovery-service/context.ts'
import type { Operation } from '../recovery-service/model.ts'
import { packet, verifiedUpdate } from '../recovery-service/packet.ts'
import { requireRecovery as check } from '../recovery-store/database.ts'

// All reads, including background reconciliation, use the same wallet lock as claim/re-enrollment.
// Finalizing replacement deliberately invalidates enrollment. A new verified enrollment is NOT
// the source for promotion, even if some of its keys match the retired one.
export async function source(ctx: Context, tx: PoolClient, id: string) {
  const lookup = await tx.query<{ wallet: Address }>(
    'SELECT wallet FROM recovery.intent WHERE id=$1',
    [id],
  )
  const wallet = lookup.rows[0]?.wallet
  check(wallet)
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1))', [wallet])
  const { rows } = await tx.query<
    Operation & { bytes: Hex; hash: Hex; block: string; anchor: Hex }
  >(
    `SELECT o.*,i.final_bytes AS bytes,i.tx_hash AS hash,
       i.block_number AS block,i.block_hash AS anchor
     FROM recovery.operation o JOIN recovery.intent i USING(id,wallet,generation,epoch,config)
     JOIN recovery.enrollment e USING(wallet,generation,epoch,config,chain_id)
     WHERE o.id=$1 AND o.wallet=$2 AND o.phase='limited' AND o.generation=$3
     AND i.state='finalized' AND i.chain_id=42431 AND NOT e.verified AND o.inbox_verified
     AND e.holder=o.keys->'H'->>'address' AND e.cosigner=$4
     AND i.replacement=o.keys->'B'->>'address'
     AND i.digest=o.review->>'digest' AND o.approval=i.material AND e.inbox=o.inbox
      AND i.earliest_ms=(o.review->>'validAfter')::bigint*1000
      AND i.expires_ms=(o.review->>'validBefore')::bigint*1000`,
    [id, wallet, ctx.settings.generation, ctx.settings.cosigner.toLowerCase()],
  )
  const row = rows[0]
  check(row?.review)
  check(row.keys.B)
  check(row.keys.H)
  check(row.review.action === 'replace')
  check(row.hash === keccak256(row.bytes))
  const { update } = await verifiedUpdate(row, ctx.settings)
  const terms = packet(row, ctx.settings).verifyEnvelope(row.bytes)
  const owners = { a: wallet, h: row.keys.H.address as Address, c: ctx.settings.cosigner }
  const grant = {
    b: row.keys.B.address as Address,
    token: ctx.settings.token,
    capUnits: ctx.settings.capUnits,
  }
  const all = [...Object.values(owners), grant.b, ctx.settings.sponsor]
  check(new Set(all.map((a) => a.toLowerCase())).size === all.length)
  return {
    id,
    owners,
    grant,
    update,
    windowSeconds: (terms.expiresMs - terms.earliestMs) / 1000,
    epoch: row.epoch,
    transactionHash: row.hash,
    anchor: row.anchor,
    block: BigInt(row.block),
    expiry: BigInt(limitedExpiry(row.review)),
    h: row.keys.H,
    b: row.keys.B,
  }
}

export type Source = Awaited<ReturnType<typeof source>>
export type Terms = {
  nonce: Hex
  birth_block: string
  finalized_at: string
  valid_after: string
  gas: string
  max_fee: string
  priority_fee: string
  sponsor: Address
}
export type Entry = Terms & {
  id: string
  source: string
  digest: Hex
  phase: string
  claim: string | null
  b: Hex | null
  h: Hex | null
  final_bytes: Hex | null
  tx_hash: Hex | null
}

export type ReviewedPromotion = PromotionIntent & { replacementWindow: PromotionIntent['window'] }

export function intentFor(s: Source, t: Terms, sponsor: Address): ReviewedPromotion {
  const validAfter = Number(t.valid_after)
  check(isAddressEqual(sponsor, t.sponsor))
  return {
    owners: s.owners,
    grant: s.grant,
    currentEpoch: s.epoch,
    replacementWindow: s.update.window,
    intentNonce: t.nonce,
    original: {
      transactionHash: s.transactionHash,
      epoch: s.epoch,
      expiry: s.expiry,
      finalizedAt: BigInt(t.finalized_at),
    },
    window: { validAfter, validBefore: validAfter + s.windowSeconds },
    fee: {
      gas: BigInt(t.gas),
      maxFeePerGas: BigInt(t.max_fee),
      maxPriorityFeePerGas: BigInt(t.priority_fee),
      feeToken: s.grant.token,
    },
  }
}
