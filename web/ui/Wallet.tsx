import { tokenUnits } from '../../shared/units'
import { ProfileRecovery } from '../recovery/ProfileRecovery'
import { Profile } from './Profile'
import { Receive } from './Receive'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import type { Deployment } from '../deployment'
import { Badge, Button, CopyButton, Fact, Hex, Icon, TokenIcon, cn, type IconName } from '../design'
import {
  Activity,
  Receipt,
  detailsId,
  labels,
  movementTitle,
  savedStatus,
  type Selection,
} from '../payments/Activity'
import { PaymentForm, type Draft } from '../payments/PaymentForm'
import type { Operation } from '../payments/api'
import { moneyPanel } from '../navigation/moneyPanel'
import { PendingInstructions } from '../navigation/PendingInstructions'
import {
  entryState,
  followLink,
  href,
  navigate,
  useRoute,
  withDetails,
  type View,
} from '../navigation/router'
import { accountLabel, displayUnits, type Kind, type Terms } from '../payments/terms'
import { usePayments } from '../payments/usePayments'
import { requireThat } from '../values'
import type { Identity } from '../wallet/passkey'
import { PaymentReview } from './PaymentReview'
import { SponsorDeclined } from './SponsorDeclined'
import { ExplorerLink } from './ExplorerLink'
import { returnsFocus, type DetailsClose, type FocusAtClose } from './details-focus'
import { Shell, type Account } from './Shell'
import {
  Steps,
  kindIcon,
  kindLabel,
  termsAmount,
  tones,
  useDelivery,
  type Delivery,
} from './status'
import { narrowQuery, useNarrow } from './useNarrow'

type Payments = ReturnType<typeof usePayments>

export const titles: Record<View, string> = {
  overview: 'Overview',
  activity: 'Activity',
  settings: 'Profile and security',
  receive: 'Receive',
  deposit: 'Deposit',
  transfer: 'Send',
  redemption: 'Redeem',
}

/** What a payment of each kind is called in a sentence. */
const noun: Record<Kind, string> = {
  deposit: 'deposit',
  transfer: 'transfer',
  redemption: 'redemption',
}

/**
 * Focus an element and bring its section into view (WebKit never scrolls programmatic focus;
 * the section, not just the focused field, should be on screen, e.g. the Activity tabs).
 */
function reveal(selector: string) {
  const [focus, section = focus] = selector.split(' @ ')
  const target = document.querySelector<HTMLElement>(focus!)
  target?.focus({ preventScroll: true })
  const area = document.querySelector(section!)

  // 'nearest' aligns the bottom of a section taller than the screen, hiding its heading.
  const tall = !!area && area.getBoundingClientRect().height > innerHeight
  area?.scrollIntoView({ block: tall ? 'start' : 'nearest' })
  return target
}

/** Focus a control, or the Activity heading when there is none, and bring it into view. */
function focusList(target: HTMLElement | null) {
  const element = target ?? document.querySelector<HTMLElement>('#activity h2')
  element?.focus({ preventScroll: true })
  element?.scrollIntoView({ block: 'nearest' })
}

/** Touch screens get the form's heading, not its field: focusing a field opens the keyboard. */
const touch = () => matchMedia('(pointer: coarse)').matches

// Where focus lands when the user opens a view, and the section to show ("focus @ section").
function focusTarget(view: View) {
  switch (view) {
    case 'settings':
    case 'overview':
      return '.topbar h1 @ .topbar'
    case 'activity':
      return '#activity h2 @ #activity'
    case 'receive':
      return '.receive h2 @ .receive'
    default:
      return touch() ? '.composer h2 @ .composer' : '#amount @ .composer'
  }
}

// Choose from the committed DOM once. A later read must not claim focus again.
function revealView(view: View) {
  if (view === 'transfer' || view === 'deposit' || view === 'redemption') {
    if (document.querySelector('.operation')) return reveal('.operation h2 @ .operation')

    const pending = '[aria-label="Pending instruction"]'

    if (document.querySelector(pending)) return reveal(`${pending} h2 @ ${pending}`)
  }

  return reveal(focusTarget(view))
}

/** Why a new payment of `kind` cannot start now, said where the user tries; '' when it can. */
function blockedReason(p: Payments, kind: Kind, resolved: boolean) {
  if (p.entry && !resolved && p.entry.terms.kind !== kind) {
    const label = noun[p.entry.terms.kind]
    const amount = termsAmount(p.entry.terms)
    return `Your ${label} of ${amount} is still open. Finish or cancel it first.`
  }

  if (p.declined && p.declined.terms.kind !== kind)
    return `Choose how to pay the fee for your ${noun[p.declined.terms.kind]} first.`

  if (!p.snapshot)
    return p.loading
      ? 'Loading your balance…'
      : 'Wallet data is unavailable. Payments resume once it loads.'

  if (p.snapshot.pending.length || p.snapshot.pendingMore)
    return 'Wait for your pending payment to finish.'

  return kind !== 'deposit' && !p.snapshot.finalized?.units
    ? 'You need a finalized balance to send or redeem.'
    : ''
}

/** The form a cancelled review returns to, with what the owner had entered. */
function draftOf(terms: Terms): Draft {
  return {
    amount: terms.amount,
    target: terms.kind === 'transfer' ? terms.recipient : terms.alias,
  }
}

// The money actions, shared by the desktop sidebar and the phone action row.
const actions: { view: Kind | 'receive'; label: string; icon: IconName }[] = [
  { view: 'deposit', label: 'Deposit', icon: 'deposit' },
  { view: 'transfer', label: 'Send', icon: 'send' },
  { view: 'receive', label: 'Receive', icon: 'receive' },
  { view: 'redemption', label: 'Redeem', icon: 'redeem' },
]

type PanelState = ReturnType<typeof moneyPanel>
type Grant = Extract<NonNullable<Payments['signing']>, { phase: 'limited' }>

function renderNoticeBar(
  note: string,
  hideNote: (value: string) => void,
  grant: Grant | null,
  notice: ReactNode,
) {
  return (
    <>
      <p className="notice" role="status">
        {note && (
          <>
            <span>{note}</span>
            <Button
              variant="ghost"
              size="sm"
              className="btn-square btn-close notice-dismiss"
              aria-label="Dismiss message"
              onClick={() => hideNote(note)}
            >
              <Icon name="close" />
            </Button>
          </>
        )}
      </p>
      {grant && (
        <p className="callout callout-warning">
          Limited recovery access. {displayUnits(tokenUnits(BigInt(grant.remainingUnits)))} demoUSD
          remaining for sponsored sends. Your allowance is checked again at review.
        </p>
      )}
      {notice}
    </>
  )
}

function renderSyncStatus(p: Payments, checking: boolean, onCheck: () => void) {
  return (
    <div className="sync">
      <span
        className={cn('sync-dot', p.syncLabel !== 'Live' && 'is-paused')}
        aria-hidden="true"
      />
      <span>{checking ? 'Checking…' : p.syncLabel}</span>
      {/* Stays pressable while checking: a second press queues one follow-up read. */}
      <Button variant="link" size="sm" disabled={p.busy} onClick={onCheck}>
        Check status
      </Button>
    </div>
  )
}

function renderQuickActions(wallet: Identity, grant: Grant | null, select: (view: View) => void) {
  return (
    <>
      <div className="address-line">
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
      <nav className="quick-actions" aria-label="Move money">
        {moneyActions(!!grant).map((a) => (
          <a
            key={a.view}
            className="quick-action"
            href={href(a.view)}
            onClick={(event) => followLink(event, () => select(a.view))}
          >
            <span className="quick-icon">
              <Icon name={a.icon} />
            </span>
            {a.label}
          </a>
        ))}
      </nav>
    </>
  )
}

function renderBalance(
  wallet: Identity,
  p: Payments,
  kind: Kind | null,
  grant: Grant | null,
  select: (view: View) => void,
) {
  const balance = p.snapshot?.finalized
  const shownBalance = balance ?? (p.loading ? p.cached : null)
  const stale = !!p.snapshot?.stale
  const moving = p.snapshot?.pending.filter((row) => row.state !== 'prepared').length ?? 0
  const empty =
    balance &&
    !balance.units &&
    p.snapshot?.history?.items.length === 0 &&
    !stale &&
    !p.entry &&
    !kind
  return (
    <section className="balance" aria-label="Balance">
      <div className="figure-row">
        <TokenIcon size={40} />
        <h2 className="balance-amount">
          {shownBalance ? displayUnits(shownBalance.units) : '—'} <small>demoUSD</small>
        </h2>
      </div>
      <div className="balance-meta">
        <span>
          {balance
            ? `Last confirmed at block ${balance.block}.`
            : shownBalance
              ? `Confirmed at block ${shownBalance.block}. Updating…`
              : 'Waiting for a finalized balance.'}
        </span>
        {stale && <Badge tone="warning">Showing last known data</Badge>}
        {moving > 0 && <Badge tone="accent">{moving} pending</Badge>}
      </div>
      {!kind && renderQuickActions(wallet, grant, select)}
      {empty && !grant && (
        <div className="balance-empty">
          <p>Your wallet is empty.</p>
          <Button variant="primary" icon="deposit" onClick={() => select('deposit')}>
            Make a deposit
          </Button>
        </div>
      )}
    </section>
  )
}

function renderNotFound(select: (view: View) => void) {
  return (
    <section className="card stack not-found" aria-labelledby="not-found">
      <h2 id="not-found" className="card-title">
        This page doesn’t exist.
      </h2>
      <p className="muted">Check the address, or go back to your wallet.</p>
      <div className="button-row">
        <Button variant="primary" icon="home" onClick={() => select('overview')}>
          Go to overview
        </Button>
      </div>
    </section>
  )
}

function renderSignupReminder(dismissSignup: () => void) {
  return (
    <aside className="callout" aria-label="Recovery reminder">
      <p>Keep your passkey available. Wallet recovery is not available yet.</p>
      <Button
        variant="ghost"
        className="btn-square btn-close"
        aria-label="Dismiss recovery reminder"
        onClick={() => {
          dismissSignup()
          revealView('overview')
        }}
      >
        <Icon name="close" />
      </Button>
    </aside>
  )
}

function renderDeclined(p: Payments, panel: PanelState, kind: Kind, onPayFee: () => void) {
  if (!p.declined || kind !== p.declined.terms.kind || p.entry) return null

  if (panel.canCreate || p.busy) {
    return (
      <SponsorDeclined
        declined={p.declined}
        busy={p.busy}
        payFee={onPayFee}
        decline={p.decline}
      />
    )
  }

  return (
    <div className="card stack">
      <p>Sponsorship declined. A wallet-paid payment cannot be prepared now.</p>
      <Button onClick={p.decline}>Dismiss</Button>
    </div>
  )
}

function useWalletDetails(
  p: Payments,
  route: ReturnType<typeof useRoute>,
  current: View | null,
  narrow: boolean,
) {
  const [selection, setSelection] = useState<Selection | null>(null)
  const opener = useRef<Element | null>(null)

  // The entry whose details take focus when they next mount: set when the user opens an entry
  // (or when a layout change removes details holding focus), consumed by that mount. Without it
  // a narrow receipt that remounts as its tab returns would pull focus off the tab.
  const focusClaim = useRef<string | null>(null)

  // Details named by the URL (a link, Back or Forward) open; leaving them in history closes them.
  const linked = route.page === 'wallet' && current !== 'settings' ? route.details : null
  useEffect(() => {
    if (linked && !(selection?.kind === 'operation' && selection.id === linked)) {
      setSelection({ key: `op:${linked}`, kind: 'operation', id: linked })
      void p.open(linked)
    } else if (!linked && selection?.kind === 'operation') {
      setSelection(null)
      p.dismiss()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only the URL drives this
  }, [linked])

  const shown =
    selection && (selection.kind === 'movement' || p.detail?.id === selection.id ? selection : null)

  const closeDetails = () => {
    setSelection(null)
    p.dismiss()

    // Opened from this page: Back is the way out. Opened by a link: drop it from the URL.
    if (current && route.page === 'wallet' && route.details) {
      if (entryState().details === route.details) history.back()
      else navigate(withDetails(current, null), { replace: true })
    }
  }

  // Selecting the open entry again collapses it; focus stays on the control the user pressed.
  const choose = (next: Selection, from: HTMLElement) => {
    if (shown?.key === next.key) return closeDetails()

    opener.current = from
    focusClaim.current = next.key
    setSelection(next)

    // Details this page opened sit on one history entry: switching to other details replaces it,
    // so Back (or closing) leaves details entirely. A movement has no URL of its own.
    const open = route.page === 'wallet' ? route.details : null
    const ours = !!open && entryState().details === open

    if (next.kind === 'operation') {
      void p.open(next.id)

      if (current)
        navigate(withDetails(current, next.id), { replace: ours, state: { details: next.id } })
    } else {
      p.dismiss()

      if (current && open) navigate(withDetails(current, null), { replace: true })
    }
  }

  // A narrow receipt lives under its row; paging away from that row closes it.
  const page = (move: () => void) => () => {
    if (narrow) closeDetails()

    move()
  }

  return [shown, linked, opener, focusClaim, closeDetails, choose, page] as const
}

function useWalletNavigation(
  p: Payments,
  current: View | null,
  finished: boolean,
  closeFinished: () => Promise<void>,
  submitted: RefObject<{ kind: Kind; followFocus: boolean } | null>,
  discard: (k: Kind) => void,
) {
  const focusRequest = useRef(false)
  const previous = useRef(current)

  // The legacy /#activity link becomes the Activity path, without a new history entry.
  useEffect(() => {
    if (location.pathname === '/' && location.hash === '#activity')
      navigate(href('activity'), { replace: true })
  }, [])

  // A new view: the user's own choice moves focus into it; Back and Forward restore where the
  // page was scrolled and announce the view by its heading.
  useLayoutEffect(() => {
    const left = previous.current
    previous.current = current

    if (left === current) return

    if (focusRequest.current) {
      scrollTo(0, 0)

      if (current) revealView(current)
    } else {
      scrollTo(0, entryState().scroll ?? 0)
      document.querySelector<HTMLElement>('.topbar h1')?.focus({ preventScroll: true })
    }

    focusRequest.current = false
  }, [current])

  useEffect(() => {
    if (finished && p.entry && current !== p.entry.terms.kind) void closeFinished()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- closes once per change of these
  }, [finished, current, p.busy, p.entry])

  // A bound submit consumes its own draft, even if the user is now editing another kind.
  // A refusal restores the draft. Only continue focus if its control disappeared in this panel.
  useLayoutEffect(() => {
    const submit = submitted.current

    if (!submit || (!p.entry && p.busy)) return

    const original = p.entry?.terms.kind === submit.kind ? p.entry : null

    if (
      !original?.id &&
      submit.followFocus &&
      current === submit.kind &&
      document.activeElement === document.body
    )
      reveal(original ? '.operation h2 @ .operation' : focusTarget(current))

    if (!p.busy) submit.followFocus = false

    if (original?.id) discard(submit.kind)

    if (original?.id || (!original && !p.busy)) submitted.current = null
  }, [current, p.entry, p.busy, submitted, discard])

  useEffect(() => {
    document.title = `${current ? titles[current] : 'Page not found'} – demoUSD`
  }, [current])

  // Navigation claims focus for one render only, never for a later response.
  return (next: View) => {
    if (submitted.current) submitted.current.followFocus = false

    if (next === current) {
      revealView(next)
      return
    }

    focusRequest.current = true
    navigate(href(next))
  }
}

function renderMoneyControls(
  wallet: Identity,
  manifest: Deployment,
  p: Payments,
  current: Exclude<View, 'settings'>,
  kind: Kind | null,
  panel: PanelState,
  grant: Grant | null,
  finished: boolean,
  select: (view: View) => void,
  drafts: RefObject<Partial<Record<Kind, Draft>>>,
  discard: (k: Kind) => void,
  submitted: RefObject<{ kind: Kind; followFocus: boolean } | null>,
  closeFinished: () => Promise<void>,
  delivery: Delivery,
) {
  const restricted = !!grant && (kind === 'deposit' || kind === 'redemption')
  const canCreate = panel.canCreate && !p.declined && !restricted
  const savedHere = !!panel.saved && (kind !== null || (current === 'overview' && !finished))
  const blocked = restricted
    ? 'Only sponsored sends are available during recovery.'
    : kind && !canCreate
      ? blockedReason(p, kind, panel.resolved)
      : ''
  const openEntry = p.entry && !panel.resolved ? p.entry.terms.kind : null
  const cancelSaved = async () => {
    const saved = panel.saved!
    const k = saved.terms.kind
    const before = drafts.current[k]
    drafts.current = { ...drafts.current, [k]: draftOf(saved.terms) }

    if (!(await p.cancel())) {
      drafts.current = { ...drafts.current, [k]: before }
      return
    }

    if (current === k) requestAnimationFrame(() => reveal(focusTarget(k)))
  }

  return (
    <>
      {savedHere &&
        panel.saved &&
        renderSavedInstruction(
          panel.saved,
          panel.op,
          p,
          manifest,
          delivery,
          cancelSaved,
          kind && finished
            ? async () => {
                await closeFinished()
                requestAnimationFrame(() => reveal(focusTarget(kind)))
              }
            : undefined,
        )}
      {kind && <PendingInstructions pending={panel.pending} />}
      {kind &&
        renderDeclined(p, panel, kind, () => {
          if (!panel.canCreate) return

          submitted.current = { kind, followFocus: true }
          void p.payFee()
        })}
      {kind && !panel.saved && (
        <PaymentForm
          key={kind}
          kind={kind}
          busy={!canCreate}
          blocked={blocked}
          own={wallet.address}
          available={p.snapshot?.finalized?.units}
          draft={drafts.current[kind]}
          onDraft={(draft) => {
            drafts.current = { ...drafts.current, [kind]: draft }
          }}
          openBlocking={openEntry && openEntry !== kind ? () => select(openEntry) : undefined}
          back={() => {
            discard(kind)
            select('overview')
          }}
          commit={async (terms) => {
            if (!canCreate) return

            if (panel.resolved) await p.close()

            submitted.current = { kind, followFocus: true }
            await p.create(terms)
          }}
        />
      )}
    </>
  )
}

function renderDashboard(
  wallet: Identity,
  manifest: Deployment,
  expire: (reason?: 'signing') => void,
  p: Payments,
  current: Exclude<View, 'settings'>,
  kind: Kind | null,
  grant: Grant | null,
  dismissSignup: (() => void) | null,
  select: (view: View) => void,
  narrow: boolean,
  detailsView: ReturnType<typeof useWalletDetails>,
  delivery: Delivery,
  controls: ReactNode,
) {
  const [shown, linked, opener, focusClaim, closeDetails, choose, page] = detailsView
  const details =
    shown && renderEntryDetails(shown, p.detail, manifest, closeDetails, opener, focusClaim)
  return (
    <div className={cn('dashboard', details && !narrow && 'has-details')}>
      <div className="stack">
        {current !== 'activity' &&
          current !== 'receive' &&
          renderBalance(wallet, p, kind, grant, select)}
        {current === 'overview' && dismissSignup && renderSignupReminder(dismissSignup)}
        {controls}
        {current === 'receive' && <Receive wallet={wallet} manifest={manifest} expire={expire} />}
        {current !== 'receive' && (
          <Activity
            snapshot={p.snapshot}
            entry={p.entry}
            op={p.op}
            m={manifest}
            loading={p.loading}
            delivery={delivery}
            select={choose}
            selected={shown?.key ?? null}
            inline={narrow ? details : null}
            history={p.history}
            linked={linked ? `op:${linked}` : null}
            titled={current !== 'activity'}
            pager={{ older: page(p.older), newer: page(p.newer), newest: page(p.newest) }}
          />
        )}
      </div>
      <section className="inspector" aria-label="Wallet details">
        <p className={details ? 'sr-only' : 'aside-status'} role="status">
          {p.detailNote}
        </p>
        {!narrow && details}
      </section>
    </div>
  )
}

type WalletProps = {
  wallet: Identity
  manifest: Deployment
  expire: (reason?: 'signing') => void
  account: Account
  notice: ReactNode
  dismissSignup: (() => void) | null
}

function renderProfile(wallet: Identity, manifest: Deployment, grant: Grant | null) {
  return (
    <Profile
      address={wallet.address}
      enrollment={
        !grant && wallet.signing?.phase !== 'promoted' ? (
          <ProfileRecovery
            key={wallet.id}
            wallet={wallet.address}
            token={manifest.token}
            enrolled={!!wallet.signing && wallet.signing.phase !== 'primitive'}
          />
        ) : undefined
      }
    />
  )
}

export function Wallet({
  wallet,
  manifest,
  expire,
  account,
  notice,
  dismissSignup,
}: WalletProps) {
  const p = usePayments(wallet, manifest, expire)
  const route = useRoute()
  const current: View | null = route.page === 'wallet' ? route.view : null
  const drafts = useRef<Partial<Record<Kind, Draft>>>({})
  const narrow = useNarrow()
  const [checking, setChecking] = useState(false)
  const [hiddenNote, hideNote] = useState('')
  const note = p.note && p.note !== hiddenNote ? p.note : ''
  const kind =
    current === 'transfer' || current === 'deposit' || current === 'redemption' ? current : null
  const panel = moneyPanel(kind ?? p.entry?.terms.kind ?? 'deposit', p)
  const grant = p.signing?.phase === 'limited' ? p.signing : null
  const submitted = useRef<{ kind: Kind; followFocus: boolean } | null>(null)
  const finished = !!p.entry && panel.resolved
  const discard = (k: Kind) => {
    drafts.current = { ...drafts.current, [k]: undefined }
  }
  const closeFinished = async () => {
    if (!finished || p.busy) return

    await p.close()
  }
  const detailsView = useWalletDetails(p, route, current, narrow)
  const select = useWalletNavigation(p, current, finished, closeFinished, submitted, discard)
  const delivery = useDelivery(p)
  useEffect(() => setChecking(false), [p.snapshot, p.note])

  return (
    <Shell
      title={current ? titles[current] : 'Page not found'}
      account={account}
      notice={renderNoticeBar(note, hideNote, grant, notice)}
      nav={<WalletNav current={current} go={select} limited={!!grant} />}
      status={renderSyncStatus(p, checking, () => {
        setChecking(true)
        void p.refresh()
      })}
    >
      {current === null
        ? renderNotFound(select)
        : current === 'settings'
          ? renderProfile(wallet, manifest, grant)
          : renderDashboard(
              wallet, manifest, expire, p, current, kind, grant, dismissSignup, select, narrow,
              detailsView, delivery,
              renderMoneyControls(
                wallet, manifest, p, current, kind, panel, grant, finished, select, drafts,
                discard, submitted, closeFinished, delivery,
              ),
            )}
    </Shell>
  )
}

/** The wallet's destinations as real links: Back, Forward and new tabs all work. */
function moneyActions(limited: boolean) {
  return limited ? actions.filter((a) => a.view === 'transfer' || a.view === 'receive') : actions
}

export function WalletNav({
  current,
  go,
  limited = false,
}: {
  current: View | null
  go: (view: View) => void
  limited?: boolean
}) {
  const item = (view: View, label: string, icon: IconName) => (
    <li key={view}>
      <a
        className="nav-item"
        href={href(view)}
        aria-current={current === view ? 'page' : undefined}
        onClick={(event) => followLink(event, () => go(view))}
      >
        <Icon name={icon} />
        {label}
      </a>
    </li>
  )
  return (
    <nav className="nav" aria-label="Wallet">
      <ul className="nav-list">
        {item('overview', 'Overview', 'home')}
        {item('activity', 'Activity', 'activity')}
        {item('settings', 'Profile', 'shield')}
      </ul>
      <ul className="nav-list nav-money">
        {moneyActions(limited).map((a) => item(a.view, a.label, a.icon))}
      </ul>
    </nav>
  )
}

/** One line of guidance for a saved instruction's state. Never implies settlement early. */
function guidance(kind: Kind, op: Operation) {
  switch (op.state) {
    case 'funded':
      return 'Bank credit recorded. Tokens arrive once the mint is final.'
    case 'queued':
    case 'submitted':
      return kind === 'deposit'
        ? 'Minting. Tokens arrive once it is final.'
        : 'Signed. Your balance updates after finality.'
    case 'burned':
      return 'Burned. The bank payout is pending; do not redeem again.'
    case 'failed':
    case 'expired':
      return kind === 'deposit'
        ? 'The mint did not complete. Your bank credit stays recorded; do not deposit again.'
        : 'Not sent. Your balance did not change.'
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

function renderSavedBody(
  entry: NonNullable<Payments['entry']>,
  op: Operation | null,
  p: Payments,
  manifest: Deployment,
  delivery: Delivery,
  cancel: () => void,
) {
  const message = op && guidance(entry.terms.kind, op)
  const awaiting = entry.handedOff && (!op || op.state === 'prepared')
  return (
    <>
      {entry.id ? (
        <>
          <p className="operation-id-label">ID</p>
          <p className="mono">{entry.id}</p>
        </>
      ) : (
        <p className="mono sr-only">Request key: {entry.key}</p>
      )}
      {/* Only a delivery this tab cannot account for is uncertain; its own is in progress. */}
      {awaiting &&
        (delivery ? (
          <p className="operation-message">
            {delivery === 'sending' ? 'Sending signature.' : 'Signature sent. Checking status.'}
          </p>
        ) : (
          renderWarning('Signature delivery is uncertain. Do not sign again.')
        ))}
      {op && (
        <>
          {op.state === 'prepared' && !entry.handedOff && (
            <PaymentReview
              op={op}
              manifest={manifest}
              disabled={!p.ready || p.busy}
              key={op.id}
              sessionSigning={p.sessionSigning}
              onSign={p.sign}
              onCancel={cancel}
              available={p.snapshot?.finalized?.units}
            />
          )}
          {op.state === 'unknown' &&
            renderWarning('Outcome not confirmed yet. Do not pay again; Demo Issuer is reconciling it.')}
          {message && <p className="operation-message">{message}</p>}
          <Receipt op={op} m={manifest} />
        </>
      )}
      {!entry.id && !p.busy && (
        <p className="operation-message">
          Not confirmed yet. Use “Check status” to recover this request.
        </p>
      )}
    </>
  )
}

function renderSavedInstruction(
  entry: NonNullable<Payments['entry']>,
  op: Operation | null,
  p: Payments,
  manifest: Deployment,
  delivery: Delivery,
  cancel: () => void,
  dismiss: (() => void) | undefined,
) {
  const kind = entry.terms.kind
  const held = op?.receipt?.delivery?.outcome === 'held'

  // This tab is creating the request right now: it is submitting, not being recovered.
  const submitting = !entry.id && p.busy
  return (
    <section className="card operation" aria-label="Saved instruction">
      <div className="operation-head">
        <span className="avatar avatar-accent">
          <Icon name={kindIcon[kind]} />
        </span>
        <h2 className="operation-title" tabIndex={-1}>
          {kindLabel[kind]} {termsAmount(entry.terms)}
        </h2>
        <Badge live tone={!op ? 'neutral' : held ? 'warning' : tones[op.state]}>
          {submitting ? 'Submitting' : savedStatus(entry, op, delivery)}
        </Badge>
        {dismiss && (
          <Button
            variant="ghost"
            size="sm"
            className="btn-square btn-close operation-dismiss"
            aria-label="Dismiss receipt"
            onClick={dismiss}
          >
            <Icon name="close" />
          </Button>
        )}
      </div>
      <Steps
        kind={kind}
        state={op?.state ?? null}
        handedOff={entry.handedOff}
        held={held}
        delivery={delivery}
      />
      {renderSavedBody(entry, op, p, manifest, delivery, cancel)}
    </section>
  )
}

/** The open receipt for one history entry: an owner's operation or a single chain movement. */
function renderEntryDetails(
  selection: Selection,
  op: Operation | null,
  manifest: Deployment,
  close: () => void,
  opener: RefObject<Element | null>,
  focusClaim: RefObject<string | null>,
) {
  const frame = { entry: selection.key, close, opener, focusClaim }

  if (selection.kind === 'movement') {
    const a = selection.movement
    return (
      <DetailsFrame label="Movement details" title={movementTitle(a)} {...frame}>
        <dl className="facts">
          <Fact label={a.direction === 'incoming' ? 'From' : 'To'} mono>
            <ExplorerLink value={a.counterparty} />
          </Fact>
          <Fact label="Finalized block">{String(a.block)}</Fact>
          <Fact label="Log index">{String(a.logIndex)}</Fact>
          <Fact label="Transaction" mono>
            <Hex value={a.hash} />
          </Fact>
        </dl>
        <CopyButton
          value={a.hash}
          label="Copy transaction hash"
          copied="Transaction hash copied."
          failed="Select and copy the full hash."
        />
        <p className="field-hint">
          No request of this wallet is proven to have made this movement.
        </p>
        <ExplorerLink kind="tx" value={a.hash} className="link-external">
          View on Tempo Explorer
          <Icon name="external" className="icon-sm" />
        </ExplorerLink>
      </DetailsFrame>
    )
  }

  const mismatch = 'Details for a different operation.'
  requireThat(op !== null, mismatch)
  requireThat(op.id === selection.id, mismatch)
  return (
    <DetailsFrame
      label="Operation details"
      title={`${kindLabel[op.terms.kind]} ${termsAmount(op.terms)}`}
      {...frame}
    >
      {renderOperationFacts(op, manifest)}
    </DetailsFrame>
  )
}

function useDetailsFocus(
  entry: string,
  opener: RefObject<Element | null>,
  focusClaim: RefObject<string | null>,
  card: RefObject<HTMLElement | null>,
  heading: RefObject<HTMLHeadingElement | null>,
  returnFocus: RefObject<boolean>,
  shownEntry: RefObject<string>,
) {
  // Take focus once per claim, and only if the user is still where they asked for these details
  // (WebKit leaves focus on the row's container or the body): a slow response must not pull
  // focus out of a field, and a narrow receipt reappearing with its tab must not take the tab's.
  useEffect(() => {
    if (focusClaim.current !== entry) return

    focusClaim.current = null
    const active = document.activeElement
    const source = opener.current
    const kept =
      !active ||
      active === document.body ||
      active === source ||
      active.contains(source) ||
      !!card.current?.contains(active)

    // Wide: beside the list, revealed with the least movement. Stacked: under its row, its top
    // brought to the top of the screen (below the phone header's scroll padding), so the heading
    // and as much of the card as fits show; 'nearest' would leave a short card wherever it fell.
    if (kept) {
      const stacked = matchMedia(narrowQuery).matches
      heading.current?.focus({ preventScroll: true })
      card.current?.scrollIntoView({ block: stacked ? 'start' : 'nearest' })
    }
  }, [entry, opener, focusClaim, card, heading])

  // Removed without a close while holding focus (a resize moved the receipt, or its row's tab
  // was hidden): claim focus back for this entry's next mount. Runs before the DOM removal.
  useLayoutEffect(
    () => () => {
      const active = document.activeElement

      if (!returnFocus.current && !!active && !!card.current?.contains(active)) {
        focusClaim.current = shownEntry.current
      }
    },
    [focusClaim, card, returnFocus, shownEntry],
  )
}

function DetailsFrame({
  label,
  title,
  entry,
  close,
  opener,
  focusClaim,
  children,
}: {
  label: string
  title: string

  /** The entry these details belong to; a new entry takes focus again. */
  entry: string
  close: () => void

  /** The control that asked for these details, recorded at click time. */
  opener: RefObject<Element | null>

  /** The entry whose details may take focus on their next mount (see Wallet). */
  focusClaim: RefObject<string | null>
  children: ReactNode
}) {
  const heading = useRef<HTMLHeadingElement>(null)
  const card = useRef<HTMLElement>(null)
  const returnFocus = useRef(false)
  const shownEntry = useRef(entry)
  shownEntry.current = entry
  const dismiss = useRef<(how: DetailsClose) => void>(close)
  dismiss.current = (how: DetailsClose) => {

    // Escape must not pull focus away from where the user has since moved (e.g. a form field);
    // the Close button always goes back, wherever WebKit left focus on the click.
    const active = document.activeElement
    const focus: FocusAtClose =
      !active || active === document.body
        ? 'nowhere'
        : card.current?.contains(active)
          ? 'details'
          : 'elsewhere'
    returnFocus.current = returnsFocus(how, focus)
    close()
  }

  useDetailsFocus(entry, opener, focusClaim, card, heading, returnFocus, shownEntry)

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) dismiss.current('escape')
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  // Closing by the user returns focus to the opener (or the list if it is now hidden). Focus a
  // removal claimed but no remount took (a narrow receipt whose tab is hidden) goes to the list.
  useEffect(
    () => () => {
      if (returnFocus.current) {
        const source = opener.current
        focusList(
          source instanceof HTMLElement && source.isConnected && !source.closest('[hidden]')
            ? source
            : null,
        )
        return
      }

      const claimed = shownEntry.current

      if (focusClaim.current !== claimed) return

      // Mount effects of the same commit run first; a remount there has consumed the claim.
      queueMicrotask(() => {
        if (focusClaim.current !== claimed) return

        focusClaim.current = null
        const active = document.activeElement

        if (!active || active === document.body) focusList(null)
      })
    },
    [opener, focusClaim],
  )

  return (
    <section ref={card} id={detailsId} className="card details" aria-label={label}>
      <div className="details-head">
        <h2 ref={heading} tabIndex={-1}>
          {title}
        </h2>
        <Button
          variant="ghost"
          size="sm"
          className="btn-square btn-close"
          aria-label="Close details"
          onClick={() => dismiss.current('button')}
        >
          <Icon name="close" />
        </Button>
      </div>
      {children}
    </section>
  )
}

function renderOperationFacts(op: Operation, manifest: Deployment) {
  const { terms } = op
  const held = op.receipt?.delivery?.outcome === 'held'
  return (
    <>
      <div>
        <Badge tone={held ? 'warning' : tones[op.state]}>{labels[op.state]}</Badge>
      </div>
      <p className="mono">{op.id}</p>
      {op.state !== 'finalized' && (
        <dl className="facts">
          <Fact label="Amount">{termsAmount(terms)}</Fact>
          {terms.kind === 'transfer' ? (
            <Fact label="Recipient" mono>
              <ExplorerLink value={terms.recipient} />
            </Fact>
          ) : (
            <Fact label="Bank account">{accountLabel(terms.alias)}</Fact>
          )}
        </dl>
      )}
      <Receipt op={op} m={manifest} />
    </>
  )
}
