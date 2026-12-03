import { Component, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { loadDeployment, deployment, type Deployment } from './deployment'
import { Button, Logo, startTheme } from './design'
import { ExplorerLink } from './ui/ExplorerLink'
import { RecoveryEmailAction, RecoveryPanel } from './recovery'
import { Profile, Recovery } from './ui/Profile'
import { Landing } from './ui/Landing'
import { Checkout, LinkSummary } from './ui/Checkout'
import { usePublicLink } from './payments/usePublicLink'
import { href, navigate, useRoute } from './navigation/router'
import { Shell, type Account } from './ui/Shell'
import { Wallet, WalletNav, titles as titleOf } from './ui/Wallet'
import { cancelled, supported, type Identity } from './wallet/passkey'
import { currentSession, openWallet, SessionInvalidatedError, signOut } from './wallet/session'
import './design/index.css'

// The licensed Berkeley Mono stylesheet exists only where it was provisioned (git-ignored).
import.meta.glob('./design/fonts/licensed/*.css', { eager: true })

async function config(): Promise<Deployment | null> {
  try {
    const response = await fetch('/api/deployment', {
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    })

    if (!response.ok) return null

    const server = deployment(await response.json())
    const pin = loadDeployment()
    return (Object.keys(pin) as (keyof Deployment)[]).every((key) => server[key] === pin[key])
      ? pin
      : null
  } catch {
    return null
  }
}

function PublicRequest({ id, manifest }: { id: string; manifest: Deployment | null }) {
  const view = usePublicLink(id, manifest)
  return <LinkSummary link={view.link} note={view.note} />
}

function authFailureNote(mode: 'return' | 'register' | 'logout', error: unknown) {
  if (cancelled(error)) return 'Passkey request not completed. Nothing changed.'

  if (mode === 'register')
    return 'Could not finish setup. If your passkey was created, use Sign in with passkey.'

  if (mode === 'logout') return 'Could not sign out. Check your connection and try again.'

  return 'Could not verify the session. Check your connection and use the same passkey.'
}

function renderUnconfigured(
  wallet: Identity,
  shownView: keyof typeof titleOf | null,
  account: Account,
  notice: ReactNode,
) {
  return (
    <Shell
      title={shownView ? titleOf[shownView] : 'Overview'}
      account={account}
      notice={notice}
      nav={
        <WalletNav
          current={shownView}
          limited={wallet.signing?.phase === 'limited'}
          go={(view) => navigate(href(view))}
        />
      }
    >
      <section className="card stack">
        {shownView === 'settings' ? (
          <Profile address={wallet.address} />
        ) : (
          <>
            <h2 className="card-title">Wallet connected.</h2>
            <p className="mono">
              <ExplorerLink value={wallet.address} />
            </p>
          </>
        )}
        <p className="muted">
          Payments are disabled until the reviewed Moderato deployment is configured.
        </p>
      </section>
    </Shell>
  )
}

function useAppSession(session: Promise<Identity | null>) {
  const [wallet, setWallet] = useState<Identity | null>(null)
  const [firstSignup, setFirstSignup] = useState(false)
  const [checked, setChecked] = useState(false)
  const [busy, setBusy] = useState(true)
  const [note, setNote] = useState('Checking session…')
  const lock = useRef(false)
  const refreshingSigning = useRef(false)
  const held = useRef<Identity | null>(null)
  useEffect(() => {
    held.current = wallet
  }, [wallet])

  // A changed signing mode on the same credential (recovery setup finalizing, a promotion) is the
  // same identity with new authority, not an expiry: re-read the session and keep the wallet, and
  // any recovery codes or forms it is showing, mounted. Only explicit authentication invalidation
  // (401/403 or credential mismatch) signs out; transient 503/network failures keep state intact
  // so the next poll retries.
  const expire = useCallback((reason?: 'signing') => {
    const lose = () => {
      setWallet(null)
      setNote('Session expired. Sign in with your passkey to resume saved work.')
    }
    const id = held.current?.id

    if (reason !== 'signing' || !id) return lose()

    if (refreshingSigning.current) return

    refreshingSigning.current = true
    void currentSession()
      .then(
        (next) => {
          if (held.current?.id !== id) return

          if (next?.id === id) setWallet(next)
          else lose()
        },
        (error: unknown) => {
          if (held.current?.id !== id) return

          if (error instanceof SessionInvalidatedError) lose()
        },
      )
      .finally(() => {
        refreshingSigning.current = false
      })
  }, [])

  useEffect(() => {
    let stopped = false
    session
      .then((next) => {
        if (!stopped) {
          setWallet(next)
          setNote('')
        }
      })
      .catch(() => {
        if (!stopped) setNote('Unable to check the wallet service on this origin.')
      })
      .finally(() => {
        if (!stopped) {
          setBusy(false)
          setChecked(true)
        }
      })
    return () => {
      stopped = true
    }
  }, [session])

  async function authenticate(mode: 'return' | 'register' | 'logout') {
    if (busy || lock.current) return

    lock.current = true
    setBusy(true)
    setNote('')

    try {
      if (mode === 'logout' && wallet) {
        await signOut(wallet)
        setWallet(null)
      } else if (mode !== 'logout') {
        const identity = await openWallet(mode)
        setFirstSignup(mode === 'register')
        setWallet(identity)
      }
    } catch (e) {
      setNote(authFailureNote(mode, e))
    } finally {
      lock.current = false
      setBusy(false)
    }
  }

  return [wallet, firstSignup, setFirstSignup, checked, busy, note, expire, authenticate] as const
}

function renderSignedOut(
  route: ReturnType<typeof useRoute>,
  wallet: Identity | null,
  manifest: Deployment | null,
  payment: string | null,
  recovering: boolean,
  busy: boolean,
  note: string,
  authenticate: (mode: 'return' | 'register') => void,
) {
  return (
    <Landing
      busy={busy}
      supported={supported()}
      note={note || (payment ? 'Sign in or create a wallet to pay this request.' : '')}
      authenticate={authenticate}
      recovery={
        recovering ? (
          <Recovery signedIn={!!wallet}>
            {route.page === 'recovery-action' ? (
              <RecoveryEmailAction />
            ) : manifest ? (
              <RecoveryPanel mode="signed-out" token={manifest.token} />
            ) : undefined}
          </Recovery>
        ) : undefined
      }
      request={payment && <PublicRequest id={payment} manifest={manifest} />}
    />
  )
}

function renderCheckout(
  payment: string,
  wallet: Identity,
  manifest: Deployment,
  expire: (reason?: 'signing') => void,
  account: Account,
  notice: ReactNode,
) {
  return (
    <Shell
      title="Pay"
      account={account}
      notice={notice}
      nav={
        <WalletNav
          current={null}
          limited={wallet.signing?.phase === 'limited'}
          go={(view) => navigate(href(view))}
        />
      }
    >
      <Checkout
        key={wallet.id}
        id={payment}
        wallet={wallet}
        manifest={manifest}
        expire={expire}
      />
    </Shell>
  )
}

function useAppTitle(
  wallet: Identity | null,
  manifest: Deployment | null,
  payment: string | null,
  shownView: keyof typeof titleOf | null,
  recovering: boolean,
) {
  useEffect(() => {
    if (recovering) document.title = 'Recover wallet – demoUSD'
    else if (!wallet) document.title = payment ? 'Pay – demoUSD' : 'demoUSD'
  }, [wallet, payment, recovering])

  useEffect(() => {
    if (wallet && !manifest && !payment && !recovering) {
      document.querySelector<HTMLElement>('.topbar h1')?.focus({ preventScroll: true })
      document.title = `${shownView ? titleOf[shownView] : 'Overview'} – demoUSD`
    }
  }, [wallet, manifest, payment, shownView, recovering])
}

function App({
  manifest,
  session,
}: {
  manifest: Deployment | null
  session: Promise<Identity | null>
}) {
  const route = useRoute()

  // `/pay/<id>` opens one payment link; the ID is opaque and selects stored terms only.
  const payment = route.page === 'pay' ? route.id : null
  const recovering = route.page === 'recover' || route.page === 'recovery-action'
  const shownView = route.page === 'wallet' ? route.view : null
  const [wallet, firstSignup, setFirstSignup, checked, busy, note, expire, authenticate] =
    useAppSession(session)
  useAppTitle(wallet, manifest, payment, shownView, recovering)

  if (!wallet && !checked) return <Splash note={note} />

  if (!wallet || recovering)
    return renderSignedOut(route, wallet, manifest, payment, recovering, busy, note, (mode) => {
      void authenticate(mode)
    })

  const account: Account = {
    address: wallet.address,
    busy,
    signOut: () => void authenticate('logout'),
  }
  const notice = (
    <p role="status" className="notice">
      {note}
    </p>
  )

  if (!manifest) return renderUnconfigured(wallet, shownView, account, notice)

  if (payment) return renderCheckout(payment, wallet, manifest, expire, account, notice)

  return (
    <Wallet
      key={wallet.id}
      dismissSignup={firstSignup ? () => setFirstSignup(false) : null}
      wallet={wallet}
      manifest={manifest}
      expire={expire}
      account={account}
      notice={notice}
    />
  )
}

function Splash({ note }: { note: string }) {
  return (
    <main className="splash">
      <h1 className="sr-only">demoUSD</h1>
      <Logo />
      <p role="status">{note}</p>
    </main>
  )
}

/** A render failure shows a way out instead of a blank page. Nothing about payments changes. */
class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  override render() {
    if (!this.state.failed) return this.props.children

    return (
      <main className="splash">
        <h1 className="sr-only">demoUSD</h1>
        <Logo />
        <p role="alert">Something went wrong showing this page. Your payments are unaffected.</p>
        <Button variant="primary" onClick={() => location.reload()}>
          Reload
        </Button>
      </main>
    )
  }
}

// Theme before the first paint of React content: a stored manual choice overrides the system.
startTheme()

// Paint immediately. The session and deployment checks run in parallel, not one after another;
// the deployment pin can take up to its 8-second deadline to arrive.
const session = currentSession()
session.catch(() => {})
const root = createRoot(document.getElementById('root')!)
root.render(<Splash note="Checking session…" />)
void config().then((manifest) =>
  root.render(
    <Boundary>
      <App manifest={manifest} session={session} />
    </Boundary>,
  ),
)
