import { Hono } from 'hono'
import type { createAdmin } from '../identity/admin.ts'
import { controls, panel } from '../../web/admin/FeeAmm.ts'
import { csp } from '../../web/admin/page.ts'
import { ammRoutes } from './amm-routes.ts'
import type { Operations } from './amm-service.ts'

/**
 * Parked: treasury Fee AMM operations (preview, signed-file submit, retry, instruction download).
 * The operator console no longer mounts these routes or links the controls. They stay complete
 * and tested (web/admin/fee-amm.database.test.ts) so they can be restored by mounting this beside
 * adminRoutes; tools/fee-amm/browser/operator.chromium.ts mounts them that way in its own server
 * and drives /admin/treasury end to end.
 */
export function treasuryRoutes(
  operator: ReturnType<typeof createAdmin>,
  operations: Operations | null,
) {
  const app = new Hono()
  app.route('/', operator.routes)
  app.use('/admin/*', operator.requireAdmin)
  app.use('/api/admin/*', operator.requireAdmin)
  app.route('/api/admin/fee-amm', ammRoutes(operations))
  app.get('/admin/fee-amm.js', (c) =>
    c.body(controls, 200, { 'Content-Type': 'text/javascript' }),
  )
  app.get('/admin/treasury', (c) => {
    c.header('Content-Security-Policy', csp)
    return c.html(`<!doctype html><html lang="en"><meta charset="utf-8">
<title>Treasury operations</title><link rel="stylesheet" href="/operator/page.css">
<main>${panel}</main><script src="/admin/fee-amm.js" defer></script></html>`)
  })
  return app
}
