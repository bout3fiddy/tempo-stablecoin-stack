import { isDeepStrictEqual } from 'node:util'
import { SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import { limitedExpiry } from '../../chain/recovery/plan.ts'
import type { WalletPayments } from './payment-authority.ts'
import type { PaymentAuthority, WalletAuthority } from '../relay/recovery-payment.ts'
import { isAddressEqual, isHex, keccak256, stringToHex, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { Transaction } from 'viem/tempo'
import type { Database, Sql } from '../../db/index.ts'
import { address, operationRef, PaymentError } from '../payments/terms.ts'
import {
  createOperations,
  lockPrepared,
  lockWallet,
  preparedIntent,
} from '../payments/operations.ts'
import type { Operation, Operations, PaymentsConfig } from '../payments/operations.ts'
import { relayQuote } from '../payments/quotes.ts'
import type { Intent } from '../payments/prepare.ts'
import {
  actionCalls,
  BlockedSender,
  checkConfig,
  fresh,
  requirePolicy,
  review,
  SponsorRefusal,
  sponsorQuote,
  UnsafeRoute,
} from '../relay/prepare.ts'
import type { Policy, Operation as Action, Quote, Review } from '../relay/prepare.ts'
import type { Capacity, RelayPorts } from '../relay/sponsor.ts'
import { coSign, verifyHandoff, verifyWalletPaid } from '../relay/policy.ts'
import {
  feePayments,
  refusalStatus,
  sponsorRefusal,
  unsafeRoute,
  type FeePayment,
} from '../../shared/protocol/fee-payment.ts'
import { redemptionIntent } from '../redemption/intent.ts'
import { lockLink, paidOutcomes } from '../links/checkout.ts'
import { persistSponsored } from '../submission/persist.ts'
import { feeCeiling } from '../submission/fees.ts'
import { signedAttempt } from '../submission/outbox.ts'
import { operationDTO, reviewEvidence } from './projections.ts'
import type { Deployment, ReceiptSource } from './ports.ts'
import { feeUnits, tokenUnits, type FeeUnits } from '../../shared/units.ts'

type Checks = Pick<RelayPorts<unknown>, 'quote' | 'preflight'> & {
  authority?: PaymentAuthority & Partial<Pick<WalletPayments, 'resolve'>>
  finalizedCursorTime?: () => Promise<Date | null> | Date | null
  receiptLookup?: Pick<ReceiptSource, 'receipt'>['receipt']
  senderAuthorized?: (sender: Address) => Promise<boolean>
}
type Route = Quote['routing']
type Budgets = {
  floatReserved: bigint
  settledBlock: bigint
  walletSpent: bigint
  walletReserved: bigint
}
type AcceptedReview = {
  review: Review
  quoteId: string
  capacity: Capacity
  action: Action
}

function admitted(ok: unknown, message: string): asserts ok {
  if (!ok) throw new PaymentError(409, message)
}

/** A preparation refusal rolls back with its whole transaction: the key holds nothing. */
function refused(message: string) {
  return new PaymentError(refusalStatus, message)
}

// Name the refusal classes the browser may act on. Everything else keeps its own error.
function classified(error: unknown) {
  if (error instanceof SponsorRefusal) return refused(sponsorRefusal + error.message)

  if (error instanceof UnsafeRoute) return refused(unsafeRoute + error.message)

  // The message already carries its prefix (shared/protocol/fee-payment.ts outgoingPausedReason).
  if (error instanceof BlockedSender) return refused(error.message)

  return error
}

function walletSignature(raw: Hex) {
  const { signature } = TxEnvelopeTempo.deserialize(raw as `0x76${string}`)
  requirePolicy(signature, 'Missing verified sender')
  return SignatureEnvelope.serialize(signature)
}

function paymentOf(i: Pick<Intent, 'feePayer' | 'wallet'>): FeePayment {
  return isAddressEqual(i.feePayer, i.wallet) ? 'wallet' : 'sponsor'
}

// A wallet-paid preparation spends the payer's own balance on the amount and the fee.
function covers(c: Capacity, r: Review, units: bigint) {
  return r.payment === 'sponsor' || c.sponsorUnits >= units + r.ceiling
}

function checkCapacity(
  c: Capacity,
  ceiling: FeeUnits,
  r: Review,
  p: Policy,
  seconds: number,
  alreadyOnChain = false,
) {
  try {
    fresh(c.observedAt, seconds, p.quoteSeconds)
    fresh(r.transaction.validAfter, seconds, p.quoteSeconds)
  } catch {
    throw new PaymentError(409, 'Payment observation is stale')
  }

  admitted(r.transaction.validBefore - seconds >= p.minSigningSeconds, 'Review expiring')

  if (alreadyOnChain && r.payment === 'wallet') return

  // Only the payer, the route and the fee pool decide a payment. The issuer signs mints alone,
  // so its gas balance never refuses a transfer or redemption, whoever pays the fee.
  admitted(c.blockNumber >= r.routing.blockNumber, 'Insufficient payment capacity')
  admitted(c.simulationPassed, 'Insufficient payment capacity')
  admitted(c.sponsorUnits >= ceiling, 'Insufficient payment capacity')
  admitted(c.routeCapacityUnits >= ceiling, 'Insufficient payment capacity')
}

async function commitment(r: Review, quoteId: string, payer: Address) {
  return keccak256(
    stringToHex(
      JSON.stringify([
        1,
        r.id,
        r.generation,
        quoteId,
        payer.toLowerCase(),
        r.transaction.from.toLowerCase(),
        r.transaction.feeToken.toLowerCase(),
        r.routing.blockHash,
        String(r.routing.blockNumber),
        r.receiver.toLowerCase(),
        r.routing.authorized,
        r.routing.blockedReason,
        String(r.ceiling),
        await Transaction.serialize(r.transaction),
      ]),
    ),
  )
}

function restore(p: Policy, i: Intent, route: Route, seconds: number) {
  const op: Action =
    i.kind === 'redemption'
      ? redemptionIntent(i, i.generation, p)
      : {
          id: i.operationId,
          kind: i.kind,
          generation: i.generation,
          recipient: i.recipient,
          owner: i.wallet,
          units: tokenUnits(BigInt(i.units)),
          ...(i.memo !== undefined && { memo: i.memo }),
        }
  const r = review(
    p,
    op,
    {
      routing: route,
      observedAt: i.validAfter,
      nonce: Number(i.nonce),
      gas: BigInt(i.gas),
      maxFeePerGas: BigInt(i.maxFeePerGas),
      maxPriorityFeePerGas: BigInt(i.maxPriorityFeePerGas),
    },
    seconds,
    paymentOf(i),
  )

  // Preserve a grant-clipped deadline; never exceed current policy. The stored commitment
  // below covers these exact transaction bytes, including both original time bounds.
  r.transaction.validBefore = Math.min(r.transaction.validBefore, i.validBefore)
  const quoted = relayQuote(i, r, i.feePayer, i.quoteId)
  requirePolicy(
    Object.entries(quoted).every(([k, v]) => i[k as keyof Intent] === v),
    'Stored policy changed',
  )
  return r
}

async function historical(tx: Sql, owner: Address, id: string, revision: unknown) {
  const { rows } = await tx.query(
    `SELECT a.network_hash AS hash,a.state AS status,
    o.intent->>'quoteId' AS revision,o.intent->'generation' AS generation
    FROM operations o JOIN signed_attempts a ON a.operation_id=o.id AND a.sender=o.owner
    AND a.chain_id=o.chain_id WHERE o.owner=$1 AND o.id=$2 ORDER BY a.id LIMIT 2`,
    [owner, id],
  )

  if (!rows.length) return null

  const b = rows[0]!

  if (
    rows.length !== 1 ||
    typeof revision !== 'string' ||
    revision !== b.revision ||
    !Number.isSafeInteger(b.generation) ||
    b.generation < 1
  ) {
    throw new PaymentError(409, 'Ambiguous or stale binding revision')
  }

  return { operationId: id, generation: b.generation, hash: b.hash, status: b.status }
}

async function readSponsorBudgets(
  db: Database,
  payerAddress: Address,
  token: Address,
  owner: Address,
  day: number,
): Promise<Budgets> {
  return db.transaction(async (tx) => {
    const {
      rows: [floatRow],
    } = await tx.query<{ reserved: string; settled_block: string }>(
      `SELECT reserved::text,settled_block::text FROM sponsor_budget WHERE payer=$1 AND token=$2`,
      [payerAddress.toLowerCase(), token.toLowerCase()],
    )
    const {
      rows: [walletRow],
    } = await tx.query<{ spent: string; reserved: string }>(
      `SELECT spent::text,reserved::text FROM wallet_budget WHERE owner=$1 AND day=$2`,
      [owner.toLowerCase(), day],
    )
    return {
      floatReserved: BigInt(floatRow?.reserved ?? 0),
      settledBlock: BigInt(floatRow?.settled_block ?? 0),
      walletSpent: BigInt(walletRow?.spent ?? 0),
      walletReserved: BigInt(walletRow?.reserved ?? 0),
    }
  })
}

async function verifyLinkBinding(tx: Sql, id: string, memo: Hex) {
  const {
    rows: [binding],
  } = await tx.query<{ link_id: string }>(
    `SELECT link_id FROM operation_links WHERE operation_id=$1 AND memo=$2`,
    [id, memo],
  )
  requirePolicy(binding, 'Missing payment link binding')
  await lockLink(tx, binding.link_id)
  const {
    rows: [link],
  } = await tx.query<{ delivered: boolean; expired: boolean; sibling: boolean }>(
    `SELECT EXISTS (SELECT FROM link_deliveries WHERE link_id=$1
      AND outcome IN ${paidOutcomes}) AS delivered,
      expires_at<=clock_timestamp() AS expired,
      EXISTS (SELECT FROM operation_links ol JOIN operations o ON o.id=ol.operation_id
        WHERE ol.link_id=$1 AND o.id<>$2
        AND o.state IN ('signed','queued','submitted','unknown','finalized','settled')) AS sibling
    FROM payment_links WHERE id=$1`,
    [binding.link_id, id],
  )
  requirePolicy(link, 'Missing payment link')
  admitted(!link.delivered, 'Payment link already received a payment; do not pay again')
  admitted(!link.sibling, 'Payment link already has a signed payment; do not pay again')
  admitted(!link.expired, 'Payment link expired; do not pay')
}

async function verifyNonceHistory(tx: Sql, chainId: number, owner: Address, i: Intent, r: Review) {
  const conflict = await tx.query(
    `SELECT FROM signed_attempts a WHERE chain_id=$1 AND sender=$2 AND nonce_key=$3
    AND (closed_at IS NULL OR (nonce >= $4 AND NOT EXISTS
      (SELECT FROM absent_attempts x WHERE x.attempt_id=a.id AND x.block_number<=$5
        AND x.finalized_timestamp<=$6 AND x.next_generation<=$7))) LIMIT 1`,
    [
      chainId,
      owner,
      i.nonceKey,
      i.nonce,
      String(r.routing.blockNumber),
      i.validAfter,
      i.generation,
    ],
  )
  admitted(!conflict.rows.length, 'Nonce history conflict')
}

async function saveReviewCommitment(
  tx: Sql,
  op: Operation,
  accepted: AcceptedReview,
  payment: FeePayment,
  feePayer: Address,
  p: Policy,
  seconds: () => number,
) {
  const { review: r, quoteId, capacity, action } = accepted
  requirePolicy(op.intent?.quoteId === quoteId, 'Admission revision mismatch')
  requirePolicy(r.payment === payment, 'Admission fee payer mismatch')
  requirePolicy(paymentOf(op.intent) === payment, 'Admission fee payer mismatch')
  requirePolicy(isAddressEqual(op.intent.feePayer, feePayer), 'Admission fee payer mismatch')

  // A checkout signs the memo of its stored link row; any other transfer signs none.
  const memo = action.kind === 'transfer' ? action.memo : undefined
  requirePolicy((op.memo ?? undefined) === memo, 'Admission memo mismatch')
  requirePolicy(op.intent.memo === memo, 'Admission memo mismatch')
  await tx.query(`INSERT INTO sponsored_reviews VALUES($1,$2,$3,1,$4,$5,$6,$7,$8,$9)`, [
    op.id,
    quoteId,
    r.generation,
    await commitment(r, quoteId, feePayer),
    String(r.routing.blockNumber),
    r.routing.blockHash,
    r.receiver.toLowerCase(),
    r.routing.authorized,
    r.routing.blockedReason,
  ])
  checkCapacity(capacity, r.ceiling, r, p, seconds())
}

async function reserveSponsorBudget(
  tx: Sql,
  p: Policy,
  owner: Address,
  day: number,
  budget: string[],
  r: Review,
  c: Capacity,
) {
  requirePolicy(r.payment === 'sponsor', 'Not a sponsored budget')
  requirePolicy(budget.length === 2, 'Not a sponsored budget')
  await tx.query(
    `INSERT INTO sponsor_budget(payer,token) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
    budget,
  )
  const {
    rows: [float],
  } = await tx.query(
    `SELECT reserved,settled_block FROM sponsor_budget WHERE payer=$1 AND token=$2 FOR UPDATE`,
    budget,
  )
  await tx.query(`INSERT INTO wallet_budget(owner,day) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [
    owner,
    day,
  ])
  const {
    rows: [wallet],
  } = await tx.query(
    `SELECT spent,reserved FROM wallet_budget WHERE owner=$1 AND day=$2 FOR UPDATE`,
    [owner, day],
  )
  requirePolicy(wallet, 'Missing locked budget')
  requirePolicy(float, 'Missing locked budget')
  admitted(
    BigInt(wallet.spent) + BigInt(wallet.reserved) + r.ceiling <= p.perWalletDay,
    'Wallet daily fee limit reached',
  )
  admitted(c.blockNumber >= BigInt(float.settled_block), 'Sponsor balance snapshot is stale')
  return feeUnits(BigInt(float.reserved))
}

async function reserveHandoffSlot(db: Database, owner: Address) {
  const slot = await db.transaction((tx) =>
    tx.query(
      `INSERT INTO handoff_limit AS h
    VALUES($1,clock_timestamp(),1) ON CONFLICT(owner) DO UPDATE SET
    requests=CASE WHEN h.since<=clock_timestamp()-interval '1 minute' OR h.since>clock_timestamp()
      THEN 1 ELSE h.requests+1 END,
    since=CASE WHEN h.since<=clock_timestamp()-interval '1 minute' OR h.since>clock_timestamp()
      THEN clock_timestamp() ELSE h.since END
    WHERE h.requests<30 OR h.since<=clock_timestamp()-interval '1 minute'
      OR h.since>clock_timestamp() RETURNING owner`,
      [owner],
    ),
  )

  if (!slot.rows.length) throw new PaymentError(429, 'Too many signature handoffs')
}

async function isEarlyWalletBroadcastMined(
  db: Database,
  chainId: number,
  verified: Hex,
  receiptLookup?: Checks['receiptLookup'],
) {
  const hash = keccak256(verified)
  const indexed = await db.transaction((tx) =>
    tx.query(`SELECT 1 FROM finalized_events WHERE chain_id=$1 AND tx_hash=$2 LIMIT 1`, [
      chainId,
      hash,
    ]),
  )

  if (indexed.rows.length > 0) return true

  if (!receiptLookup) return false

  return (await receiptLookup(hash)) !== null
}

function assertPinnedDeployment(d: Deployment, p: Policy, payerAddress: Address) {
  requirePolicy(isAddressEqual(d.sponsor, payerAddress), 'Signer pin mismatch')
  requirePolicy(p.chainId === d.chainId, 'Signer pin mismatch')
  requirePolicy(isAddressEqual(p.token, d.token), 'Signer pin mismatch')
  requirePolicy(isAddressEqual(p.controller, d.controller), 'Signer pin mismatch')
}

export function sponsoredService(
  db: Database,
  d: Deployment,
  p: Policy,
  key: Hex,
  checks: Checks,
  mint: PaymentsConfig['reviewRoute'],
  runtime: PaymentsConfig['runtime'],
  now = () => new Date(runtime.clock.now()),
  nextId: () => string = () => runtime.entropy.uuid(),
  afterCreditBeforeJob?: PaymentsConfig['afterCreditBeforeJob'],
) {
  checkConfig(p)
  const { authority } = checks
  const payer = privateKeyToAccount(key)
  assertPinnedDeployment(d, p, payer.address)
  const pins = {
    ...d,
    sponsorWallet: d.sponsor,
    id: nextId,
    ...(checks.finalizedCursorTime && { finalizedCursorTime: checks.finalizedCursorTime }),
  }
  const seconds = () => Math.floor(+now() / 1000)

  // The deliberate refusals a sponsored preparation of `op` would meet at `q`'s block: the
  // per-gas cap, wallet daily sponsored limit, or a sponsor balance short of reserved + ceiling.
  async function sponsorRefuses(
    op: Action,
    sponsorDecision: Quote | 'refused',
    budgets: Budgets,
    state?: WalletAuthority,
  ) {
    if (sponsorDecision === 'refused') return true

    try {
      const r = review(p, op, sponsorDecision, seconds(), 'sponsor')

      if (budgets.walletSpent + budgets.walletReserved + r.ceiling > p.perWalletDay) return true

      const c = await checks.preflight(r, payer.address, sponsorDecision.routing, state)
      requirePolicy(
        c.blockNumber === sponsorDecision.routing.blockNumber,
        'Inconsistent quote block',
      )
      requirePolicy(c.blockHash === sponsorDecision.routing.blockHash, 'Inconsistent quote block')
      return c.sponsorUnits < budgets.floatReserved + r.ceiling
    } catch (error) {
      if (error instanceof SponsorRefusal) return true

      throw error
    }
  }

  // A preparation's review and capacity at its quote block, or its refusal. Read-only: runs
  // completely outside any DB transaction (F6).
  async function admitReview(
    op: Action,
    snapshot: { quote: Quote; sponsorDecision?: Quote | 'refused' },
    payment: FeePayment,
    feePayer: Address,
    signal: AbortSignal,
    state?: WalletAuthority,
  ) {
    const { quote, sponsorDecision } = snapshot
    requirePolicy(
      (payment === 'wallet') === (sponsorDecision !== undefined),
      'Missing sponsor decision',
    )
    const day = Math.floor(seconds() / 86400)
    const budgets = await readSponsorBudgets(db, payer.address, p.token, op.owner, day)
    signal.throwIfAborted()

    if (sponsorDecision && !(await sponsorRefuses(op, sponsorDecision, budgets, state))) {
      throw refused('Sponsorship is available again. Start a new sponsored payment.')
    }

    signal.throwIfAborted()

    // The absolute demoUSD ceiling binds the owner's own fee too: a refusal, not a fault.
    if (payment === 'wallet' && feeCeiling(quote.gas, quote.maxFeePerGas) > p.perOperation) {
      throw refused('The network fee is above the per-payment demoUSD fee limit')
    }

    const r = review(p, op, quote, seconds(), payment)

    if (payment === 'sponsor') {
      if (budgets.walletSpent + budgets.walletReserved + r.ceiling > p.perWalletDay) {
        throw new SponsorRefusal('daily sponsored fee limit reached')
      }
    }

    if (state?.phase === 'limited') {
      const expires = limitedExpiry(state.replacementWindow)
      r.transaction.validBefore = Math.min(r.transaction.validBefore, expires)

      if (r.transaction.validBefore - seconds() < p.minSigningSeconds) {
        throw refused('Grant expiring')
      }
    }

    const c = await checks.preflight(r, feePayer, quote.routing, state)
    signal.throwIfAborted()
    requirePolicy(c.blockNumber === quote.routing.blockNumber, 'Inconsistent quote block')
    requirePolicy(c.blockHash === quote.routing.blockHash, 'Inconsistent quote block')
    requirePolicy(c.observedAt === quote.observedAt, 'Inconsistent quote block')

    if (payment === 'sponsor' && c.sponsorUnits < budgets.floatReserved + r.ceiling) {
      throw new SponsorRefusal('the sponsor balance cannot cover the network fee')
    }

    if (!covers(c, r, op.units)) {
      throw refused('Balance cannot cover the payment and its maximum network fee')
    }

    checkCapacity(c, r.ceiling, r, p, seconds())
    return { r, c }
  }

  const unavailable = async (): Promise<never> => {
    throw new Error('Expected signing terms')
  }
  const deposits = createOperations({
    ...pins,
    db,
    runtime,
    now,
    reviewRoute: mint,
    relay: { prepare: unavailable },
    ...(afterCreditBeforeJob && { afterCreditBeforeJob }),
  })

  function prepareSigning(
    owner: string,
    kind: 'transfer' | 'redemption',
    feePayment: unknown,
    run: (ledger: Operations) => Promise<Operation>,
  ): Promise<Operation> {
    if (!feePayments.some((f) => f === feePayment)) throw new PaymentError(400, 'Invalid fee')

    const payment = feePayment as FeePayment
    const feePayer = payment === 'wallet' ? address(owner) : payer.address
    let resolved: Awaited<ReturnType<WalletPayments['resolve']>> | undefined
    let snapshot: { action: Action; quote: Quote; sponsorDecision?: Quote | 'refused' } | undefined
    let accepted: AcceptedReview | undefined

    const ledger = createOperations({
      ...pins,
      db,
      runtime,
      now,
      feePayment: payment,
      async reviewRoute(t, signal) {
        const generation = Number(
          (await db.transaction((tx) => tx.query(`SELECT nextval('review_revision') AS g`)))
            .rows[0]!.g,
        )
        const action: Action = {
          id: t.operationId,
          generation,
          owner: t.owner,
          units: tokenUnits(BigInt(t.units)),
          ...(kind === 'transfer'
            ? {
                kind,
                recipient: t.requestedAddress,
                ...(t.memo !== undefined && { memo: t.memo }),
              }
            : { kind, ref: operationRef(d.chainId, d.controller, kind, t.operationId) }),
        }
        resolved = await authority?.resolve?.(action.owner)
        signal.throwIfAborted()
        const signing = resolved?.signing

        if (signing?.phase === 'limited') {
          if (action.kind !== 'transfer' || action.memo !== undefined || payment !== 'sponsor') {
            throw refused('Limited passkey permits only plain sponsored transfers')
          }

          if (action.units > BigInt(signing.remainingUnits)) {
            throw refused('Amount exceeds remaining allowance')
          }
        }

        const calls = actionCalls(p, action)
        const [market, sponsorMarket] = await Promise.all([
          checks.quote(action, calls, feePayer, resolved?.state),
          payment === 'wallet'
            ? checks
                .quote(action, calls, payer.address, resolved?.state)
                .then((q): Quote | 'refused' => sponsorQuote(p, q))
                .catch((error: unknown): 'refused' => {
                  if (error instanceof SponsorRefusal) return 'refused'

                  throw error
                })
            : Promise.resolve(undefined),
        ])
        signal.throwIfAborted()
        const quote = payment === 'sponsor' ? sponsorQuote(p, market) : market
        snapshot = {
          action,
          quote,
          ...(sponsorMarket !== undefined && { sponsorDecision: sponsorMarket }),
        }
        return {
          requestedAddress: t.requestedAddress,
          resolvedReceiver: quote.routing.receiver,
          expectedDisposition: 'delivered',
          blockHash: quote.routing.blockHash,
        }
      },
      relay: {
        async prepare(t, signal) {
          requirePolicy(snapshot, 'Missing route snapshot')
          requirePolicy(snapshot.action.id === t.operationId, 'Missing route snapshot')
          const { action } = snapshot
          const op = t.kind === 'redemption' ? redemptionIntent(t, action.generation, p) : action
          const { r, c } = await admitReview(
            op,
            snapshot,
            payment,
            feePayer,
            signal,
            resolved?.state,
          )

          if (
            resolved?.signing.phase === 'limited' &&
            r.transaction.validBefore > resolved.signing.expires
          ) {
            throw refused('Grant expiring')
          }

          accepted = { review: r, quoteId: nextId(), capacity: c, action: op }
          return relayQuote(t, r, feePayer, accepted.quoteId)
        },
      },
      async onCommit(tx, op) {
        if (accepted) await saveReviewCommitment(tx, op, accepted, payment, feePayer, p, seconds)
      },
    })
    return run(ledger).catch((error: unknown) => {
      throw classified(error)
    })
  }

  const ops: Operations = {
    ...deposits,
    create(owner, kind, key, body) {
      if (kind === 'deposit') return deposits.create(owner, kind, key, body)

      const { feePayment = 'sponsor', ...terms } = body
      return prepareSigning(owner, kind, feePayment, (ledger) =>
        ledger.create(owner, kind, key, terms),
      )
    },
    payLink(owner, key, linkId, body = {}) {
      const { feePayment = 'sponsor', ...rest } = body
      return prepareSigning(owner, 'transfer', feePayment, (ledger) =>
        ledger.payLink(owner, key, linkId, rest),
      )
    },
  }

  async function accept(owner: Address, id: string, body: Record<string, unknown>) {
    const prior = await db.transaction((tx) => historical(tx, owner, id, body.quoteId))

    if (prior) return prior

    if (
      typeof body.signedTransaction !== 'string' ||
      typeof body.quoteId !== 'string' ||
      Object.keys(body).length !== 2
    ) {
      throw new PaymentError(400, 'Expected signature and revision')
    }

    try {
      const op = await ops.status(owner, id)
      const raw = body.signedTransaction as Hex
      const { i, r, minedEarly } = await checkedReview(op, raw)

      if (i.quoteId !== body.quoteId) throw new PaymentError(412, 'Stale quote')

      return await bind(owner, id, i, r, raw, minedEarly)
    } catch (error) {
      const stored = await db.transaction((tx) => historical(tx, owner, id, body.quoteId))

      if (stored) return stored

      throw error
    }
  }

  async function checkedReview(op: Operation, raw?: Hex) {
    const rawValidAfter =
      op.intent && typeof op.intent.validAfter === 'number' ? op.intent.validAfter : null
    const walletReview =
      op.state === 'prepared' &&
      raw !== undefined &&
      rawValidAfter !== null &&
      typeof op.intent?.feePayer === 'string' &&
      op.intent.feePayer.toLowerCase() === op.owner.toLowerCase()
    const minedEarly =
      walletReview && raw.startsWith('0x76') && isHex(raw, { strict: true })
        ? await isEarlyWalletBroadcastMined(db, d.chainId, raw, checks.receiptLookup)
        : false
    const asOf = minedEarly && rawValidAfter !== null ? new Date(rawValidAfter * 1000) : now()
    const i = preparedIntent(op, pins, asOf)
    const id = op.id
    const {
      rows: [meta],
    } = await db.transaction((tx) =>
      tx.query(
        `SELECT * FROM sponsored_reviews
      WHERE operation_id=$1 AND generation=$2 AND quote_id=$3 AND format_version=1`,
        [id, i.generation, i.quoteId],
      ),
    )
    admitted(meta, 'Missing original review')
    const r = restore(
      p,
      i,
      {
        blockHash: meta.route_hash,
        blockNumber: BigInt(meta.route_height),
        receiver: meta.receiver,
        authorized: meta.authorized,
        blockedReason: meta.blocked_reason,
      },
      Math.floor(asOf.getTime() / 1000),
    )
    requirePolicy(
      (await commitment(r, i.quoteId, i.feePayer)) === meta.digest,
      'Review digest mismatch',
    )
    return { i, r, minedEarly }
  }

  async function writeBoundAttempt(
    tx: Sql,
    owner: Address,
    id: string,
    i: Intent,
    r: Review,
    intent: Intent,
    verified: Awaited<ReturnType<typeof verifyHandoff>> | Hex,
    feePayer: Address,
    budget: string[],
    day: number,
    bindNow: () => Date,
  ) {
    const bytes = typeof verified === 'string' ? verified : await coSign(payer, r, verified, p)
    const attempt = signedAttempt({
      operationId: id,
      generation: i.generation,
      kind: i.kind,
      chainId: d.chainId,
      nonce: Number(i.nonce),
      nonceKey: BigInt(i.nonceKey),
      validBefore: i.validBefore,
      sender: owner,
      payer: feePayer,
      feeToken: p.token,
      ceiling: r.ceiling,
      bytes,
    })
    const attemptId = nextId()
    const signature =
      typeof verified === 'string' ? walletSignature(verified) : verified.assertionBytes
    const bound = await persistSponsored(tx, intent, attempt, bindNow, attemptId, signature)
    await tx.query(`INSERT INTO sponsored_attempts VALUES($1,$2,$3,$4,$5,$6,$7)`, [
      attemptId,
      id,
      i.generation,
      ...budget,
      i.maxFeeUnits,
      day,
    ])

    if (r.payment === 'sponsor') {
      await tx.query(
        `UPDATE sponsor_budget SET reserved=reserved+$3 WHERE payer=$1 AND token=$2`,
        [...budget, i.maxFeeUnits],
      )
      await tx.query(`UPDATE wallet_budget SET reserved=reserved+$3 WHERE owner=$1 AND day=$2`, [
        owner,
        day,
        i.maxFeeUnits,
      ])
    }

    return bound
  }

  async function commitBoundAttempt(
    tx: Sql,
    ctx: {
      owner: Address
      id: string
      i: Intent
      r: Review
      verified: Awaited<ReturnType<typeof verifyHandoff>> | Hex
      feePayer: Address
      c: Capacity
      day: number
      resolved: Awaited<ReturnType<WalletPayments['resolve']>> | undefined
      alreadyOnChain: boolean
    },
  ) {
    const { owner, id, i, r, verified, feePayer, c, day, resolved, alreadyOnChain } = ctx
    await lockWallet(tx, owner)
    const existing = await historical(tx, owner, id, i.quoteId)

    if (existing) return existing

    const bindNow = alreadyOnChain ? () => new Date(i.validAfter * 1000) : now
    const intent = await lockPrepared(tx, owner, id, bindNow, pins, i.quoteId)
    requirePolicy(isDeepStrictEqual(i, intent), 'Locked review changed')

    if (intent.memo !== undefined) await verifyLinkBinding(tx, id, intent.memo)

    requirePolicy(paymentOf(intent) === r.payment, 'Locked fee payer changed')
    const budget = [intent.feePayer, intent.feeToken]
    const reserved =
      typeof verified === 'string'
        ? feeUnits(0n)
        : await reserveSponsorBudget(tx, p, owner, day, budget, r, c)
    await verifyNonceHistory(tx, d.chainId, owner, i, r)

    const freshWindow = async () => {
      if (alreadyOnChain) return

      const {
        rows: [clock],
      } = await tx.query(`SELECT floor(extract(epoch FROM clock_timestamp())) AS s`)

      for (const t of [Number(clock!.s), seconds()]) {
        admitted(Math.floor(t / 86400) === day, 'Signing day changed')
        checkCapacity(c, feeUnits(reserved + r.ceiling), r, p, t, false)
        admitted(covers(c, r, BigInt(i.units)), 'Insufficient payment capacity')
      }
    }

    if (resolved && authority?.resolve) {
      const live = await authority.resolve(owner, tx)
      admitted(live.credentialId === resolved.credentialId, 'Payment authority changed')
      admitted(isDeepStrictEqual(live.signing, resolved.signing), 'Payment authority changed')
    }

    await freshWindow()
    const bound = await writeBoundAttempt(
      tx,
      owner,
      id,
      i,
      r,
      intent,
      verified,
      feePayer,
      budget,
      day,
      bindNow,
    )
    await freshWindow()
    return bound
  }

  async function bind(
    owner: Address,
    id: string,
    i: Intent,
    r: Review,
    raw: Hex,
    minedEarly = false,
  ) {
    await reserveHandoffSlot(db, owner)
    const resolved = await authority?.resolve?.(owner)
    const current =
      authority && resolved ? { ...authority, load: async () => resolved.state } : authority
    const verified = await (
      r.payment === 'wallet'
        ? verifyWalletPaid(raw, r, p, current)
        : verifyHandoff(raw, r, p, current)
    ).catch(() => {
      throw new PaymentError(409, 'Rejected signed action')
    })
    const feePayer = r.payment === 'wallet' ? r.transaction.from : payer.address
    const c = await checks
      .preflight(r, feePayer, undefined, resolved?.state)
      .catch((error: unknown) => {
        if (error instanceof BlockedSender) throw refused(error.message)

        if (error instanceof SponsorRefusal) {
          throw new PaymentError(409, 'Insufficient payment capacity')
        }

        throw error
      })
    const alreadyOnChain =
      typeof verified === 'string' &&
      (minedEarly ||
        (!c.simulationPassed &&
          (await isEarlyWalletBroadcastMined(db, d.chainId, verified, checks.receiptLookup))))
    const day = Math.floor(seconds() / 86400)
    return db.transaction((tx) =>
      commitBoundAttempt(tx, {
        owner,
        id,
        i,
        r,
        verified,
        feePayer,
        c,
        day,
        resolved,
        alreadyOnChain,
      }),
    )
  }

  async function expireUnsigned() {
    const cursor = (await checks.finalizedCursorTime?.()) ?? null
    const { rows } = await db.transaction((tx) =>
      tx.query(
        `SELECT o.id,o.owner FROM operations o
      JOIN sponsored_reviews r ON r.operation_id=o.id
      WHERE state='prepared'
      AND (
        (coalesce(o.intent->>'feePayer', '') <> o.owner AND expires_at<=clock_timestamp())
        OR (o.intent->>'feePayer' = o.owner AND $1::timestamptz IS NOT NULL AND expires_at<=$1)
      )
      AND NOT EXISTS(SELECT FROM signed_attempts a WHERE a.operation_id=o.id)
      AND NOT EXISTS(SELECT FROM finalized_events e WHERE e.operation_id=o.id)
      ORDER BY expires_at,o.id LIMIT 20`,
        [cursor],
      ),
    )

    for (const row of rows) await ops.status(row.owner, row.id)
  }

  let inFlight = 0

  async function bounded<T>(work: () => Promise<T>) {
    if (inFlight >= 8) throw new PaymentError(429, 'Sponsorship busy; retain the original request')

    inFlight++

    try {
      return await work()
    } finally {
      inFlight--
    }
  }

  return {
    ops,
    sponsored: {
      accept: (owner: Address, id: string, body: Record<string, unknown>) =>
        bounded(() => accept(owner, id, body)),
      async project(op: Operation) {
        if (op.state === 'prepared') {
          try {
            await checkedReview(op)

            if (authority?.resolve) {
              const { signing } = await authority.resolve(op.owner as Address)
              const dto = await operationDTO(db, d, op, now())
              requirePolicy('quote' in dto && dto.quote, 'Missing payment review')
              return { ...dto, quote: { ...dto.quote, signing } }
            }
          } catch (error) {
            if (!(error instanceof PaymentError) || error.status !== 409) throw error

            return reviewEvidence(d, op, error.message)
          }
        }

        return operationDTO(db, d, op, now())
      },
    },
    expireUnsigned,
  }
}
