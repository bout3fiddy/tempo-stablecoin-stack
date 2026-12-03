import { bytesToHex, type Hex } from 'viem'
import type { Context } from './context.ts'
import { commitment, vetoHash, type IntentScope } from './contract.ts'
import { requireRecovery } from './database.ts'

// Veto-only notice lifecycle: notice -> delivering (one veto capability, one send) -> waiting
// (authenticated delivery evidence starts the full wait). Nobody has to answer. The veto hash
// committed before the send stays valid through delivering and waiting until a claim, the
// expiry or a supersession removes it under the same wallet lock.
export function notices(ctx: Context) {
  async function deliver(input: IntentScope) {
    const { wallet, epoch, id, digest } = input
    const scope = { wallet, epoch, id, digest }
    const token = bytesToHex(ctx.entropy.bytes(32))
    const hash = vetoHash(scope, ctx.generation, token)
    const notice = await ctx.intentTransaction(scope, ['notice'], 'live', async (tx, row, e) => {
      await tx.query("UPDATE recovery.intent SET state='delivering', veto_hash=$2 WHERE id=$1", [
        row.id,
        hash,
      ])
      return { inbox: e.inbox, replacement: row.replacement, expiresMs: Number(row.expires_ms) }
    })

    // Crash or an uncertain send leaves 'delivering': no second email, no second veto token and
    // no signing. The capability still works if the message arrived.
    await ctx.external((s) => ctx.authority.deliver({ ...scope, ...notice, vetoToken: token }, s))
  }

  // Returns the committed not-before time, or null while no delivery evidence exists. Evidence
  // that arrives too late for the full wait plus the signed window is refused: the request then
  // expires instead of getting a shorter veto period.
  async function confirm(input: IntentScope, minSigningMs = 0) {
    requireRecovery(Number.isSafeInteger(minSigningMs))
    requireRecovery(minSigningMs >= 0)
    const { wallet, epoch, id, digest } = input
    const scope = { wallet, epoch, id, digest }
    const inbox = await ctx.intentTransaction(scope, ['delivering'], 'live', async (_, row, e) => {
      requireRecovery(row.veto_hash !== null)
      return e.inbox
    })
    const receipt = await ctx.external((s) => ctx.authority.delivered({ ...scope, inbox }, s))

    if (receipt === null) return null

    requireRecovery(receipt.intentId === scope.id)
    requireRecovery(typeof receipt.deliveryId === 'string')
    requireRecovery(receipt.deliveryId.length > 0)
    requireRecovery(receipt.deliveryId.length <= 512)
    return ctx.intentTransaction(scope, ['delivering'], 'live', async (tx, row, e) => {
      requireRecovery(row.veto_hash !== null)
      requireRecovery(e.inbox === inbox)
      const endOfWait = (await ctx.now(tx)) + Math.max(Number(row.wait_ms), ctx.waitMs)
      const notBeforeMs = Math.max(endOfWait, Number(row.earliest_ms))
      requireRecovery(notBeforeMs < Number(row.expires_ms))

      if (notBeforeMs + minSigningMs > Number(row.expires_ms)) return null

      await tx.query(
        `UPDATE recovery.intent SET state='waiting', delivery_hash=$2, not_before_ms=$3
        WHERE id=$1`,
        [row.id, commitment(receipt.deliveryId), notBeforeMs],
      )
      return notBeforeMs
    })
  }

  // Usable in both 'delivering' and 'waiting', so the link works from the moment it can exist
  // until a claim commits. Claim and veto take the same wallet lock; exactly one of them wins.
  function veto(scope: IntentScope, token: Hex) {
    const hash = vetoHash(scope, ctx.generation, token)
    return ctx.intentTransaction(scope, ['delivering', 'waiting'], 'live', async (tx, row) => {
      requireRecovery(row.veto_hash === hash)
      await tx.query("UPDATE recovery.intent SET state='vetoed', veto_hash=NULL WHERE id=$1", [
        row.id,
      ])
    })
  }

  return { deliver, confirm, veto }
}
