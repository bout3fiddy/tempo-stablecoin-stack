import { lock, type Sql } from '../../db/index.ts'

export class InvalidProof extends Error {}

export const loginLifetimeMs = 120_000

type Stored = {
  public_key: string
  counter: string
  rp_id: string
  wallet: string
}
type Reserved = Stored & { signer: string; cutover_order: string | null; expires_at: Date | null }

/** Call under the credential ID lock, shared with recovery staging. New IDs also serialize by
 * signer: WebAuthn does not sign the credential ID, so an alias must not create another wallet. */
export async function lookupLoginKey(tx: Sql, id: string, issuedOrder: bigint) {
  const {
    rows: [original],
  } = await tx.query<Stored>('SELECT * FROM credentials WHERE id=$1 FOR UPDATE', [id])

  if (original) {
    const frozen = await tx.query('SELECT 1 FROM recovery_submissions WHERE wallet=$1', [
      original.wallet,
    ])

    if (frozen.rows.length) throw new InvalidProof()

    return { ...original, signer: original.wallet, expires_at: null, limited: false }
  }

  const {
    rows: [reserved],
  } = await tx.query<Reserved>(
    `SELECT r.public_key,r.counter,r.signer,r.wallet,c.rp_id,a.cutover_order,a.expires_at
     FROM recovery_signers r JOIN credentials c USING(wallet)
     LEFT JOIN recovery_activations a ON a.id=r.id WHERE r.id=$1`,
    [id],
  )

  if (!reserved) return null

  if (
    !reserved.cutover_order ||
    !reserved.expires_at ||
    issuedOrder <= BigInt(reserved.cutover_order)
  ) {
    throw new InvalidProof()
  }

  return { ...reserved, limited: true }
}

export async function excludeReservedSigner(tx: Sql, signer: string) {
  await lock(tx, `signer:${signer}`)
  const { rows } = await tx.query('SELECT 1 FROM recovery_signers WHERE signer=$1', [signer])

  if (rows.length) throw new InvalidProof()
}
