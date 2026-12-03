import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { Hono } from 'hono'
import { testDatabase } from '../../db/test-database.ts'
import type { Database } from '../../db/index.ts'
import { createIdentity, type AuthEnv } from '../../server/identity/index.ts'
import { system } from '../../shared/runtime/index.ts'

export const pin = {
  chainId: 42431,
  decimals: 6,
  token: '0x0000000000000000000000000000000000000001',
  controller: '0x0000000000000000000000000000000000000002',
  sponsor: '0x0000000000000000000000000000000000000003',
  explorer: 'https://explore.testnet.tempo.xyz',
  maxFeeUnits: '100000',
}

export function disposableDatabase() {

  // testDatabase synchronously chooses its backend before its first await.
  if (process.env.DATABASE_URL) throw Error('Refusing external storage')

  return testDatabase()
}

export async function counts(db: Database) {
  const { rows } = await db.transaction((tx) =>
    tx.query(`SELECT (SELECT count(*)::int FROM credentials) AS credentials,
                     (SELECT count(*)::int FROM wallet_sessions) AS sessions`),
  )
  return rows[0]
}

// Text for the page, scripts and styles; bytes for the wallet's font files.
export type Assets = ReadonlyMap<string, string | Uint8Array<ArrayBuffer>>

const types: Record<string, string> = {
  js: 'text/javascript',
  css: 'text/css',
  woff2: 'font/woff2',
  otf: 'font/otf',
  svg: 'image/svg+xml',
}

// No filesystem router, application bootstrap, RPC client, payment writer or signer.
export function site(db: Database, origin: string, assets: Assets) {
  assert.match(origin, /^http:\/\/localhost:[1-9]\d{0,4}$/)
  const { routes, requireWallet } = createIdentity({
    db,
    origin,
    rpId: 'localhost',
    runtime: system,
  })
  const app = new Hono<AuthEnv>()
  const ticket = randomBytes(32).toString('hex')
  let admitted = 0
  app.onError((_error, c) => c.body(null, 500))
  app.use('*', async (c, next) => {
    const url = new URL(c.req.url)

    if (url.origin !== origin || c.req.header('x-test-run') !== ticket || url.search) {
      return c.body(null, 403)
    }

    if (++admitted > 256) return c.body(null, 429)

    c.header('Cache-Control', 'no-store')
    return next()
  })
  app.route('/', routes)
  app.get('/api/deployment', (c) => c.json(pin))
  app.get('/api/wallet', requireWallet, (c) =>
    c.json({
      owner: c.get('wallet'),
      chainId: pin.chainId,
      token: pin.token,
      finalized: { block: '1', balanceUnits: '0', activity: [] },
      recent: [],
      pending: [],
    }),
  )

  // The shipped failure UI sends an optional diagnostic. Drop it without reading the body.
  app.post('/api/diagnostics/wallet-failure', (c) => c.body(null, 204))
  app.get('/favicon.ico', (c) => c.body(null, 204))
  app.get('*', (c) => {
    const path = c.req.path
    const data = assets.get(path)

    if (data === undefined) return c.body(null, 404)

    c.header('Content-Type', path === '/' ? 'text/html' : types[path.split('.').pop()!]!)
    return c.body(data)
  })
  return { app, ticket }
}
