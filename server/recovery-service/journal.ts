import { keccak256, type Address, type Hex } from 'viem'
import { reviewedVetoSeconds } from '../../shared/protocol/recovery-service.ts'
import { recoveryStore, type RecoveryAuthority } from '../recovery-store/index.ts'
import { requireRecovery as check } from '../recovery-store/database.ts'
import { vetoHash } from '../recovery-store/contract.ts'
import { changed, type Context } from './context.ts'
import { isId } from './intake.ts'
import type { Operation } from './model.ts'
import { wakeOutflowLane } from './outflow.ts'
import { packet } from './packet.ts'

export function journal(ctx: Context, op: Operation) {
  const signed = packet(op, ctx.settings)
  const { ports, settings } = ctx
  const review = op.review!

  function sameNotice(notice: { id: string; inbox: string; digest: Hex }) {
    check(notice.id === op.id)
    check(notice.inbox === op.inbox)
    check(notice.digest === review.digest)
    check(op.source !== null)
    check(op.phase === 'notice')
  }

  const authority: RecoveryAuthority = {
    currentGeneration: (signal) => ports.currentGeneration(signal),
    currentConfig: (wallet, signal) => ports.currentConfig(wallet, signal),
    async verifyEnrollment(wallet, generation, signal) {
      check(op.phase === 'sealed')
      check(!op.source)
      check(op.inbox_verified)
      check(op.tx_hash)
      check(op.final_bytes)
      check(wallet === op.wallet)
      check(generation === settings.generation)
      check(op.keys.H)
      signed.verifyEnvelope(op.final_bytes)
      check(keccak256(op.final_bytes) === op.tx_hash)
      const receipt = await ports.receipt(op.tx_hash, signal)
      check(receipt?.status === 'success')
      check(receipt.transactionHash === op.tx_hash)
      const head = await ports.finalizedHeight(signal)
      check(head.chainId === 42431)
      check(head.number >= receipt.number)
      check((await ports.blockHash(receipt.number, signal)) === receipt.blockHash)
      check(
        (await ports.verifyFinal(review, op.tx_hash, receipt.blockHash, signal)) === receipt.number,
      )
      const proof = await ports.verifyEnrollment(wallet, generation, signal)
      check(proof.wallet === wallet)
      check(proof.holder === op.keys.H.address)
      check(proof.cosigner === settings.cosigner.toLowerCase())
      check(proof.config === signed.terms.config)
      check(proof.inbox === op.inbox)
      return proof
    },
    verifyMaterial(material) {
      check(op.source)
      check(op.approval === material)
      signed.holderSignature(material)
      return signed.terms
    },
    verifyEnvelope: signed.verifyEnvelope,

    // One veto-only message. The store calls this once and never after a throw or lost reply.
    async deliver(notice, signal) {
      sameNotice(notice)
      await ctx.fence(signal)
      await ports.mail(
        { purpose: 'notice', id: op.id, inbox: op.inbox, vetoToken: notice.vetoToken, review },
        signal,
      )
    },
    async delivered(notice, signal) {
      sameNotice(notice)
      const evidence = await ports.delivered({ id: op.id, inbox: op.inbox }, signal)

      if (evidence === null) return null

      check(typeof evidence.deliveryId === 'string')
      check(evidence.deliveryId.length > 0)
      return { intentId: op.id, deliveryId: evidence.deliveryId }
    },
    async broadcast(bytes, signal) {
      signed.verifyEnvelope(bytes)
      await ports.preflight(review, 'release', signal)
      signal.throwIfAborted()
      await ctx.fence(signal)
      return ports.broadcast(bytes, signal)
    },
    receipt: (hash, s) => ports.receipt(hash, s),
    blockHash: (height, s) => ports.blockHash(height, s),
    lapse: (terms, s) => ports.lapse(terms, s),
    finalizedHeight: (s) => ports.finalizedHeight(s),
    async installedKey(wallet, replacement, blockHash, signal) {
      check(wallet === op.wallet)
      check(replacement === signed.terms.replacement)
      const { rows } = await ctx.tx((tx) =>
        tx.query(
          `SELECT tx_hash,final_bytes FROM recovery.intent
        WHERE id=$1 AND generation=$2 AND state='sealed'`,
          [op.id, settings.generation],
        ),
      )
      const row = rows[0]
      check(row)
      check(row.tx_hash === keccak256(row.final_bytes))
      signed.verifyEnvelope(row.final_bytes)
      await ports.verifyFinal(review, row.tx_hash, blockHash, signal)
      return { wallet, replacement }
    },
  }
  return recoveryStore(
    {
      ...(settings.database
        ? { database: settings.database }
        : { connectionString: settings.connectionString }),
      chainId: 42431,
      generation: settings.generation,
      waitMs: reviewedVetoSeconds(review.vetoSeconds) * 1000,
    },
    authority,
    ctx.runtime,
    ctx.now,
  )
}

// One-use veto scoped to the same wallet lock used by RecoveryStore.claim. It accepts no signer,
// recipient, replacement, time, digest, epoch or origin from the user. It works in 'delivering'
// and 'waiting' until a claim commits; the claim clears veto_hash in the same locked transaction,
// so every veto either wins before release or is refused after it, never both. A veto that won
// keeps its hash as the receipt (vetoed_hash), so the same capability presented again (a lost
// reply, or the link opened twice) is answered as received rather than as a refusal, which
// would read like a finished recovery. Only the capability's holder learns that.
export async function veto(ctx: Context, id: string, token: string) {
  check(isId(id))
  check(/^0x[0-9a-f]{64}$/.test(token))
  const gen = ctx.settings.generation
  await ctx.tx(async (tx) => {
    const lookup = await tx.query<{ wallet: Address }>(
      'SELECT wallet FROM recovery.operation WHERE id=$1',
      [id],
    )
    const wallet = lookup.rows[0]?.wallet
    check(wallet)
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1))', [wallet])
    const result = await tx.query(
      `SELECT i.* FROM recovery.intent i
      JOIN recovery.operation o USING(id,wallet,generation,epoch)
      JOIN recovery.enrollment e USING(wallet,generation,epoch)
      WHERE i.id=$1 AND i.generation=$2 AND e.verified AND e.chain_id=42431 AND i.config=e.config
      AND o.config=e.config AND o.phase='notice' AND i.state IN ('waiting','delivering')
      FOR UPDATE OF i,o`,
      [id, gen],
    )
    const row = result.rows[0]

    if (!row) {
      const done = await tx.query<{ epoch: number; digest: Hex; vetoed_hash: Hex }>(
        `SELECT i.epoch,i.digest,i.vetoed_hash FROM recovery.intent i
        JOIN recovery.operation o USING(id,wallet,generation,epoch)
        WHERE i.id=$1 AND i.generation=$2 AND i.state='vetoed' AND i.vetoed_hash IS NOT NULL`,
        [id, gen],
      )
      const receipt = done.rows[0]
      check(receipt)
      const scope = { wallet, id, epoch: receipt.epoch, digest: receipt.digest }
      check(vetoHash(scope, gen, token as Hex) === receipt.vetoed_hash)
      return
    }

    check(ctx.now() < Number(row.expires_ms))
    check(row.veto_hash !== null)
    const scope = { wallet, id, epoch: row.epoch, digest: row.digest }
    check(vetoHash(scope, gen, token as Hex) === row.veto_hash)
    changed(
      await tx.query(
        `UPDATE recovery.intent SET state='vetoed',vetoed_hash=veto_hash,veto_hash=NULL
        WHERE id=$1`,
        [id],
      ),
    )

    // Settle promptly; the next tick moves the operation to its refused/vetoed outcome and wakes
    // the outflow lane so the TIP-403 blocklist releases without delay.
    changed(await tx.query('UPDATE recovery.operation SET next_ms=0 WHERE id=$1', [id]))

    if (ctx.ports.outflow) await wakeOutflowLane(tx, wallet)
  })
}
