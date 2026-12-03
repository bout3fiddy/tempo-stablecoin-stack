import { Hono } from 'hono'
import { blobLimit, jsonObject } from '../identity/http.ts'
import { effects, need, Refused } from './amm-policy.ts'
import type { Operation } from './amm-journal.ts'
import type { Operations } from './amm-service.ts'

const fileText = (doc: ReturnType<Operations['handoff']>) => JSON.stringify(doc) + '\n'

// Mount only behind requireAdmin (including its configured exact-Origin POST guard).

export function ammRoutes(service: Operations | null) {
  function view(op: Operation | null) {
    if (!op) return null

    const { intent, hash, state, proof } = op
    const reviewSha256 = service && state === 'preview' ? service.reviewDigest(intent) : null
    const notice = 'notice' in op ? op.notice : null
    const explorerUrl = hash && service ? `${service.explorerBase}/tx/${hash}` : null
    return {
      intent,
      state,
      hash,
      proof,
      notice,
      effects: effects(intent),
      reviewSha256,
      explorerUrl,
    }
  }

  const app = new Hono()
  let busy = 0
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    c.header('X-Content-Type-Options', 'nosniff')

    if (!service) return c.json({ error: 'Fee AMM unavailable: pinned deployment required' }, 503)

    if (busy >= 3) return c.json({ error: 'Fee AMM busy; retry the same request' }, 429)

    busy++

    try {
      return await next()
    } finally {
      busy--
    }
  })
  app.get('/pool', async (c) => c.json(await service!.pool()))
  app.get('/latest', (c) => c.json(view(service!.latest())))
  app.get('/:id/status', async (c) => c.json(view(await service!.poll(c.req.param('id')))))
  app.get('/:id/instruction', (c) => {
    const doc = service!.handoff(c.req.param('id'))
    c.header('Content-Disposition', `attachment; filename="fee-amm-${doc.intent.id}.json"`)
    c.header('Content-Type', 'application/json; charset=utf-8')
    return c.body(fileText(doc))
  })
  app.post('/preview', blobLimit, async (c) => {
    const body = await jsonObject(c)
    need(
      body && Object.keys(body).sort().join() === 'amount,id,kind' && typeof body.id === 'string',
      'Expected exact preview fields',
    )
    return c.json(view(await service!.preview(body.id, body.kind, body.amount)))
  })
  app.post('/:id/submit', blobLimit, async (c) => {
    const body = await jsonObject(c)
    need(
      body && Object.keys(body).join() === 'bytes' && typeof body.bytes === 'string',
      'Expected signed file only',
    )
    return c.json(view(await service!.submit(c.req.param('id'), body.bytes)))
  })
  app.post('/:id/retry', blobLimit, async (c) => {
    const body = await jsonObject(c)
    need(body && !Object.keys(body).length, 'Retry accepts no replacement fields')
    return c.json(view(await service!.submit(c.req.param('id'))))
  })
  app.onError((e, c) =>
    e instanceof Refused
      ? c.json({ error: e.message }, 409)
      : c.json({ error: 'Chain or journal unavailable. Check status before retrying.' }, 503),
  )
  return app
}
