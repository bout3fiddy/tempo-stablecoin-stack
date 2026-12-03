import type { Address } from 'viem'
import type { Database, Sql } from '../../db/index.ts'
import type { WalletPayments } from '../main/payment-authority.ts'
import { InvalidProof } from './login-key.ts'

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

type Credential = { credentialId: string; publicKey: string; wallet: string }

export async function paymentIdentity(
  tx: Sql | undefined,
  payments: WalletPayments,
  credential: Credential,
  issuedOrder?: bigint,
) {
  check(credential.wallet.length === 42, 'Invalid wallet address')
  check(credential.credentialId.length > 0, 'Missing credential ID')
  const { signing, credentialId, cutover } = await payments.resolve(
    credential.wallet as Address,
    tx,
  )

  if (
    credentialId !== credential.credentialId ||
    (issuedOrder !== undefined && issuedOrder <= cutover)
  ) {
    throw new InvalidProof()
  }

  const authority =
    signing.phase === 'limited' || signing.phase === 'promoted' ? signing.phase : 'original'
  return { ...credential, signing, authority, signer: signing.signer } as const
}

const sessionLookupSql = `SELECT coalesce(b.id,c.id) AS "credentialId",
       coalesce(b.public_key,c.public_key) AS "publicKey",c.wallet,s.expires_at AS expires
       FROM wallet_sessions s
       LEFT JOIN recovery_signers b ON b.id=s.recovered_id
       JOIN credentials c ON c.id=s.credential_id OR c.wallet=b.wallet
       WHERE s.digest=$1 AND s.expires_at>$2 AND c.rp_id=$3`

const sessionActiveSql = `SELECT FROM wallet_sessions WHERE digest=$1 AND expires_at>$2
      AND coalesce(credential_id,recovered_id)=$3`

/** Resolve a payment session without holding an open DB transaction across chain RPCs (F6). */
export async function paymentSessionFromDb(
  db: Database,
  payments: WalletPayments,
  digest: string,
  rpId: string,
  now: () => Date,
) {
  check(digest.length > 0, 'Missing session digest')
  check(rpId.length > 0, 'Missing RP ID')
  const row = await db.transaction(async (tx) => {
    const { rows } = await tx.query<Credential & { expires: Date }>(sessionLookupSql, [
      digest,
      now(),
      rpId,
    ])
    return rows.length === 1 ? rows[0]! : null
  })

  if (!row) return null

  const { expires, ...credential } = row

  try {
    const identity = await paymentIdentity(undefined, payments, credential)
    const time = now()

    if (expires <= time) return null

    const active = await db.transaction((tx) =>
      tx.query(sessionActiveSql, [digest, time, identity.credentialId]),
    )
    return active.rows.length === 1 ? identity : null
  } catch (error) {
    if (error instanceof InvalidProof) return null

    throw error
  }
}

export async function paymentSession(
  tx: Sql,
  payments: WalletPayments,
  digest: string,
  rpId: string,
  now: () => Date,
) {
  check(digest.length > 0, 'Missing session digest')
  check(rpId.length > 0, 'Missing RP ID')
  const { rows } = await tx.query<Credential & { expires: Date }>(sessionLookupSql, [
    digest,
    now(),
    rpId,
  ])
  const row = rows[0]

  if (!row || rows.length !== 1) return null

  const { expires, ...credential } = row

  try {
    const identity = await paymentIdentity(tx, payments, credential)

    // Session rows are insert/delete only for the service role. Re-read after RPC instead
    // of taking a row lock (which requires UPDATE and would delay revocation).
    const time = now()

    if (expires <= time) return null

    const active = await tx.query(sessionActiveSql, [digest, time, identity.credentialId])
    return active.rows.length === 1 ? identity : null
  } catch (error) {
    if (error instanceof InvalidProof) return null

    throw error
  }
}
