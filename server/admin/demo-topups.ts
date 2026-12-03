import { createHash } from 'node:crypto'
import { getAddress, isAddressEqual, type Address, type Hex } from 'viem'
import type { PoolFundingPort } from '../pool-funding/capability.ts'
import { requestIdPattern, type BrokerReply } from '../pool-funding/contract.ts'
import {
  demoChainId,
  isTarget,
  limits,
  proposalSeconds,
  targets,
  topUpTerms,
  type DemoRecipients,
  type Target,
  type TopUpTerms,
} from './demo.ts'
import { TopUpRefused, type TopUpJournal, type TopUpRow, type TopUpState } from './demo-journal.ts'

/** The sponsor's demoUSD float, through the existing checked corporate deposit path. */
export type SponsorCapability = {
  deposit(key: string, amount: string): Promise<{ id: string }>

  /** The finalized mint's transaction hash, or null while it is still in flight. */
  delivered(operationId: string): Promise<Hex | null>
}

/** The Moderato testnet faucet, for the fixed issuer and treasury wallets only. */
/** A final, canonical faucet receipt: reverted, or the TIP-20 assets it credited the account. */
export type FaucetReceipt = { status: 'reverted' } | { status: 'success'; credited: Address[] }

export type FaucetCapability = {
  fund(account: Address): Promise<readonly Hex[]>

  /** Null until the receipt is at or below the finalized head on the canonical chain. */
  receipt(hash: Hex, account: Address): Promise<FaucetReceipt | null>
}

/** `pool` is the broker's last reported stage for a Fee AMM top-up. */
type Reference = { operation?: string; hashes?: Hex[]; pool?: string }

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const maxFaucetHashes = 16
const unavailable = 'This top-up is not configured on this deployment'

function amountText(units: bigint | null) {
  if (units === null) return null

  const whole = units / 1_000_000n
  const fraction = String(units % 1_000_000n)
    .padStart(6, '0')
    .replace(/0{1,4}$/, '')
  return `${whole}.${fraction.padEnd(2, '0')}`
}

function parseReference(text: string | null): Reference {
  if (!text) return {}

  const value = JSON.parse(text) as Reference

  if (value.hashes) {
    if (
      !Array.isArray(value.hashes) ||
      value.hashes.length > maxFaucetHashes ||
      !value.hashes.every((h) => /^0x[\da-f]{64}$/.test(h))
    )
      throw new Error('Corrupt top-up reference')
  }

  return value
}

/** A pool top-up's next journal state from one broker reply, or null when it proves nothing. */
type PoolStep = { state: Exclude<TopUpState, 'proposed' | 'confirmed' | 'executing'> } & {
  reference: string | null
  notice: string | null
}

/**
 * Maps a broker reply onto the dashboard journal. Only a broker refusal (nothing signed, nothing
 * ever will be) fails without a reference, which returns the top-up's slot; every outcome that
 * may have spent keeps its slot and its transaction: pending, final, reverted (the fee was spent),
 * expired (the broker reserved its own budget) and a halted, uncertain request. A reply that
 * proves nothing (unsent, unreachable, or absent for a status read) changes nothing.
 */
function poolStep(reply: BrokerReply, action: 'fund' | 'status'): PoolStep | null {
  const reference = JSON.stringify({
    pool: reply.stage,
    ...(reply.transaction && { hashes: [reply.transaction] }),
  })
  const notice = reply.notice

  switch (reply.outcome) {
    case 'pending':
      return { state: 'submitted', reference, notice }
    case 'final':
      return { state: 'settled', reference, notice }
    case 'reverted':
    case 'expired':
      return { state: 'failed', reference, notice }
    case 'refused':
      if (reply.stage === 'refused' || (reply.stage === 'absent' && action === 'fund')) {
        need(reply.transaction === null, 'A refused pool top-up carries a transaction')
        return { state: 'failed', reference: null, notice }
      }

      return null
    case 'unknown':
      return reply.stage === 'uncertain' ? { state: 'uncertain', reference, notice } : null
  }
}

/**
 * Public demo top-ups of the deployment's own service wallets and Fee AMM pool. A visitor picks
 * a target, reviews the fixed terms and confirms them; the journal consumes shared limits once,
 * then one execution runs per request ID. Repeating a confirmation reconciles the journaled
 * attempt (an idempotent deposit key, the original faucet receipts of a request that is never
 * repeated, or the pool broker's own journal for the same request ID) instead of acting again.
 * Status reads observe and never execute: for the pool they ask the broker about that request
 * ID only, which never accepts a new request or signs for another.
 *
 * The pool is offered only while the deployment's pinned broker is reachable (`pool.available`);
 * otherwise a proposal or confirmation for it is refused before any journal write or limit.
 */
export function demoTopUps(deps: {
  journal: TopUpJournal
  recipients: DemoRecipients
  explorerBase: string
  now: () => Date
  sponsor: SponsorCapability
  faucet: FaucetCapability | null
  pool: PoolFundingPort | null
}) {
  const { journal, recipients, now } = deps

  async function available(target: Target) {
    if (target === 'sponsor') return true

    if (target === 'pool') return deps.pool !== null && (await deps.pool.available())

    return deps.faucet !== null
  }

  // The broker takes only its own request ID form (random UUIDs); refuse others up front.
  const fitsTarget = (id: string, target: Target) => target !== 'pool' || requestIdPattern.test(id)

  function confirmationOf(id: string, terms: TopUpTerms) {
    const canonical = JSON.stringify({
      id,
      chainId: demoChainId,
      target: terms.target,
      method: terms.method,
      recipient: terms.recipient.toLowerCase(),
      token: terms.token,
      units: terms.units?.toString() ?? null,
    })
    return createHash('sha256').update(canonical).digest('hex')
  }

  function view(row: TopUpRow) {
    const terms = topUpTerms(row.target, recipients)
    const reference = parseReference(row.reference)
    const proposed = row.state === 'proposed'
    return {
      id: row.id,
      target: row.target,
      label: terms.label,
      method: terms.method,
      recipient: terms.recipient,
      token: terms.token,
      amount: amountText(terms.units),
      state: row.state,
      confirmation: proposed ? row.confirmation : null,
      expiresAt: proposed
        ? new Date(row.proposedAt.getTime() + proposalSeconds * 1000).toISOString()
        : null,
      confirmedAt: row.confirmedAt?.toISOString() ?? null,
      transactions: (reference.hashes ?? []).map((hash) => ({
        hash,
        url: `${deps.explorerBase}/tx/${hash}`,
      })),
      notice: row.notice,
    }
  }

  async function catalog() {
    const used = await journal.usage(now())
    const open = await Promise.all(targets.map(available))
    return {
      chainId: demoChainId,
      targets: targets.map((target, index) => {
        const terms = topUpTerms(target, recipients)
        return {
          target,
          label: terms.label,
          method: terms.method,
          recipient: terms.recipient,
          token: terms.token,
          amount: amountText(terms.units),
          available: open[index]!,
          remainingToday: Math.max(0, limits[target].perDay - (used.get(target) ?? 0)),
        }
      }),
      recent: (await journal.recent()).map(view),
    }
  }

  async function propose(id: unknown, target: unknown) {
    if (typeof id !== 'string' || !uuid.test(id)) throw new TopUpRefused(400, 'Invalid request ID')

    if (!isTarget(target)) throw new TopUpRefused(400, 'Unknown top-up target')

    if (!fitsTarget(id, target)) throw new TopUpRefused(400, 'Invalid request ID')

    if (!(await available(target))) throw new TopUpRefused(503, unavailable)

    const terms = topUpTerms(target, recipients)
    return view(await journal.propose(id, terms, confirmationOf(id, terms), now()))
  }

  async function confirm(id: string, confirmation: unknown) {
    if (!uuid.test(id)) throw new TopUpRefused(404, 'Unknown top-up request')

    if (typeof confirmation !== 'string' || !/^[a-f0-9]{64}$/.test(confirmation))
      throw new TopUpRefused(400, 'Expected the reviewed confirmation')

    // A row for a target without an execution path here (or one written by another release) is
    // refused before the journal consumes any limit. A row's target never changes.
    const existing = await journal.find(id)

    if (existing && !fitsTarget(id, existing.target))
      throw new TopUpRefused(400, 'Invalid request ID')

    if (existing && !(await available(existing.target))) throw new TopUpRefused(503, unavailable)

    await journal.confirm(id, confirmation, now())
    await execute(id)

    // The pool's fund reply is already journaled; asking the broker again would add nothing.
    return current(id, existing?.target !== 'pool')
  }

  // One claimed execution per row. Errors leave the claim to lapse unless the outcome is known.
  async function execute(id: string) {
    const claimed = await journal.claim(id, now())

    if (!claimed) return

    const { row, reclaimed } = claimed
    const terms = topUpTerms(row.target, recipients)
    need(terms.recipient.toLowerCase() === row.recipient, 'Journaled recipient changed')
    need((terms.units?.toString() ?? null) === row.units, 'Journaled amount changed')

    if (row.target === 'pool') return fundPool(row, reclaimed)

    need(await available(row.target), 'Claimed a top-up without an execution path')

    if (row.target === 'sponsor') return depositSponsor(row)

    return fundFaucet(row, terms.recipient as Address, reclaimed)
  }

  async function depositSponsor(row: TopUpRow) {
    need(row.units !== null, 'Sponsor top-up without an amount')
    const amount = amountText(BigInt(row.units))!
    let operation

    try {
      operation = await deps.sponsor.deposit(`demo-top-up:${row.id}`, amount)
    } catch (error) {

      // A refused deposit created nothing; anything else retries the same idempotency key.
      if (error instanceof Error && 'status' in error && Number(error.status) < 500) {
        const notice = `Deposit refused: ${error.message}`.slice(0, 200)
        await journal.record(row.id, 'executing', 'failed', null, notice)
      }

      return
    }

    need(uuid.test(operation.id), 'Corporate deposit returned no operation ID')
    await journal.record(
      row.id,
      'executing',
      'submitted',
      JSON.stringify({ operation: operation.id }),
      null,
    )
  }

  async function fundFaucet(row: TopUpRow, account: Address, reclaimed: boolean) {
    const faucet = deps.faucet!

    // A faucet request is never repeated: an interrupted one stays uncertain.
    if (reclaimed) {
      await journal.record(row.id, 'executing', 'uncertain', null, 'Faucet outcome unknown')
      return
    }

    let hashes: readonly Hex[]

    try {
      hashes = await faucet.fund(account)
    } catch {
      await journal.record(row.id, 'executing', 'uncertain', null, 'Faucet outcome unknown')
      return
    }

    const valid =
      hashes.length > 0 &&
      hashes.length <= maxFaucetHashes &&
      hashes.every((h) => /^0x[\da-fA-F]{64}$/.test(h))
    await journal.record(
      row.id,
      'executing',
      valid ? 'submitted' : 'uncertain',
      valid ? JSON.stringify({ hashes: hashes.map((h) => h.toLowerCase()) }) : null,
      valid ? null : 'Unexpected faucet response',
    )
  }

  /**
   * Asks the broker to fund this row's own request ID. A repeat after a lost answer (a reclaimed
   * claim) is the same broker request, accepted at most once and reconciled from its journal.
   * Only the row's first attempt that certainly never reached the broker fails at once: nothing
   * can have been signed, so its slot returns. Any other unproven answer leaves the claim to
   * lapse; the next confirmation asks again with the same ID, and status reads observe it.
   */
  async function fundPool(row: TopUpRow, reclaimed: boolean) {
    const pool = deps.pool
    need(pool, 'Claimed a pool top-up without the broker')
    const reply = await pool.fund(row.id)
    need(reply.requestId === row.id, 'Broker reply for another request')

    if (reply.stage === 'unsent' && !reclaimed) {
      const notice = `Not sent: ${reply.notice ?? 'pool funding unavailable'}`.slice(0, 200)
      await journal.record(row.id, 'executing', 'failed', null, notice)
      return
    }

    const step = poolStep(reply, 'fund')

    if (step) await journal.record(row.id, 'executing', step.state, step.reference, step.notice)
  }

  /** Observes a submitted top-up's outcome; never deposits again or requests funds. */
  async function observe(row: TopUpRow) {
    const reference = parseReference(row.reference)
    let outcome: 'settled' | 'failed' | null = null
    let hashes = reference.hashes ?? null

    if (row.target === 'sponsor') {
      need(reference.operation, 'Sponsor top-up without its operation')
      const hash = await deps.sponsor.delivered(reference.operation)

      if (hash) {
        outcome = 'settled'
        hashes = [hash.toLowerCase() as Hex]
      }
    } else {
      need(row.target !== 'pool' && deps.faucet && hashes, 'Submitted top-up is not observable')
      const faucet = deps.faucet

      // The original request's receipts only; the faucet is never asked again. A grant settles
      // only when every receipt credits this row's fixed wallet and one credits its fee token;
      // a final receipt that pays someone else, or only another asset, is not this grant.
      const account = getAddress(row.recipient)
      const receipts = await Promise.all(hashes.map((h) => faucet.receipt(h, account)))
      const credits = receipts.flatMap((r) => (r?.status === 'success' ? r.credited : []))
      outcome = receipts.some((r) => r?.status === 'reverted')
        ? 'failed'
        : receipts.some((r) => r === null)
          ? null
          : receipts.every((r) => r?.status === 'success' && r.credited.length > 0) &&
              credits.some((a) => isAddressEqual(a, deps.recipients.feeToken))
            ? 'settled'
            : 'failed'
    }

    if (!outcome) return row

    const next = JSON.stringify({ ...reference, ...(hashes && { hashes }) })
    return (await journal.record(row.id, 'submitted', outcome, next, null)) ?? row
  }

  /**
   * Reads a pool top-up's state from the broker by its own request ID (`status` never accepts a
   * request or signs for another) and journals any proven change. An executing row the broker
   * has not accepted yet stays executing: its fund call may still be on the way.
   */
  async function observePool(row: TopUpRow) {
    const pool = deps.pool

    if (!pool) return row

    const reply = await pool.status(row.id)
    need(reply.requestId === row.id, 'Broker reply for another request')
    const step = poolStep(reply, 'status')

    if (!step) return { ...row, notice: reply.notice }

    if (step.state === row.state && step.reference === row.reference && step.notice === row.notice)
      return row

    const from = row.state === 'executing' ? 'executing' : 'submitted'
    return (await journal.record(row.id, from, step.state, step.reference, step.notice)) ?? row
  }

  async function current(id: string, observing: boolean) {
    let row = await journal.find(id)

    if (!row) throw new TopUpRefused(404, 'Unknown top-up request')

    const pool = row.target === 'pool'

    if (!observing || !(row.state === 'submitted' || (pool && row.state === 'executing')))
      return view(row)

    try {
      row = pool ? await observePool(row) : await observe(row)
    } catch {
      return { ...view(row), notice: 'Outcome not yet readable. Check again shortly.' }
    }

    return view(row)
  }

  async function status(id: string) {
    if (!uuid.test(id)) throw new TopUpRefused(404, 'Unknown top-up request')

    return current(id, true)
  }

  return { catalog, propose, confirm, status }
}

function need(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason)
}

export type DemoTopUps = ReturnType<typeof demoTopUps>
