import { Hono, type Context, type MiddlewareHandler } from 'hono'
import type { Address } from 'viem'
import { promotedLogin, promotedSession } from '../recovery-promotion/login.ts'
import { lock, type Database, type Sql } from '../../db/index.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import {
  attachCookie,
  blobLimit,
  browserGuard,
  issueSession,
  jsonObject,
  logout,
  sessionDigest,
  type AuthEnv,
} from './http.ts'
import { InvalidProof, prove } from './webauthn.ts'
import { loadActivation, requireLiveGrant, verifyLiveGrant, type GrantPolicy } from './grant.ts'
import type { WalletPayments } from '../main/payment-authority.ts'
import { paymentIdentity, paymentSessionFromDb } from './payment-session.ts'
import { loginLifetimeMs } from './login-key.ts'
import { observe, type Diagnostics } from '../observability/diagnostics.ts'
import { referenceText, type SupportRef } from '../observability/attempts.ts'

export type { AuthEnv } from './http.ts'
export { createAdmin } from './admin.ts'
export { enrollmentBridge } from './enrollment.ts'
export { recoveryRotation } from './rotation.ts'
export { reserveRecoverySigner } from './reserve.ts'

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

class RegistrationRateLimited extends Error {}

// Keep authentication challenges disjoint from 32-byte transaction signing digests.
const loginChallengeBytes = 48

// Outstanding anonymous login challenges; at capacity the oldest is evicted, never refused.
export const loginChallengeCapacity = 1024

// Bounded sliding-window cap on brand-new wallet registrations (F5); sign-ins never hit it.
export const defaultRegistrationLimit = { max: 32, windowMs: 60_000 } as const

function registrationLimiter(
  clock: Pick<Runtime['clock'], 'monotonic'>,
  limit: { max: number; windowMs: number },
) {
  check(limit.max > 0, 'Registration limit max must be positive')
  check(limit.windowMs > 0, 'Registration window must be positive')
  const stamps: number[] = []
  return () => {
    const now = clock.monotonic()
    const cutoff = now - limit.windowMs

    while (stamps.length > 0 && stamps[0]! <= cutoff) stamps.shift()

    if (stamps.length >= limit.max) {
      throw new RegistrationRateLimited('Too many wallet registrations')
    }

    stamps.push(now)
  }
}

export function createIdentity(config: {
  db: Database
  origin: string
  rpId: string
  runtime: Pick<Runtime, 'clock' | 'entropy' | 'scheduler'>
  paymentAuthority?: WalletPayments
  diagnostics?: Diagnostics
  recovery?: GrantPolicy & { promotion?: { cosigner: Address } }
  registrationLimit?: { max: number; windowMs: number }
}) {
  const { db, origin, rpId, runtime, diagnostics } = config
  const grant = config.recovery
  const owner = grant?.promotion && {
    chain: { client: grant.client, clock: runtime.clock },
    pins: { token: grant.token, capUnits: grant.capUnits, cosigner: grant.promotion.cosigner },
  }
  const now = () => new Date(runtime.clock.now())
  const guard = browserGuard(origin)
  const admitRegistration = registrationLimiter(
    runtime.clock,
    config.registrationLimit ?? defaultRegistrationLimit,
  )
  check(new URL(origin).hostname === rpId, 'Use the exact origin host as RP ID')

  const routes = new Hono<AuthEnv>()
  routes.use('/api/identity/*', guard, blobLimit)

  async function verifyLimitedSession(digest: string, session: {
    credentialId: string
    publicKey: string
    wallet: string
    authority: 'original' | 'limited'
    signer: string
  }) {
    try {
      const activation = await db.transaction((tx) =>
        loadActivation(tx, session.credentialId, runtime.clock, config.recovery),
      )
      await verifyLiveGrant(activation, runtime.clock, config.recovery!)
      const active = await db.transaction((tx) =>
        tx.query(
          'SELECT 1 FROM wallet_sessions WHERE digest=$1 AND recovered_id=$2 AND expires_at>$3',
          [digest, session.credentialId, now()],
        ),
      )
      return active.rows.length ? session : null
    } catch (error) {
      if (error instanceof InvalidProof) return null

      throw error
    }
  }

  async function activeIdentity(c: Context) {
    const digest = sessionDigest(c, 'wallet')

    if (!digest) return null

    const payments = config.paymentAuthority

    if (payments) return paymentSessionFromDb(db, payments, digest, rpId, now)

    const { rows } = await db.transaction((tx) =>
      tx.query<{
        credentialId: string
        publicKey: string
        wallet: string
        authority: 'original' | 'limited'
        signer: string
      }>(
        `SELECT c.id AS "credentialId", c.public_key AS "publicKey", c.wallet, c.authority, c.signer
         FROM wallet_sessions s JOIN wallet_login_keys c
           ON c.id=coalesce(s.credential_id,s.recovered_id)
         WHERE s.digest=$1 AND s.expires_at>$2 AND c.rp_id=$3
           AND (c.expires_at IS NULL OR c.expires_at>$2)
           AND ($4 OR NOT EXISTS (SELECT FROM recovery_signers r WHERE r.wallet=c.wallet))`,
        [digest, now(), rpId, !!grant],
      ),
    )
    const session = rows[0]

    if (!session) {
      return owner
        ? db.transaction((tx) => promotedSession(tx, owner.chain, owner.pins, digest, rpId))
        : null
    }

    if (session.authority === 'limited') return verifyLimitedSession(digest, session)

    const { credentialId, publicKey, wallet } = session
    return { credentialId, publicKey, wallet }
  }

  async function resolveProofSession(
    tx: Sql,
    proof: Awaited<ReturnType<typeof prove>>,
    issuedOrder: bigint,
    expiresAt: Date,
    ref: SupportRef | undefined,
  ) {
    check(issuedOrder >= 0n, 'Invalid challenge issue order')

    if (!grant && !config.paymentAuthority && proof.writeStage === 'counter_update') {
      const staged = await tx.query('SELECT FROM recovery_signers WHERE wallet=$1 LIMIT 1', [
        proof.identity.wallet,
      ])

      if (staged.rows.length) throw new InvalidProof()
    }

    const resolved =
      config.paymentAuthority &&
      (await paymentIdentity(tx, config.paymentAuthority, proof.identity, issuedOrder))
    const promoted =
      !resolved && owner && proof.limited
        ? await promotedLogin(tx, owner.chain, owner.pins, proof, issuedOrder)
        : null

    if (proof.limited && !promoted && !resolved) {
      await requireLiveGrant(tx, proof.identity.credentialId, runtime.clock, config.recovery)
    }

    const t = now()
    const expiredGrant =
      !promoted && resolved?.authority !== 'promoted' && proof.expiresAt && t >= proof.expiresAt

    if (+t >= +expiresAt || expiredGrant) throw new InvalidProof()

    diagnostics?.emit({ event: 'identity', stage: 'verification', outcome: 'ok', ref })
    return {
      ...proof,
      identity: resolved ?? promoted ?? proof.identity,
      session: await issueSession(
        tx,
        runtime.entropy,
        t,
        proof.identity.credentialId,
        proof.limited ? 'limited' : 'original',
      ),
    }
  }

  // Shared by owner-scoped payment and relay routes, including reads.
  const requireWallet: MiddlewareHandler<AuthEnv> = (c, next) =>
    guard(c, async () => {
      const session = await activeIdentity(c)

      if (!session) {
        c.res = c.json({ error: 'Wallet session required' }, 401)
        return
      }

      const expected = c.req.header('X-Expected-Wallet')

      if (!expected || !/^0x[\da-fA-F]{40}$/.test(expected)) {
        c.res = c.json({ error: 'X-Expected-Wallet must be a full wallet address' }, 400)
        return
      }

      if (expected.toLowerCase() !== session.wallet) {
        c.res = c.json({ error: 'X-Expected-Wallet does not match the active session' }, 401)
        return
      }

      c.set('wallet', session.wallet)

      if ('signing' in session) c.set('signing', session.signing)

      c.set('walletAuthority', 'authority' in session ? session.authority : 'original')
      c.set('signer', 'signer' in session ? session.signer : session.wallet)
      await next()
    })

  routes.post('/api/identity/challenge', async (c) => {
    const challenge = Buffer.from(runtime.entropy.bytes(loginChallengeBytes)).toString('base64url')
    const ref = c.get('supportRef')
    const admitted = await observe(
      diagnostics,
      'identity',
      'challenge_store',
      () =>
        db.transaction(async (tx) => {
          await lock(tx, 'login:challenge-capacity')
          const t = now()
          await tx.query('DELETE FROM login_challenges WHERE expires_at <= $1', [t])
          await tx.query(
            `DELETE FROM login_challenges WHERE challenge IN (SELECT challenge
            FROM login_challenges ORDER BY issued_order DESC OFFSET $1)`,
            [loginChallengeCapacity - 1],
          )
          const { rows } = await tx.query(
            `INSERT INTO login_challenges(challenge,expires_at) VALUES ($1,$2) RETURNING challenge`,
            [challenge, new Date(+t + loginLifetimeMs)],
          )
          return rows.length === 1
        }),
      ref,
    )
    diagnostics?.emit({
      event: 'identity',
      stage: 'challenge',
      ref,
      outcome: admitted ? 'ok' : 'failed',
      cause: admitted ? undefined : 'capacity',
    })

    if (!admitted) return c.json({ error: 'Too many outstanding challenges' }, 429)

    return c.json({
      challenge,
      rpId,
      timeout: loginLifetimeMs,
      userVerification: 'required',
      supportRef: referenceText(ref),
    })
  })

  routes.post('/api/identity/session', async (c) => {
    const ref = c.get('supportRef')
    const body = await jsonObject(c)
    const challenge = body?.challenge

    if (
      !body ||
      typeof challenge !== 'string' ||
      !/^[A-Za-z0-9_-]{64}$/.test(challenge) ||
      Buffer.from(challenge, 'base64url').length !== loginChallengeBytes
    ) {
      diagnostics?.emit({
        event: 'identity',
        stage: 'challenge',
        outcome: 'failed',
        cause: 'refused',
        ref,
      })
      return c.json({ error: 'Invalid challenge' }, 400)
    }

    const used = await observe(
      diagnostics,
      'identity',
      'challenge_spend',
      () =>
        db.transaction((tx) =>
          tx.query(
            `DELETE FROM login_challenges
      WHERE challenge=$1 AND expires_at>$2 RETURNING expires_at,issued_order`,
            [challenge, now()],
          ),
        ),
      ref,
    )

    if (!used.rows.length) {
      diagnostics?.emit({
        event: 'identity',
        stage: 'challenge',
        outcome: 'failed',
        cause: 'stale',
        ref,
      })
      return c.json({ error: 'Fresh challenge required' }, 401)
    }

    let stage: 'verification' | 'session' | 'transaction_open' = 'transaction_open'

    try {
      const issuedOrder = BigInt(used.rows[0]!.issued_order)
      const expiresAt = new Date(used.rows[0]!.expires_at)
      const result = await db.transaction(async (tx) => {
        stage = 'verification'
        const proof = await prove(
          tx,
          body,
          challenge,
          origin,
          rpId,
          runtime.scheduler,
          issuedOrder,
          diagnostics,
          ref,
          admitRegistration,
        )
        stage = 'session'
        return resolveProofSession(tx, proof, issuedOrder, expiresAt, ref)
      })
      diagnostics?.emit({ event: 'identity', stage: result.writeStage, outcome: 'ok', ref })
      attachCookie(c, 'wallet', result.session)
      diagnostics?.emit({ event: 'identity', stage: 'session', outcome: 'ok', ref })
      return c.json(result.identity)
    } catch (error) {
      const cause =
        error instanceof RegistrationRateLimited
          ? 'capacity'
          : error instanceof InvalidProof
            ? 'invalid_proof'
            : 'unknown'
      diagnostics?.emit({ event: 'identity', stage, outcome: 'failed', cause, ref })

      if (error instanceof RegistrationRateLimited) {
        return c.json({ error: 'Too many wallet registrations' }, 429)
      }

      if (error instanceof InvalidProof) return c.json({ error: 'Invalid passkey proof' }, 401)

      throw error
    }
  })

  routes.get('/api/identity/session', async (c) => {
    const identity = await activeIdentity(c)
    return identity ? c.json(identity) : c.json({ error: 'Wallet session required' }, 401)
  })
  routes.post('/api/identity/logout', (c) => logout(c, db, 'wallet'))
  return { routes, requireWallet }
}
