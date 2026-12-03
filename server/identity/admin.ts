import { timingSafeEqual } from 'node:crypto'
import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { requireThat } from '../../chain/deploy/network.ts'
import type { Database } from '../../db/index.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import {
  attachCookie,
  blobLimit,
  browserGuard,
  digest,
  issueSession,
  jsonObject,
  logout,
  sessionDigest,
} from './http.ts'

export function createAdmin(config: {
  db: Database
  origin: string
  credential: string
  runtime: Pick<Runtime, 'clock' | 'entropy'>
}) {
  const { db, origin, runtime } = config
  const now = () => new Date(runtime.clock.now())

  requireThat(typeof config.credential === 'string', 'Configure a random operator secret')
  requireThat(
    config.credential.length >= 32,
    'Configure a random operator secret of at least 32 characters',
  )

  const expected = Buffer.from(digest(config.credential), 'hex')
  requireThat(expected.length === 32, 'Operator digest length mismatch')
  const routes = new Hono()
  const guard = browserGuard(origin)
  routes.use('/api/operator/*', guard, blobLimit)
  routes.post('/api/operator/session', async (c) => {
    const body = await jsonObject(c)
    const t = now()

    // One operator, one shared limit across all processes. Never key on forwarded IP headers.
    const slot = await db.transaction((tx) =>
      tx.query(
        `INSERT INTO admin_login_limit
      AS l(singleton,window_start,attempts) VALUES (true,$1,1) ON CONFLICT(singleton) DO UPDATE
      SET attempts=CASE WHEN l.window_start<=$2 THEN 1 ELSE l.attempts+1 END,
          window_start=CASE WHEN l.window_start<=$2 THEN $1 ELSE l.window_start END
      WHERE l.window_start<=$2 OR l.attempts<5 RETURNING attempts`,
        [t, new Date(+t - 60_000)],
      ),
    )

    if (!slot.rows.length) return c.json({ error: 'Operator login rate limited' }, 429)

    if (
      typeof body?.credential !== 'string' ||
      !timingSafeEqual(expected, Buffer.from(digest(body.credential), 'hex'))
    ) {
      return c.json({ error: 'Invalid operator credential' }, 401)
    }

    const session = await db.transaction((tx) => issueSession(tx, runtime.entropy, t))
    attachCookie(c, 'admin', session)
    return c.body(null, 204)
  })
  routes.post('/api/operator/logout', (c) => logout(c, db, 'admin'))

  async function signedIn(c: Context) {
    const token = sessionDigest(c, 'admin')

    if (!token) return false

    const { rows } = await db.transaction((tx) =>
      tx.query('SELECT 1 FROM admin_sessions WHERE digest=$1 AND expires_at>$2', [token, now()]),
    )
    return rows.length === 1
  }

  const requireAdmin: MiddlewareHandler = (c, next) =>
    guard(c, async () => {
      if (!(await signedIn(c))) {
        c.res = c.json({ error: 'Operator session required' }, 401)
        return
      }

      await next()
    })
  return { routes, requireAdmin, signedIn }
}
