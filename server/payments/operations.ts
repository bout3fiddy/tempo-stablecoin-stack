import type { Address, Hex } from 'viem'
import { lock, type Sql, type Database } from '../../db/index.ts'
import type { FeePayment } from '../../shared/protocol/fee-payment.ts'
import { intentFormatVersion } from '../../shared/protocol/intent.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import { cashCents, cashLock, postCredit, type IdSource } from './bank.ts'
import { cents } from '../../shared/units.ts'
import {
  deliveryJson,
  validateReview,
  type ReviewedRoute,
  type RouteReview,
  type VerifiedDelivery,
} from './delivery.ts'
import {
  boundedPreparation,
  checkStoredIntent,
  prepare,
  type Intent,
  type RelayPreparation,
} from './prepare.ts'
import {
  address,
  canonical,
  invalid,
  operationRef,
  PaymentError,
  requestKey,
  uuidPattern,
  type Kind,
  type PublicKind,
  type Terms,
} from './terms.ts'
import { checkoutLink, type CheckoutLink } from '../links/checkout.ts'
import { closedFencedOperation, fencedOperation } from '../storage/fence.ts'

function invariant(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

export interface Operation extends Terms {
  id: string
  owner: Address
  kind: Kind
  state: string
  reference: Hex
  chainId: number
  controller: Address
  token: Address
  createdAt: string
  intent: Intent | null
  bankReceiptId: string | null
  reviewedRoute: ReviewedRoute | null
  finalizedDelivery: VerifiedDelivery | null

  /** A payment-link checkout: the stored link and the memo its transferWithMemo carries. */
  linkId: string | null
  memo: Hex | null
}

export interface PaymentsConfig {
  db: Database
  chainId: number
  controller: Address
  token: Address
  sponsorWallet: Address
  reviewRoute: RouteReview
  relay: RelayPreparation

  // An explicit wallet-paid preparation: the owner pays its own fee in demoUSD. Default: sponsor.
  feePayment?: FeePayment

  // Wall clock, ID entropy and the preparation deadline. `now` and `id` override them for a
  // fixture; by default both come from the runtime.
  runtime: Pick<Runtime, 'clock' | 'entropy' | 'scheduler'>
  now?: () => Date
  id?: IdSource
  afterCreditBeforeJob?: (operationId: string) => Promise<void>

  // Finalized scanner cursor timestamp for deferring wallet-paid (0x76) review expiry (TLA-9).
  finalizedCursorTime?: () => Promise<Date | null> | Date | null

  // Runs inside the final atomic commit transaction right after inserting the operation.
  onCommit?: (tx: Sql, op: Operation) => Promise<void>
}

/** Bank cash that backing may reach: $10,000.00. */
const MAX_CASH_CENTS = cents(1_000_000n)
const pendingLimit = 256
const preparedLimit = 256
const ownedLimit = 16

const projection = `SELECT o.id,o.owner,o.kind,o.state,o.reference,o.units::text,o.cents::text,
  o.alias,o.recipient,o.intent,o.created_at AS "createdAt",o.controller,o.token,
  o.chain_id::text AS "chainIdText",b.id AS "bankReceiptId",o.reviewed_route AS "reviewedRoute",
  ${deliveryJson} AS "finalizedDelivery" FROM operations o
  LEFT JOIN delivery_receipts d ON d.operation_id=o.id
  LEFT JOIN bank_movements b ON b.operation_id=o.id AND b.kind=o.kind`

async function read(
  tx: Sql,
  owner: Address,
  where: string,
  args: unknown[],
): Promise<Operation | null> {
  invariant(where.length > 0, 'Empty operation predicate')
  const {
    rows: [row],
  } = await tx.query<
    Omit<Operation, 'createdAt' | 'chainId' | 'linkId' | 'memo'> & {
      createdAt: Date
      chainIdText: string
    }
  >(`${projection} WHERE o.owner=$1 AND ${where}`, [owner, ...args])

  if (!row) return null

  const { chainIdText, createdAt, ...rest } = row
  const base = { ...rest, createdAt: createdAt.toISOString(), chainId: Number(chainIdText) }

  // Only link checkouts carry a memo. Ordinary payments do not depend on the links schema.
  if (row.intent?.memo === undefined) return { ...base, linkId: null, memo: null }

  const {
    rows: [binding],
  } = await tx.query<{ linkId: string; memo: Hex }>(
    'SELECT link_id AS "linkId",memo FROM operation_links WHERE operation_id=$1',
    [row.id],
  )
  invariant(row.kind === 'transfer', 'Stored payment link binding does not match its instruction')
  invariant(binding, 'Stored payment link binding does not match its instruction')
  invariant(
    binding.memo === row.intent.memo,
    'Stored payment link binding does not match its instruction',
  )
  return { ...base, ...binding }
}

export async function lockWallet(tx: Sql, wallet: Address) {
  invariant(wallet.length === 42, 'Expected full wallet address')
  await lock(tx, `payments:wallet:${wallet.toLowerCase()}`)
}

type Deployment = Pick<PaymentsConfig, 'chainId' | 'controller' | 'token' | 'sponsorWallet'>

/** Who pays a stored intent's fee. Only the sponsor or, explicitly, the owner itself. */
export function feePaymentOf(op: Pick<Operation, 'owner' | 'intent'>): FeePayment {
  invariant(op.owner.length === 42, 'Expected full wallet address')
  return op.intent?.feePayer === op.owner ? 'wallet' : 'sponsor'
}

/** Read-only eligibility gate. Status reads can still return incompatible historical evidence. */
export function preparedIntent(op: Operation, pins: Deployment, now: Date) {
  try {
    invariant(op.state === 'prepared', 'not prepared')
    invariant(op.intent, 'missing intent')
    invariant(op.reviewedRoute, 'missing review')
    invariant(!op.finalizedDelivery, 'already delivered')
    invariant(op.kind === 'transfer' || op.kind === 'redemption', 'wrong kind')
    invariant(op.chainId === pins.chainId, 'wrong chain')
    invariant(op.token === address(pins.token), 'wrong token')
    invariant(op.controller === address(pins.controller), 'wrong controller')
    invariant(op.reviewedRoute.expectedDisposition === 'delivered', 'not delivered')

    return checkStoredIntent(
      op.intent,
      {
        operationId: op.id,
        wallet: op.owner,
        kind: op.kind,
        reference: op.reference,
        recipient: op.recipient,
        units: op.units,
        feePayer: feePaymentOf(op) === 'wallet' ? op.owner : address(pins.sponsorWallet),
        token: op.token,
        controller: op.controller,
        chainId: op.chainId,
        reviewedRoute: validateReview(
          op.reviewedRoute,
          op.kind === 'transfer' ? op.recipient : op.controller,
        ),
        ...(op.memo !== null && { memo: op.memo }),
      },
      now,
    )
  } catch {
    throw new PaymentError(409, 'Operation is not open for signing')
  }
}

/** Task 04 must use this inside the transaction that validates the user's signature,
 * reserves budget, inserts signed_attempts and transitions prepared -> signed. No RPC send here. */
export async function lockPrepared(
  tx: Sql,
  wallet: Address,
  operationId: string,
  now: () => Date,
  pins: Deployment,
  quoteId: string,
) {
  const owner = address(wallet)
  invariant(quoteId.length > 0, 'Missing quote ID')

  if (!uuidPattern.test(operationId)) throw new PaymentError(404, 'Operation not found')

  await lockWallet(tx, owner)
  const row = await read(tx, owner, 'o.id=$2 FOR UPDATE OF o', [operationId])

  if (!row) throw new PaymentError(404, 'Operation not found')

  const intent = preparedIntent(row, pins, now())

  if (intent.quoteId !== quoteId) throw new PaymentError(412, 'Stale quote revision')

  return intent
}

// An unsigned review that a state-only retirement may release (after `state='prepared'`): nothing
// was signed or observed for it. Both writers stored validBefore as Unix seconds, with at most
// five minutes of life. Compare JSON numbers without casting untrusted JSON text. `$3` is the
// current intent format.
const unsignedReview = `created_at >= 'epoch' AND expires_at > created_at
    AND extract(epoch FROM expires_at) - extract(epoch FROM created_at) <= 300
    AND expires_at = date_trunc('second', expires_at)
    AND intent->'validBefore' = to_jsonb(extract(epoch FROM expires_at))
    AND (NOT (intent ? 'formatVersion') OR intent->'formatVersion' = $3::jsonb)
    AND ((NOT (intent ? 'formatVersion') AND NOT (intent ? 'validAfter')) OR (
      jsonb_typeof(intent->'validAfter') = 'number' AND intent->>'validAfter' ~ '^[1-9][0-9]*$'
      AND intent->'validAfter' BETWEEN to_jsonb(extract(epoch FROM expires_at) - 300)
                                  AND to_jsonb(extract(epoch FROM created_at))))
    AND NOT EXISTS (SELECT 1 FROM signed_attempts WHERE operation_id=operations.id)
    AND NOT EXISTS (SELECT 1 FROM finalized_events WHERE operation_id=operations.id)`

// A signed wallet-paid 0x76 tx is already broadcastable without bind(). Never expire it while
// an unlinked finalized on-chain effect matching the operation already exists, or before the
// finalized scanner cursor has passed validBefore (TLA-9).
const noEarlyWalletEffect = `NOT EXISTS (
    SELECT 1 FROM finalized_events e WHERE e.chain_id=operations.chain_id AND (
      (e.emitter=operations.controller AND e.fields ? 'ref'
        AND e.fields->>'ref'=operations.reference)
      OR (operations.kind='transfer' AND e.emitter=operations.token AND e.event_type='transfer'
        AND e.operation_id IS NULL AND e.fields->>'from'=operations.owner
        AND e.fields->>'amount'=operations.units::text)))`

// This is only a lane release, never a projection of the old quote into signable terms.
async function expire(tx: Sql, wallet: Address, t: Date, finalizedCursorTime: Date | null) {
  invariant(wallet.length === 42, 'Expected full wallet address')
  invariant(Number.isFinite(+t), 'Invalid expiry timestamp')
  await tx.query(
    `UPDATE operations SET state='expired'
    WHERE owner=$1 AND kind IN ('transfer','redemption') AND state='prepared'
    AND (
      (coalesce(intent->>'feePayer', '') <> owner AND expires_at <= $2)
      OR (intent->>'feePayer' = owner AND $4::timestamptz IS NOT NULL
        AND expires_at <= $4 AND ${noEarlyWalletEffect})
    )
    AND ${unsignedReview}`,
    [wallet, t, JSON.stringify(intentFormatVersion), finalizedCursorTime],
  )
}

/**
 * The owner withdraws an unsigned review before its quote ends: expiry's state-only retirement,
 * early, under the same guards. Under the wallet lock, which signing takes too (lockPrepared),
 * so a concurrent signature either finds the review gone or keeps it from being withdrawn.
 * Returns the operation; an already expired one answers as it is.
 */
async function withdraw(tx: Sql, owner: Address, operationId: string) {
  invariant(uuidPattern.test(operationId), 'Expected operation UUID')
  await lockWallet(tx, owner)
  await tx.query(
    `UPDATE operations SET state='expired'
    WHERE id=$2 AND owner=$1 AND kind IN ('transfer','redemption') AND state='prepared'
    AND ${unsignedReview}`,
    [owner, operationId, JSON.stringify(intentFormatVersion)],
  )
  const op = await read(tx, owner, 'o.id=$2', [operationId])

  if (!op) throw new PaymentError(404, 'Operation not found')

  if ((op.kind !== 'transfer' && op.kind !== 'redemption') || op.state !== 'expired') {
    throw new PaymentError(409, 'Operation is not open for cancellation')
  }

  return op
}

async function checkLane(tx: Sql, owner: Address, t: Date) {
  invariant(owner.length === 42, 'Expected full wallet address')
  invariant(Number.isFinite(+t), 'Invalid lane timestamp')
  const { rows } = await tx.query(
    `SELECT expires_at <= $2 OR intent->'formatVersion' IS DISTINCT FROM $3::jsonb AS quarantine
    FROM operations WHERE owner=$1 AND state='prepared'
    UNION ALL SELECT false WHERE EXISTS (
      SELECT 1 FROM signed_attempts WHERE sender=$1 AND closed_at IS NULL)`,
    [owner, t, JSON.stringify(intentFormatVersion)],
  )

  if (rows.some((row) => row.quarantine)) {
    throw new PaymentError(409, 'Wallet signing lane quarantined; reconcile stored evidence')
  }

  if (rows.length) throw new PaymentError(409, 'Wallet has an open signing lane')
}

const committedWork = `SELECT o.owner FROM funded_obligations f
    JOIN operations o ON o.id=f.operation_id
    WHERE f.minted_event_id IS NULL UNION ALL
    SELECT owner FROM operations WHERE kind IN ('redemption','transfer') AND
      state NOT IN ('prepared','expired','settled','failed','finalized')`

/** Open work counted against shared headroom (`pending`), unsigned previews (`prepared`), and
 * `owner` (`owned`). Unsigned previews have their own global cap so they cannot starve funded
 * deposits (F5). Closed fenced `'unknown'` ops are excluded from `owned` at `ownedLimit` so
 * 16 nonce conflicts never permanently lock a wallet (TLA-02). */
export async function pendingWork(tx: Sql, owner: Address, t: Date, limit = pendingLimit) {
  invariant(limit >= 0, 'Invalid pending limit')
  invariant(Number.isFinite(+t), 'Invalid admission timestamp')
  const {
    rows: [counts],
  } = await tx.query(
    `WITH committed AS (${committedWork}),
    previews AS (SELECT owner FROM operations WHERE kind IN ('redemption','transfer')
      AND state='prepared' AND expires_at>$2)
    SELECT
      (SELECT count(*) FROM committed) AS pending,
      (SELECT count(*) FROM previews) AS prepared,
      (SELECT count(*) FROM committed WHERE owner=$1) +
        (SELECT count(*) FROM previews WHERE owner=$1) AS owned`,
    [owner, t],
  )
  let pending = Number(counts!.pending)
  let owned = Number(counts!.owned)
  const prepared = Number(counts!.prepared)

  if (pending >= limit) {
    const { rows } = await tx.query(
      `SELECT count(*) AS n FROM operations o WHERE o.kind IN ('redemption','transfer')
      AND o.state NOT IN ('prepared','expired','settled','failed','finalized')
      AND ${fencedOperation('o')}`,
    )
    pending -= Number(rows[0]!.n)
  }

  if (owned >= ownedLimit) {
    const { rows } = await tx.query(
      `SELECT count(*) AS n FROM operations o WHERE o.owner=$1
      AND o.kind IN ('redemption','transfer')
      AND o.state NOT IN ('prepared','expired','settled','failed','finalized')
      AND ${closedFencedOperation('o')}`,
      [owner],
    )
    owned -= Number(rows[0]!.n)
  }

  invariant(pending >= 0, 'Negative pending work count')
  invariant(owned >= 0, 'Negative owned work count')
  return { pending, owned, prepared }
}

/** Serialize admission across service instances. Unacknowledged burns conservatively consume
 * headroom until the actual bank debit, never freeing capacity on a guessed chain result. */
async function admit(tx: Sql, owner: Address, funds: boolean, bank: string | null, t: Date) {
  await lock(tx, cashLock)
  const counts = await pendingWork(tx, owner, t)

  if (counts.pending >= pendingLimit || counts.owned >= ownedLimit) {
    throw new PaymentError(429, 'Pending work limit')
  }

  if (!funds && counts.prepared >= preparedLimit) {
    throw new PaymentError(429, 'Pending work limit')
  }

  if (!funds) return

  await admitFunds(tx, owner, bank, t)
}

async function admitFunds(tx: Sql, owner: Address, bank: string | null, t: Date) {
  invariant(bank !== null, 'Deposit requires bank cents')
  const {
    rows: [recent],
  } = await tx.query(
    `SELECT count(*) AS n FROM operations
    WHERE owner=$1 AND kind IN ('deposit','corporate_deposit') AND created_at>$2`,
    [owner, new Date(+t - 60_000)],
  )

  if (Number(recent!.n) >= 5) throw new PaymentError(429, 'Deposit rate limit')

  const depositCents = cents(BigInt(bank))
  invariant(depositCents > 0n, 'Deposit cents must be positive')

  if ((await cashCents(tx)) + depositCents > MAX_CASH_CENTS) {
    throw new PaymentError(503, 'Backing capacity reached')
  }
}

function validateReplay(
  old: Operation,
  requested: Terms | null,
  linkId: string | null,
  feePayment: FeePayment,
  pins: Deployment,
  now: () => Date,
) {
  invariant(old.id.length > 0, 'Invalid replayed operation')
  const termsDiffer =
    old.linkId !== linkId ||
    (requested !== null &&
      (requested.units !== old.units ||
        requested.recipient !== old.recipient ||
        requested.alias !== old.alias))

  if (termsDiffer) throw new PaymentError(409, 'Idempotency key already used with different terms')

  if (old.intent && feePaymentOf(old) !== feePayment) {
    throw new PaymentError(409, 'Idempotency key already used with another fee payer')
  }

  // A replay is not a new quote. Do not repair or reissue a legacy intent.
  if (old.state === 'prepared' && !old.finalizedDelivery) preparedIntent(old, pins, now())

  return old
}

async function postFundedDeposit(
  tx: Sql,
  operationId: string,
  kind: 'deposit' | 'corporate_deposit',
  terms: Terms,
  id: IdSource,
  afterCreditBeforeJob?: (operationId: string) => Promise<void>,
) {
  const creditId = id()
  await postCredit(
    tx,
    { id: creditId, operationId, cents: terms.cents!, alias: terms.alias! },
    kind,
  )
  await afterCreditBeforeJob?.(operationId)
  await tx.query('INSERT INTO funded_obligations(operation_id,credit_id) VALUES ($1,$2)', [
    operationId,
    creditId,
  ])
  // Due on the database clock that claims it (the column default), never the host's.
  await tx.query('INSERT INTO mint_jobs(operation_id) VALUES ($1)', [operationId])
}

async function persistCreatedOperation(
  tx: Sql,
  args: {
    operationId: string
    owner: Address
    kind: Kind
    key: string
    reference: Hex
    terms: Terms
    intent: Intent | null
    reviewedRoute: ReviewedRoute
    link: CheckoutLink | null
    expiry: Date | null
    t: Date
    chainId: number
    controller: Address
    token: Address
    id: IdSource
    afterCreditBeforeJob?: (operationId: string) => Promise<void>
    onCommit?: (tx: Sql, op: Operation) => Promise<void>
  },
) {
  const { operationId, owner, kind, key, reference, terms, intent, reviewedRoute, link } = args
  invariant(uuidPattern.test(operationId), 'Invalid generated operation ID')
  await tx.query(
    `INSERT INTO operations(id,owner,kind,request_key,reference,units,cents,
    alias,recipient,state,intent,expires_at,created_at,chain_id,controller,token,reviewed_route)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
    [
      operationId,
      owner,
      kind,
      key,
      reference,
      terms.units,
      terms.cents,
      terms.alias,
      terms.recipient,
      intent ? 'prepared' : 'funded',
      intent && JSON.stringify(intent),
      args.expiry,
      args.t,
      args.chainId,
      args.controller,
      args.token,
      JSON.stringify(reviewedRoute),
    ],
  )

  if (link) {
    await tx.query('INSERT INTO operation_links(operation_id,link_id,memo) VALUES ($1,$2,$3)', [
      operationId,
      link.id,
      link.memo,
    ])
  }

  if (kind === 'deposit' || kind === 'corporate_deposit') {
    await postFundedDeposit(tx, operationId, kind, terms, args.id, args.afterCreditBeforeJob)
  }

  const result = await read(tx, owner, 'o.id=$2', [operationId])
  invariant(result, 'Missing created operation')
  await args.onCommit?.(tx, result)
  return result
}

export function createOperations(config: PaymentsConfig) {
  const { db, chainId, relay, runtime } = config
  const now = config.now ?? (() => new Date(runtime.clock.now()))
  const id = config.id ?? (() => runtime.entropy.uuid())
  const controller = address(config.controller)
  const token = address(config.token)
  const sponsor = address(config.sponsorWallet)
  const feePayment = config.feePayment ?? 'sponsor'
  invariant(Number.isSafeInteger(chainId), 'Invalid deployment configuration')
  invariant(chainId > 0, 'Invalid deployment configuration')
  invariant(controller !== token, 'Invalid deployment configuration')

  const cursorTime = async () => (await config.finalizedCursorTime?.()) ?? null

  async function prepareExternal(
    owner: Address,
    kind: Kind,
    operationId: string,
    reference: Hex,
    terms: Terms,
    memo: { memo: Hex } | null,
  ) {
    const requestedAddress = kind === 'redemption' ? controller : terms.recipient
    const reviewedRoute = validateReview(
      await boundedPreparation(runtime.scheduler, (signal) =>
        config.reviewRoute(
          {
            operationId,
            kind,
            owner,
            chainId,
            controller,
            token,
            requestedAddress,
            units: terms.units,
            ...memo,
          },
          signal,
        ),
      ),
      requestedAddress,
    )

    if (kind !== 'transfer' && kind !== 'redemption') return { reviewedRoute, intent: null }

    if (reviewedRoute.expectedDisposition !== 'delivered') {
      throw new PaymentError(503, 'Delivery is not safe to sign')
    }

    const intent = await prepare(
      {
        operationId,
        reference,
        kind,
        wallet: owner,
        feePayer: feePayment === 'wallet' ? owner : sponsor,
        reviewedRoute,
        chainId,
        controller,
        token,
        recipient: terms.recipient,
        units: terms.units,
        ...memo,
      },
      relay,
      now,
      runtime.scheduler,
    )
    return { reviewedRoute, intent }
  }

  /** `requested` is null only for a link checkout, whose terms are read from its stored row. */
  async function create(
    owner: Address,
    kind: Kind,
    key: string,
    requested: Terms | null,
    linkId: string | null,
  ) {
    invariant(
      (requested === null) !== (linkId === null),
      'Expected either request terms or a transfer link',
    )
    if (linkId !== null) invariant(kind === 'transfer', 'Expected transfer for link checkout')

    const finalizedAt = await cursorTime()

    // Phase 1: short locked read to check replay, link terms and open lane before any RPC (F6).
    const precheck = await db.transaction(async (tx) => {
      await lockWallet(tx, owner)
      const laneTime = now()
      await expire(tx, owner, laneTime, finalizedAt)
      const old = await read(tx, owner, 'o.kind=$2 AND o.request_key=$3', [kind, key])

      if (old) return { replay: validateReplay(old, requested, linkId, feePayment, config, now) }

      const link =
        linkId === null ? null : await checkoutLink(tx, linkId, owner, { chainId, token }, laneTime)

      if (kind === 'transfer' || kind === 'redemption') await checkLane(tx, owner, laneTime)

      return { replay: null, link }
    })

    if (precheck.replay) return precheck.replay

    const terms = precheck.link?.terms ?? requested!
    const memo = precheck.link && { memo: precheck.link.memo }
    const operationId = id()
    const reference = operationRef(chainId, controller, kind, operationId)

    // External RPC phase: runs with ZERO database connections or locks held (F6).
    const { reviewedRoute, intent } = await prepareExternal(
      owner,
      kind,
      operationId,
      reference,
      terms,
      memo,
    )

    // Phase 2: short locked commit re-checking every invariant atomically.
    const commitCursor = await cursorTime()
    return db.transaction(async (tx) => {
      await lockWallet(tx, owner)
      const laneTime = now()
      await expire(tx, owner, laneTime, commitCursor)
      const old = await read(tx, owner, 'o.kind=$2 AND o.request_key=$3', [kind, key])

      if (old) return validateReplay(old, requested, linkId, feePayment, config, now)

      const link =
        linkId === null ? null : await checkoutLink(tx, linkId, owner, { chainId, token }, laneTime)

      if (link && precheck.link) invariant(link.memo === precheck.link.memo, 'Link memo changed')

      if (kind === 'transfer' || kind === 'redemption') await checkLane(tx, owner, laneTime)

      await admit(tx, owner, intent === null, terms.cents, now())
      const t = now()
      const expiry = intent && new Date(intent.validBefore * 1000)

      if (intent && expiry && !(intent.validAfter * 1000 <= +t && t < expiry)) {
        throw new PaymentError(503, 'Quote outside validity window during admission')
      }

      return persistCreatedOperation(tx, {
        operationId,
        owner,
        kind,
        key,
        reference,
        terms,
        intent,
        reviewedRoute,
        link,
        expiry,
        t,
        chainId,
        controller,
        token,
        id,
        ...(config.afterCreditBeforeJob && { afterCreditBeforeJob: config.afterCreditBeforeJob }),
        ...(config.onCommit && { onCommit: config.onCommit }),
      })
    })
  }

  return {
    async create(wallet: string, kind: PublicKind, key: string, body: Record<string, unknown>) {
      const owner = address(wallet)

      if (owner === sponsor || !['deposit', 'transfer', 'redemption'].includes(kind)) {
        throw invalid('public operation')
      }

      return create(owner, kind, requestKey(key), canonical(kind, body, owner), null)
    },

    /**
     * Pay a stored payment link. The link row alone supplies recipient, amount and memo: a body
     * naming any of them is refused, never merged. The fee payer is this ledger's configuration.
     */
    async payLink(wallet: string, key: string, linkId: string, body: Record<string, unknown> = {}) {
      const owner = address(wallet)

      if (owner === sponsor) throw invalid('public operation')

      if (Object.keys(body).length) throw invalid('payment fields')

      return create(owner, 'transfer', requestKey(key), null, linkId)
    },

    /** Only available to trusted bootstrap code; no caller-selected address or public endpoint. */
    async corporateDeposit(key: string, amount: string) {
      return create(
        sponsor,
        'corporate_deposit',
        requestKey(key),
        canonical('corporate_deposit', { amount, alias: 'fake:treasury' }, sponsor),
        null,
      )
    },
    async status(wallet: string, operationId: string) {
      const owner = address(wallet)

      if (!uuidPattern.test(operationId)) throw new PaymentError(404, 'Operation not found')

      const finalizedAt = await cursorTime()
      return db.transaction(async (tx) => {
        await lockWallet(tx, owner)
        await expire(tx, owner, now(), finalizedAt)
        const op = await read(tx, owner, 'o.id=$2', [operationId])

        if (!op) throw new PaymentError(404, 'Operation not found')

        return op
      })
    },

    /** Withdraw the owner's unsigned transfer or redemption: `expired` at once, nothing moved. */
    async cancel(wallet: string, operationId: string) {
      const owner = address(wallet)

      if (!uuidPattern.test(operationId)) throw new PaymentError(404, 'Operation not found')

      return db.transaction((tx) => withdraw(tx, owner, operationId))
    },
  }
}

export type Operations = ReturnType<typeof createOperations>
