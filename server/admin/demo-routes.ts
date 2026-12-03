import { Hono, type Context } from 'hono'
import { blobLimit, browserGuard, jsonObject } from '../identity/http.ts'
import { topUpScript } from '../../web/admin/TopUps.ts'
import { TopUpRefused } from './demo-journal.ts'
import type { DemoDashboard } from './demo-wiring.ts'

/** Requests the public top-up API serves at once; more answer 429 instead of queueing. */
const maxTopUpRequests = 4

/**
 * The demo dashboard's public top-up API. Anonymous by design, but every write needs the exact
 * configured Origin, exact fields and a server-issued confirmation; the service fixes targets,
 * recipients and amounts. Nothing here exposes keys, signed bytes, raw journals or diagnostics.
 */
export function demoRoutes(demo: DemoDashboard) {
  const app = new Hono()
  const guard = browserGuard(demo.origin)
  const { topUps } = demo
  let busy = 0

  app.get('/admin/top-ups.js', (c) =>
    c.body(topUpScript, 200, {
      'Content-Type': 'text/javascript',
      'Cache-Control': 'no-store',
    }),
  )
  app.use('/api/demo/*', guard, blobLimit, async (c, next) => {
    c.header('X-Content-Type-Options', 'nosniff')

    if (busy >= maxTopUpRequests) return c.json({ error: 'Top-ups busy; retry shortly' }, 429)

    busy++

    try {
      return await next()
    } finally {
      busy--
    }
  })

  const exact = async (c: Context, fields: string) => {
    const body = await jsonObject(c)

    if (!body || Object.keys(body).sort().join() !== fields)
      throw new TopUpRefused(400, 'Unexpected top-up fields')

    return body
  }

  app.get('/api/demo/top-ups', async (c) => c.json(await topUps.catalog()))
  app.post('/api/demo/top-ups', async (c) => {
    const body = await exact(c, 'id,target')
    return c.json(await topUps.propose(body.id, body.target))
  })
  app.get('/api/demo/top-ups/:id', async (c) => c.json(await topUps.status(c.req.param('id'))))
  app.post('/api/demo/top-ups/:id/confirm', async (c) => {
    const body = await exact(c, 'confirmation')
    return c.json(await topUps.confirm(c.req.param('id'), body.confirmation))
  })
  app.onError((error, c) =>
    error instanceof TopUpRefused
      ? c.json({ error: error.message }, error.status)
      : c.json({ error: 'Top-up service unavailable. Repeat the same request to reconcile.' }, 503),
  )
  return app
}
