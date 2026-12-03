import { fileURLToPath } from 'node:url'
import type { PoolClient } from 'pg'
import { AccountConfig } from 'ox/tempo'
import { isAddressEqual, type Hex } from 'viem'
import { chainSnapshot, type Client } from '../../chain/deploy/network.ts'
import {
  preparePromotion,
  reviewPromotion,
  type PromotionIntent,
} from '../../chain/recovery/promotion.ts'
import { changed, type Context } from '../recovery-service/context.ts'
import { requireRecovery as check } from '../recovery-store/database.ts'
import { checkPromotionPolicy } from '../relay/recovery-update.ts'
import {
  intentFor,
  source,
  type Entry,
  type ReviewedPromotion,
  type Source,
  type Terms,
} from './source.ts'

export async function migratePromotion(ctx: Context) {
  const path = fileURLToPath(new URL('./journal.sql', import.meta.url))
  const sql = ctx.runtime.files.read(path, 16384).toString('utf8')
  await ctx.tx(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('recovery-migration',0))")
    const r = await tx.query("SELECT to_regclass('recovery.promotion') AS installed")

    if (!r.rows[0]?.installed) await tx.query(sql)

    const timing = await tx.query(`SELECT 1 FROM pg_trigger
      WHERE tgrelid='recovery.promotion'::regclass AND tgname='check_promotion_timing'`)

    if (!timing.rowCount) {
      check(!ctx.settings.database)
      const step = fileURLToPath(new URL('./timing.sql', import.meta.url))
      await tx.query(ctx.runtime.files.read(step, 8192).toString('utf8'))
    }

    // Lapse (promotion-lapse.sql): the operator installs it in production; only loopback reads
    // and applies it here.
    const lapse = await tx.query(`SELECT 1 FROM pg_constraint
      WHERE conrelid='recovery.promotion'::regclass AND conname='promotion_lapse_phase'`)

    if (!lapse.rowCount) {
      check(!ctx.settings.database)
      const step = fileURLToPath(new URL('./promotion-lapse.sql', import.meta.url))
      await tx.query(ctx.runtime.files.read(step, 8192).toString('utf8'))
    }
  })
}

export type ClientFactory = (signal: AbortSignal) => Client

export function promotionJournal(ctx: Context, connect: ClientFactory) {
  const { clock } = ctx.runtime
  let reads = 0

  async function finalizedRead<T>(work: (client: Client, signal: AbortSignal) => Promise<T>) {
    check(reads < 2)
    reads++

    try {
      await ctx.fence()
      const signal = ctx.runtime.scheduler.timeout(45000)
      const result = await work(connect(signal), signal)
      signal.throwIfAborted()
      await ctx.fence()
      return result
    } finally {
      reads--
    }
  }

  async function locked<T>(
    sourceId: string,
    id: string,
    work: (
      tx: PoolClient,
      entry: Entry,
      intent: ReviewedPromotion,
      credentialId: string,
      fresh: () => Promise<void>,
    ) => Promise<T>,
  ) {
    return ctx.tx(async (tx) => {
      const s = await source(ctx, tx, sourceId)
      const r = await tx.query<Entry>(
        'SELECT * FROM recovery.promotion WHERE id=$1 AND source=$2',
        [id, sourceId],
      )
      const e = r.rows[0]
      check(e)
      const intent = intentFor(s, e, ctx.settings.sponsor)
      check(preparePromotion(intent).digest === e.digest)
      return work(tx, e, intent, s.b.id, () => fresh(intent, s))
    })
  }

  async function fresh(intent: PromotionIntent, s: Source) {
    const load = ctx.ports.reviewPolicy
    check(load)
    const pins = await ctx.external((signal) => load(s.owners.a, signal))
    check(pins.policyVersion === s.update.wallet.policyVersion)
    checkPromotionPolicy(intent, pins.policy, ctx.settings.origin)
    const config = await ctx.external((s) => ctx.ports.currentConfig(intent.owners.a, s))
    check(config === AccountConfig.getCommitment(preparePromotion(intent).currentConfig))
    check(ctx.now() >= intent.window.validAfter * 1000)
    check(ctx.now() + pins.policy.minSigningSeconds * 1000 <= intent.window.validBefore * 1000)
  }

  const review = (intent: PromotionIntent) =>
    finalizedRead((client) => reviewPromotion(client, clock, intent))

  async function open(operation: string) {
    const op = await ctx.read(operation)
    const s = await ctx.tx((tx) => source(ctx, tx, op.id))
    const fee = await ctx.external((signal) => ctx.ports.fees(op.wallet, signal))
    check(isAddressEqual(fee.feeToken, ctx.settings.token))
    const terms = await finalizedRead(async (client) => {
      const head = await chainSnapshot(client, clock)
      const block = await client.getBlock({ blockNumber: s.block })
      check(head.number >= s.block)
      check(block.hash === s.anchor)
      return {
        nonce: ctx.token(),

        // Legacy non-null journal column. New rows record the replacement inclusion height.
        birth_block: String(s.block),
        finalized_at: String(block.timestamp),
        valid_after: String(head.timestamp),
        gas: String(fee.gas),
        max_fee: String(fee.maxFeePerGas),
        priority_fee: String(fee.maxPriorityFeePerGas),
        sponsor: ctx.settings.sponsor,
      }
    })
    const intent = intentFor(s, terms, ctx.settings.sponsor)
    const plan = await review(intent)
    const id = ctx.runtime.entropy.uuid()
    await ctx.tx(async (tx) => {
      const current = await source(ctx, tx, op.id)
      check(
        preparePromotion(intentFor(current, terms, ctx.settings.sponsor)).digest === plan.digest,
      )
      await fresh(intent, current)
      await insert(tx, id, current, terms, plan.digest, Math.floor(ctx.now() / 1000))
    })
    return { id, intent, digest: plan.digest, possession: plan.possession, h: s.h, b: s.b }
  }

  // Read-only status under the existing operation bearer. A finalized record is a historical
  // result, not a login credential. Never map an uncertain claim or sealed hash to owner status.
  async function latest(operation: string) {
    const op = await ctx.read(operation)
    return ctx.tx(async (tx) => {
      await source(ctx, tx, op.id)
      const result = await tx.query<Pick<Entry, 'id' | 'phase' | 'digest' | 'valid_after'>>(
        `SELECT id,phase,digest,valid_after FROM recovery.promotion
         WHERE source=$1 ORDER BY attempt DESC LIMIT 1`,
        [op.id],
      )
      return result.rows[0] ?? null
    })
  }

  return { open, latest, locked, review, finalizedRead }
}

export type Journal = ReturnType<typeof promotionJournal>

async function insert(
  tx: PoolClient,
  id: string,
  source: Source,
  t: Terms,
  digest: Hex,
  now: number,
) {
  await tx.query(
    `UPDATE recovery.promotion SET phase='expired' WHERE source=$1
    AND phase IN ('review','claimed','signing') AND valid_after+$3 <= $2`,
    [source.id, now, source.windowSeconds],
  )
  changed(
    await tx.query(
      `INSERT INTO recovery.promotion(id,source,attempt,nonce,digest,birth_block,
    finalized_at,valid_after,gas,max_fee,priority_fee,sponsor,phase)
    SELECT $1,$2,1+coalesce(max(attempt),0),$3,$4,$5,$6,$7,$8,$9,$10,$11,'review'
    FROM recovery.promotion WHERE source=$2`,
      [
        id,
        source.id,
        t.nonce,
        digest,
        t.birth_block,
        t.finalized_at,
        t.valid_after,
        t.gas,
        t.max_fee,
        t.priority_fee,
        t.sponsor.toLowerCase(),
      ],
    ),
  )
}
