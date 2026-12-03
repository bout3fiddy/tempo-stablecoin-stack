import { createPrivateKey, createPublicKey, sign } from 'node:crypto'
import type { Context } from 'hono'
import { lock, type Database } from '../../db/index.ts'
import {
  sessionBridgeDomain,
  type SessionBridgeClaims,
} from '../../shared/protocol/recovery-service.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import { bindOriginalInbox } from './inbox.ts'
import { enrollmentBridge } from '../identity/enrollment.ts'
import { sessionDigest, type AuthEnv } from '../identity/http.ts'
import { requireBridge, site, type PublicPins } from './protocol.ts'

export function sessionIssuer(db: Database, runtime: Runtime, pins: PublicPins) {
  const key = createPrivateKey(runtime.files.read('/run/secrets/recovery-session.key', 4096))
  requireBridge(key.asymmetricKeyType === 'ed25519')
  requireBridge(
    createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64') ===
      pins.sessionSpki,
  )
  const exchange = enrollmentBridge(db, site, runtime)
  return async (c: Context<AuthEnv>, inbox: string) => {
    requireBridge(c.get('walletAuthority') === 'original')
    const id = runtime.entropy.uuid()
    const ticket = await exchange.issue(c, id)
    const credential = await exchange.exchange(id, ticket)
    requireBridge(credential.address === c.get('wallet'))

    // Cap the signed bridge at the original session's actual expiry. Never export its cookie.
    return db.transaction(async (tx) => {
      await lock(tx, `credential:${credential.id}`)
      const { rows } = await tx.query<{ expires_at: Date }>(
        `SELECT s.expires_at FROM wallet_sessions s JOIN wallet_login_keys k ON k.id=s.credential_id
         WHERE s.digest=$1 AND k.id=$2 AND k.authority='original'
         AND NOT EXISTS (SELECT FROM recovery_signers h WHERE h.wallet=k.wallet)
         AND NOT EXISTS (SELECT FROM recovery_submissions r WHERE r.wallet=k.wallet)`,
        [sessionDigest(c, 'wallet'), credential.id],
      )
      const issuedMs = runtime.clock.now()
      const expiresMs = Math.min(issuedMs + 60000, Number(rows[0]?.expires_at))
      requireBridge(expiresMs > issuedMs)
      await bindOriginalInbox(tx, pins, id, credential.address, inbox, issuedMs)
      const claims: SessionBridgeClaims = {
        audience: `${site}/api/recovery/enroll`,
        id,
        generation: pins.generation,
        issuedMs,
        expiresMs,
        wallet: credential.address,
        credentialId: credential.id,
        publicKey: credential.publicKey,
        counter: credential.counter,
      }
      const encoded = Buffer.from(JSON.stringify(claims)).toString('base64url')
      const signature = sign(null, Buffer.from(sessionBridgeDomain + encoded), key)
      return { bridge: `${encoded}.${signature.toString('base64url')}` }
    })
  }
}
