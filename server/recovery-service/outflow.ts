import type { PoolClient } from 'pg'
import type { Address, Hex } from 'viem'
import {
  outflowClockSkewSeconds,
  outflowTerms,
  outflowWindowSeconds,
  type OutflowTerms,
} from '../../chain/recovery/outflow.ts'
import { requireRecovery as check } from '../recovery-store/database.ts'
import type { Context } from './context.ts'

// The outflow lane keeps a wallet on Demo Issuer's TIP-403 blocklist exactly while this generation's
// journal holds an active replacement intent for it (chain/recovery/outflow.ts says why). One row
// per wallet, an explicit state machine, checked as OutflowPauseRecovery.tla:
//
//   clear   no transaction of this lane can still land
//     -> clear   the finalized chain already matches the journal: confirm it (trusted reads only)
//     -> sealed  it differs: C signs the change, the bytes are persisted, then broadcast
//   sealed  exactly one persisted transaction may still land
//     -> clear   its own finalized successful receipt: blocked := its target
//     -> clear   its own finalized reverted receipt: release to clear with backoff for retry
//     -> clear   proof it can never land (lane nonce consumed elsewhere, or window passed unused)
//     -> sealed  otherwise rebroadcast the identical bytes while their window is open
//
// Every phase change bumps seq and is a guarded UPDATE, so a stale worker's bytes are discarded
// unbroadcast. Desired state is derived, never stored: the lane converges on whatever the journal
// says now. Both validBefore and outflow_generation.started_ms anchor to finalized chain time.

export const activeIntentStates = ['notice', 'delivering', 'waiting', 'signing', 'sealed'] as const

const leaseMs = 30_000
const pollMs = 2_000
const revertBackoffMs = 4_000
const pauseGraceMs = 240_000
const trustDelayMs = (outflowWindowSeconds + outflowClockSkewSeconds) * 1000

export type Lane = {
  wallet: Address
  phase: 'clear' | 'sealed'
  seq: string
  blocked: boolean
  confirmed: string | null
  target: boolean | null
  nonce: string | null
  valid_before: string | null
  final_bytes: Hex | null
  tx_hash: Hex | null
  next_ms: string
  desired: boolean
}

// final: included in a canonical block at or below the finalized head.
export type Receipt = { status: 'success' | 'reverted'; final: boolean }

export interface OutflowPorts {
  // Finalized, canonical membership after checking demoUSD's policy structure and its admin C.
  view(wallet: Address, signal: AbortSignal): Promise<{ blocked: boolean; timestamp: bigint }>

  // True when C holds at least 2x outflow fee-float headroom (block + eventual unblock).
  headroom?(signal: AbortSignal): Promise<boolean>

  // The signer derives target, nonce, window and fee itself from this journal and the finalized
  // chain. Null when the chain already matches the journal. Never takes caller calldata.
  sign(wallet: Address, signal: AbortSignal): Promise<Hex | null>
  broadcast(bytes: Hex, signal: AbortSignal): Promise<Hex>
  receipt(hash: Hex, signal: AbortSignal): Promise<Receipt | null>
  gone(terms: OutflowTerms, signal: AbortSignal): Promise<boolean>
}

export type ClearStep =
  | { kind: 'confirm'; blocked: boolean }
  | { kind: 'trust-at'; ms: number }
  | { kind: 'sign' }

// TLA+ Decide. A matching chain is confirmed only by a read this generation can trust: one whose
// finalized timestamp is a full signing window past the generation's chain-time start, so no
// transaction an earlier (restored-over) generation signed can still land after the read.
export function decideClear(input: {
  desired: boolean
  chain: { blocked: boolean; timestamp: bigint }
  startedMs: number
}): ClearStep {
  check(Number.isSafeInteger(input.startedMs))
  check(input.startedMs > 0)
  check(input.chain.timestamp > 0n)

  if (input.chain.blocked !== input.desired) return { kind: 'sign' }

  const trustedMs = input.startedMs + trustDelayMs

  if (input.chain.timestamp * 1000n >= BigInt(trustedMs)) {
    return { kind: 'confirm', blocked: input.chain.blocked }
  }

  return { kind: 'trust-at', ms: trustedMs }
}

export type SealedStep =
  | { kind: 'settle'; blocked: boolean }
  | { kind: 'reverted' }
  | { kind: 'release' }
  | { kind: 'rebroadcast' }
  | { kind: 'wait' }

// TLA+ Settle. Settle only by the sealed bytes' own finalized receipt; release on proof they
// can never land or on finalized revert (returning to clear with backoff); otherwise resend the
// identical bytes inside their window, never re-sign.
export function settleSealed(input: {
  terms: OutflowTerms
  receipt: Receipt | null
  gone: boolean
  nowMs: number
}): SealedStep {
  const { terms, receipt } = input

  if (receipt) {
    check(!input.gone)

    if (!receipt.final) return { kind: 'wait' }

    if (receipt.status === 'reverted') return { kind: 'reverted' }

    check(receipt.status === 'success')
    return { kind: 'settle', blocked: terms.target }
  }

  if (input.gone) return { kind: 'release' }

  if (input.nowMs < terms.validBefore * 1000) return { kind: 'rebroadcast' }

  return { kind: 'wait' }
}

// Pair the journal columns with the exact bytes they came from.
export function sealedTerms(lane: Lane, pins: { token: Address; cosigner: Address }) {
  check(lane.phase === 'sealed')
  check(lane.final_bytes)
  check(lane.tx_hash)
  const terms = outflowTerms(lane.final_bytes, pins)
  check(terms.hash === lane.tx_hash)
  check(terms.wallet.toLowerCase() === lane.wallet)
  check(terms.target === lane.target)
  check(String(terms.nonce) === lane.nonce)
  check(String(terms.validBefore) === lane.valid_before)
  return terms
}

// Wake a wallet's outflow lane immediately when an intent opens, vetoes, expires, lapses or
// finalizes, bypassing any trust-at sleep while never disturbing an active sealed lease. The
// operator role may insert only these four columns (deploy/recovery/init.sql); next_ms defaults
// to 0.
export async function wakeOutflowLane(tx: PoolClient, wallet: Address) {
  const normalized = wallet.toLowerCase()
  check(/^0x[0-9a-f]{40}$/.test(normalized))
  await tx.query(
    `INSERT INTO recovery.outflow_lane(wallet,phase,seq,blocked)
     VALUES ($1,'clear',0,false)
     ON CONFLICT (wallet) DO UPDATE SET next_ms=0 WHERE recovery.outflow_lane.phase='clear'`,
    [normalized],
  )
}

// True only once this generation has confirmed a finalized TIP-403 pause for the wallet.
export async function isOutflowPaused(tx: PoolClient, wallet: Address, generation: bigint) {
  const normalized = wallet.toLowerCase()
  check(/^0x[0-9a-f]{40}$/.test(normalized))
  check(generation > 0n)
  const { rows } = await tx.query<{ paused: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM recovery.outflow_lane
       WHERE wallet=$1 AND phase='clear' AND blocked=true AND confirmed=$2
     ) AS paused`,
    [normalized, generation],
  )
  return rows[0]?.paused === true
}

export function outflowLane(ctx: Context, ports: OutflowPorts) {
  const { generation } = ctx.settings
  const pins = { token: ctx.settings.token, cosigner: ctx.settings.cosigner }
  let startedMs: number | null = null
  let isDegraded = false

  // When this generation first ran the lane, anchored to finalized chain time so host wall-clock
  // skew across generations cannot produce premature confirmation.
  async function started(chainTimestamp: bigint) {
    check(chainTimestamp > 0n)

    if (startedMs !== null) return startedMs

    const chainMs = Number(chainTimestamp) * 1000
    check(Number.isSafeInteger(chainMs))
    check(chainMs > 0)
    const ms = await ctx.tx(async (tx) => {
      await tx.query(
        `INSERT INTO recovery.outflow_generation(generation,started_ms) VALUES ($1,$2)
         ON CONFLICT (generation) DO NOTHING`,
        [generation, chainMs],
      )
      const { rows } = await tx.query<{ started_ms: string }>(
        'SELECT started_ms FROM recovery.outflow_generation WHERE generation=$1',
        [generation],
      )
      check(rows.length === 1)
      return Number(rows[0]!.started_ms)
    })
    check(Number.isSafeInteger(ms))
    check(ms > 0)
    check(BigInt(ms) <= chainTimestamp * 1000n)
    startedMs = ms
    return ms
  }

  // Lease one due lane: sealed, or clear and disagreeing with this generation's journal, or not
  // yet confirmed by this generation. Urgent lanes (sealed or disagreeing) go before a restored
  // generation's re-confirmations, so a new request is never queued behind them.
  function pick() {
    return ctx.tx(async (tx) => {
      await tx.query(
        `INSERT INTO recovery.outflow_lane(wallet,phase,seq,blocked)
         SELECT DISTINCT wallet,'clear',0,false FROM recovery.intent
         WHERE generation=$1 AND state=ANY($2::text[])
         ON CONFLICT (wallet) DO NOTHING`,
        [generation, activeIntentStates],
      )
      const { rows } = await tx.query<Lane>(
        `WITH due AS (
           SELECT l.wallet, EXISTS (SELECT FROM recovery.intent i WHERE i.wallet=l.wallet
             AND i.generation=$2 AND i.state=ANY($3::text[])) AS desired
           FROM recovery.outflow_lane l WHERE l.next_ms<=$1),
         lane AS (
           SELECT l.wallet FROM recovery.outflow_lane l JOIN due USING (wallet)
           WHERE l.phase='sealed' OR l.confirmed IS DISTINCT FROM $2 OR l.blocked<>due.desired
           ORDER BY (l.phase='sealed' OR l.blocked<>due.desired) DESC,l.next_ms,l.wallet
           LIMIT 1 FOR UPDATE OF l SKIP LOCKED)
         UPDATE recovery.outflow_lane l SET next_ms=$1+$4::bigint
         FROM lane JOIN due USING (wallet) WHERE l.wallet=lane.wallet
         RETURNING l.*, due.desired`,
        [ctx.now(), generation, activeIntentStates, leaseMs],
      )
      check(rows.length <= 1)
      return rows[0] ?? null
    })
  }

  // Expose health degradation whenever an active intent remains unpaused past pauseGraceMs.
  async function refreshDegraded() {
    const overdue = await ctx.tx(async (tx) => {
      const { rows } = await tx.query<{ overdue: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM recovery.intent i
           LEFT JOIN recovery.outflow_lane l ON l.wallet=i.wallet
           WHERE i.generation=$1 AND i.state=ANY($2::text[])
             AND i.requested_ms + $3::bigint < $4
             AND NOT (l.phase='clear' AND l.blocked=true AND l.confirmed=$1)
         ) AS overdue`,
        [generation, activeIntentStates, pauseGraceMs, ctx.now()],
      )
      return rows[0]?.overdue === true
    })
    isDegraded = overdue
  }

  // Release the lease early when a step ends cleanly, unless another worker took it over.
  function wake(lane: Lane, nextMs: number) {
    return ctx.tx((tx) =>
      tx.query(
        'UPDATE recovery.outflow_lane SET next_ms=$3 WHERE wallet=$1 AND next_ms=$2',
        [lane.wallet, lane.next_ms, nextMs],
      ),
    )
  }

  async function parkTrustAt(lane: Lane, waitUntilMs: number) {
    await ctx.tx((tx) =>
      tx.query(
        `UPDATE recovery.outflow_lane SET next_ms=CASE
           WHEN (SELECT EXISTS (SELECT FROM recovery.intent i WHERE i.wallet=$1
             AND i.generation=$4 AND i.state=ANY($5::text[]))) = $6
           THEN $3 ELSE 0 END
         WHERE wallet=$1 AND next_ms=$2 AND phase='clear'`,
        [lane.wallet, lane.next_ms, waitUntilMs, generation, activeIntentStates, lane.desired],
      ),
    )
  }

  async function decide(lane: Lane) {
    check(lane.phase === 'clear')
    check(lane.final_bytes === null)
    const chain = await ctx.external((s) => ports.view(lane.wallet, s))
    const step = decideClear({
      desired: lane.desired,
      chain,
      startedMs: await started(chain.timestamp),
    })

    if (step.kind === 'trust-at') {
      const remainingMs = Math.max(pollMs, step.ms - Number(chain.timestamp) * 1000)
      await parkTrustAt(lane, ctx.now() + remainingMs)
      return
    }

    if (step.kind === 'confirm') {
      await ctx.tx(async (tx) => {
        await tx.query(
          `UPDATE recovery.outflow_lane SET blocked=$3,confirmed=$4,next_ms=0
           WHERE wallet=$1 AND phase='clear' AND seq=$2`,
          [lane.wallet, lane.seq, step.blocked, generation],
        )

        if (step.blocked) {
          await tx.query(
            `UPDATE recovery.operation SET next_ms=0
             WHERE wallet=$1 AND generation=$2 AND phase='notice'`,
            [lane.wallet, generation],
          )
        }
      })
      return
    }

    const bytes = await ctx.external((s) => ports.sign(lane.wallet, s))

    // The journal or chain moved between the read and the signer's own read: decide again.
    if (bytes === null) {
      await wake(lane, ctx.now() + pollMs)
      return
    }

    await seal(lane, bytes, chain.timestamp)
  }

  // Persist before broadcast. A refused write means another worker or a newer step owns the lane;
  // these bytes were never sent and are dropped.
  async function seal(lane: Lane, bytes: Hex, chainTimestamp: bigint) {
    // The signer read the journal again, so its target may already differ from lane.desired.
    const terms = outflowTerms(bytes, pins)
    check(terms.wallet.toLowerCase() === lane.wallet)
    check(BigInt(terms.validBefore) > chainTimestamp)
    const sealed = await ctx.tx(async (tx) => {
      const result = await tx.query(
        `UPDATE recovery.outflow_lane SET phase='sealed',seq=seq+1,target=$3,nonce=$4,
           valid_before=$5,final_bytes=$6,tx_hash=$7,next_ms=$8
         WHERE wallet=$1 AND phase='clear' AND seq=$2`,
        [
          lane.wallet,
          lane.seq,
          terms.target,
          String(terms.nonce),
          terms.validBefore,
          bytes,
          terms.hash,
          ctx.now() + pollMs,
        ],
      )
      check(result.rowCount === 0 || result.rowCount === 1)
      return result.rowCount === 1
    })

    if (!sealed) return

    check((await ctx.external((s) => ports.broadcast(bytes, s))) === terms.hash)
  }

  async function settle(lane: Lane) {
    const terms = sealedTerms(lane, pins)
    const receipt = await ctx.external((s) => ports.receipt(terms.hash, s))
    const gone = receipt ? false : await ctx.external((s) => ports.gone(terms, s))
    const step = settleSealed({ terms, receipt, gone, nowMs: ctx.now() })
    await settleApply(lane, terms, step)
  }

  async function settleApply(lane: Lane, terms: OutflowTerms, step: SealedStep) {
    if (step.kind === 'wait') {
      await wake(lane, ctx.now() + pollMs)
      return
    }

    if (step.kind === 'rebroadcast') {
      check((await ctx.external((s) => ports.broadcast(lane.final_bytes!, s))) === terms.hash)
      await wake(lane, ctx.now() + pollMs)
      return
    }

    const blocked = step.kind === 'settle' ? step.blocked : lane.blocked
    const nextMs = step.kind === 'reverted' ? ctx.now() + revertBackoffMs : 0
    const clearConfirmed = step.kind === 'reverted'
    await ctx.tx((tx) =>
      tx.query(
        `UPDATE recovery.outflow_lane SET phase='clear',seq=seq+1,blocked=$3,
           confirmed=CASE WHEN $6 THEN NULL ELSE confirmed END,
           target=NULL,nonce=NULL,valid_before=NULL,final_bytes=NULL,tx_hash=NULL,next_ms=$5
         WHERE wallet=$1 AND phase='sealed' AND seq=$2 AND tx_hash=$4`,
        [lane.wallet, lane.seq, blocked, terms.hash, nextMs, clearConfirmed],
      ),
    )
  }

  return {
    degraded: () => isDegraded,
    async advanceNext() {
      await refreshDegraded()
      const lane = await pick()

      if (!lane) return false

      check(lane.phase === 'clear' || lane.phase === 'sealed')

      if (lane.phase === 'sealed') await settle(lane)
      else await decide(lane)

      await refreshDegraded()
      return true
    },
  }
}
