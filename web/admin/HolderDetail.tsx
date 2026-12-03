import { ExplorerLink } from '../ui/ExplorerLink'
import { HolderLinks } from './HolderLinks'
import { getAddress } from 'viem'
import type { HolderHistory, HolderPage } from '../../server/admin/ledger'
import { centsAsUnits, decimal, percent, short, usd } from './format'
import { tokenUnits, type TokenUnits } from '../../shared/units'
import { holderFailure } from './Backing'

const kinds: Record<string, string> = {
  deposit: 'Deposit',
  corporate_deposit: 'Treasury deposit',
  redemption: 'Redemption',
}

/** The fragment URL for one holder view; /admin/live.js swaps it in place of the current one. */
function pageHref(wallet: string, page: HolderPage) {
  const query = new URLSearchParams()

  if (page.events) query.set('events', page.events)

  if (page.operations) query.set('operations', page.operations)

  const text = query.toString()
  return `/admin/holders/${wallet}${text ? `?${text}` : ''}`
}

/**
 * Newest / Older links for one list. Each list pages on its own cursor; the other list keeps
 * its page. Pages are fixed by cursor, so live updates never shift an older page.
 */
function Pager({
  wallet,
  list,
  shown,
  total,
  current,
  next,
}: {
  wallet: string
  list: 'events' | 'operations'
  shown: number
  total: string | undefined
  current: HolderPage
  next: string | null
}) {
  const noun = list === 'events' ? 'movements' : 'operations'
  const first = !current[list]
  const status = `${first ? 'Newest' : 'Older'} ${shown} of ${total ?? 'all'} ${noun}${
    next ? '' : ', end of history'
  }.`
  return (
    <nav className="holder-pager" aria-label={`${noun[0]!.toUpperCase()}${noun.slice(1)} pages`}>
      <p className="note">{status}</p>
      {!first && (
        <a href={pageHref(wallet, { ...current, [list]: null })} data-holder-page={list}>
          Newest
        </a>
      )}{' '}
      {next && (
        <a href={pageHref(wallet, { ...current, [list]: next })} data-holder-page={list}>
          Older {noun}
        </a>
      )}
    </nav>
  )
}

function classifyEvent(e: HolderHistory['events'][number], wallet: string) {
  const amount = tokenUnits(BigInt(e.units ?? '0'))
  const incoming = e.to === wallet
  const label =
    e.type === 'mint'
      ? 'Minted'
      : e.type === 'burn'
        ? 'Burned'
        : e.type === 'fee'
          ? incoming
            ? 'Fee received'
            : 'Fee paid'
          : incoming
            ? 'Received'
            : 'Sent'
  const party = incoming ? e.from : e.to
  return { e, amount: incoming ? amount : tokenUnits(-amount), label, party }
}

type SignedMove = ReturnType<typeof classifyEvent>

function HolderTokenHistory({
  wallet,
  history: h,
  moves,
  page,
  next,
}: {
  wallet: string
  history: HolderHistory
  moves: SignedMove[]
  page: HolderPage
  next: HolderPage
}) {
  return (
    <section className="history" aria-labelledby="holder-moves">
      <h4 id="holder-moves" tabIndex={-1}>
        Token history
      </h4>
      {moves.length ? (
        <ol className="rows">
          {moves.map(({ e, amount, label, party }) => (
            <li key={e.id} className="history-row">
              <span className="history-kind">{label}</span>
              <span className={`history-amount ${amount < 0n ? 'out' : 'in'}`}>
                {amount < 0n ? '−' : '+'}
                {decimal(tokenUnits(amount < 0n ? -amount : amount))}
              </span>
              <span className="history-party mono">
                {party && e.type === 'transfer' ? (
                  <HolderLinks wallet={party} label={short(party)} />
                ) : (
                  ''
                )}
              </span>
              <span className="history-block">Block {e.block}</span>
              <ExplorerLink kind="tx" value={e.hash} className="history-tx mono">
                {short(e.hash)}
              </ExplorerLink>
            </li>
          ))}
        </ol>
      ) : (
        <p className="empty">{page.events ? 'No older movements.' : 'No finalized movements.'}</p>
      )}
      {h.page ? (
        <Pager
          wallet={wallet}
          list="events"
          shown={moves.length}
          total={h.totals?.events}
          current={page}
          next={next.events}
        />
      ) : (
        h.truncated && <p className="note">Showing the latest {h.events.length}.</p>
      )}
    </section>
  )
}

function HolderBankOperations({
  wallet,
  history: h,
  page,
  next,
}: {
  wallet: string
  history: HolderHistory
  page: HolderPage
  next: HolderPage
}) {
  if (h.operations.length === 0 && !page.operations) return null

  return (
    <section className="history" aria-labelledby="holder-bank">
      <h4 id="holder-bank" tabIndex={-1}>
        Bank operations
      </h4>
      <ol className="rows">
        {h.operations.map((o) => (
          <li key={o.id} className="history-row">
            <span className="history-kind">{kinds[o.kind] ?? o.kind}</span>
            <span className="history-amount">{usd(centsAsUnits(o.cents))}</span>
            <span className="history-party">
              <a className="mono" href={`#op-${o.id}`}>
                {short(o.id)}
              </a>
            </span>
            <span className="history-block">{o.state}</span>
            <span className="history-tx mono">
              {o.bankId ? `Bank ${short(o.bankId)}` : 'No bank leg'}
            </span>
          </li>
        ))}
      </ol>
      {h.page && (
        <Pager
          wallet={wallet}
          list="operations"
          shown={h.operations.length}
          total={h.totals?.operations}
          current={page}
          next={next.operations}
        />
      )}
    </section>
  )
}

type HolderDetailProps = {
  history: HolderHistory
  role: string | null
  units: TokenUnits | null
  supply: TokenUnits
  explorerBase: string

  /** The report block the balance, role and share are read at. */
  block?: string | null

  /** Why the balance is not shown (a report or chain state); null when it is. */
  unavailable?: string | null
}

/**
 * One holder: balance and share at the report block, then finalized token movements and bank
 * operations with their source IDs, each paged newest first. Fetched into the Holders tab by
 * /admin/live.js. In / out covers every finalized movement up to the pin, not only this page.
 */
export function HolderDetail({
  history: h,
  role,
  units,
  supply,
  block = null,
  unavailable = null,
}: HolderDetailProps) {
  const wallet = h.wallet.toLowerCase()
  const page = h.page ?? { events: null, operations: null }
  const next = h.next ?? { events: null, operations: null }
  const moves = h.events.map((e) => classifyEvent(e, wallet))
  const received = tokenUnits(
    h.totals
      ? BigInt(h.totals.received)
      : moves.reduce((n, m) => (m.amount > 0n ? n + m.amount : n), 0n),
  )
  const sent = tokenUnits(
    h.totals
      ? BigInt(h.totals.sent)
      : moves.reduce((n, m) => (m.amount < 0n ? n - m.amount : n), 0n),
  )
  return (
    <section className="holder" aria-labelledby="holder-title" data-holder={wallet}>
      <p className="holder-back">
        <a href="#holders">All holders</a>
      </p>
      <h3 id="holder-title" className="mono" tabIndex={-1}>
        <ExplorerLink value={getAddress(h.wallet)} />
      </h3>
      <dl className="figures">
        <div>
          <dt>{block ? `Balance at block ${block}` : 'Balance'}</dt>
          <dd>
            {units === null ? '—' : decimal(units)} <small>demoUSD</small>
          </dd>
        </div>
        <div>
          <dt>Role</dt>
          <dd className="figure-text">{role ?? 'Unknown'}</dd>
        </div>
        <div>
          <dt>Share of supply</dt>
          <dd>{units === null ? '—' : (percent(units, supply) ?? '—')}</dd>
        </div>
        <div>
          <dt>{h.totals ? 'In / out' : 'In / out (this page)'}</dt>
          <dd className="figure-text">
            +{decimal(received)} / −{decimal(sent)}
          </dd>
        </div>
      </dl>
      {unavailable && (
        <p className="note" role="status">
          Balance unavailable: {holderFailure[unavailable] ?? unavailable}.
        </p>
      )}
      <HolderTokenHistory wallet={wallet} history={h} moves={moves} page={page} next={next} />
      <HolderBankOperations wallet={wallet} history={h} page={page} next={next} />
    </section>
  )
}
