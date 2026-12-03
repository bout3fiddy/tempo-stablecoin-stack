import type { PoolClient } from 'pg'
import { keccak256, type Hex } from 'viem'
import { packetLapseTerms } from '../../chain/recovery/lapse.ts'
import type { Context, IntentRow } from './context.ts'
import { digest, material, validateScope, walletId, type IntentScope } from './contract.ts'
import { requireRecovery } from './database.ts'
import { matchTerms } from './enrollment.ts'

// Called under the wallet lock, including immediately before releasing already sealed bytes.
async function fresh(ctx: Context, tx: PoolClient, row: IntentRow) {
  const config = await ctx.external((s) => ctx.authority.currentConfig(row.wallet, s))
  requireRecovery(config === row.config)
  requireRecovery(row.not_before_ms !== null)
  const now = await ctx.now(tx)
  requireRecovery(now >= Number(row.not_before_ms))
  requireRecovery(now < Number(row.expires_ms))
}

export function signing(ctx: Context) {
  async function claim(scope: IntentScope) {
    const credential = await ctx.intentTransaction(scope, ['waiting'], 'live', async (tx, row) => {
      await fresh(ctx, tx, row)
      const claimId = ctx.entropy.uuid()
      await tx.query(
        "UPDATE recovery.intent SET state='signing', veto_hash=NULL, claim=$2 WHERE id=$1",
        [row.id, claimId],
      )
      return {
        claimId,
        material: material(row.material),
        digest: row.digest,
        config: row.config,
        epoch: row.epoch,
        generation: ctx.generation,
        expiresMs: Number(row.expires_ms),
      }
    })

    // COMMIT awaited database I/O. Recheck before handing material to the signing caller.
    // This does not fence KMS atomically: the signer must independently reject stale generations.
    await ctx.fence()
    return credential
  }

  function seal(scope: IntentScope, claimId: string, bytes: Hex) {
    return ctx.intentTransaction(scope, ['signing'], 'live', async (tx, row) => {
      requireRecovery(row.claim === claimId)
      const checked = ctx.authority.verifyEnvelope(material(bytes))
      matchTerms(
        checked,
        { ...row, earliestMs: Number(row.earliest_ms), expiresMs: Number(row.expires_ms) },
        row.config,
        ctx.chainId,
      )
      await fresh(ctx, tx, row)
      const hash = keccak256(bytes)
      await tx.query(
        `UPDATE recovery.intent SET state='sealed', claim=NULL, final_bytes=$2,
        tx_hash=$3 WHERE id=$1`,
        [row.id, bytes, hash],
      )
      return hash
    })
  }

  function send(scope: IntentScope) {
    return ctx.intentTransaction(scope, ['sealed'], 'live', async (tx, row) => {
      const bytes = material(row.final_bytes ?? '')
      requireRecovery(row.tx_hash === keccak256(bytes))
      await fresh(ctx, tx, row)

      // Sealing has already committed. Keep re-enrollment and reconciliation out between the
      // freshness check and dispatch. Losing a send reply leaves the same sealed packet pending.
      const observed = await ctx.external((s) => ctx.authority.broadcast(bytes, s))
      requireRecovery(observed === row.tx_hash)
      return observed
    })
  }

  // Read after a lost reconciliation reply, including after success invalidates enrollment.
  // This read returns only finalized evidence; it never releases a packet or signing claim.
  function outcome(input: IntentScope) {
    const scope = { ...input }
    validateScope(scope)
    return ctx.walletTransaction(scope.wallet, async (tx, e) => {
      requireRecovery(e)
      requireRecovery(BigInt(e.generation) === ctx.generation)
      requireRecovery(e.chain_id === ctx.chainId)
      const r = await tx.query<{
        state: 'finalized' | 'reverted'
        tx_hash: Hex
        block_number: string
        block_hash: Hex
      }>(
        `SELECT state, tx_hash, block_number, block_hash FROM recovery.intent
          WHERE wallet=$1 AND id=$2 AND epoch=$3 AND digest=$4 AND chain_id=$5
            AND state IN ('finalized','reverted')`,
        [walletId(scope.wallet), scope.id, scope.epoch, scope.digest, ctx.chainId],
      )
      const row = r.rows[0]
      return row
        ? {
            state: row.state,
            hash: digest(row.tx_hash),
            blockHash: digest(row.block_hash),
            blockNumber: BigInt(row.block_number),
          }
        : null
    })
  }

  return { claim, seal, send, outcome }
}

export function reconciliation(ctx: Context) {
  return async function reconcile(input: IntentScope) {
    const scope = { ...input }
    const sealed = await ctx.intentTransaction(scope, ['sealed'], 'reconcile', async (_, row) => {
      requireRecovery(row.tx_hash)
      requireRecovery(row.final_bytes)
      requireRecovery(keccak256(row.final_bytes) === row.tx_hash)
      return { hash: row.tx_hash, wallet: row.wallet, replacement: row.replacement }
    })
    const receipt = await ctx.external((s) => ctx.authority.receipt(sealed.hash, s))

    if (!receipt) return 'pending' as const

    requireRecovery(receipt.transactionHash === sealed.hash)
    requireRecovery(receipt.number >= 0n)
    digest(receipt.blockHash)
    const head = await ctx.external((s) => ctx.authority.finalizedHeight(s))
    requireRecovery(head.chainId === ctx.chainId)
    requireRecovery(head.number >= 0n)

    if (receipt.number > head.number) return 'pending' as const

    const canonical = await ctx.external((s) => ctx.authority.blockHash(receipt.number, s))
    requireRecovery(canonical === receipt.blockHash)
    requireRecovery(receipt.status === 'success' || receipt.status === 'reverted')

    if (receipt.status === 'success') {
      const key = await ctx.external((s) =>
        ctx.authority.installedKey(sealed.wallet, sealed.replacement, canonical, s),
      )
      requireRecovery(key)
      requireRecovery(walletId(key.wallet) === sealed.wallet)
      requireRecovery(key.replacement === sealed.replacement)
    }

    const outcome = receipt.status === 'success' ? ('finalized' as const) : ('reverted' as const)
    return ctx.intentTransaction(scope, ['sealed'], 'reconcile', async (tx, row) => {
      requireRecovery(row.tx_hash === sealed.hash)
      await tx.query(
        `UPDATE recovery.intent SET state=$2, block_number=$3, block_hash=$4
        WHERE id=$1`,
        [row.id, outcome, receipt.number, canonical],
      )

      if (outcome === 'finalized') {
        await tx.query('UPDATE recovery.enrollment SET verified=false WHERE wallet=$1', [
          row.wallet,
        ])
      }

      return outcome
    })
  }
}

// A sealed packet whose validBefore passed unincluded — with its nonce unconsumed, or consumed
// externally while the account config remained unchanged — can never land. Record that block as
// 'lapsed': the intent leaves the wallet's active lane and the requester can start again.
export function lapsing(ctx: Context) {
  return async function lapse(input: IntentScope) {
    const scope = { ...input }
    const sealed = await ctx.intentTransaction(scope, ['sealed'], 'reconcile', async (_, row) => {
      requireRecovery(row.tx_hash)
      requireRecovery(row.final_bytes)
      requireRecovery(keccak256(row.final_bytes) === row.tx_hash)
      return {
        bytes: row.final_bytes,
        hash: row.tx_hash,
        wallet: row.wallet,
        config: digest(row.config),
      }
    })
    const terms = {
      ...packetLapseTerms(sealed.bytes, walletId(sealed.wallet)),
      expectedConfig: sealed.config,
    }
    requireRecovery(terms.hash === sealed.hash)
    requireRecovery(terms.nonceKey === 0n)
    const proof = await ctx.external((s) => ctx.authority.lapse(terms, s))

    if (!proof) return false

    return ctx.intentTransaction(scope, ['sealed'], 'reconcile', async (tx, row) => {
      requireRecovery(row.tx_hash === sealed.hash)
      await tx.query(
        `UPDATE recovery.intent SET state='lapsed', block_number=$2, block_hash=$3 WHERE id=$1`,
        [row.id, String(proof.blockNumber), digest(proof.blockHash)],
      )
      return true
    })
  }
}
