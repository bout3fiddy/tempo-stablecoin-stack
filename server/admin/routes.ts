import { Hono, type Context, type MiddlewareHandler } from 'hono'
import type { Address } from 'viem'
import { streamSSE } from 'hono/streaming'
import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  Backing,
  HolderDirectoryPage,
  railStatus,
  roleName,
  SourcePage,
  type Live,
} from '../../web/admin/Backing.tsx'
import { HolderDetail } from '../../web/admin/HolderDetail.tsx'
import { fingerprint } from '../../web/admin/format.ts'
import type { createAdmin } from '../identity/admin.ts'
import { address } from '../payments/terms.ts'
import type { HolderBalance, Report, SomeHolderReads } from './report.ts'
import {
  adminDocument,
  csp,
  css,
  liveScript,
  login,
  signInScript,
  tabsScript,
} from '../../web/admin/page.ts'
import { topUpPanel } from '../../web/admin/TopUps.ts'
import { demoRoutes } from './demo-routes.ts'
import type { DemoDashboard } from './demo-wiring.ts'
import type { Database } from '../../db/index.ts'
import type { Scheduler } from '../../shared/runtime/index.ts'
import type { Diagnostics } from '../observability/diagnostics.ts'
import {
  parseHolderAfter,
  parseHolderCheckpoint,
  parseSourceCursor,
  sourcePage,
  type Checkpoint,
} from './snapshot.ts'
import {
  changeFeed,
  holderPage,
  HolderCursorError,
  type HolderPage,
  type Ledger,
} from './ledger.ts'
import { tokenUnits } from '../../shared/units.ts'

const html = (element: ReactElement) => renderToStaticMarkup(element)

/** A holder's balance at the report block, or why it is not shown. */
type Balance =
  | HolderBalance
  | { state: Exclude<Report['state'], 'available'> | 'unavailable'; pin: Checkpoint | null }
const js = { 'Content-Type': 'text/javascript' }
const maxEventStreams = 64
const maxReportReads = 8

/**
 * Includes the existing rate-limited operator session routes. Mount before static/SPA fallback.
 * `ledger` adds the live event stream's cheap change signal, holder history, service balances
 * and the Fee AMM pool read; without it the stream fingerprints the report itself and the page
 * shows no live chain reads. Treasury operations are parked in ./treasury.ts. `report` may
 * carry pinned holder reads (createReport's `directory` and `balance`); without them the holder
 * directory answers 503 and an unlisted holder's balance shows as unavailable. Only a pool
 * read capability is needed to show the reserve; no treasury operations are mounted here.
 *
 * `demo` (only the hosted demo, server/admin/demo.ts) makes /admin the credential-free admin
 * dashboard with public top-ups. It removes the operator sign-in page, its assets and its session
 * API (all 404), while every operator-only API stays behind the session guard and so refuses.
 */
export function adminRoutes(
  operator: ReturnType<typeof createAdmin>,
  report: (() => Promise<Report>) & SomeHolderReads,
  scheduler: Pick<Scheduler, 'every' | 'sleep'>,
  reader: { pool(): Promise<Live['pool']> } | null = null,
  ledger?: Ledger,
  database?: Database,
  demo: DemoDashboard | null = null,
  diagnostics?: Diagnostics,
) {
  const app = new Hono()
  const feed = changeFeed(
    scheduler,
    ledger ? () => ledger.signal() : async () => fingerprint(await report()),
    undefined,
    diagnostics ? { diagnostics } : undefined,
  )

  if (!demo) {
    app.route('/', operator.routes)
    app.get('/operator/page.css', (c) => c.body(css, 200, { 'Content-Type': 'text/css' }))
    app.get('/operator', (c) => {
      c.header('Cache-Control', 'no-store')
      c.header('Content-Security-Policy', csp)
      return c.html(login)
    })
    app.get('/operator/sign-in.js', (c) => c.body(signInScript, 200, js))
  }

  // Only demo deployments expose /admin HTML views and SSE publicly; non-demo deployments guard
  // every /admin view behind operator.requireAdmin (F4).
  const views = new Hono()

  if (!demo) views.use('*', operator.requireAdmin)

  views.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    c.header('Content-Security-Policy', csp)
    await next()
  })
  views.get('/page.css', (c) => c.body(css, 200, { 'Content-Type': 'text/css' }))
  views.get('/tabs.js', (c) => c.body(tabsScript, 200, js))
  views.get('/live.js', (c) => c.body(liveScript, 200, js))

  // Live updates: one shared check of the ledger; each stream hears only real changes.
  let streams = 0

  function events(c: Context) {
    if (c.req.method === 'HEAD') return c.body(null, 200, { 'Content-Type': 'text/event-stream' })

    if (streams >= maxEventStreams) return c.text('Dashboard busy; retry later', 429)

    return streamSSE(c, async (stream) => {
      streams++
      const closed = new AbortController()

      // Signals invalidate the whole report. A stalled client needs at most one pending write.
      let writing = false
      const stop = feed.subscribe((version) => {
        if (writing) return

        writing = true
        void stream
          .writeSSE({ event: 'ledger', data: version })
          .catch(() => closed.abort())
          .finally(() => {
            writing = false
          })
      })
      stream.onAbort(() => closed.abort())

      try {
        while (!closed.signal.aborted) {
          await scheduler.sleep(20_000, closed.signal).catch(() => undefined)

          if (!closed.signal.aborted) await stream.write(': keep-alive\n\n')
        }
      } finally {
        stop()
        streams--
      }
    })
  }

  views.get('/events', events)

  // Keep the original API, including the operator's stream, behind the session guard.
  app.use('/api/admin/*', operator.requireAdmin)
  app.get('/api/admin/events', events)
  app.get('/api/admin/backing', async (c) => c.json(await report()))

  /** Service balances and the pool, read beside the report; a failed read shows as unknown. */
  async function live(): Promise<Live> {
    if (!ledger) return { services: [], pool: null, maxFeeUnits: null, feeSymbol: 'fee token' }

    const [services, pool] = await Promise.all([
      ledger.services().catch(() => []),
      reader?.pool().catch(() => null) ?? null,
    ])
    return { services, pool, maxFeeUnits: ledger.maxFeeUnits, feeSymbol: ledger.feeSymbol }
  }

  // Leave database and RPC capacity for payments when many viewers open drill-downs at once.
  let reading = 0
  const readView: MiddlewareHandler = async (c, next) => {
    if (reading >= maxReportReads) return c.text('Dashboard busy; retry later', 429)

    reading++

    try {
      return await next()
    } finally {
      reading--
    }
  }
  views.get('/report', readView, async (c) => {
    const [r, l] = await Promise.all([report(), live()])
    return c.html(html(createElement(Backing, { report: r, live: l })))
  })

  // A listed holder's figures come from the report; any other address is read at the same
  // report block. Nothing falls back to a latest-state read.
  async function holder(raw: string, page: HolderPage) {
    const wallet = address(raw)
    const [r, history] = await Promise.all([report(), ledger?.holder(wallet, page)])
    const listed =
      r.state === 'available' ? r.holdings.find((h) => h.wallet.toLowerCase() === wallet) : null
    const balance: Balance =
      r.state !== 'available'
        ? { state: r.state, pin: r.pin }
        : listed
          ? {
              state: 'available',
              pin: r.pin,
              role: listed.role,
              units: listed.units,
              supplyUnits: r.supplyUnits,
            }
          : report.balance
            ? await report.balance(wallet, r.pin)
            : { state: 'unavailable', pin: r.pin }
    return { r, wallet, history, balance }
  }

  // Each list pages by its own cursor (`events`, `operations`); nothing else is accepted.
  function pageOf(c: Context) {
    const query = c.req.queries()

    if (
      Object.entries(query).some(([k, v]) => !['events', 'operations'].includes(k) || v.length > 1)
    )
      throw new HolderCursorError('Unexpected holder history query')

    return holderPage({ events: query.events?.[0], operations: query.operations?.[0] })
  }

  app.get('/api/admin/holders/:wallet', async (c) => {
    if (!ledger) return c.json({ error: 'Holder history unavailable' }, 503)

    let wallet: Address, page: HolderPage

    try {
      wallet = address(c.req.param('wallet'))
      page = pageOf(c)
    } catch (error) {
      return c.json(
        {
          error: error instanceof HolderCursorError ? error.message : 'Expected a wallet address',
        },
        400,
      )
    }

    return c.json(await ledger.holder(wallet, page))
  })
  views.get('/holders/:wallet', readView, async (c) => {
    let found

    try {
      found = await holder(c.req.param('wallet'), pageOf(c))
    } catch (error) {
      if (error instanceof HolderCursorError)
        return c.html('<p class="empty">Unknown holder history page.</p>', 400)

      return c.html('<p class="empty">Unknown wallet.</p>', 400)
    }

    const { r, wallet, history, balance } = found
    const known = balance.state === 'available' ? balance : null
    const role = 'role' in balance ? balance.role : null
    return c.html(
      html(
        createElement(HolderDetail, {
          history: history ?? { wallet, pin: null, events: [], operations: [], truncated: false },
          role: role ? roleName(role) : null,
          units: known ? tokenUnits(BigInt(known.units)) : null,
          supply: tokenUnits(known ? BigInt(known.supplyUnits) : 0n),
          explorerBase: r.state === 'available' ? r.explorerBase : '',
          block: balance.pin?.number ?? null,
          unavailable: known ? null : balance.state,
        }),
      ),
    )
  })

  // Every holder at a pinned report block, by address, one bounded page per request.
  // `at` is the report checkpoint `block.hash`; `after` the previous page's last address.
  views.get('/holders', readView, async (c) => {
    const query = c.req.queries()
    const single = Object.entries(query).every(
      ([name, values]) => (name === 'at' || name === 'after') && values.length === 1,
    )
    const at = single && query.at ? parseHolderCheckpoint(query.at[0]!) : null
    const after = single && query.after ? parseHolderAfter(query.after[0]!) : null

    if (!at || (query.after && !after))
      return c.html('<p class="empty">Unknown holder page.</p>', 400)

    if (!report.directory) return c.html('<p class="empty">Holder pages unavailable.</p>', 503)

    const page = await report.directory(at, after)
    const status =
      page.state === 'available'
        ? 200
        : page.state === 'unknown page'
          ? 400
          : page.state === 'checkpoint mismatch'
            ? 409
            : 503
    return c.html(html(createElement(HolderDirectoryPage, { page, after })), status)
  })

  // Bank sources after the report's bounded list, one fixed page per cursor.
  views.get('/sources', readView, async (c) => {
    if (!database) return c.html('<p class="empty">Source pages unavailable.</p>', 503)

    const query = c.req.queries()
    const raw = query.after
    const cursor =
      raw?.length === 1 && Object.keys(query).length === 1 ? parseSourceCursor(raw[0]!) : null

    if (!cursor) return c.html('<p class="empty">Unknown source page.</p>', 400)

    const [r, page] = await Promise.all([report(), sourcePage(database, cursor)])
    return c.html(html(createElement(SourcePage, { ...page, available: r.state === 'available' })))
  })
  views.get('/', readView, async (c) => {
    const [r, l, signedIn] = await Promise.all([
      report(),
      live(),
      demo ? false : operator.signedIn(c),
    ])
    return c.html(
      adminDocument(
        html(createElement(Backing, { report: r, live: l })),
        railStatus(r, l),
        signedIn,
        demo ? topUpPanel : null,
      ),
    )
  })

  // Only the explicit report GET handlers and the demo's public top-ups bypass this gate.
  // Keep later mounts private.
  if (demo) app.route('/', demoRoutes(demo))

  app.route('/admin', views)
  app.use('/admin/*', operator.requireAdmin)
  app.onError((_error, c) => c.json({ error: 'Operator report unavailable' }, 503))
  return app
}
