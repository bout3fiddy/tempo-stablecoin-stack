import { createHash } from 'node:crypto'
import type { Context, MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { requireThat } from '../../chain/deploy/network.ts'
import type { Database, Sql } from '../../db/index.ts'
import type { Entropy } from '../../shared/runtime/index.ts'

import type { PaymentSigning } from '../../shared/protocol/payment-authority.ts'
import type { SupportRef } from '../observability/attempts.ts'

export type AuthEnv = {
  Variables: {
    wallet: string
    signing?: PaymentSigning
    signer: string
    walletAuthority: 'original' | 'limited' | 'promoted'
    supportRef?: SupportRef
  }
}
export const blobLimit = bodyLimit({
  maxSize: 32_768,
  onError: (c) => c.json({ error: 'Payload too large' }, 413),
})
export const digest = (s: string) => createHash('sha256').update(s).digest('hex')
export const secret = (entropy: Pick<Entropy, 'bytes'>) =>
  Buffer.from(entropy.bytes(32)).toString('base64url')

type Realm = 'admin' | 'wallet'
const cookies = { admin: '__Host-demousd-admin', wallet: '__Host-demousd-wallet' } as const
const options = { secure: true, httpOnly: true, sameSite: 'Strict', path: '/' } as const
const pattern = /^[A-Za-z0-9_-]{43}$/

export function browserGuard(origin: string): MiddlewareHandler {
  const url = new URL(origin)

  if (
    url.origin !== origin ||
    !(url.protocol === 'https:' || (url.hostname === 'localhost' && url.protocol === 'http:'))
  ) {
    throw new Error('Configure a secure, exact WebAuthn origin')
  }

  return async (c, next) => {
    c.header('Cache-Control', 'no-store')

    if (!['GET', 'HEAD'].includes(c.req.method) && c.req.header('Origin') !== origin) {
      return c.json({ error: 'Wrong origin' }, 403)
    }

    return next()
  }
}

export async function jsonObject(c: Context): Promise<Record<string, unknown> | null> {
  if (c.req.header('Content-Type')?.split(';')[0]?.trim() !== 'application/json') return null

  try {
    const body = await c.req.json()
    return body && typeof body === 'object' && !Array.isArray(body) ? body : null
  } catch {
    return null
  }
}

export function sessionDigest(c: Context, realm: Realm) {
  const value = getCookie(c, cookies[realm])
  return value && pattern.test(value) ? digest(value) : null
}

export async function issueSession(
  tx: Sql,
  entropy: Pick<Entropy, 'bytes'>,
  now: Date,
  credentialId?: string,
  binding: 'original' | 'limited' = 'original',
) {
  requireThat(Number.isFinite(now.getTime()), 'Invalid session issue time')
  const value = secret(entropy)
  requireThat(pattern.test(value), 'Session entropy malformed')
  const maxAge = credentialId !== undefined ? 8 * 3600 : 1800
  const expires = new Date(now.getTime() + maxAge * 1000)
  requireThat(expires.getTime() > now.getTime(), 'Session expiry must be in the future')

  if (credentialId !== undefined) {
    requireThat(credentialId.length > 0, 'Session credential ID required')
    await tx.query('DELETE FROM wallet_sessions WHERE expires_at <= $1', [now])
    await tx.query(
      binding === 'limited'
        ? 'INSERT INTO wallet_sessions(digest,recovered_id,expires_at) VALUES ($1,$2,$3)'
        : 'INSERT INTO wallet_sessions(digest,credential_id,expires_at) VALUES ($1,$2,$3)',
      [digest(value), credentialId, expires],
    )
  } else {
    await tx.query('DELETE FROM admin_sessions WHERE expires_at <= $1', [now])
    await tx.query('INSERT INTO admin_sessions(digest,expires_at) VALUES ($1,$2)', [
      digest(value),
      expires,
    ])
  }

  return { value, maxAge }
}

export function attachCookie(c: Context, realm: Realm, session: { value: string; maxAge: number }) {
  requireThat(pattern.test(session.value), 'Session cookie value malformed')
  requireThat(session.maxAge > 0, 'Session cookie maxAge must be positive')
  setCookie(c, cookies[realm], session.value, { ...options, maxAge: session.maxAge })
}

export async function logout(c: Context, db: Database, realm: Realm) {
  requireThat(realm === 'admin' || realm === 'wallet', 'Unknown session realm')
  const table = realm === 'admin' ? 'admin_sessions' : 'wallet_sessions'
  await db.transaction((tx) =>
    tx.query(`DELETE FROM ${table} WHERE digest=$1`, [sessionDigest(c, realm)]),
  )
  deleteCookie(c, cookies[realm], options)
  return c.body(null, 204)
}
