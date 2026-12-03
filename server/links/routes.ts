import { Hono, type MiddlewareHandler } from 'hono'
import { requireThat } from '../../chain/deploy/network.ts'
import { blobLimit, jsonObject, type AuthEnv } from '../identity/http.ts'
import type { Operation, Operations } from '../payments/operations.ts'
import type { Links } from './store.ts'

/**
 * Owner routes create and read the session wallet's own links. The public route returns only a
 * link's payable terms. Checkout is a signed-in wallet paying the stored terms: the request
 * carries no amount, recipient or memo, so a URL or body can never override the database.
 */
export function linkRoutes(
  links: Links,
  ops: Pick<Operations, 'payLink'>,
  project: (op: Operation) => Promise<Record<string, unknown>>,
  requireWallet: MiddlewareHandler<AuthEnv>,
) {
  requireThat(typeof links.create === 'function', 'Links store required')
  requireThat(typeof ops.payLink === 'function', 'Checkout handler required')
  requireThat(typeof project === 'function', 'Operation projector required')
  requireThat(typeof requireWallet === 'function', 'Wallet middleware required')
  const routes = new Hono<AuthEnv>()
  const key = (header: string | undefined) => header ?? ''

  routes.post('/api/links', requireWallet, blobLimit, async (c) => {
    const body = await jsonObject(c)

    if (!body) return c.json({ error: 'Expected payment link terms' }, 400)

    const wallet = c.get('wallet')
    requireThat(typeof wallet === 'string', 'Missing authenticated wallet')
    return c.json(await links.create(wallet, key(c.req.header('Idempotency-Key')), body))
  })
  routes.get('/api/wallet/links', requireWallet, async (c) =>
    c.json(await links.list(c.get('wallet'), c.req.query('before') ?? null)),
  )
  routes.get('/api/wallet/links/:id', requireWallet, async (c) =>
    c.json(await links.detail(c.get('wallet'), c.req.param('id'))),
  )
  routes.get('/api/wallet/received', requireWallet, async (c) =>
    c.json(await links.received(c.get('wallet'), c.req.query('before') ?? null)),
  )
  routes.get('/api/links/:id', async (c) => c.json(await links.view(c.req.param('id'))))
  routes.post('/api/links/:id/payments', requireWallet, blobLimit, async (c) => {
    const body = await jsonObject(c)

    // Only the payer's fee choice may be present; the ledger refuses any other field.
    if (!body) return c.json({ error: 'Expected a JSON object' }, 400)

    const wallet = c.get('wallet')
    requireThat(typeof wallet === 'string', 'Missing authenticated wallet')
    const op = await ops.payLink(
      wallet,
      key(c.req.header('Idempotency-Key')),
      c.req.param('id'),
      body,
    )
    requireThat(op.kind === 'transfer', 'Payment link checkout must create transfer')
    return c.json(await project(op))
  })
  return routes
}
