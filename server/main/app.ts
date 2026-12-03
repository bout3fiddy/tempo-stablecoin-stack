import { redemptionRoutes } from '../redemption/routes.ts'
import { adminRoutes } from '../admin/routes.ts'
import type { Ledger } from '../admin/ledger.ts'
import type { DemoDashboard } from '../admin/demo-wiring.ts'
import type { Pool } from '../../web/admin/services.ts'
import type { HolderReads, Report } from '../admin/report.ts'
import { Hono } from 'hono'
import type { Address } from 'viem'
import type { Database } from '../../db/index.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import type { WalletPayments } from './payment-authority.ts'
import type { GrantPolicy } from '../identity/grant.ts'
import { createIdentity, createAdmin, type AuthEnv } from '../identity/index.ts'
import { blobLimit, jsonObject } from '../identity/http.ts'
import type { Operation, Operations } from '../payments/operations.ts'
import { PaymentError } from '../payments/terms.ts'
import { historyRoutes } from '../payments/history.ts'
import { linkRoutes } from '../links/routes.ts'
import { createLinks } from '../links/store.ts'
import { operationDTO, walletDTO, type BalanceAt } from './projections.ts'
import type { Deployment } from './ports.ts'
import { publicPin } from './pin.ts'
import { Attempts } from '../observability/attempts.ts'
import { browserReports, reportPath } from '../observability/browser.ts'
import { Diagnostics, observe } from '../observability/diagnostics.ts'
import { webRoutes } from './web.ts'
import { publicBindings } from '../recovery-bridge/pins.ts'
import { requireBridge, site } from '../recovery-bridge/protocol.ts'
import { walletRecoveryRoutes } from './recovery-routes.ts'

export { publicPin }

// The signature route accepts only after session and owner validation.
export interface SponsoredPayments {
  project(owned: Operation): Promise<Record<string, unknown>>
  accept(owner: Address, id: string, body: Record<string, unknown>): Promise<unknown>
}

function mountPaymentRoutes(
  app: Hono<AuthEnv>,
  db: Database,
  p: Deployment,
  ops: Operations,
  runtime: Runtime,
  requireWallet: ReturnType<typeof createIdentity>['requireWallet'],
  sponsorship: () => SponsoredPayments,
) {
  app.post('/api/deposits', requireWallet, blobLimit, async (c) => {
    const body = await jsonObject(c)

    if (c.get('walletAuthority') === 'limited')
      return c.json({ error: 'Limited recovery access' }, 403)

    if (!body) return c.json({ error: 'Expected deposit terms' }, 400)

    const o = await ops.create(
      c.get('wallet'),
      'deposit',
      c.req.header('Idempotency-Key') ?? '',
      body,
    )
    return c.json(await operationDTO(db, p, o, new Date(runtime.clock.now())))
  })
  app.get('/api/operations/:id', requireWallet, async (c) => {
    const op = await ops.status(c.get('wallet'), c.req.param('id'))
    return c.json(
      op.kind === 'transfer' || op.kind === 'redemption'
        ? await sponsorship().project(op)
        : await operationDTO(db, p, op, new Date(runtime.clock.now())),
    )
  })

  for (const kind of ['transfer', 'redemption'] as const) {
    app.post(`/api/${kind}s`, requireWallet, blobLimit, async (c) => {
      const extension = sponsorship()
      const body = await jsonObject(c)

      if (!body) return c.json({ error: 'Expected payment terms' }, 400)

      const op = await ops.create(
        c.get('wallet'),
        kind,
        c.req.header('Idempotency-Key') ?? '',
        body,
      )
      return c.json(await extension.project(op))
    })
  }

  app.post('/api/operations/:id/signature', requireWallet, blobLimit, async (c) => {
    const extension = sponsorship()
    const owner = c.get('wallet') as Address
    const op = await ops.status(owner, c.req.param('id'))
    const body = await jsonObject(c)

    if (!body || (op.kind !== 'transfer' && op.kind !== 'redemption')) {
      return c.json({ error: 'Not a signing operation' }, 400)
    }

    const result = await extension.accept(owner, op.id, body)
    return result ? c.json(result) : c.body(null, 204)
  })

  // Withdraw an unsigned review now instead of waiting out its quote; the body is ignored. It
  // answers as GET /api/operations/:id does: `expired`, or 409 once anything was signed.
  app.post('/api/operations/:id/cancel', requireWallet, blobLimit, async (c) => {
    const extension = sponsorship()
    return c.json(await extension.project(await ops.cancel(c.get('wallet'), c.req.param('id'))))
  })
}

function mountOperatorProgress(
  app: Hono<AuthEnv>,
  db: Database,
  p: Deployment,
  requireAdmin: ReturnType<typeof createAdmin>['requireAdmin'],
  scanStatus: () => { head: string | null; scanFailed: boolean },
  diagnostics: Diagnostics,
) {
  app.get('/api/operator/progress', requireAdmin, async (c) => {
    const {
      rows: [progress],
    } = await db.transaction((tx) =>
      tx.query(
        `SELECT
      (SELECT cents FROM cash_position WHERE singleton) AS "cashCents",
      (SELECT coalesce(sum(o.units),0)::text FROM operations o
        JOIN funded_obligations f ON f.operation_id=o.id
        WHERE f.minted_event_id IS NULL) AS "unmintedUnits",
      (SELECT healthy FROM issuer_health) AS "issuerHealthy",
      (SELECT count(*) FROM scan_exceptions) AS "deferredReceipts",
      (SELECT block_number FROM scan_cursors
        WHERE stream='activity' AND emitter=$2 AND chain_id=$1)
        AS "discoveryThrough",
      (SELECT count(*) FROM mint_jobs WHERE state='stalled') AS "stalledJobs",
      (SELECT count(*) FROM signed_attempts WHERE state='stalled') AS "stalledAttempts",
      (SELECT count(*) FROM incompatible_funding) AS "incompatibleFunding",
       (SELECT count(*) FROM payout_retries WHERE stalled) AS "stalledPayouts",
       (SELECT count(*) FROM finalized_events WHERE event_type IN ('unmatchedMint','Minted')
        AND operation_id IS NULL) AS "unmatchedMints",
      (SELECT block_number FROM scan_cursors WHERE chain_id=$1 AND emitter=$2 AND stream='activity')
        AS "indexedThrough"`,
        [p.chainId, p.token.toLowerCase()],
      ),
    )
    const { head, scanFailed } = scanStatus()

    if (scanFailed || head !== null)
      diagnostics.emit({
        event: 'service',
        stage: 'scan_snapshot',
        outcome: scanFailed ? 'failed' : 'ok',
      })

    const last = progress?.indexedThrough ?? p.startBlock - 1n
    const distance = head === null ? null : BigInt(head) - BigInt(last)
    return c.json({
      ...progress,
      observedFinalizedHead: head,
      scanFailed,
      lagBlocks: distance === null ? null : String(distance > 0n ? distance : 0n),
    })
  })
}

function mountBaseMiddleware(
  app: Hono<AuthEnv>,
  origin: string,
  attempts: Attempts,
  diagnostics: Diagnostics,
  runtime: Runtime,
) {
  app.onError((err, c) =>
    err instanceof PaymentError
      ? c.json({ error: err.message }, err.status)
      : 'code' in err && err.code === 'P0503'
        ? c.json({ error: 'Issuance paused pending reconciliation; no new credit' }, 503)
        : c.json({ error: 'Service unavailable; retain the same operation and key' }, 503),
  )
  app.use('*', async (c, next) => {
    const start = runtime.clock.monotonic()
    const path = c.req.path

    if (
      c.req.method === 'POST' &&
      c.req.header('Origin') === origin &&
      (path === '/api/identity/challenge' || path === '/api/identity/session')
    ) {
      c.set('supportRef', attempts.get(c.req.header('Idempotency-Key')))
    }

    await next()

    if (path !== reportPath)
      diagnostics.emit({
        event: 'http',
        stage: 'request',
        outcome: c.res.status < 400 ? 'ok' : 'failed',
        status: c.res.status,
        durationMs: runtime.clock.monotonic() - start,
        ref: c.get('supportRef'),
      })
  })
  app.use('/api/*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    await next()
  })
}

function mountAdminAndRecovery(
  app: Hono<AuthEnv>,
  db: Database,
  p: Deployment,
  auth: { origin: string; runtime: Runtime; recovery?: GrantPolicy },
  identity: ReturnType<typeof createIdentity>,
  admin: ReturnType<typeof createAdmin>,
  attempts: Attempts,
  report:
    | ((() => Promise<Report>) & {
        ledger?: Ledger
        pool?: () => Promise<Pool | null>
      } & Partial<HolderReads>)
    | undefined,
  diagnostics: Diagnostics,
  demo: DemoDashboard | null,
) {
  const { runtime } = auth

  if (auth.recovery) {
    const { deployment } = publicBindings(runtime.env)
    requireBridge(auth.origin === site)
    requireBridge(p.chainId === 42431)
    requireBridge(deployment.sponsor === p.sponsor.toLowerCase())
    requireBridge(deployment.token === p.token.toLowerCase())
    app.route('/', walletRecoveryRoutes(db, runtime, deployment, identity.requireWallet))
  }

  browserReports(app, auth.origin, attempts, diagnostics, runtime)
  app.route(
    '/',
    report
      ? adminRoutes(
          admin,
          Object.assign(() => observe(diagnostics, 'service', 'backing_report', report), {
            directory: report.directory,
            balance: report.balance,
          }),
          runtime.scheduler,
          report.pool ? { pool: report.pool } : null,
          report.ledger,
          db,
          demo,
          diagnostics,
        )
      : admin.routes,
  )
}

// `auth.runtime` is the routes' only source of time, timers and entropy. The report may carry the
// admin ledger and the finalized pool reader bound to the report's deployment. `demo` (only the
// hosted demo, server/admin/demo-wiring.ts) turns /admin into the public demo dashboard.
export function application(
  db: Database,
  p: Deployment,
  ops: Operations,
  balanceAt: BalanceAt,
  auth: {
    origin: string
    rpId: string
    credential: string
    runtime: Runtime
    paymentAuthority?: WalletPayments
    recovery?: GrantPolicy
  },
  sponsored: SponsoredPayments | undefined,
  scanStatus: () => { head: string | null; scanFailed: boolean } = () => ({
    head: null,
    scanFailed: false,
  }),
  report:
    | ((() => Promise<Report>) & {
        ledger?: Ledger
        pool?: () => Promise<Pool | null>
      } & Partial<HolderReads>)
    | undefined,
  diagnostics: Diagnostics,
  demo: DemoDashboard | null = null,
) {
  const { runtime } = auth
  const app = new Hono<AuthEnv>()
  const attempts = new Attempts(runtime)
  const identity = createIdentity({ db, ...auth, diagnostics })
  const admin = createAdmin({ db, ...auth })
  mountBaseMiddleware(app, auth.origin, attempts, diagnostics, runtime)
  app.route('/', identity.routes)
  mountAdminAndRecovery(app, db, p, auth, identity, admin, attempts, report, diagnostics, demo)
  app.get('/api/operator/diagnostics', admin.requireAdmin, (c) => c.json(diagnostics.stats()))
  app.route('/', redemptionRoutes(db, identity.requireWallet))
  app.get('/api/deployment', (c) => c.json(publicPin(p)))
  app.get('/api/wallet', identity.requireWallet, async (c) =>
    c.json({
      ...(await walletDTO(db, p, c.get('wallet') as Address, balanceAt)),
      signing: c.get('signing'),
    }),
  )
  app.route('/', historyRoutes(db, p, identity.requireWallet))
  const sponsorship = () => {
    if (!sponsored) throw new PaymentError(503, 'Sponsored signing disabled: incompatible intent')

    return sponsored
  }
  mountPaymentRoutes(app, db, p, ops, runtime, identity.requireWallet, sponsorship)

  // Payment links: checkout is a sponsored transfer, so it needs the same signing extension.
  const links = createLinks({ db, chainId: p.chainId, token: p.token, runtime })
  app.route(
    '/',
    linkRoutes(
      links,
      {
        payLink: (owner, key, id, body) => {
          sponsorship()
          return ops.payLink(owner, key, id, body)
        },
      },
      (op) => sponsorship().project(op),
      identity.requireWallet,
    ),
  )

  mountOperatorProgress(app, db, p, admin.requireAdmin, scanStatus, diagnostics)
  app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404))
  app.route('/', webRoutes(runtime.files))
  return app
}
