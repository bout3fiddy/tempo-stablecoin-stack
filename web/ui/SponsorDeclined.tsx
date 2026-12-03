import { Button, Icon } from '../design'
import type { SponsorDeclined as Declined } from '../payments/paymentSession'
import { termsAmount } from './status'

/**
 * Shown only after the service confirmed that Demo Issuer's sponsor declined this fee. Nothing was
 * prepared, reserved or signed. Paying the fee in demoUSD starts a new instruction whose
 * review the owner must still approve with a passkey; the default stays sponsored.
 */
export function SponsorDeclined({
  declined,
  busy,
  payFee,
  decline,
}: {
  declined: Declined
  busy: boolean
  payFee: () => void
  decline: () => void
}) {

  // The service's refusal reason is already announced once in the page's status line
  // (`note`); repeating it here would print the same sentence twice.
  const { terms } = declined
  return (
    <section className="card stack" aria-labelledby="sponsor-declined-title">
      <p className="callout callout-warning">
        <Icon name="alert" />
        <span id="sponsor-declined-title">
          Demo Issuer did not sponsor the network fee for{' '}
          {terms.kind === 'transfer' ? 'sending' : 'redeeming'} {termsAmount(terms)}. Nothing was
          signed or reserved.
        </span>
      </p>
      <p>You can pay the network fee yourself in demoUSD and review it before signing.</p>
      <div className="button-row">
        <Button variant="primary" icon="key" pending={busy} onClick={payFee}>
          Pay fee in demoUSD
        </Button>

        {/* Cancelling writes nothing: nothing was prepared, reserved or signed. */}
        <Button variant="ghost" disabled={busy} onClick={decline}>
          Cancel
        </Button>
      </div>
    </section>
  )
}
