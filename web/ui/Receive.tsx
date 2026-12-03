import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { formatUnits } from 'viem'
import type { Deployment } from '../deployment'
import { Badge, Button, CopyButton, Fact, Hex, Icon, type Tone } from '../design'
import {
  expiryOptions,
  shareUrl,
  type Expiry,
  type LinkState,
  type Outcome,
} from '../payments/links'
import { useReceive, type ReceiveState } from '../payments/useReceive'
import { when } from '../payments/Activity'
import { normalizeAmount } from '../payments/terms'
import type { Identity } from '../wallet/passkey'
import { ExplorerLink } from './ExplorerLink'
import { QrCode } from './QrCode'

export const linkStatus: Record<LinkState, { label: string; tone: Tone }> = {
  open: { label: 'Open', tone: 'accent' },
  pending: { label: 'Payment pending', tone: 'warning' },
  filled: { label: 'Paid', tone: 'success' },
  expired: { label: 'Expired', tone: 'neutral' },
  review: { label: 'Needs review', tone: 'warning' },
}

/** Every delivery that did not fill its link stays visible for review; none is refunded. */
const outcomeLabel: Record<Outcome, string> = {
  filled: 'Filled this link',
  duplicate: 'Duplicate payment, review',
  underpaid: 'Less than requested, review',
  overpaid: 'More than requested, review',
  late: 'Arrived after expiry, review',
  held: 'Held by receive policy, review',
  unmatched: 'Memo without a matching transfer, review',
}

const amountText = (n: bigint) => `${formatUnits(n, 6)} demoUSD`

export function Receive({
  wallet,
  manifest,
  expire,
}: {
  wallet: Identity
  manifest: Deployment
  expire: () => void
}) {
  const r = useReceive(wallet.address, manifest, expire)
  const title = useId()

  // Plain address receiving stays exactly as it was; payment requests sit beside it.
  return (
    <>
      <section className="receive" aria-labelledby={title}>
        <h2 id={title} tabIndex={-1} className="ui-label">
          Your Tempo address
        </h2>
        <div className="address-line address-line-lg">
          <p className="address mono">
            <ExplorerLink value={wallet.address} />
          </p>
          <CopyButton
            iconOnly
            value={wallet.address}
            label="Copy address"
            copied="Address copied."
            failed="Select and copy the full address."
          />
        </div>
        <p className="field-hint">Send only demoUSD on Tempo. Credited after finality.</p>
      </section>
      <section className="stack payment-requests" aria-label="Payment requests">
        <RequestForm r={r} />
        <p className="aside-status" role="status">
          {r.note}
        </p>
        {r.selected && <LinkCard link={r.selected} close={() => r.open(null)} />}
        <LinkList r={r} />
        <ReceivedList r={r} />
      </section>
    </>
  )
}

function RequestForm({ r }: { r: ReceiveState }) {
  const ids = useId()
  const [amount, setAmount] = useState('')
  const [expiry, setExpiry] = useState<Expiry>('24h')
  const [error, setError] = useState('')

  async function submit(event: FormEvent) {
    event.preventDefault()

    if (r.busy) return

    try {
      setError('')

      // A created link empties the form: pressing Enter again cannot make a second one.
      if (await r.create(normalizeAmount(amount), expiry)) setAmount('')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Invalid amount.')
    }
  }

  return (
    <section className="card" aria-labelledby={`${ids}-title`}>
      <h3 id={`${ids}-title`} className="card-title">
        Request a payment
      </h3>
      <form noValidate onSubmit={(e) => void submit(e)}>
        <div className="field">
          <label htmlFor="request-amount">Requested amount</label>
          <div className="control control-amount">
            <input
              id="request-amount"
              required
              type="text"
              inputMode="decimal"
              autoComplete="off"
              maxLength={40}
              placeholder="0"
              aria-invalid={!!error || undefined}
              aria-describedby={`${ids}-hint${error ? ` ${ids}-error` : ''}`}
              value={amount}
              onChange={(e) => {
                setAmount(e.target.value)
                setError('')
              }}
            />
            <span className="control-affix" aria-hidden="true">
              demoUSD
            </span>
          </div>
          {error && (
            <p role="alert" className="form-error" id={`${ids}-error`}>
              {error}
            </p>
          )}
          <p className="muted" id={`${ids}-hint`}>
            The exact amount the payer sends, up to six decimals.
          </p>
        </div>
        <div className="field">
          <label htmlFor="request-expiry">Link expires after</label>
          <div className="control">
            <select
              id="request-expiry"
              value={expiry}
              onChange={(e) => setExpiry(e.target.value as Expiry)}
            >
              {expiryOptions.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="form-actions">
          <Button type="submit" variant="primary" icon="receive" pending={r.busy}>
            Create payment link
          </Button>
        </div>
      </form>
    </section>
  )
}

function renderLinkDeliveries(link: NonNullable<ReceiveState['selected']>) {
  return (
    <>
      <dl className="facts">
        <Fact label="Amount">{amountText(link.units)}</Fact>
        <Fact label="Paid to" mono>
          <ExplorerLink value={link.recipient} />
        </Fact>
        <Fact label="Expires">{when(link.expiresAt)}</Fact>
        <Fact label="Reference" mono>
          <Hex value={link.memo} />
        </Fact>
      </dl>
      {link.status === 'review' || link.reviewCount > 0 ? (
        <p className="callout callout-warning">
          <Icon name="alert" />
          <span>
            A payment did not match this link exactly. Review it below; nothing is refunded.
          </span>
        </p>
      ) : null}
      {link.deliveries.length > 0 && (
        <ul className="link-deliveries" aria-label="Payments for this link">
          {link.deliveries.map((d) => (
            <li key={`${d.hash}:${d.logIndex}`}>
              <span>
                {amountText(d.units)} from <ExplorerLink value={d.sender} />
              </span>{' '}
              <span>{outcomeLabel[d.outcome]}</span>{' '}
              <ExplorerLink kind="tx" value={d.hash}>
                View transaction
              </ExplorerLink>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

function LinkCard({
  link,
  close,
}: {
  link: NonNullable<ReceiveState['selected']>
  close: () => void
}) {
  const ids = useId()
  const url = shareUrl(location.origin, link.id)
  const status = linkStatus[link.status]
  const card = useRef<HTMLElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)

  // A link the owner opens or creates is brought into view with focus on its heading.
  useEffect(() => {
    heading.current?.focus({ preventScroll: true })
    card.current?.scrollIntoView({ block: 'nearest' })
  }, [link.id])

  const share =
    typeof navigator.share === 'function'
      ? () => void navigator.share({ title: 'demoUSD payment request', url }).catch(() => {})
      : null
  return (
    <section ref={card} className="card details" aria-labelledby={`${ids}-title`}>
      <div className="details-head">
        <h3 ref={heading} tabIndex={-1} id={`${ids}-title`} className="card-title">
          Payment link for {amountText(link.units)}
        </h3>
        <Button
          variant="ghost"
          size="sm"
          className="btn-square btn-close"
          aria-label="Close payment link"
          onClick={close}
        >
          <Icon name="close" />
        </Button>
      </div>
      <div>
        <Badge live tone={status.tone}>
          {status.label}
        </Badge>
      </div>
      <QrCode value={url} label={`QR code for ${url}`} />
      <p className="address mono payment-link-url">
        <a href={url}>{url}</a>
      </p>
      <div className="button-row">
        <CopyButton
          value={url}
          label="Copy link"
          copied="Payment link copied."
          failed="Select and copy the link."
        />
        {share && (
          <Button icon="send" onClick={share}>
            Share
          </Button>
        )}
      </div>
      {renderLinkDeliveries(link)}
    </section>
  )
}

function renderPager(
  label: string,
  depth: number,
  next: string | null,
  pages: ReceiveState['linkPages'],
) {

  // One page and nothing older: every button would be disabled, so show none.
  if (!depth && !next) return null

  return (
    <div className="button-row" role="group" aria-label={`${label} pages`}>
      <Button size="sm" disabled={!depth} onClick={pages.newest}>
        Newest {label}
      </Button>
      <Button size="sm" disabled={!depth} onClick={pages.newer}>
        Newer {label}
      </Button>
      <Button size="sm" disabled={!next} onClick={pages.older}>
        Older {label}
      </Button>
    </div>
  )
}

function LinkList({ r }: { r: ReceiveState }) {
  const ids = useId()
  const page = r.links
  return (
    <section aria-labelledby={`${ids}-title`} className="stack">
      <div className="list-head">
        <h3 id={`${ids}-title`} className="ui-label">
          Payment links
        </h3>
        <Button size="sm" variant="ghost" icon="refresh" onClick={r.refresh}>
          Refresh
        </Button>
      </div>
      {!page ? (
        <p className="muted">Loading payment links…</p>
      ) : !page.items.length && !r.linksDepth ? (
        <p className="muted">No payment links yet.</p>
      ) : (
        <ul className="payment-links" aria-label="Your payment links">
          {page.items.map((link) => {
            const status = linkStatus[link.status]
            return (
              <li
                key={link.id}
                data-link={link.id}
                className={r.selected?.id === link.id ? 'is-open' : undefined}
              >
                <Button
                  variant="link"
                  aria-expanded={r.selected?.id === link.id}
                  onClick={() => r.open(r.selected?.id === link.id ? null : link.id)}
                >
                  {amountText(link.units)}, created {when(link.createdAt)}
                </Button>{' '}
                <Badge tone={status.tone}>{status.label}</Badge>
              </li>
            )
          })}
        </ul>
      )}
      {renderPager('links', r.linksDepth, page?.next ?? null, r.linkPages)}
    </section>
  )
}

function ReceivedList({ r }: { r: ReceiveState }) {
  const ids = useId()
  const page = r.received
  return (
    <section aria-labelledby={`${ids}-title`} className="stack">
      <h3 id={`${ids}-title`} className="ui-label">
        Received payments
      </h3>
      {!page ? (
        <p className="muted">Loading received payments…</p>
      ) : !page.items.length && !r.receivedDepth ? (
        <p className="muted">No finalized payments received yet.</p>
      ) : (
        <ul className="received-payments" aria-label="Received payments">
          {page.items.map((p) => (
            <li key={p.key} data-received={p.key}>
              <span>
                Received {amountText(p.units)} from <ExplorerLink value={p.sender} />
              </span>{' '}
              <span>
                {p.link
                  ? p.link.outcome === 'filled'
                    ? `Paid payment link ${p.link.id}`
                    : `Payment link ${p.link.id}: ${outcomeLabel[p.link.outcome]}`
                  : 'Ordinary transfer'}
              </span>{' '}
              <span className="muted">Block {String(p.block)}</span>{' '}
              <ExplorerLink kind="tx" value={p.hash}>
                View transaction
              </ExplorerLink>
            </li>
          ))}
        </ul>
      )}
      {renderPager('payments', r.receivedDepth, page?.next ?? null, r.receivedPages)}
    </section>
  )
}
