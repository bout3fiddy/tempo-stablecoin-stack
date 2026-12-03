import { HTTPException } from 'hono/http-exception'
import { InvalidProof } from '../identity/login-key.ts'
import type { Sql } from '../../db/index.ts'
import type { prove } from '../identity/webauthn.ts'
import { requireDailyOwner } from './identity.ts'

type Chain = Parameters<typeof requireDailyOwner>[1]
type Pins = Parameters<typeof requireDailyOwner>[2]

async function currentOwner(...args: Parameters<typeof requireDailyOwner>) {
  try {
    return await requireDailyOwner(...args)
  } catch (error) {
    if (error instanceof InvalidProof) throw error

    throw new HTTPException(503, { message: 'Finalized owner authority unavailable' })
  }
}

// Called after the normal WebAuthn verification, while prove still holds the credential lock.
// The legacy `limited` flag identifies a recovered key for its counter and session FK. It is not
// proof of current grant authority. Do NOT let this branch pass the original-enrollment bridge.
// The caller still enforces login challenge expiry and issues a fresh session via recovered_id.
export async function promotedLogin(
  tx: Sql,
  chain: Chain,
  pins: Pins,
  proof: Awaited<ReturnType<typeof prove>>,
  issuedOrder: bigint,
) {
  if (!proof.limited) return null

  const { credentialId, wallet, publicKey } = proof.identity
  const exists = await tx.query('SELECT 1 FROM recovery_promotions WHERE id=$1', [credentialId])

  if (!exists.rows.length) return null

  const state = await currentOwner(tx, chain, pins, credentialId, issuedOrder)
  return { credentialId, wallet, publicKey, signer: state.grant.b, authority: 'promoted' as const }
}

// Promoted B is intentionally absent from wallet_login_keys. Never delegate owner checks to
// the limited grant path or grant the original credential's privileges.
export async function promotedSession(
  tx: Sql,
  chain: Chain,
  pins: Pins,
  digest: string,
  rpId: string,
) {
  const result = await tx.query<{ id: string; public_key: string }>(
    `SELECT p.id,b.public_key FROM wallet_sessions s
     JOIN recovery_promotions p ON p.id=s.recovered_id
     JOIN recovery_signers b ON b.id=p.id JOIN credentials c USING(wallet)
     WHERE s.digest=$1 AND s.expires_at>$2 AND c.rp_id=$3 FOR SHARE OF s`,
    [digest, new Date(chain.clock.now()), rpId],
  )
  const b = result.rows[0]

  if (!b) return null

  const state = await currentOwner(tx, chain, pins, b.id)
  const active = await tx.query('SELECT 1 FROM wallet_sessions WHERE digest=$1 AND expires_at>$2', [
    digest,
    new Date(chain.clock.now()),
  ])

  if (!active.rows.length) return null

  return {
    credentialId: b.id,
    wallet: state.owners.a,
    publicKey: b.public_key,
    signer: state.grant.b,
    authority: 'promoted' as const,
  }
}
