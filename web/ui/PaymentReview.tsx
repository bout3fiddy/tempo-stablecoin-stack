import type { PaymentSigning } from '../../shared/protocol/payment-authority'
import { sameSigning } from '../wallet/authority'
import { ExplorerLink } from './ExplorerLink'
import { useEffect, useState, type ReactNode } from 'react'
import { Button, Fact, Hex, Icon } from '../design'
import type { Deployment } from '../deployment'
import type { Operation } from '../payments/api'
import { review, type Review } from '../payments/review'
import type { Route } from '../payments/routing'
import { accountLabel, displayUnits, units } from '../payments/terms'
import { kindAmount } from './status'
import { tokenUnits, type FeeUnits, type TokenUnits } from '../../shared/units'

/** Minutes and seconds until `deadline` (ms), ticking once a second while shown. */
function useRemaining(deadline: number) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const seconds = Math.max(0, Math.ceil((deadline - now) / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

function renderReviewFacts(op: Operation, manifest: Deployment, checked: Review, amount: string) {
  const { terms } = op
  const grant = checked.signing?.phase === 'limited' ? checked.signing : null
  const allowance = grant && displayUnits(tokenUnits(BigInt(grant.remainingUnits)))
  const validUntil = new Date(checked.tx.validBefore * 1000).toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'medium',
  })
  return (
    <dl className="facts">
      {checked.signing && checked.signing.phase !== 'primitive' && (
        <Fact label="Signing authority">
          {checked.signing.phase === 'limited'
            ? `Limited recovery passkey · ${allowance} demoUSD remaining`
            : checked.signing.phase === 'promoted'
              ? 'Replacement owner passkey'
              : 'Daily owner passkey'}
        </Fact>
      )}
      <Fact label="Network">Tempo Moderato ({manifest.chainId})</Fact>
      <Fact label="Token contract" mono>
        <ExplorerLink value={manifest.token} />
      </Fact>
      {checked.route && renderRouteDetails(checked.route)}
      {terms.kind === 'transfer' && terms.link !== undefined && (
        <Fact label="Payment link memo" mono>
          <Hex value={terms.memo} />
        </Fact>
      )}
      {terms.kind !== 'transfer' && (
        <>
          <Fact label="You receive">{kindAmount('deposit', units(terms.amount, terms.kind))}</Fact>
          <Fact label="Payout account">{accountLabel(terms.alias)}</Fact>
          <Fact label="What you sign">
            Approve exactly {amount} demoUSD for Demo Issuer’s redemption contract and redeem it, in one
            transaction.
          </Fact>
          <Fact label="Controller" mono>
            <ExplorerLink value={manifest.controller} />
          </Fact>
          <Fact label="Burn reference" mono>
            <Hex value={checked.ref} />
          </Fact>
        </>
      )}
      <Fact label="Valid until">{validUntil}</Fact>
    </dl>
  )
}

function renderFeeNotice(
  checked: Review,
  amount: string,
  total: TokenUnits,
  available: TokenUnits | undefined,
) {
  if (checked.payment === 'wallet')
    return renderWalletFee(checked.payer, checked.feeCeiling, amount, total, available)

  return (
    <p className="callout callout-accent">
      <Icon name="shield" />
      <span>
        Demo Issuer pays the network fee (up to{' '}
        <strong>{displayUnits(checked.feeCeiling)} demoUSD</strong>). You spend exactly{' '}
        {amount} demoUSD.
      </span>
    </p>
  )
}

function parseReview(
  op: Operation,
  manifest: Deployment,
  sessionSigning: PaymentSigning | undefined,
): Review | null {
  try {
    const checked = review(op.quote, op, manifest)
    return sameSigning(sessionSigning, checked.signing) ? checked : null
  } catch {
    return null
  }
}

type PaymentReviewProps = {
  op: Operation
  manifest: Deployment
  disabled: boolean
  sessionSigning?: PaymentSigning | undefined
  onSign: (key: string) => void

  /** Cancel this unsigned review; nothing was signed, so nothing is sent. */
  onCancel?: (() => void) | undefined

  /** Finalized balance: a wallet-paid fee is signable only when it covers amount and fee. */
  available?: TokenUnits | undefined
}

function renderBlockedQuote(cancel: ReactNode) {
  return (
    <>
      <p role="alert">
        Signing blocked. The quote expired, routing is unavailable, or the payment does not match
        your instruction. Check this operation’s status.
      </p>
      {cancel && <div className="button-row">{cancel}</div>}
    </>
  )
}

export function PaymentReview(props: PaymentReviewProps) {
  const { op, manifest, disabled, onSign, onCancel, sessionSigning, available } = props
  const checked = parseReview(op, manifest, sessionSigning)
  const [openedKey, setOpenedKey] = useState<string | undefined>(checked?.key)
  const effectiveOpenedKey = openedKey ?? checked?.key
  useEffect(() => {
    if (openedKey === undefined && checked !== null) setOpenedKey(checked.key)
  }, [openedKey, checked])
  const remaining = useRemaining(checked ? checked.tx.validBefore * 1000 : 0)
  const cancel = onCancel && (
    <Button variant="ghost" size="lg" disabled={disabled} onClick={onCancel}>
      Cancel
    </Button>
  )

  if (!checked) return renderBlockedQuote(cancel)

  const { terms } = op
  const wallet = checked.payment === 'wallet'
  const total = tokenUnits(units(terms.amount, terms.kind) + checked.feeCeiling)
  const uncovered = wallet && (available === undefined || available < total)
  const blocked = (terms.kind !== 'redemption' && checked.route?.outcome !== 'credit') || uncovered
  const amount = displayUnits(units(terms.amount, terms.kind))
  return (
    <section className="review" aria-label="Payment review">
      <h3>
        {wallet ? 'Pay fee in demoUSD: review ' : 'Review '}
        {terms.kind === 'transfer' ? 'transfer' : 'redemption'}
      </h3>
      <div className="figure-row">
        <span className="figure-label">{terms.kind === 'transfer' ? 'You send' : 'You burn'}</span>
        <p className="figure">
          {amount} <small>demoUSD</small>
        </p>
      </div>
      {renderReviewFacts(op, manifest, checked, amount)}
      {blocked && (
        <p className="operation-message">
          Nothing will be sent. Cancel this review to start a new one.
        </p>
      )}
      {renderFeeNotice(checked, amount, total, available)}
      <div className="button-row">
        <ReviewAction
          openedKey={effectiveOpenedKey}
          currentKey={checked.key}
          blocked={blocked}
          disabled={disabled}
          acknowledge={setOpenedKey}
          onSign={onSign}
          label={wallet ? 'Approve fee and sign with passkey' : undefined}
        />
        {cancel}
      </div>
      {!blocked && (
        <p className="field-hint">
          Not signed yet. You can leave and come back; unsigned, it expires in{' '}
          <span className="tabular">{remaining}</span>.
        </p>
      )}
    </section>
  )
}

/** Everything the owner approves when it pays its own network fee, before any signature. */
function renderWalletFee(
  payer: string,
  fee: FeeUnits,
  amount: string,
  total: TokenUnits,
  available: TokenUnits | undefined,
) {
  return (
    <>
      <dl className="facts" aria-label="Network fee paid by you">
        <Fact label="Fee payer" mono>
          You <ExplorerLink value={payer} />
        </Fact>
        <Fact label="Maximum network fee">{displayUnits(fee)} demoUSD</Fact>
        <Fact label="Payment amount">{amount} demoUSD</Fact>
        <Fact label="Maximum total debit">{displayUnits(total)} demoUSD</Fact>
        <Fact label="Balance">
          {available === undefined
            ? 'Waiting for a finalized balance'
            : `${displayUnits(available)} demoUSD; at least ${displayUnits(
                tokenUnits(available > total ? available - total : 0n),
              )} demoUSD after payment and fee`}
        </Fact>
      </dl>
      <p className="callout callout-warning">
        <Icon name="alert" />
        <span>
          Demo Issuer declined to sponsor this fee. If you approve, your wallet pays the network fee in
          demoUSD: at most <strong>{displayUnits(fee)} demoUSD</strong>. Only the fee actually
          charged is debited.
        </span>
      </p>
      {available !== undefined && available < total && (
        <p role="alert">
          Signing blocked: your finalized balance does not cover the payment and the maximum network
          fee.
        </p>
      )}
    </>
  )
}

export function ReviewAction({
  openedKey,
  currentKey,
  blocked,
  disabled,
  acknowledge,
  onSign,
  label = 'Sign with passkey',
}: {
  openedKey: string | undefined
  currentKey: string
  blocked: boolean
  disabled: boolean
  acknowledge: (key: string) => void
  onSign: (key: string) => void
  label?: string | undefined
}) {
  if (openedKey !== currentKey && !blocked)
    return (
      <>
        <p role="status" className="callout callout-warning">
          Quote changed. Review the updated terms before signing.
        </p>
        <Button pending={disabled} onClick={() => acknowledge(currentKey)}>
          Review updated quote
        </Button>
      </>
    )

  return (
    <Button
      variant="primary"
      size="lg"
      icon="key"
      disabled={blocked}
      pending={disabled}
      onClick={() => onSign(currentKey)}
    >
      {label}
    </Button>
  )
}

function renderRouteDetails(route: Route) {
  const { entered, master, expectedAddress, claimAuthority, outcome } = route
  const redirected = master !== null && master !== entered
  return (
    <>
      <div className="fact">
        <dt>{redirected || outcome === 'hold' ? 'Delivery route' : 'Entered recipient'}</dt>
        <dd>
          {(redirected || outcome === 'hold') && 'Entered: '}
          <ExplorerLink className="mono" value={entered} />
          {redirected && (
            <>
              {' '}
              → Resolved master{outcome === 'credit' && ' (expected credit)'}:{' '}
              <ExplorerLink className="mono" value={master} />
            </>
          )}
          {outcome === 'hold' && (
            <>
              {' '}
              → ReceivePolicyGuard (expected hold):{' '}
              <ExplorerLink className="mono" value={expectedAddress} />
            </>
          )}
        </dd>
        {outcome === 'unknown' && (
          <dd>
            <p role="alert">Signing blocked: the delivery route could not be confirmed.</p>
          </dd>
        )}
      </div>
      {outcome === 'hold' && (
        <div className="fact">
          <dt>Claim authority (not a destination)</dt>
          <dd className="mono">
            <ExplorerLink value={claimAuthority} />
          </dd>
          <dd>
            <p role="alert">
              Signing blocked: the policy would hold these funds instead of crediting the recipient.
            </p>
          </dd>
        </div>
      )}
    </>
  )
}
