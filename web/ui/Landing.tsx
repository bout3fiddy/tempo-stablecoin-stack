import { lazy, Suspense, useLayoutEffect, useRef, type ReactNode } from 'react'
import { followLink, navigate } from '../navigation/router'
import { Button, Icon, Logo, ThemeSwitch } from '../design'

function EmptyPanorama() {
  return <div className="landing-art" data-decoration aria-hidden="true" />
}

// A slow or missing illustration must not block passkey entry after the session expires.
const LandingArt = lazy(() =>
  import('./LandingArt').then(
    ({ LandingArt }) => ({ default: LandingArt }),
    () => ({ default: EmptyPanorama }),
  ),
)

function renderSignInActions(
  busy: boolean,
  supported: boolean,
  note: string,
  authenticate: (mode: 'return' | 'register') => void,
  request: ReactNode | undefined,
) {
  return (
    <>
      <p className="lede">Deposit, send and redeem demoUSD with a passkey.</p>
      {request}
      <div className="signin-actions">
        <Button
          variant="primary"
          size="lg"
          icon="key"
          block
          disabled={!supported}
          pending={busy}
          onClick={() => authenticate('return')}
        >
          Sign in with passkey
        </Button>
        <Button
          size="lg"
          block
          disabled={!supported}
          pending={busy}
          onClick={() => authenticate('register')}
        >
          Create a wallet
        </Button>
        <a
          className="btn btn-link"
          href="/recover"
          onClick={(event) => followLink(event, () => navigate('/recover'))}
        >
          Lost your passkey?
        </a>
      </div>
      {/* What happened to the passkey request, right under the buttons that made it. */}
      <p role="status" className="notice">
        {note}
      </p>
      {/* Sign-in diagnostics (wallet/diagnostics.ts) render their support note here. */}
      <div id="wallet-support-slot" />
      {!supported && <p role="alert">Passkeys need a current browser over HTTPS (or localhost).</p>}
      {/* Operators enter (and leave) the dashboard only from here, never from a wallet. */}
      <p className="signin-foot">
        <a className="btn btn-secondary btn-lg btn-block" href="/admin">
          <Icon name="shield" />
          Operator sign in
        </a>
      </p>
    </>
  )
}

function renderShowcase() {
  return (
    <section className="showcase" aria-labelledby="showcase-title">
      {/* On phones the scene is the backdrop under sign-in; the heading is for readers only. */}
      <Suspense fallback={<EmptyPanorama />}>
        <LandingArt />
      </Suspense>
      <h2 id="showcase-title">
        Dollars in.
        <br />
        demoUSD out.
      </h2>
      <div className="statement" aria-hidden="true">
        <div className="statement-row statement-head">
          <span>Statement</span>
          <span>demoUSD</span>
        </div>
        <div className="statement-row">
          <span>Deposit</span>
          <span className="statement-amount">+50.00</span>
          <span className="statement-state is-done">Issued</span>
        </div>
        <div className="statement-row">
          <span>Sent to 0x8a3f…2b3c</span>
          <span className="statement-amount">−5.00</span>
          <span className="statement-state">Fee paid by Demo Issuer</span>
        </div>
        <div className="statement-row">
          <span>Redeemed</span>
          <span className="statement-amount">−2.50</span>
          <span className="statement-state is-done">Paid out</span>
        </div>
        <div className="statement-row statement-total">
          <span>Balance</span>
          <span className="statement-amount">42.50</span>
          <span />
        </div>
      </div>
    </section>
  )
}

/** Signed-out screen: passkey entry, and a glimpse of the wallet beside it. */

export function Landing({
  busy,
  supported,
  note,
  authenticate,
  request,
  recovery,
}: {
  busy: boolean
  supported: boolean
  note: string
  authenticate: (mode: 'return' | 'register') => void

  /** A payment link opened while signed out: its public terms, shown above sign-in. */
  request?: ReactNode
  recovery?: ReactNode
}) {
  const recovering = !!recovery
  const heading = useRef<HTMLHeadingElement>(null)
  const previous = useRef(false)
  useLayoutEffect(() => {
    if (recovering !== previous.current) heading.current?.focus()

    previous.current = recovering
  }, [recovering])

  return (
    <main className="landing">
      <section className="signin" aria-labelledby="signin-title">
        <div className="signin-head">
          <span className="brand">
            <Logo />
            demoUSD
          </span>
          <ThemeSwitch />
        </div>
        <div className="signin-body">
          <h1 ref={heading} id="signin-title" tabIndex={-1}>
            {recovering ? 'Recover wallet' : 'Your demoUSD wallet.'}
          </h1>
          {recovery ?? renderSignInActions(busy, supported, note, authenticate, request)}
        </div>
      </section>
      {renderShowcase()}
    </main>
  )
}
