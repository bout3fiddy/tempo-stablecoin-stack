import { useId, useState, type ReactNode } from 'react'
import { formatUnits } from 'viem'
import type { Deployment } from '../deployment'
import { Badge, Button, Fact, Icon, TokenIcon, type Tone } from '../design'
import { Receipt, savedStatus } from '../payments/Activity'
import { terminal, type Operation } from '../payments/api'
import { checkoutTerms, type PublicLink, type PublicState } from '../payments/links'
import { usePayments } from '../payments/usePayments'
import { usePublicLink } from '../payments/usePublicLink'
import { moneyPanel } from '../navigation/moneyPanel'
import { requireThat } from '../values'
import type { TokenUnits } from '../../shared/units'
import type { Identity } from '../wallet/passkey'
import { ExplorerLink } from './ExplorerLink'
import { PaymentReview } from './PaymentReview'
import { SponsorDeclined } from './SponsorDeclined'
import { Steps, termsAmount, tones, useDelivery, type Delivery } from './status'
import { followLink, navigate } from '../navigation/router'

/** A link back into the wallet that stays in this document (no reload, Back works). */
function WalletLink({
  to = '/',
  className,
  children,
}: {
  to?: string
  className?: string
  children: ReactNode
}) {
  return (
    <a className={className} href={to} onClick={(event) => followLink(event, () => navigate(to))}>
      {children}
    </a>
  )
}

type Payments = ReturnType<typeof usePayments>

const publicStatus: Record<PublicState, { label: string; tone: Tone; note: string }> = {
  open: { label: 'Open', tone: 'accent', note: '' },
  pending: {
    label: 'Payment pending',
    tone: 'warning',
    note: 'A payment for this link is in progress. Do not pay again.',
  },
  paid: { label: 'Paid', tone: 'success', note: 'This link has been paid. Do not pay again.' },
  expired: { label: 'Expired', tone: 'neutral', note: 'This link has expired. Ask for a new one.' },
  review: {
    label: 'Needs review',
    tone: 'warning',
    note: 'A payment arrived that the recipient must review. Do not pay again.',
  },
}

/** The payable terms anyone with the link sees, signed in or not. */
export function LinkSummary({ link, note }: { link: PublicLink | null; note: string }) {
  const ids = useId()

  if (!link) return <p className="notice">{note}</p>

  const status = publicStatus[link.status]
  return (
    <section className="stack" aria-labelledby={`${ids}-title`}>
      <h2 id={`${ids}-title`} className="ui-label">
        Payment request
      </h2>
      <div className="figure-row">
        <span className="figure-label">Requested</span>
        <TokenIcon size={32} />
        <p className="figure">
          {formatUnits(link.units, 6)} <small>demoUSD</small>
        </p>
      </div>
      <div>
        <Badge live tone={status.tone}>
          {status.label}
        </Badge>
      </div>
      <dl className="facts">
        <Fact label="To" mono>
          <ExplorerLink value={link.recipient} />
        </Fact>
        <Fact label="Expires">{link.expiresAt.toLocaleString()}</Fact>
        <Fact label="Memo" mono>
          {link.memo}
        </Fact>
      </dl>
      {status.note && <p className="operation-message">{status.note}</p>}
    </section>
  )
}

function renderCheckoutActions(
  wallet: Identity,
  link: ReturnType<typeof usePublicLink>['link'],
  free: boolean,
  mine: boolean,
  own: boolean,
  short: boolean,
  balance: TokenUnits | undefined,
  declined: Payments['declined'],
  payable: boolean,
  busy: boolean,
  onReview: () => void,
  onPayFee: () => void,
  onDecline: () => void,
) {
  return (
    <>
      {wallet.signing?.phase === 'limited' &&
        renderWarning(
          'This link requires a memo. ' +
            'Your recovery passkey can only send plain sponsored transfers.',
        )}
      {own && <p className="operation-message">This is your own payment link.</p>}
      {!free && !mine && (
        <p className="callout callout-warning">
          <Icon name="alert" />
          <span>
            Finish or cancel your open payment in the <WalletLink>wallet</WalletLink> before paying
            this link.
          </span>
        </p>
      )}
      {link && free && !own && short && (
        <p className="operation-message">
          Your finalized balance is {formatUnits(balance!, 6)} demoUSD, less than requested.
        </p>
      )}
      {declined && free && (
        <SponsorDeclined declined={declined} busy={busy} payFee={onPayFee} decline={onDecline} />
      )}
      {link && free && !own && !declined && link.status === 'open' && (
        <div className="button-row">
          <Button
            variant="primary"
            icon="send"
            disabled={!payable}
            pending={busy}
            onClick={onReview}
          >
            Review payment
          </Button>

          {/* Nothing is prepared yet: cancelling only leaves the page and writes nothing. */}
          <WalletLink className="btn btn-ghost">Cancel</WalletLink>
        </div>
      )}
    </>
  )
}

/**
 * Pay one link from the signed-in wallet. Two explicit approvals: "Review payment" prepares the
 * exact transferWithMemo from the stored terms, then the review's passkey signature. Both steps
 * re-read the link first; the server revalidates its stored row again at each step.
 */
type CheckoutProps = {
  id: string
  wallet: Identity
  manifest: Deployment
  expire: (reason?: 'signing') => void
}

export function Checkout({ id, wallet, manifest, expire }: CheckoutProps) {
  const p = usePayments(wallet, manifest, expire)
  const view = usePublicLink(id, manifest)
  const [note, setNote] = useState('')
  const link = view.link
  const entry = p.entry
  const mine = entry?.terms.kind === 'transfer' && entry.terms.link === id
  const declined =
    p.declined?.terms.kind === 'transfer' && p.declined.terms.link === id ? p.declined : null
  const balance = p.snapshot?.finalized?.units
  const own = link?.recipient === wallet.address

  // Wallet's rule: a saved request blocks a new one until its own operation (same ID) is
  // verified terminal. Only the explicit Review payment closes it; leaving or opening never does.
  const panel = moneyPanel('transfer', p)
  const free = !entry || panel.resolved
  const short = !!link && balance !== undefined && balance < link.units
  const payable =
    wallet.signing?.phase !== 'limited' &&
    !!link &&
    link.status === 'open' &&
    !own &&
    !declined &&
    panel.canCreate &&
    balance !== undefined &&
    !short

  // The stored terms must be what the payer reviewed: same amount, recipient and memo.
  async function confirmTerms(allowed: readonly PublicState[]) {
    const fresh = await view.current()
    const changed = 'The payment link changed. Do not pay; ask the recipient for a new link.'
    requireThat(link !== null, changed)
    requireThat(fresh.units === link.units, changed)
    requireThat(fresh.recipient === link.recipient, changed)
    requireThat(fresh.memo === link.memo, changed)
    requireThat(allowed.includes(fresh.status), publicStatus[fresh.status].note)
    return fresh
  }

  async function review() {
    setNote('')

    try {
      const fresh = await confirmTerms(['open'])

      // Re-verified inside close: only a terminal operation with the saved ID is closed.
      if (panel.resolved) await p.close()

      await p.create(checkoutTerms(fresh))
    } catch (e) {
      setNote(e instanceof Error ? e.message : 'Could not prepare this payment.')
    }
  }

  // The payer's explicit choice to pay the fee in demoUSD: a new instruction for the same stored
  // terms, still reviewed and signed separately. The server re-derives the sponsor's refusal.
  async function payFee() {
    setNote('')

    try {
      await confirmTerms(['open'])
      await p.payFee()
    } catch (e) {
      setNote(e instanceof Error ? e.message : 'Could not prepare this payment.')
    }
  }

  // Signing re-reads the link: it must still be open or pending only on this checkout.
  const payments = {
    ...p,
    sign: async (key: string) => {
      setNote('')

      try {
        await confirmTerms(['open', 'pending'])
      } catch (e) {
        setNote(e instanceof Error ? e.message : 'Could not confirm the payment link.')
        return
      }

      await p.sign(key)
    },
  }

  return (
    <div className="stack checkout">
      <p className="notice" role="status">
        {[p.note, note].filter(Boolean).join(' ')}
      </p>
      <LinkSummary link={link} note={view.note} />
      {renderCheckoutActions(
        wallet,
        link,
        free,
        mine,
        own,
        short,
        balance,
        declined,
        payable,
        p.busy,
        () => void review(),
        () => void payFee(),
        p.decline,
      )}
      {mine && <CheckoutPayment p={payments} manifest={manifest} available={balance} />}
    </div>
  )
}

const resolvedNote = 'Finished. This payment stays in your wallet’s Activity.'
const openNote =
  'You can leave this page. Your wallet keeps tracking this request; do not pay again.'

/**
 * What leaving means now. An unsigned review says it itself (PaymentReview: leaving keeps it until
 * it expires), so only the way back is shown; leaving is never a cancellation.
 */
function leaveNote(op: Operation | null, handedOff: boolean) {
  if (op && terminal(op.state)) return resolvedNote

  return op?.state === 'prepared' && !handedOff ? '' : openNote
}

/** Guidance for a link payment's state. Never implies settlement before finality. */
function guidance(op: Operation) {
  switch (op.state) {
    case 'queued':
    case 'submitted':
      return 'Signed. The link is paid once the transfer is final.'
    case 'failed':
    case 'expired':
      return 'Not settled. Your balance did not change.'
    default:
      return null
  }
}

function renderWarning(text: string) {
  return (
    <p className="callout callout-warning">
      <Icon name="alert" />
      <span>{text}</span>
    </p>
  )
}

function renderCheckoutPaymentBody(
  p: Payments,
  entry: NonNullable<Payments['entry']>,
  op: Operation | null,
  manifest: Deployment,
  available: TokenUnits | undefined,
  delivery: Delivery,
) {
  const awaiting = entry.handedOff && (!op || op.state === 'prepared')
  const message = op && guidance(op)
  const note = leaveNote(op, entry.handedOff)
  return (
    <>
      {/* Only a delivery this tab cannot account for is uncertain; its own is in progress. */}
      {awaiting &&
        (delivery ? (
          <p className="operation-message">
            {delivery === 'sending' ? 'Sending signature.' : 'Signature sent. Checking status.'}
          </p>
        ) : (
          renderWarning('Signature delivery is uncertain. Do not sign again.')
        ))}
      {op && op.state === 'prepared' && !entry.handedOff && (
        <PaymentReview
          op={op}
          manifest={manifest}
          disabled={p.busy}
          key={op.id}
          sessionSigning={p.sessionSigning}
          onSign={p.sign}
          onCancel={() => void p.cancel()}
          available={available}
        />
      )}
      {op?.state === 'unknown' &&
        renderWarning('Outcome not confirmed yet. Do not pay again; Demo Issuer is reconciling it.')}
      {message && <p className="operation-message">{message}</p>}
      {op && <Receipt op={op} m={manifest} />}
      {/* Leaving keeps this saved request: the wallet goes on tracking and resolving it. */}
      <p className="operation-message">
        {note && `${note} `}
        <WalletLink>Return to wallet</WalletLink>
      </p>
      {!entry.id && (
        <div className="button-row">
          <p className="operation-message">Check status to recover this request.</p>
          <Button variant="secondary" disabled={p.busy} onClick={() => void p.refresh()}>
            Check status
          </Button>
        </div>
      )}
    </>
  )
}

/**
 * The saved link payment: the same durable attempt as a wallet send, so review, uncertain
 * delivery and recovery read exactly as they do in the wallet.
 */
function CheckoutPayment({
  p,
  manifest,
  available,
}: {
  p: Payments
  manifest: Deployment
  available: TokenUnits | undefined
}) {
  const entry = p.entry
  requireThat(entry?.terms.kind === 'transfer', 'A link checkout holds only a transfer.')
  const op = p.op && p.op.id === entry.id ? p.op : null
  const held = op?.receipt?.delivery?.outcome === 'held'
  const delivery = useDelivery(p)
  return (
    <section className="card operation" aria-label="Saved instruction">
      <div className="operation-head">
        <span className="avatar avatar-accent">
          <Icon name="send" />
        </span>
        <h2 className="operation-title" tabIndex={-1}>
          Pay {termsAmount(entry.terms)}
        </h2>
        <Badge live tone={!op ? 'neutral' : held ? 'warning' : tones[op.state]}>
          {savedStatus(entry, op, delivery)}
        </Badge>
      </div>
      <Steps
        kind="transfer"
        state={op?.state ?? null}
        handedOff={entry.handedOff}
        held={held}
        delivery={delivery}
      />
      <p className="operation-id-label">ID</p>
      <p className="mono">{entry.id ?? `Request key: ${entry.key}`}</p>
      {renderCheckoutPaymentBody(p, entry, op, manifest, available, delivery)}
    </section>
  )
}
