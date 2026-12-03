import type { ReactNode } from 'react'
import type { HolderDirectory, Report } from '../../server/admin/report'
import type { Source } from '../../server/admin/snapshot'
import { ExplorerLink } from '../ui/ExplorerLink'
import { HolderLinks } from './HolderLinks'
import { Key, RankedBars, SegmentBar, StackRows, type Part } from './Charts'
import { FeeAnswers, type FeeCosts } from './FeeAnswers'
import { centsAsUnits, count, decimal, fingerprint, percent, short, usd } from './format'
import {
  assessService,
  lowBelow,
  poolService,
  statusText,
  type Pool,
  type Service,
  type ServiceBalance,
} from './services'
import { feeUnits, tokenUnits, type FeeUnits, type TokenUnits } from '../../shared/units'

export type Available = Extract<Report, { state: 'available' }>

/** Live chain reads beside the SQL report: service balances and the Fee AMM pool. */
export type Live = {
  services: ServiceBalance[]
  pool: Pool | null
  maxFeeUnits: FeeUnits | null
  feeSymbol: string
}
const offline: Live = { services: [], pool: null, maxFeeUnits: null, feeSymbol: 'fee token' }

function sourceState(s: Source, block: bigint) {
  if (s.kind !== 'redemption')
    return s.mintBlock && BigInt(s.mintBlock) <= block ? 'Minted' : 'Funded, mint pending'

  if (!s.burnBlock) return 'No matched burn'

  if (BigInt(s.burnBlock) > block) return 'Burn after this block'

  if (!s.bankId) return 'Burned, payout pending'

  return s.acknowledged ? 'Paid' : 'Paid, acknowledgement pending'
}

// ------------------------------------------------------------------------------- assessment

export type Level = 'ok' | 'warning' | 'critical'
type Warning = { kind: string; level: Level; text: string; items?: ReactNode[] }
const staleBlocks = 30n

function serviceWarnings(services: Service[]): Warning[] {
  return services
    .filter((s) => s.status === 'low' || s.status === 'topup')
    .map((s) => ({
      kind: `service-${s.key}`,
      level: s.status === 'topup' ? 'critical' : 'warning',
      text:
        s.status === 'topup'
          ? `${s.name} needs a top up (${count(s.runway ?? 0n)} transactions left)`
          : `${s.name} is low (${count(s.runway ?? 0n)} transactions left)`,
    }))
}

/** What the operator must act on. A warning stays until the report no longer shows it. */
export function assess(r: Report, live: Live = offline): { level: Level; warnings: Warning[] } {
  const warnings: Warning[] =
    r.state !== 'available'
      ? [{ kind: 'unavailable', level: 'critical', text: 'Report unavailable, figures withheld' }]
      : reportWarnings(r)
  warnings.push(...serviceWarnings(services(r, live)))
  const level = warnings.some((w) => w.level === 'critical')
    ? 'critical'
    : warnings.length
      ? 'warning'
      : 'ok'
  return { level, warnings }
}

function reportWarnings(r: Available): Warning[] {
  const warnings: Warning[] = []
  const difference = tokenUnits(BigInt(r.differenceUnits))

  if (difference < 0n)
    warnings.push({
      kind: 'shortfall',
      level: 'critical',
      text: `Shortfall: ${usd(tokenUnits(-difference))} unbacked`,
    })

  const discrepancies = r.sourceCounts.discrepancies

  if (BigInt(discrepancies) > 0n)
    warnings.push({
      kind: 'discrepancy',
      level: 'critical',
      text: `${discrepancies} bank ${discrepancies === '1' ? 'discrepancy' : 'discrepancies'}`,
      items: r.issues.map((id) => (
        <a key={id} className="mono" href={`#op-${id}`}>
          {id}
        </a>
      )),
    })

  const flagged = r.observations.filter((o) => o.type !== 'fee')

  if (flagged.length)
    warnings.push({
      kind: 'flagged',
      level: 'warning',
      text:
        `${flagged.length} unmatched chain event${flagged.length === 1 ? '' : 's'}` +
        (r.truncated.observations ? ' listed (event list limited to 128)' : ''),
      items: flagged.map((o) => (
        <span key={o.id}>
          {o.type} event {o.id}, {o.operationId ?? 'no operation'},{' '}
          <ExplorerLink kind="tx" value={o.hash} className="mono">
            {short(o.hash)}
          </ExplorerLink>
        </span>
      )),
    })

  const truncated = [
    r.truncated.sources && 'Source details truncated',
    r.truncated.holdings && 'Holder list truncated',
    r.truncated.observations && 'Event details truncated',
  ].filter(Boolean) as string[]

  if (truncated.length)
    warnings.push({ kind: 'truncated', level: 'warning', text: truncated.join(', ') })

  if (BigInt(r.lag) > staleBlocks)
    warnings.push({ kind: 'stale', level: 'warning', text: `${r.lag} blocks behind the chain` })

  return warnings
}

const railLabels: Record<string, string> = {
  unavailable: 'Unavailable',
  shortfall: 'Shortfall',
  discrepancy: 'Discrepancy',
  flagged: 'Unmatched events',
  truncated: 'Truncated',
  stale: 'Behind chain',
}

/** The rail's persistent badge: the most severe warning, or "Fully backed". */
export function railStatus(r: Report, live: Live = offline) {
  const { level, warnings } = assess(r, live)
  const first = warnings.find((w) => w.level === level)
  const service = first?.kind.startsWith('service-')
  const label = !first
    ? 'Fully backed'
    : service
      ? first.level === 'critical'
        ? 'Top up needed'
        : 'Low balance'
      : (railLabels[first.kind] ?? 'Warnings')
  return { level, label }
}

function Banner({ warnings, level }: { warnings: Warning[]; level: Level }) {
  if (!warnings.length) return null

  return (
    <section className={`banner banner-${level}`} aria-label="Warnings">
      <ul>
        {warnings.map((w) => (
          <li key={w.kind} data-warning={w.kind} className={`warning-${w.level}`}>
            <strong>{w.text}</strong>
            {!!w.items?.length && <span className="warning-items">{w.items}</span>}
          </li>
        ))}
      </ul>
    </section>
  )
}

// -------------------------------------------------------------------------------- services

/** The pinned fee payers plus the Fee AMM pool, each with its runway and status. */
function services(r: Report, live: Live): Service[] {
  const list = live.services.map(assessService)

  if (live.pool && live.maxFeeUnits)
    list.push(assessService(poolService(live.pool, live.maxFeeUnits, live.feeSymbol)))

  return r.state === 'available' || list.length ? list : []
}

/** A list of names as prose: "A", "A and B", "A, B and C". */
function names(list: Service[]) {
  const all = list.map((s) => s.name)
  return all.length < 2 ? (all[0] ?? '') : `${all.slice(0, -1).join(', ')} and ${all.at(-1)}`
}

/** The funding finding, most severe first; the table gives every figure behind it. */
function fundingFinding(list: Service[]) {
  const topUp = list.filter((s) => s.status === 'topup')
  const low = list.filter((s) => s.status === 'low')
  const unknown = list.filter((s) => s.status === 'unknown')

  if (topUp.length) return `${names(topUp)} ${topUp.length === 1 ? 'needs' : 'need'} a top up now.`

  if (low.length) return `${names(low)} ${low.length === 1 ? 'is' : 'are'} running low.`

  if (unknown.length) return `${names(unknown)} could not be read; balances unknown.`

  return `Every service covers at least ${count(lowBelow)} more transactions.`
}

function Services({ list }: { list: Service[] }) {
  if (!list.length) return null

  return (
    <section className="block services" aria-labelledby="services-title">
      <div className="block-head">
        <h3 id="services-title">Network and service funding</h3>
        <p>{fundingFinding(list)}</p>
      </div>
      <table className="data">
        <thead>
          <tr>
            <th scope="col">Service</th>
            <th scope="col">Balance</th>
            <th scope="col">Runway</th>
            <th scope="col">Status</th>
          </tr>
        </thead>
        <tbody>
          {list.map((s) => (
            <tr key={s.key} data-service={s.key}>
              <th scope="row">
                {s.name} <small>{s.role}</small>
              </th>
              <td>
                {s.units === null ? '—' : decimal(s.units)} <small>{s.token}</small>
              </td>
              <td>
                {s.runway === null ? '—' : `≈ ${count(s.runway)}`} <small>transactions</small>
              </td>
              <td>
                <span className={`status status-${s.status}`}>{statusText[s.status]}</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  )
}

// ------------------------------------------------------------------------------- overview

const roles = [
  ['treasury', 'Treasury', 1],
  ['sponsor', 'Sponsor', 2],
  ['user', 'Users', 3],
  ['external', 'External', 4],
  ['fee pool', 'Fee pool', 5],
  ['guard', 'Guard', 6],
] as const
export const roleName = (role: string) => roles.find(([r]) => r === role)?.[1] ?? role
const roleSeries = (role: string) => roles.find(([r]) => r === role)?.[2] ?? 7

function figures(r: Available) {
  const supply = tokenUnits(BigInt(r.supplyUnits)),
    obligations = tokenUnits(BigInt(r.liabilityUnits)),
    difference = tokenUnits(BigInt(r.differenceUnits))
  const assets = tokenUnits(centsAsUnits(r.cashCents) + centsAsUnits(r.postPinDebitCents))
  return {
    supply,
    obligations,
    difference,
    assets,
    cash: centsAsUnits(r.cashCents),
    later: centsAsUnits(r.postPinDebitCents),
    funded: centsAsUnits(r.fundedCents),
    unpaid: centsAsUnits(r.unpaidCents),
    coverage: percent(assets, obligations, 4),
  }
}

function roleParts(r: Available): Part[] {
  const byRole: Part[] = roles.map(([role, label, series]) => {
    const value = tokenUnits(
      r.holdings.filter((h) => h.role === role).reduce((n, h) => n + BigInt(h.units), 0n),
    )
    return { key: role, label, series, value, text: decimal(value) }
  })
  const unlisted = tokenUnits(BigInt(r.unattributedUnits))

  if (unlisted !== 0n) {
    byRole.push({
      key: 'unlisted',
      label: 'Unlisted',
      series: 7,
      value: unlisted,
      text: decimal(unlisted),
    })
  }

  return byRole.filter((p) => p.value !== 0n)
}

function OverviewHero({ f, backed }: { f: ReturnType<typeof figures>; backed: boolean }) {
  return (
    <section
      className={`hero ${backed ? 'hero-ok' : 'hero-critical'}`}
      aria-labelledby="backing-status"
    >
      <div className="hero-head">
        <p className="hero-status" id="backing-status">
          {backed ? 'Fully backed' : 'Shortfall'}
        </p>
        <p className="hero-note">
          {backed
            ? 'Bank cash covers every obligation at this block.'
            : 'Obligations exceed bank cash at this block.'}
        </p>
      </div>
      <dl className="reconcile">
        <div className="reconcile-cash">
          <dt>{f.later > 0n ? 'Cash with later debits' : 'Bank cash'}</dt>
          <dd>{usd(f.assets)}</dd>
        </div>
        <div className="reconcile-owed">
          <dt>Obligations</dt>
          <dd>{usd(f.obligations)}</dd>
        </div>
        <div className="reconcile-result">
          <dt>{backed ? 'Surplus' : 'Unbacked'}</dt>
          <dd>{usd(backed ? f.difference : tokenUnits(-f.difference))}</dd>
        </div>
        <div className="reconcile-cover">
          <dt>Coverage</dt>
          <dd>{f.coverage ?? '—'}</dd>
        </div>
      </dl>
    </section>
  )
}

function OverviewCharts({
  f,
  backed,
  shown,
}: {
  f: ReturnType<typeof figures>
  backed: boolean
  shown: Part[]
}) {
  const cash: Part[] = [
    { key: 'cash', label: 'Bank cash', series: 1, value: f.cash, text: usd(f.cash) },
    { key: 'later', label: 'Later debits', series: 6, value: f.later, text: usd(f.later) },
  ].filter((p) => p.key === 'cash' || p.value > 0n)
  const owed: Part[] = [
    { key: 'supply', label: 'In circulation', series: 3, value: f.supply, text: usd(f.supply) },
    { key: 'mint', label: 'Awaiting mint', series: 4, value: f.funded, text: usd(f.funded) },
    { key: 'payout', label: 'Awaiting payout', series: 5, value: f.unpaid, text: usd(f.unpaid) },
  ]
  const largest = shown.reduce<Part | null>((a, p) => (!a || p.value > a.value ? p : a), null)
  return (
    <div className="charts">
      <section className="block chart" aria-labelledby="chart-cover">
        <h3 id="chart-cover">
          {backed ? 'Cash covers obligations' : 'Cash falls short of obligations'}
        </h3>
        <StackRows
          rows={[
            { label: 'Cash', text: usd(f.assets), parts: cash },
            { label: 'Obligations', text: usd(f.obligations), parts: owed },
          ]}
        />
        <Key parts={[...cash, ...owed]} />
      </section>
      <section className="block chart" aria-labelledby="chart-holders">
        <div className="block-head">
          <h3 id="chart-holders">Supply by holder</h3>
          {largest && (
            <p>
              Largest share: {largest.label}, {percent(largest.value, f.supply) ?? '—'}.
            </p>
          )}
        </div>
        <SegmentBar
          parts={shown}
          label={`Supply by holder: ${shown
            .map((p) => `${p.label} ${percent(p.value, f.supply) ?? ''}`)
            .join(', ')}`}
        />
        <Key parts={shown} whole={f.supply} />
      </section>
    </div>
  )
}

function Overview({ r, list }: { r: Available; list: Service[] }) {
  const f = figures(r)
  const backed = f.difference >= 0n
  const holders = r.holdings.filter((h) => BigInt(h.units) > 0n)
  const shown = roleParts(r)
  return (
    <>
      <h2 className="sr-only">Overview</h2>
      <OverviewHero f={f} backed={backed} />
      <dl className="figures">
        <div>
          <dt>In circulation</dt>
          <dd>
            {decimal(f.supply)} <small>demoUSD</small>
          </dd>
        </div>
        <div>
          <dt>Holders</dt>
          <dd>{count(BigInt(holders.length))}</dd>
        </div>
        <div>
          <dt>Awaiting mint</dt>
          <dd>{usd(f.funded)}</dd>
        </div>
        <div>
          <dt>Awaiting payout</dt>
          <dd>{usd(f.unpaid)}</dd>
        </div>
      </dl>
      <Services list={list} />
      <OverviewCharts f={f} backed={backed} shown={shown} />
    </>
  )
}

// ------------------------------------------------------------------------------ balance sheet

function Line({
  id,
  label,
  value,
  tone,
  children,
}: {
  id: string
  label: string
  value: string
  tone?: Level | undefined
  children: ReactNode
}) {
  return (
    <details className={`line${tone ? ` line-${tone}` : ''}`} id={id}>
      <summary>
        <span className="line-label">{label}</span>
        <span className="line-value">{value}</span>
      </summary>
      <div className="line-detail">{children}</div>
    </details>
  )
}

function SourceLinks({ sources }: { sources: Source[] }) {
  if (!sources.length) return <p className="empty">None listed.</p>

  return (
    <ul className="refs">
      {sources.map((s) => (
        <li key={s.id}>
          <a className="mono" href={`#op-${s.id}`}>
            {s.id}
          </a>{' '}
          {usd(centsAsUnits(s.cents))}
        </li>
      ))}
    </ul>
  )
}

/** The cents above are complete; the IDs come from the bounded list and may be partial. */
function ListedOnly() {
  return (
    <p className="note">
      IDs from the listed sources only; open <a href="#sources">Bank sources</a> pages for more.
    </p>
  )
}

/**
 * Bank sources after the report's bounded list: one fixed page per cursor, in the same order,
 * fetched into the Bank cash drill-down by /admin/live.js (or opened directly without it).
 */
export function SourcePage({
  block,
  sources,
  next,
  available,
}: {
  block: string
  sources: Source[]
  next: string | null
  available: boolean
}) {
  return (
    <section className="source-page" aria-labelledby="source-page-title">
      <h5 id="source-page-title" tabIndex={-1}>
        Older sources, ordered at block {block}
      </h5>
      {!available && <p className="note">The current report is unavailable.</p>}
      {sources.map((s) => (
        <SourceEvidence key={s.id} s={s} block={BigInt(block)} />
      ))}
      <p className="note">
        {sources.length} more {sources.length === 1 ? 'source' : 'sources'}
        {next ? '.' : ', end of the list.'}
      </p>
      {next && (
        <a href={`/admin/sources?after=${next}`} data-source-page="">
          Older sources
        </a>
      )}
    </section>
  )
}

/** One bank source as labelled evidence: IDs, raw cents and its linked transaction. */
function SourceEvidence({ s, block }: { s: Source; block: bigint }) {
  const tx = s.burnHash
    ? { label: 'Burn', at: s.burnBlock, hash: s.burnHash }
    : s.mintHash
      ? { label: 'Mint', at: s.mintBlock, hash: s.mintHash }
      : null
  return (
    <section id={`op-${s.id}`} className="source">
      <h5>
        {s.kind} <span className="mono">{s.id}</span>
      </h5>
      <dl className="evidence">
        <dt>State</dt>
        <dd>{sourceState(s, block)}</dd>
        <dt>Owner</dt>
        <dd className="mono">
          <ExplorerLink value={s.owner} />
        </dd>
        <dt>Account</dt>
        <dd>{s.alias}</dd>
        <dt>Reference</dt>
        <dd className="mono">{s.reference}</dd>
        <dt>Face amount</dt>
        <dd>{s.cents} cents</dd>
        <dt>Bank receipt</dt>
        <dd className="mono">{s.bankId ?? 'None'}</dd>
        <dt>Cash movement</dt>
        <dd>{s.deltaCents === null ? 'None' : `${s.deltaCents} cents`}</dd>
        {tx && (
          <>
            <dt>{tx.label}</dt>
            <dd>
              block {tx.at}, <ExplorerLink kind="tx" value={tx.hash} className="mono" />
            </dd>
          </>
        )}
      </dl>
    </section>
  )
}

function SheetAssets({
  r,
  f,
  block,
}: {
  r: Available
  f: ReturnType<typeof figures>
  block: bigint
}) {
  return (
    <>
      <h3 className="sheet-group">Assets</h3>
      <Line id="line-cash" label="Bank cash" value={usd(f.cash)}>
        <dl className="evidence">
          <dt>Posted bank cash</dt>
          <dd>{r.cashCents} cents</dd>
          <dt>Burn debits after this block</dt>
          <dd>{r.postPinDebitCents} cents</dd>
        </dl>
        <h4 id="sources">Bank sources</h4>
        <p>
          Showing {r.sources.length} of {r.sourceCounts.total} sources, including{' '}
          {r.sourceCounts.openListed} of {r.sourceCounts.open} open at the checkpoint and{' '}
          {r.issues.length} of {r.sourceCounts.discrepancies} bank discrepancies.
        </p>
        {r.sources.map((s) => (
          <SourceEvidence key={s.id} s={s} block={block} />
        ))}
        {r.sourcesNext && (
          <div className="source-pages" data-source-pages="">
            <a href={`/admin/sources?after=${r.sourcesNext}`} data-source-page="">
              Older sources
            </a>
          </div>
        )}
      </Line>
      {f.later > 0n && (
        <Line id="line-later" label="Debits after this block" value={usd(f.later)}>
          <p>Payouts posted after this block, added back so both sides match.</p>
        </Line>
      )}
      <p className="sheet-total">
        <span>Total assets</span>
        <span>{usd(f.assets)}</span>
      </p>
    </>
  )
}

function SheetObligations({
  r,
  f,
  awaitingMint,
  awaitingPayout,
}: {
  r: Available
  f: ReturnType<typeof figures>
  awaitingMint: Source[]
  awaitingPayout: Source[]
}) {
  return (
    <>
      <h3 className="sheet-group">Obligations</h3>
      <Line id="line-supply" label="demoUSD in circulation" value={usd(f.supply)}>
        <dl className="evidence">
          <dt>Finalized supply</dt>
          <dd>{r.supplyUnits} base units</dd>
          <dt>Held outside Demo Issuer</dt>
          <dd>{decimal(tokenUnits(BigInt(r.externalLiabilityUnits)))} demoUSD</dd>
        </dl>
        <p>
          <a href="#holders">Holders</a>
        </p>
      </Line>
      <Line id="line-mint" label="Deposits awaiting mint" value={usd(f.funded)}>
        <dl className="evidence">
          <dt>Funded, not yet minted</dt>
          <dd>{r.fundedCents} cents</dd>
        </dl>
        <SourceLinks sources={awaitingMint} />
        {r.sourcesNext && <ListedOnly />}
      </Line>
      <Line id="line-payout" label="Redemptions awaiting payout" value={usd(f.unpaid)}>
        <dl className="evidence">
          <dt>Burned, not yet paid</dt>
          <dd>{r.unpaidCents} cents</dd>
          {r.unclaimedCents !== '0' && (
            <>
              <dt>Burned outside the app, owed to the holder</dt>
              <dd>{r.unclaimedCents} cents</dd>
            </>
          )}
        </dl>
        <SourceLinks sources={awaitingPayout} />
        {r.sourcesNext && <ListedOnly />}
      </Line>
      <p className="sheet-total">
        <span>Total obligations</span>
        <span>{usd(f.obligations)}</span>
      </p>
    </>
  )
}

function SheetResultAndFees({
  r,
  f,
  backed,
}: {
  r: Available
  f: ReturnType<typeof figures>
  backed: boolean
}) {
  return (
    <>
      <h3 className="sheet-group">Result</h3>
      <Line
        id="line-result"
        label={backed ? 'Surplus' : 'Shortfall'}
        value={usd(backed ? f.difference : tokenUnits(-f.difference))}
        tone={backed ? undefined : 'critical'}
      >
        <dl className="evidence">
          <dt>Cash less obligations</dt>
          <dd>{r.differenceUnits} base units</dd>
          <dt>Coverage</dt>
          <dd>{f.coverage ?? '—'}</dd>
          <dt>Gross obligations</dt>
          <dd>{r.liabilityUnits} base units</dd>
          <dt>Block hash</dt>
          <dd className="mono">{r.pin.hash}</dd>
          <dt>Token contract</dt>
          <dd className="mono">
            <ExplorerLink value={r.token} />
          </dd>
        </dl>
      </Line>
      <h3 className="sheet-group">Fees</h3>
      <Line
        id="line-fees"
        label="Sponsored fees paid"
        value={`${decimal(feeUnits(BigInt(r.feeUnits)))} demoUSD`}
      >
        <dl className="evidence">
          <dt>Fee charges</dt>
          <dd>{r.feeUnits} base units</dd>
          <dt>Treasury LP shares</dt>
          <dd>
            {r.lp.shares} of {r.lp.totalShares}
          </dd>
          <dt>Pool</dt>
          <dd className="mono">{r.lp.poolId}</dd>
        </dl>
        <p>
          <a href="#fee-amm">Fee AMM</a>
        </p>
      </Line>
    </>
  )
}

function Sheet({ r }: { r: Available }) {
  const f = figures(r)
  const block = BigInt(r.pin.number)
  const backed = f.difference >= 0n
  const awaitingMint = r.sources.filter(
    (s) => s.kind !== 'redemption' && s.funded && !(s.mintBlock && BigInt(s.mintBlock) <= block),
  )
  const awaitingPayout = r.sources.filter(
    (s) => s.kind === 'redemption' && s.burnBlock && BigInt(s.burnBlock) <= block && !s.bankId,
  )
  return (
    <>
      <div className="panel-head">
        <h2>Balance sheet</h2>
        <p>Open any line for the raw ledger evidence behind its figure.</p>
      </div>
      <div className="sheet">
        <SheetAssets r={r} f={f} block={block} />
        <SheetObligations
          r={r}
          f={f}
          awaitingMint={awaitingMint}
          awaitingPayout={awaitingPayout}
        />
        <SheetResultAndFees r={r} f={f} backed={backed} />
      </div>
    </>
  )
}

// ---------------------------------------------------------------------------------- holders

function HolderGroups({ r, supply }: { r: Available; supply: TokenUnits }) {
  return (
    <div className="holder-groups">
      {roles.map(([role, label]) => {
        const list = r.holdings.filter((h) => h.role === role)

        if (!list.length) return null

        return (
          <section key={role} className="holder-group" data-holders={role}>
            <h3>
              {label} <span className="count">{list.length}</span>
            </h3>
            <ul className="holder-list">
              {list.map((h) => (
                <li key={h.wallet} data-wallet={h.wallet.toLowerCase()}>
                  <span className="holder-links mono">
                    <HolderLinks wallet={h.wallet} />
                  </span>
                  <span className="holder-amount">
                    {decimal(tokenUnits(BigInt(h.units)))} <small>demoUSD</small>
                  </span>
                  <span className="holder-share">{percent(BigInt(h.units), supply) ?? '—'}</span>
                </li>
              ))}
            </ul>
          </section>
        )
      })}
      {BigInt(r.unattributedUnits) !== 0n && (
        <p className="note">
          Unlisted balance: {decimal(tokenUnits(BigInt(r.unattributedUnits)))} demoUSD
        </p>
      )}
      {r.truncated.holdings && (
        <p className="note">
          Balances are read for at most 512 holders per report: service accounts, then registered
          wallets, then other addresses in order. Anything held beyond them is counted above as
          unlisted. All holders below lists every address.
        </p>
      )}
    </div>
  )
}

type HeldEntry = Available['holdings'][number] & { value: TokenUnits }

function LargestHoldersChart({
  held,
  supply,
}: {
  held: HeldEntry[]
  supply: TokenUnits
}) {
  const top = held.slice(0, 10)

  if (top.length === 0) return null

  const group = (role: string) => held.filter((h) => h.role === role)
  const amount = (list: HeldEntry[]) => tokenUnits(list.reduce((n, h) => n + h.value, 0n))
  const topShare = percent(amount(top), supply)
  const present = roles.filter(([role]) => held.some((h) => h.role === role))
  return (
    <section className="block chart" aria-labelledby="chart-ranked">
      <div className="block-head">
        <h3 id="chart-ranked">Largest balances</h3>
        {topShare && (
          <p>
            The largest {top.length} {top.length === 1 ? 'holder holds' : 'hold'} {topShare} of
            supply.
          </p>
        )}
      </div>
      <RankedBars
        label="Largest balances, demoUSD"
        rows={top.map((h) => ({
          key: h.wallet,
          name: <HolderLinks wallet={h.wallet} label={short(h.wallet)} />,
          series: roleSeries(h.role),
          value: h.value,
          text: decimal(h.value),
        }))}
      />
      <Key
        inline
        parts={present.map(([role, label, series]) => ({
          key: role,
          label,
          series,
          value: 0n,
          text: `${group(role).length}`,
        }))}
      />
    </section>
  )
}

function Holders({ r }: { r: Available }) {
  const supply = tokenUnits(BigInt(r.supplyUnits))
  const held = r.holdings
    .map((h) => ({ ...h, value: tokenUnits(BigInt(h.units)) }))
    .filter((h) => h.value > 0n)
    .sort((a, b) => (b.value > a.value ? 1 : b.value < a.value ? -1 : 0))
  const amount = (role: string) =>
    tokenUnits(held.filter((h) => h.role === role).reduce((n, h) => n + h.value, 0n))
  const users = amount('user')
  const external = amount('external')
  return (
    <>
      <div className="panel-head">
        <h2>Holders</h2>
        <p>Balances at block {r.pin.number}. History opens each address’s finalized movements.</p>
      </div>
      <dl className="figures">
        <div>
          <dt>Holders</dt>
          <dd>{held.length}</dd>
        </div>
        <div>
          <dt>Users</dt>
          <dd>
            {decimal(users)} <small>{percent(users, supply) ?? '—'}</small>
          </dd>
        </div>
        <div>
          <dt>External</dt>
          <dd>
            {decimal(external)} <small>{percent(external, supply) ?? '—'}</small>
          </dd>
        </div>
        <div>
          <dt>Largest holder</dt>
          <dd>{held[0] ? percent(held[0].value, supply) : '—'}</dd>
        </div>
      </dl>
      <LargestHoldersChart held={held} supply={supply} />
      <HolderGroups r={r} supply={supply} />
      <section className="block holder-directory" aria-labelledby="holder-directory-heading">
        <h3 id="holder-directory-heading">All holders</h3>
        <p className="note">
          Every address that held or moved demoUSD by block {r.pin.number}, in address order, with
          balances read at that block. Pages stay at that block while the report moves on.
        </p>
        <div data-holder-directory="">
          <a href={`/admin/holders?at=${r.pin.number}.${r.pin.hash}`} data-holder-directory-page="">
            Browse all holders
          </a>
        </div>
      </section>
    </>
  )
}

/** Why a pinned holder read shows no figures; the operator sees the reason, never a guess. */
export const holderFailure: Record<string, string> = {
  'chain unavailable': 'the chain could not be read at this block',
  'checkpoint mismatch': 'this block is no longer the finalized checkpoint',
  'invalid inventory': 'the chain returned an invalid balance',
  busy: 'other holder reads are running; try again shortly',
  'not indexed': 'the ledger is not indexed yet',
  'unknown page': 'this page was not issued by a report',
  virtual: 'a virtual address forwards credits and holds no balance',
  unavailable: 'pinned balance reads are not configured',
}

function HolderDirectoryRows({
  holdings,
  first,
  supply,
}: {
  holdings: Extract<HolderDirectory, { state: 'available' }>['holdings']
  first: bigint
  supply: TokenUnits
}) {
  if (holdings.length === 0) return null

  return (
    <ol className="holder-list" start={Number(first)}>
      {holdings.map((h) => (
        <li key={h.wallet} data-directory-wallet={h.wallet.toLowerCase()} data-role={h.role}>
          <span className="holder-links mono">
            <HolderLinks wallet={h.wallet} />
          </span>
          <span className="holder-amount">
            {decimal(tokenUnits(BigInt(h.units)))} <small>demoUSD</small>
          </span>
          <span className="holder-share">
            {roleName(h.role)} {percent(BigInt(h.units), supply) ?? '—'}
          </span>
        </li>
      ))}
    </ol>
  )
}

/**
 * One page of every holder at a pinned report block, in address order. Fetched into the
 * Holders tab by /admin/live.js (or opened directly). Figures here never feed report totals.
 */
type HolderDirectoryProps = { page: HolderDirectory; after: string | null }

export function HolderDirectoryPage({ page, after }: HolderDirectoryProps) {
  const at = `${page.pin.number}.${page.pin.hash}`
  const href = (from: string | null) => `/admin/holders?at=${at}${from ? `&after=${from}` : ''}`
  const title = (
    <h4 id="holder-directory-title" tabIndex={-1}>
      All holders at block {page.pin.number}
    </h4>
  )

  if (page.state !== 'available')
    return (
      <section className="holder-directory-page" aria-labelledby="holder-directory-title">
        {title}
        <p className="empty" role="status">
          Holder balances unavailable: {holderFailure[page.state] ?? page.state}.
        </p>
        <a href={href(after)} data-holder-directory-page="">
          Try again
        </a>
      </section>
    )

  const supply = tokenUnits(BigInt(page.supplyUnits))
  const first = BigInt(page.offset) + 1n
  const last = BigInt(page.offset) + BigInt(page.holdings.length)
  return (
    <section className="holder-directory-page" aria-labelledby="holder-directory-title">
      {title}
      <p className="note" role="status">
        {page.holdings.length
          ? `Holders ${first}–${last} of ${page.total}, by address.`
          : page.total === '0'
            ? 'No holders at this block.'
            : `No holders after this address; ${page.total} in all.`}{' '}
        Balances and shares are at this block; user or external labels are current.
      </p>
      {page.latest.number !== page.pin.number && (
        <p className="note">
          The report has moved to block {page.latest.number}; this list stays at block{' '}
          {page.pin.number}.{' '}
          <a
            href={`/admin/holders?at=${page.latest.number}.${page.latest.hash}`}
            data-holder-directory-page=""
          >
            Start again at block {page.latest.number}
          </a>
        </p>
      )}
      <HolderDirectoryRows holdings={page.holdings} first={first} supply={supply} />
      <nav className="holder-pager" aria-label="Holder pages">
        <p className="note">{page.next ? 'More holders follow.' : 'End of holders.'}</p>
        {after && (
          <a href={href(null)} data-holder-directory-page="">
            First holders
          </a>
        )}{' '}
        {page.next && (
          <a href={href(page.next)} data-holder-directory-page="">
            Next holders
          </a>
        )}
      </nav>
    </section>
  )
}

// ------------------------------------------------------------------------------------- page

function feeCosts(r: Report): FeeCosts | null {
  if (r.state !== 'available') return null

  const fees = r.observations.filter((o) => o.type === 'fee' && o.units)
  return {
    count: fees.length,
    total: feeUnits(fees.reduce((n, o) => n + BigInt(o.units!), 0n)),
  }
}

function BackingPanels({
  r,
  live,
  list,
}: {
  r: Report
  live: Live
  list: Service[]
}) {
  const amm = (
    <div className="panel" id="fee-amm" data-panel="">
      <div data-region="fee-amm">
        <div className="panel-head">
          <h2>Fee AMM</h2>
          <p>The pool that converts sponsored fees into the validator’s token.</p>
        </div>
        <FeeAnswers
          pool={live.pool}
          maxFeeUnits={live.maxFeeUnits}
          feeSymbol={live.feeSymbol}
          costs={feeCosts(r)}
        />
      </div>
    </div>
  )

  if (r.state !== 'available') {
    return (
      <>
        <div className="panel" id="overview" data-panel="">
          <div data-region="overview">
            <h2 className="sr-only">Overview</h2>
            <section className="hero hero-critical" aria-label="Backing">
              <p className="hero-status hero-unavailable">Unavailable</p>
              <p role="status" className="hero-note">
                Report unavailable: {r.state}.
                {r.pin && ` Last indexed block ${r.pin.number} (${r.pin.hash}).`} Figures are
                withheld until the report is available again.
              </p>
            </section>
            <Services list={list} />
          </div>
        </div>
        {amm}
      </>
    )
  }

  return (
    <>
      <div className="panel" id="overview" data-panel="">
        <div data-region="overview">
          <Overview r={r} list={list} />
        </div>
      </div>
      <div className="panel" id="sheet" data-panel="">
        <div data-region="sheet">
          <Sheet r={r} />
        </div>
      </div>
      <div className="panel" id="holders" data-panel="">
        <div className="holders-index" data-region="holders">
          <Holders r={r} />
        </div>
        <div className="holder-view" data-holder-view="" hidden></div>
      </div>
      {amm}
    </>
  )
}

/**
 * Static HTML works without hydration; /admin/tabs.js turns the panels into tabs and
 * /admin/live.js swaps the [data-region] parts in place when the ledger changes.
 * tools/local-journey/admin.ts and tools/replay/chromium.ts read this markup: keep the h1
 * outside the panels, the "As of block" line, "#sources + p", source transaction links, the
 * evidence dt labels, data-warning, data-holders and data-wallet.
 */
export function Backing({ report: r, live = offline }: { report: Report; live?: Live }) {
  const { level, warnings } = assess(r, live)
  const list = services(r, live)

  // A new block alone refreshes the page quietly; a change in the figures is announced.
  const content = r.state === 'available' ? { ...r, pin: null, head: null, lag: null } : r
  return (
    <main
      data-status={level}
      data-status-label={railStatus(r, live).label}
      data-version={fingerprint([r, live])}
      data-content={fingerprint([content, live.services, live.pool?.at.validatorUnits])}
      data-block={r.pin?.number ?? ''}
    >
      <div className="report-head">
        <h1>Issuer balance sheet</h1>
        <div className="report-meta" data-region="asof">
          {r.state === 'available' && (
            <p className="as-of">
              As of block <strong>{r.pin.number}</strong>, {r.lag} behind
            </p>
          )}
        </div>
        <p className="live" role="status" aria-live="polite" data-live=""></p>
      </div>
      <div data-region="banner">
        <Banner warnings={warnings} level={level} />
      </div>
      <BackingPanels r={r} live={live} list={list} />
    </main>
  )
}
