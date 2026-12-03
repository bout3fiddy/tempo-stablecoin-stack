import { createHash } from 'node:crypto'
import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { compress } from 'hono/compress'
import { serveStatic } from '@hono/node-server/serve-static'
import type { Files } from '../../shared/runtime/index.ts'

// The wallet's build (web/dist, from `vite build web`): index.html and its content-hashed assets.
// Mounted after every server route, so it shadows none of them.

/** Wallet pages: each panel has its own URL and the browser app renders it from index.html. */
const walletPages = [
  '/',
  '/activity',
  '/activity/:id{[\\da-fA-F]{8}-[\\da-fA-F]{4}-[\\da-fA-F]{4}-[\\da-fA-F]{4}-[\\da-fA-F]{12}}',
  '/settings',
  '/recover',
  '/recover/action',
  '/recovery/mail',
  '/deposit',
  '/send',
  '/receive',
  '/redeem',
  '/pay/:id',
]

/** Paths the server owns: an unknown one is a plain 404, never the wallet's "Page not found". */
const serverOwned = /^\/(?:api|assets|health)(?:\/|$)|^\/(?:admin|operator)/

const index = 'web/dist/index.html'
const immutable = 'public, max-age=31536000, immutable'

// Wallet SPA security headers (F7): defense-in-depth against XSS, clickjacking and Referer leaks.
const walletCsp = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "style-src-attr 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'",
].join('; ')

// Gzip the wallet's text when the browser accepts it. A proxy in front (deploy/proxy.conf) passes
// an encoded response through unchanged, so nothing is encoded twice; without one (./deploy.sh
// local, local/) this is the only compression. API responses and plain 404s are left alone.
const compressed = compress({
  encoding: 'gzip',
  threshold: 512,
  contentTypeFilter: /^(?:text\/(?:html|css|javascript)|application\/json|image\/svg\+xml)\b/,
})

function cached(value: string): MiddlewareHandler {
  return async (c, next) => {
    await next()

    if (c.res.ok) c.header('Cache-Control', value)
  }
}

/** Whether `If-None-Match` names `tag`; compression weakens the tag it was sent with. */
function fresh(header: string | undefined, tag: string) {
  return !!header?.split(',').some((t) => t.trim().replace(/^W\//, '') === tag || t.trim() === '*')
}

export function webRoutes(files: Pick<Files, 'read' | 'list'>) {
  const app = new Hono()
  app.use('*', async (c, next) => {
    await next()
    c.header('Content-Security-Policy', walletCsp)
    c.header('X-Frame-Options', 'DENY')
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Referrer-Policy', 'no-referrer')
  })

  // index.html is read per request: a rebuilt wallet is served without a restart.
  const page = (status: 200 | 404) => (c: Context) => {
    let body: Buffer

    try {
      body = files.read(index, 1 << 16)
    } catch {
      return c.notFound()
    }

    c.header('Cache-Control', 'no-cache')

    if (status === 200) {
      const tag = `"${createHash('sha256').update(body).digest('base64url').slice(0, 27)}"`
      c.header('ETag', tag)

      if (fresh(c.req.header('If-None-Match'), tag)) return c.body(null, 304)
    }

    return c.html(body.toString('utf8'), status)
  }

  for (const path of walletPages) app.get(path, compressed, page(200))

  app.get(
    '/assets/*',
    compressed,
    cached(immutable),
    serveStatic({ root: 'web/dist' }),
  )

  // index.html links its hashed favicon; pages without one (the issuer dashboard) ask here.
  app.get('/favicon.ico', (c) => {
    try {
      const name = files.list('web/dist/assets').find((n) => /^favicon-[\w-]+\.svg$/.test(n))

      if (name)
        return c.body(new Uint8Array(files.read(`web/dist/assets/${name}`, 1 << 16)), 200, {
          'Content-Type': 'image/svg+xml',
          'Cache-Control': 'public, max-age=86400',
        })
    } catch {
      // No build: nothing to show.
    }

    return c.body(null, 204, { 'Cache-Control': 'public, max-age=86400' })
  })

  // Any other page is the wallet's own "Page not found", with its status.
  app.get(
    '*',
    async (c, next) => (serverOwned.test(c.req.path) ? c.notFound() : next()),
    compressed,
    page(404),
  )
  return app
}
