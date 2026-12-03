import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { zeroAddress } from 'viem'
import type { Deployment } from '../deployment'
import { Badge, Button, Fact, Hex, Icon, cn } from '../design'
import { ExplorerLink } from '../ui/ExplorerLink'
import { narrowQuery } from '../ui/useNarrow'
import { kindAmount, kindIcon, kindLabel, termsAmount, tones, type Delivery } from '../ui/status'
import { terminal, type Operation, type State } from './api'
import {
  arrivals,
  historyPageSize,
  initialHistory,
  maxHistoryCursors,
  newerCursor,
  olderCursor,
  type HistoryItem,
  type HistoryMovement,
  type HistoryRequest,
  type HistoryView,
} from './history'
import type { Entry } from './journal'
import type { DisplaySnapshot } from './paymentSession'
import { accountLabel, displayUnits } from './terms'

export const labels: Record<State, string> = {
  prepared: 'Awaiting signature',
  funded: 'Bank credit recorded, mint pending',
  queued: 'Queued for submission',
  submitted: 'Submitted, awaiting finality',
  burned: 'Burned, payout pending',
  unknown: 'Outcome uncertain, reconciling',
  finalized: 'Finalized',
  failed: 'Failed, not settled',
  expired: 'Expired',
}

/** The saved instruction's status; `delivery` is this tab's own signature request (status.tsx). */
export function savedStatus(entry: Entry, op: Operation | null, delivery: Delivery = null) {
  const awaiting = entry.handedOff && (!op || op.id !== entry.id || op.state === 'prepared')

  if (awaiting && delivery === 'sending') return 'Sending signature'

  if (awaiting && delivery === 'sent') return 'Signature sent, checking status'

  if (!op || op.id !== entry.id) return 'Checking status'

  if (entry.handedOff && op.state === 'prepared') return 'Checking signature delivery'

  return labels[op.state]
}

/**
 * What the receipt's total is, in the words of the evidence: tokens issued by a mint, credited
 * or held by a transfer, burned by a redemption. A redemption's total is the burn; its bank
 * payout is evidenced by the bank receipt line, never by this figure.
 */
function totalLabel(kind: Operation['terms']['kind'], held: boolean) {
  if (kind === 'deposit') return 'Issued'

  if (kind === 'redemption') return 'Burned'

  return held ? 'Held' : 'Credited'
}

function renderDeliveryFacts(
  delivery: NonNullable<NonNullable<Operation['receipt']>['delivery']>,
  held: boolean,
) {
  return (
    <>
      {delivery.master !== delivery.entered && (
        <Fact label="Resolved master" mono>
          <ExplorerLink value={delivery.master} />
        </Fact>
      )}
      <Fact label={held ? 'Actual holding address' : 'Actual credited address'} mono>
        <ExplorerLink value={delivery.actualAddress} />
      </Fact>
      {delivery.outcome === 'held' && (
        <>
          <Fact label="Claim authority (not a destination)" mono>
            <ExplorerLink value={delivery.claimAuthority} />
          </Fact>
          <Fact label={`Guard receipt (log ${String(delivery.logIndex)})`}>
            <details>
              <summary>View receipt bytes</summary>
              <code>{delivery.receipt}</code>
            </details>
          </Fact>
        </>
      )}
    </>
  )
}

function receiptHeading(kind: Operation['terms']['kind'], held: boolean) {
  if (held) return 'Delivery held by ReceivePolicyGuard'

  if (kind === 'deposit') return 'Deposit issued'

  return kind === 'transfer' ? 'Transfer credited' : 'Redemption paid'
}

function renderReceiptFacts(op: Operation, r: NonNullable<Operation['receipt']>, held: boolean) {
  return (
    <dl className="facts">
      <Fact
        label={op.terms.kind === 'transfer' ? 'Entered recipient' : 'Bank account'}
        mono={op.terms.kind === 'transfer'}
      >
        {op.terms.kind === 'transfer' ? (
          <ExplorerLink value={op.terms.recipient} />
        ) : (
          accountLabel(op.terms.alias)
        )}
      </Fact>
      {r.delivery && renderDeliveryFacts(r.delivery, held)}
      {r.bankReceipt && <Fact label="Bank receipt">{r.bankReceipt}</Fact>}
      <Fact label="Actual fee">
        {displayUnits(r.feeUnits)} {r.feeSymbol}
      </Fact>
      <Fact label="Fee token" mono>
        <ExplorerLink value={r.feeToken} />
      </Fact>
      {/* Plain wrapping text, not an elided Hex: reading stays "Demo Issuer 0x…" in every engine. */}
      <Fact label="Fee payer">
        {r.payer.toLowerCase() === op.owner.toLowerCase() ? 'You' : 'Demo Issuer'}{' '}
        <ExplorerLink className="mono" value={r.payer}>
          {r.payer}
        </ExplorerLink>
      </Fact>
      <Fact label="Reference" mono>
        <Hex value={r.ref} />
      </Fact>
      <Fact label="Finalized block">{String(r.block)}</Fact>
    </dl>
  )
}

/**
 * A finalized operation's receipt sheet. `dismiss`, when given, adds an icon-only `Dismiss
 * receipt` button in the sheet's top right: it hides this view only, never the operation.
 */
export function Receipt({
  op,
  dismiss,
}: {
  op: Operation
  m: Deployment
  dismiss?: (() => void) | undefined
}) {
  const r = op.receipt

  if (!r || op.state !== 'finalized') return null

  if (op.terms.kind !== 'redemption' && !r.delivery) {
    return <p role="status">Awaiting matched delivery evidence.</p>
  }

  const held = r.delivery?.outcome === 'held'
  return (
    <div className="receipt">
      {dismiss && (
        <Button
          variant="ghost"
          size="sm"
          className="btn-square receipt-dismiss"
          aria-label="Dismiss receipt"
          onClick={dismiss}
        >
          <Icon name="close" />
        </Button>
      )}
      <div className="receipt-head">
        <span className={cn('avatar', held ? 'avatar-warning' : 'avatar-success')}>
          <Icon name={held ? 'alert' : 'check'} />
        </span>
        <h3>{receiptHeading(op.terms.kind, held)}</h3>
      </div>
      {renderReceiptFacts(op, r, held)}
      <div className="receipt-total">
        <span className="figure-label">{totalLabel(op.terms.kind, held)}</span>
        <p className="figure">
          {displayUnits(r.units)} <small>demoUSD</small>
        </p>
      </div>
      <ExplorerLink kind="tx" value={r.hash} className="link-external">
        View on Tempo Explorer
        <Icon name="external" className="icon-sm" />
      </ExplorerLink>
    </div>
  )
}

/** The entry whose receipt the user opened: an owner's request or one chain movement. */
export type Selection =
  | { key: string; kind: 'operation'; id: string }
  | { key: string; kind: 'movement'; movement: HistoryMovement }

/** The receipt region's id; a row that opened it names it with aria-controls. */
export const detailsId = 'entry-details'

type ActivityProps = {
  snapshot: DisplaySnapshot | null
  entry: Entry | null
  op: Operation | null
  m: Deployment

  /** Open or collapse an entry's receipt; `from` is the control the user activated. */
  select: (selection: Selection, from: HTMLElement) => void

  /** Key of the entry whose receipt is open. */
  selected?: string | null

  /** On narrow screens, the open receipt, rendered directly after its row. */
  inline?: ReactNode

  /** The first snapshot is still loading (as opposed to unavailable). */
  loading?: boolean

  /** This tab's own signature delivery for the saved instruction (status.tsx). */
  delivery?: Delivery

  history?: HistoryView
  pager?: { older: () => void; newer: () => void; newest: () => void }

  /** Show the section's own "Activity" heading (false on the Activity view, which has it). */
  titled?: boolean

  /** The entry whose details a link (the URL) opened. */
  linked?: string | null
}

function ActivityTabs({
  selected,
  select,
  prefix,
  pending,
}: {
  selected: number
  select: (index: number) => void
  prefix: string
  pending: number
}) {
  const tabs = useRef<(HTMLButtonElement | null)[]>([])
  return (
    <div className="tabs tabs-fill" role="tablist" aria-label="Wallet activity">
      {['Pending work', 'Transaction history'].map((name, index) => (
        <button
          key={name}
          type="button"
          role="tab"
          className="tab"
          id={`${prefix}-tab-${index}`}
          aria-controls={`${prefix}-panel-${index}`}
          aria-selected={selected === index}
          tabIndex={selected === index ? 0 : -1}
          ref={(button) => {
            tabs.current[index] = button
          }}
          onClick={() => select(index)}
          onKeyDown={(event) => {
            let next: number

            if (event.key === 'Home') next = 0
            else if (event.key === 'End') next = 1
            else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') next = 1 - index
            else return

            event.preventDefault()
            select(next)
            tabs.current[next]?.focus()
          }}
        >
          {name}
          {index === 0 && pending > 0 && (
            <>
              <span className="tab-count" aria-hidden="true">
                {pending}
              </span>
              <span className="sr-only"> ({pending} open)</span>
            </>
          )}
        </button>
      ))}
    </div>
  )
}

function counterparty(a: HistoryMovement, m: Deployment) {
  if (a.counterparty === zeroAddress)
    return a.direction === 'incoming' ? 'Minted by Demo Issuer' : 'Burned'

  if (a.counterparty === m.controller) return 'Redeemed through the Demo Issuer controller'

  return (
    <span className="activity-peer">
      {a.direction === 'incoming' ? 'From ' : 'To '}
      <ExplorerLink className="mono" value={a.counterparty} />
    </span>
  )
}

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

/** One date format everywhere: the viewer's own locale and time zone. */
export const when = (at: Date | string) => dateTime.format(new Date(at))

export const movementTitle = (a: HistoryMovement) =>
  `${a.direction === 'incoming' ? 'Received' : 'Sent'} ${displayUnits(a.units)} demoUSD`

type RowRequest = Omit<HistoryRequest, 'createdAt'> & { createdAt?: string }
type Row = { key: string; request: RowRequest | null; movement: HistoryMovement | null }

function renderEntryEnd(
  request: RowRequest | null,
  movement: HistoryMovement | null,
  title: string,
  fresh: boolean | undefined,
  control: { 'aria-expanded': boolean; 'aria-controls': string | undefined },
  toggle: (from: HTMLElement) => void,
) {
  return (
    <div className="activity-end">
      {fresh && <span className="activity-new">New</span>}
      {request ? (
        <Badge tone={tones[request.state]}>{labels[request.state]}</Badge>
      ) : (
        <>
          <Button
            variant="link"
            {...control}
            aria-label={`Details, ${title}, block ${movement!.block}, log ${movement!.logIndex}`}
            onClick={(e) => toggle(e.currentTarget)}
          >
            Details
          </Button>
          <ExplorerLink kind="tx" value={movement!.hash} className="btn btn-link">
            View transaction
            <Icon name="external" className="icon-sm" />
          </ExplorerLink>
        </>
      )}
    </div>
  )
}

/**
 * One entry. A linked request reads as its movement and keeps its status and full ID button;
 * a request without a movement shows its request time; a movement alone links to the explorer.
 */
function EntryRow({
  row,
  m,
  open,
  fresh,
  select,
  inline,
}: {
  row: Row
  m: Deployment
  open: boolean
  fresh?: boolean
  select: ActivityProps['select']
  inline?: ReactNode
}) {
  const { request: r, movement: a } = row
  const title = a ? movementTitle(a) : `${kindLabel[r!.kind]} ${kindAmount(r!.kind, r!.units)}`
  const toggle = (from: HTMLElement) =>
    select(
      r
        ? { key: row.key, kind: 'operation', id: r.id }
        : { key: row.key, kind: 'movement', movement: a! },
      from,
    )
  const control = { 'aria-expanded': open, 'aria-controls': open ? detailsId : undefined }
  const tone = r ? `avatar-${tones[r.state]}` : a!.direction === 'incoming' && 'avatar-success'
  return (
    <>
      <div className={cn('activity-row', open && 'is-open')} data-entry={row.key}>
        <span className={cn('avatar', tone)}>
          <Icon name={r ? kindIcon[r.kind] : a!.direction === 'incoming' ? 'receive' : 'send'} />
        </span>
        <div className="activity-main">
          <strong>{title}</strong>
          {a ? (
            <span className="activity-meta">
              <span>{counterparty(a, m)}</span> <span>Block {String(a.block)}</span>
            </span>
          ) : (
            r?.createdAt && <span className="activity-meta">Requested {when(r.createdAt)}</span>
          )}
          {r && (
            <span className="activity-meta activity-id">
              <Button variant="link" {...control} onClick={(e) => toggle(e.currentTarget)}>
                {r.id}
              </Button>
            </span>
          )}
        </div>
        {renderEntryEnd(r, a, title, fresh, control, toggle)}
      </div>
      {open && inline && <div className="activity-inline">{inline}</div>}
    </>
  )
}

function renderEmpty(icon: 'clock' | 'activity', children: string, action?: ReactNode) {
  return (
    <div className="activity-empty">
      <Icon name={icon} className="icon-sm" />
      <p>{children}</p>
      {action}
    </div>
  )
}

// The saved instruction stays in pending work until its own operation is terminal.
const savedOpen = (entry: Entry | null, op: Operation | null): entry is Entry =>
  !!entry && !(op && op.id === entry.id && terminal(op.state))

export type PanelProps = ActivityProps & { showHistory: () => void; active: boolean }

function PendingWork({
  snapshot,
  entry,
  op,
  loading,
  delivery = null,
  showHistory,
  ...rest
}: PanelProps) {
  const pending = (snapshot?.pending ?? []).filter((p) => p.id !== entry?.id)
  const savedPending = savedOpen(entry, op)
  return (
    <>
      {snapshot?.stale === 'wallet' && (
        <p className="activity-note">Showing last known pending work.</p>
      )}
      {savedPending && (
        <div className="activity-row" key={entry.id ?? entry.key}>
          <span className="avatar avatar-accent">
            <Icon name={kindIcon[entry.terms.kind]} />
          </span>
          <div className="activity-main">
            <strong>
              {kindLabel[entry.terms.kind]} {termsAmount(entry.terms)}
            </strong>
            <code className="activity-meta">{entry.id ?? entry.key}</code>
          </div>
          <div className="activity-end">
            <Badge tone={op && op.id === entry.id ? tones[op.state] : 'neutral'}>
              {savedStatus(entry, op, delivery)}
            </Badge>
          </div>
        </div>
      )}
      {pending.map((p) => (
        <EntryRow
          key={p.id}
          row={{ key: `op:${p.id}`, request: p, movement: null }}
          m={rest.m}
          open={rest.selected === `op:${p.id}`}
          select={rest.select}
          inline={rest.active ? rest.inline : null}
        />
      ))}
      {snapshot?.pendingMore && (
        <p className="activity-note">
          Showing the newest 50 open requests. Transaction history lists every one.
        </p>
      )}
      {!savedPending &&
        !pending.length &&
        renderEmpty(
          'clock',
          snapshot
            ? 'No pending operations.'
            : loading
              ? 'Loading pending work…'
              : 'Pending work unavailable.',
          snapshot && (
            <Button variant="link" size="sm" onClick={showHistory}>
              Show transaction history
            </Button>
          ),
        )}
    </>
  )
}

function renderPager(
  view: HistoryView,
  older: string | null,
  pager: NonNullable<ActivityProps['pager']>,
  count: number,
) {
  const edge = view.page > 1 && !newerCursor(view)
  const status = view.loading
    ? 'Loading entries…'
    : view.error ||
      `Page ${view.page + 1}, ${count} ${count === 1 ? 'entry' : 'entries'}.` +
        (older ? '' : ' End of history.') +
        (edge ? ` Newer keeps the last ${maxHistoryCursors} pages; use Newest.` : '')
  return (
    <nav className="pager" aria-label="History pages">
      <p className="pager-status" role="status">
        {status}
      </p>
      <div className="button-row">
        {view.page > 0 && (
          <>
            <Button variant="link" size="sm" disabled={view.loading} onClick={pager.newest}>
              Newest
            </Button>
            <Button variant="link" size="sm" disabled={view.loading || edge} onClick={pager.newer}>
              Newer
            </Button>
          </>
        )}
        {older && (
          <Button variant="link" size="sm" disabled={view.loading} onClick={pager.older}>
            Older
          </Button>
        )}
      </div>
    </nav>
  )
}

const noPager = { older: () => {}, newer: () => {}, newest: () => {} }

/** A request that ended without moving tokens is history, not news. */
const unfinished = (item: HistoryItem) =>
  item.movement === null && !!item.request && ['expired', 'failed'].includes(item.request.state)

function renderHistoryRows(
  props: PanelProps,
  view: HistoryView,
  page: NonNullable<DisplaySnapshot['history']> | null,
  rows: HistoryItem[],
  fresh: Set<string>,
  newer: number,
  pager: NonNullable<ActivityProps['pager']>,
) {
  // Details opened by a link whose row is not on this page still show, above the list.
  const orphan =
    props.inline && props.selected && !rows.some((item) => item.key === props.selected)
  return (
    <>
      {newer > 0 && (
        <div className="activity-note">
          {newer >= historyPageSize ? `${historyPageSize}+` : newer} new{' '}
          {newer === 1 ? 'entry' : 'entries'} since this page opened.{' '}
          <Button variant="link" size="sm" onClick={pager.newest}>
            Go to newest
          </Button>
        </div>
      )}
      {orphan && props.active && <div className="activity-inline">{props.inline}</div>}
      {rows.map((item: HistoryItem) => (
        <EntryRow
          key={item.key}
          row={item}
          m={props.m}
          open={props.selected === item.key}
          fresh={view.page === 0 && fresh.has(item.key) && !unfinished(item)}
          select={props.select}
          inline={props.active ? props.inline : null}
        />
      ))}
      {page && !page.items.length && view.page === 0 && renderEmpty('activity', 'No activity yet.')}
    </>
  )
}

/** The unified list (exported for rendering tests; Activity mounts it as its second panel). */
export function TransactionHistory(props: PanelProps) {
  const { snapshot, loading, history: view = initialHistory, pager = noPager } = props
  const first = snapshot?.history ?? null
  const page = view.page === 0 ? first : view.older
  const fresh = new Set(arrivals(view, first))
  const heading = useRef<HTMLHeadingElement>(null)
  const saved = savedOpen(props.entry, props.op) ? props.entry.id : null
  const shownPage = useRef(view.page)

  // A page the user asked for takes focus at its start (never on polls, which keep page 0).
  useEffect(() => {
    if (shownPage.current === view.page) return

    shownPage.current = view.page
    heading.current?.focus({ preventScroll: true })
    heading.current?.scrollIntoView({ block: 'nearest' })
  }, [view.page])

  const stale = snapshot?.stale && (
    <p className="activity-note">
      Showing {snapshot.stale === 'wallet' ? 'wallet history' : 'movements'} as of the last
      successful check.
    </p>
  )

  if (!first)
    return (
      <>
        {stale}
        {renderEmpty(
          'activity',
          !snapshot && loading
            ? 'Loading transaction history…'
            : 'Transaction history unavailable.',
        )}
      </>
    )

  const newer = view.page > 0 ? fresh.size : 0
  const rows =
    page?.items.filter(
      (item) => item.movement !== null || !saved || item.request?.id !== saved,
    ) ?? []
  return (
    <>
      {stale}
      {first.block === null && (
        <p className="activity-note">Finalized movements appear after the first balance check.</p>
      )}
      <h3 className="list-label" ref={heading} tabIndex={-1}>
        {view.page === 0 ? 'Newest first' : `Older entries, page ${view.page + 1}`}
      </h3>
      <p className="sr-only">
        {historyPageSize} entries per page. A request that never moved tokens is listed under the
        next request of yours that did.
      </p>
      {renderHistoryRows(props, view, page, rows, fresh, newer, pager)}
      {renderPager(view, olderCursor(view, first), pager, rows.length)}
    </>
  )
}

export function Activity(props: ActivityProps) {

  // Pending work first, as tools/performance/journey.ts expects; only the user changes it,
  // or a link to details whose entry is in the history (a narrow receipt opens under its row).
  const [selected, select] = useState(0)
  const prefix = useId()
  const pendingKeys = props.snapshot?.pending.map((p) => `op:${p.id}`) ?? []
  const loaded = !!props.snapshot

  // Narrow screens open a linked entry under its row: once the wallet's pending work is known,
  // an entry that is not pending shows the history tab. A resize never changes the tab.
  useEffect(() => {
    const key = props.linked

    if (!key || !loaded || !matchMedia(narrowQuery).matches) return

    if (!pendingKeys.includes(key)) select(1)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new link, or its first read
  }, [props.linked, loaded])
  const pending =
    (props.snapshot?.pending.filter((p) => p.id !== props.entry?.id).length ?? 0) +
    (savedOpen(props.entry, props.op) ? 1 : 0)
  return (
    <section className="activity" id="activity" aria-labelledby={`${prefix}-title`}>
      <div className="section-head">
        <h2
          id={`${prefix}-title`}
          className={props.titled === false ? 'sr-only' : 'section-title'}
          tabIndex={-1}
        >
          Activity
        </h2>
        <ActivityTabs selected={selected} select={select} prefix={prefix} pending={pending} />
      </div>
      <div className="list">
        {[PendingWork, TransactionHistory].map((Panel, index) => (
          <section
            key={index}
            role="tabpanel"
            id={`${prefix}-panel-${index}`}
            aria-labelledby={`${prefix}-tab-${index}`}
            hidden={selected !== index}
            tabIndex={0}
          >
            <Panel
              {...props}
              active={selected === index}
              showHistory={() => {
                select(1)
                document.getElementById(`${prefix}-tab-1`)?.focus()
              }}
            />
          </section>
        ))}
      </div>
    </section>
  )
}
