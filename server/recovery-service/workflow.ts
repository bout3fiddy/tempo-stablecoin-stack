import { SignatureEnvelope } from 'ox/tempo'
import { keccak256, zeroHash, type Hex } from 'viem'
import { kmsApproval } from '../../chain/recovery/approvals.ts'
import { packetLapseTerms } from '../../chain/recovery/lapse.ts'
import { limitedExpiry } from '../../chain/recovery/plan.ts'
import {
  defaultVetoSeconds,
  reviewedVetoSeconds,
  type RecoveryStatus,
} from '../../shared/protocol/recovery-service.ts'
import { requireRecovery as check } from '../recovery-store/database.ts'
import type { RecoveryStore } from '../recovery-store/index.ts'
import { changed, transition, type Context } from './context.ts'
import { journal } from './journal.ts'
import type { Operation } from './model.ts'
import { isOutflowPaused, wakeOutflowLane } from './outflow.ts'
import { packet, verifiedUpdate } from './packet.ts'
import { checkReleasePolicy, makeReview, reviewed } from './review.ts'

const outflowPausePollMs = 2_000

function policyFor(ctx: Context, op: Operation) {
  const policy = ctx.ports.reviewPolicy
  check(policy)
  return ctx.external((s) => policy(op.wallet, s))
}

async function requireOutflowHeadroom(ctx: Context) {
  const headroom = ctx.ports.outflow?.headroom

  if (!headroom) return

  check(await ctx.external((s) => headroom(s)))
}

async function wakeOutflow(ctx: Context, wallet: Operation['wallet']) {
  if (!ctx.ports.outflow) return

  await ctx.tx((tx) => wakeOutflowLane(tx, wallet))
}

export async function prepare(ctx: Context, op: Operation) {
  check(ctx.now() < Number(op.expires_ms))

  if (op.review && ['approve', 'possess-H', 'possess-B'].includes(op.phase)) {
    reviewed(op, ctx.settings)
    return op.review
  }

  check(op.phase === 'prepare')

  if (op.source) await requireOutflowHeadroom(ctx)

  const review = makeReview(
    op,
    ctx.settings,
    await ctx.external((s) => ctx.ports.fees(op.wallet, s)),
    await policyFor(ctx, op),
    ctx.now(),
  )
  await ctx.external((s) => ctx.ports.preflight(review, 'prepare', s))
  await ctx.tx(async (tx) =>
    changed(
      await tx.query(
        `UPDATE recovery.operation SET review=$2,phase=$5,
          expires_ms=LEAST(expires_ms,$6)
    WHERE id=$1 AND generation=$3 AND phase='prepare' AND expires_ms>$4`,
        [
          op.id,
          review,
          ctx.settings.generation,
          ctx.now(),
          op.source ? 'possess-B' : 'possess-H',
          review.validBefore * 1000,
        ],
      ),
    ),
  )
  return review
}

export async function approve(
  ctx: Context,
  op: Operation,
  signature: Hex,
): Promise<RecoveryStatus> {
  check(op.phase === 'approve')
  check(op.review)
  check(ctx.now() < Number(op.expires_ms))
  const signed = packet(op, ctx.settings)
  await verifiedUpdate(op, ctx.settings)
  signed.holderSignature(signature)

  if (op.source) {
    const waitSeconds = reviewedVetoSeconds(op.review.vetoSeconds)
    check(ctx.now() + (waitSeconds + op.review.minSigningSeconds) * 1000 <= signed.terms.expiresMs)
  } else {
    check(Math.floor(ctx.now() / 1000) + op.review.minSigningSeconds <= op.review.validBefore)
  }

  await ctx.tx(async (tx) =>
    changed(
      await tx.query(
        `UPDATE recovery.operation SET phase=$3,
    approval=$2,expires_ms=$4 WHERE id=$1 AND phase='approve' AND expires_ms>$5 AND generation=$6`,
        [
          op.id,
          signature,
          op.source ? 'opening' : 'sign-upgrade',
          signed.terms.expiresMs,
          ctx.now(),
          ctx.settings.generation,
        ],
      ),
    ),
  )
  return { phase: 'pending' }
}

async function signAndSponsor(
  ctx: Context,
  op: Operation,
  signed: ReturnType<typeof packet>,
  claim: { claimId: string; generation: bigint; material: Hex } | null,
) {
  const review = op.review!
  const der = claim
    ? await ctx.external((s) =>
        ctx.ports.signClaim(
          {
            id: op.id,
            claimId: claim.claimId,
            generation: claim.generation,
            review,
            holderSignature: claim.material,
          },
          s,
        ),
      )
    : null
  const sender = signed.senderSignature(
    der ? kmsApproval(review.digest, ctx.settings.cosigner, der) : undefined,
  )
  const fee = await ctx.external((s) =>
    ctx.ports.sponsorPacket(
      {
        id: op.id,
        claimId: claim?.claimId ?? null,
        generation: ctx.settings.generation,
        review,
        senderSignature: SignatureEnvelope.serialize(sender),
        feePayload: signed.feePayload,
      },
      s,
    ),
  )
  const bytes = signed.envelope(sender, fee)
  signed.verifyEnvelope(bytes)
  return bytes
}

async function seal(ctx: Context, op: Operation, store: RecoveryStore) {
  const signed = packet(op, ctx.settings)
  const review = op.review!
  check(op.approval)
  check(ctx.now() >= signed.terms.earliestMs)
  check(ctx.now() < signed.terms.expiresMs)
  const { update } = await verifiedUpdate(op, ctx.settings)
  const pins = await policyFor(ctx, op)
  checkReleasePolicy(ctx.settings, update, pins)
  signed.holderSignature(op.approval)
  await ctx.external((s) => ctx.ports.preflight(review, 'release', s))

  // A nearly expired quote cannot be signed. Leave the journal reachable until its own expiry
  // transition closes the intent. Never abandon a live wait or silently refresh its window.
  const minSeconds = Math.max(review.minSigningSeconds, pins.policy.minSigningSeconds)
  const nowMs = op.source ? ctx.now() : Math.floor(ctx.now() / 1000) * 1000

  if (nowMs + minSeconds * 1000 > signed.terms.expiresMs) return false

  // Commit the claim BEFORE any signing I/O. Losing a signature reply cannot trigger re-signing.
  const claim = op.source ? await store.claim(signed.scope) : null

  if (!claim) {
    await transition(ctx, op, 'uncertain')
  } else {
    check(claim.material === op.approval)
    check(claim.generation === ctx.settings.generation)
  }

  const bytes = await signAndSponsor(ctx, op, signed, claim)

  if (claim) {
    await store.seal(signed.scope, claim.claimId, bytes)
  } else {
    await ctx.tx(async (tx) =>
      changed(
        await tx.query(
          `UPDATE recovery.operation
    SET phase='sealed',final_bytes=$2,tx_hash=$3
    WHERE id=$1 AND phase='uncertain' AND generation=$4`,
          [op.id, bytes, keccak256(bytes), ctx.settings.generation],
        ),
      ),
    )
  }

  return true
}

async function settleUpgrade(ctx: Context, op: Operation, store: RecoveryStore) {
  check(op.tx_hash)
  check(op.final_bytes)
  check(op.review)
  const signed = packet(op, ctx.settings)
  signed.verifyEnvelope(op.final_bytes)
  check(keccak256(op.final_bytes) === op.tx_hash)
  const hash = op.tx_hash
  const receipt = await ctx.external((s) => ctx.ports.receipt(hash, s))

  if (!receipt) {
    if (ctx.now() < signed.terms.expiresMs) {
      await ctx.external((s) => ctx.ports.preflight(op.review!, 'release', s))
      check((await ctx.external((s) => ctx.ports.broadcast(op.final_bytes!, s))) === hash)
      return
    }

    // Past its window an unincluded upgrade can only lapse. Its proof frees the onboarding index;
    // the ledger releases what its own packet reserved (server/recovery-bridge/lapse.ts).
    const terms = { ...packetLapseTerms(op.final_bytes, op.wallet), expectedConfig: zeroHash }
    check(terms.hash === hash)
    check(terms.nonceKey === 0n)

    if (await ctx.external((s) => ctx.ports.lapse(terms, s))) await transition(ctx, op, 'expired')

    return
  }

  const head = await ctx.external((s) => ctx.ports.finalizedHeight(s))
  check(head.chainId === 42431)
  check(receipt.number >= 0n)
  check(receipt.transactionHash === hash)

  if (receipt.number > head.number) return

  check((await ctx.external((s) => ctx.ports.blockHash(receipt.number, s))) === receipt.blockHash)

  if (receipt.status === 'reverted') return transition(ctx, op, 'refused')

  check(receipt.status === 'success')

  // Idempotent repair of a crash between the journal commit and the operation commit. The insert
  // can only originate from this exact finalized packet, current-generation proof and inbox.
  if ((await store.enrollmentEpoch(op.wallet)) === 0) await store.enroll(op.wallet, 0)

  const height = await ctx.external((s) =>
    ctx.ports.verifyFinal(op.review!, hash, receipt.blockHash, s),
  )
  check(height === receipt.number)
  await ctx.tx(async (tx) =>
    changed(
      await tx.query(
        `UPDATE recovery.operation o SET phase='enrolled',
    epoch=e.epoch,config=e.config FROM recovery.enrollment e WHERE o.id=$1 AND o.phase='sealed'
    AND e.wallet=o.wallet AND e.generation=o.generation AND e.generation=$2 AND e.verified
    AND e.epoch=1 AND e.chain_id=42431 AND e.config=$3 AND e.inbox=o.inbox
    AND e.holder=o.keys->'H'->>'address' AND e.cosigner=$4`,
        [op.id, ctx.settings.generation, signed.terms.config, ctx.settings.cosigner.toLowerCase()],
      ),
    ),
  )
}

async function wakeOperation(
  ctx: Context,
  op: Operation & { next_ms: string },
  waitMs: number,
  nextMs: number,
  force = false,
) {
  if (!force && waitMs === defaultVetoSeconds * 1000) return

  await ctx.tx((tx) =>
    tx.query(
      `UPDATE recovery.operation SET next_ms=$3 WHERE id=$1 AND next_ms=$2 AND phase='notice'`,
      [op.id, op.next_ms, nextMs],
    ),
  )
}

async function openIntent(
  ctx: Context,
  op: Operation & { next_ms: string },
  store: RecoveryStore,
  signed: ReturnType<typeof packet>,
  row: { state: string; not_before_ms: string | null } | undefined,
  waitMs: number,
) {
  const review = op.review!

  if (!row) {

    // A restart may leave too little signed time even for immediate delivery and a full wait.
    const earliest = Math.max(ctx.now() + waitMs, review.validAfter * 1000)

    if (earliest + review.minSigningSeconds * 1000 > review.validBefore * 1000) {
      return transition(ctx, op, 'expired')
    }

    await requireOutflowHeadroom(ctx)
    check(op.approval)
    await store.open({ ...signed.terms, material: op.approval })
    await wakeOutflow(ctx, op.wallet)
  }

  await transition(ctx, op, 'notice')
  await wakeOperation(ctx, op, waitMs, 0)
}

async function advanceSealedGrant(
  ctx: Context,
  op: Operation & { next_ms: string },
  store: RecoveryStore,
  signed: ReturnType<typeof packet>,
  waitMs: number,
) {
  const outcome = await store.reconcile(signed.scope)

  if (outcome === 'finalized' || outcome === 'reverted') await wakeOutflow(ctx, op.wallet)

  if (outcome === 'finalized' && op.review!.recoveryPeriodSeconds !== undefined) {
    return transition(ctx, op, 'activate')
  }

  if (outcome === 'pending' && ctx.now() < signed.terms.expiresMs) {
    await store.send(signed.scope)
    return
  }

  if (outcome === 'pending' && (await store.lapse(signed.scope))) {
    await wakeOutflow(ctx, op.wallet)
    await wakeOperation(ctx, op, waitMs, 0)
  }
}

async function deliverNoticeWhenPaused(
  ctx: Context,
  op: Operation & { next_ms: string },
  store: RecoveryStore,
  signed: ReturnType<typeof packet>,
  waitMs: number,
) {
  if (ctx.ports.outflow) {
    const paused = await ctx.tx((tx) =>
      isOutflowPaused(tx, op.wallet, ctx.settings.generation),
    )

    if (!paused) {
      await wakeOutflow(ctx, op.wallet)
      await wakeOperation(ctx, op, waitMs, ctx.now() + outflowPausePollMs, true)
      return
    }
  }

  await store.deliver(signed.scope)
  await wakeOperation(ctx, op, waitMs, 0)
}

async function grant(ctx: Context, op: Operation & { next_ms: string }, store: RecoveryStore) {
  const signed = packet(op, ctx.settings)
  const result = await store.outcome(signed.scope)

  if (result?.state === 'finalized') return transition(ctx, op, 'activate')

  if (result?.state === 'reverted') return transition(ctx, op, 'refused')

  const row = await ctx.tx(
    async (tx) =>
      (
        await tx.query<{ state: string; not_before_ms: string | null }>(
          `SELECT state,not_before_ms
    FROM recovery.intent WHERE id=$1 AND wallet=$2 AND generation=$3 AND digest=$4 AND epoch=$5`,
          [op.id, op.wallet, ctx.settings.generation, signed.scope.digest, op.epoch],
        )
      ).rows[0],
  )
  const review = op.review!
  const waitMs = reviewedVetoSeconds(review.vetoSeconds) * 1000

  if (op.phase === 'opening') return openIntent(ctx, op, store, signed, row, waitMs)

  check(row)

  if (row.state === 'sealed') return advanceSealedGrant(ctx, op, store, signed, waitMs)

  if (row.state === 'vetoed' || row.state === 'superseded') return transition(ctx, op, 'refused')

  if (row.state === 'expired' || row.state === 'lapsed') return transition(ctx, op, 'expired')

  if (ctx.now() >= signed.terms.expiresMs) {
    await store.expire(op.wallet)
    await wakeOutflow(ctx, op.wallet)
    return
  }

  if (row.state === 'notice') return deliverNoticeWhenPaused(ctx, op, store, signed, waitMs)

  if (row.state === 'delivering') {
    const minSigningMs = review.minSigningSeconds * 1000
    const notBefore = Math.max(ctx.now() + waitMs, review.validAfter * 1000)

    if (notBefore + minSigningMs > signed.terms.expiresMs) return

    const deadline = await store.confirm(signed.scope, minSigningMs)
    return wakeOperation(ctx, op, waitMs, deadline ?? ctx.now() + 5000)
  }

  if (row.state === 'waiting' && ctx.now() >= Number(row.not_before_ms)) {
    if (await seal(ctx, op, store)) await wakeOperation(ctx, op, waitMs, 0)
  }
}

async function activate(ctx: Context, op: Operation, store: RecoveryStore) {
  const signed = packet(op, ctx.settings)
  const outcome = await store.outcome(signed.scope)
  check(outcome?.state === 'finalized')
  check(op.keys.B)
  check(op.review)
  check(op.source)
  const expiresMs = limitedExpiry(op.review) * 1000

  // A delayed reconciliation records the original grant, not a renewed login. Status, login
  // and payment all use its immutable absolute expiry. Keep legacy activation semantics.
  if (ctx.now() >= expiresMs && op.review.recoveryPeriodSeconds === undefined) {
    return transition(ctx, op, 'expired')
  }

  const blockNumber = await ctx.external((s) =>
    ctx.ports.verifyFinal(op.review!, outcome.hash, outcome.blockHash, s),
  )
  check(blockNumber === outcome.blockNumber)
  check(blockNumber >= 0n)
  await ctx.external((s) =>
    ctx.ports.activateLimited(
      {
        wallet: op.wallet,
        credential: op.keys.B!,
        transactionHash: outcome.hash,
        blockHash: outcome.blockHash,
        blockNumber,
        generation: ctx.settings.generation,
        expiresMs,
      },
      s,
    ),
  )
  await ctx.tx(async (tx) => {
    changed(
      await tx.query(
        `UPDATE recovery.operation SET phase='limited' WHERE id=$1
      AND generation=$2 AND phase='activate'`,
        [op.id, ctx.settings.generation],
      ),
    )
    changed(
      await tx.query(
        `UPDATE recovery.operation SET phase='used' WHERE id=$1
      AND generation=$2 AND phase='enrolled'`,
        [op.source, ctx.settings.generation],
      ),
    )
  })
}

// Only repair (recovery-runtime/repair.ts) seals an uncertain upgrade, and only inside its window.
// Until then this lease just waits for the window to close. After it, a finalized block with A's
// reviewed nonce unconsumed — or with A's config still primitive (zeroHash) after an external
// lane-0 transaction — proves no upgrade landed, freeing the onboarding index.
async function settleUncertain(ctx: Context, op: Operation) {
  const review = op.review
  check(op.phase === 'uncertain')
  check(!op.source)
  check(review)
  check(review.action === 'upgrade')

  if (ctx.now() < Number(op.expires_ms)) {
    await ctx.tx((tx) =>
      tx.query(
        `UPDATE recovery.operation SET next_ms=expires_ms
        WHERE id=$1 AND generation=$2 AND phase='uncertain'`,
        [op.id, ctx.settings.generation],
      ),
    )
    return
  }

  const terms = {
    sender: op.wallet,
    nonceKey: 0n,
    nonce: BigInt(review.fee.nonce),
    validBefore: review.validBefore,
    hash: null,
    expectedConfig: zeroHash,
  }

  if (await ctx.external((s) => ctx.ports.lapse(terms, s))) await transition(ctx, op, 'expired')
}

// One bounded lease per tick. Multiple workers may overlap after lease expiry: all irreversible
// steps have separate journal claims or exact-byte/idempotent finality reconciliation.
export async function tick(ctx: Context) {
  const op = await ctx.tx(
    async (tx) =>
      (
        await tx.query<Operation & { next_ms: string }>(
          `UPDATE recovery.operation o
    SET next_ms=$1+30000::bigint WHERE o.id=(SELECT id FROM recovery.operation WHERE generation=$2
    AND phase IN ('opening','notice','sign-upgrade','sealed','activate','uncertain') AND next_ms<=$1
    ORDER BY next_ms,id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING o.*`,
          [ctx.now(), ctx.settings.generation],
        )
      ).rows[0],
  )

  if (!op) return false

  const store = journal(ctx, op)

  try {
    if (op.phase === 'activate') await activate(ctx, op, store)
    else if (op.source) await grant(ctx, op, store)
    else if (op.phase === 'sealed') await settleUpgrade(ctx, op, store)
    else if (op.phase === 'uncertain') await settleUncertain(ctx, op)
    else if (ctx.now() >= Number(op.expires_ms)) await transition(ctx, op, 'expired')
    else await seal(ctx, op, store)
  } finally {
    await store.close()
  }

  return true
}
