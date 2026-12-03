import { Hono, type MiddlewareHandler } from 'hono'
import { blobLimit, jsonObject, type AuthEnv } from '../identity/http.ts'
import type { Operations } from './operations.ts'
import { PaymentError, type PublicKind } from './terms.ts'

export function createPaymentRoutes(
  operations: Operations,
  requireWallet: MiddlewareHandler<AuthEnv>,
) {
  const routes = new Hono<AuthEnv>()
  const paths: [PublicKind, string][] = [
    ['deposit', '/api/deposits'],
    ['transfer', '/api/transfers'],
    ['redemption', '/api/redemptions'],
  ]

  for (const [kind, path] of paths) {
    routes.post(path, requireWallet, blobLimit, async (c) => {
      const body = await jsonObject(c)

      if (!body) return c.json({ error: 'Expected a JSON object' }, 400)

      const op = await operations.create(
        c.get('wallet'),
        kind,
        c.req.header('Idempotency-Key') ?? '',
        body,
      )
      return c.json(op)
    })
  }

  routes.get('/api/operations/:id', requireWallet, async (c) =>
    c.json(await operations.status(c.get('wallet'), c.req.param('id'))),
  )
  routes.onError((error, c) => {
    if (error instanceof PaymentError) return c.json({ error: error.message }, error.status)

    return c.json({ error: 'Payment service unavailable; retry with the same key' }, 503)
  })
  return routes
}
