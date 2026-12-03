import assert from 'node:assert/strict'
import { AccountConfig } from 'ox/tempo'
import { P256, PublicKey } from 'ox'
import { toHex, type Address } from 'viem'
import { enrollment, replacement, type Window } from '../../chain/recovery/plan.ts'
import type { Database } from '../../db/index.ts'
import { walletPaymentAuthority } from '../../server/main/payment-authority.ts'
import { paymentIdentity } from '../../server/identity/payment-session.ts'
import type { actors, History } from './world.ts'

type Keys = ReturnType<typeof actors>

// Start with one immutable registration. Drive the same resolver before enrollment, after H is
// recorded and after the finalized activation. A possession row alone never admits a payment.
export async function registry(
  db: Database,
  history: History,
  keys: Keys,
  window: Window,
  phase: 'primitive' | 'enrolled' | 'limited',
  owner: Address,
) {
  const { owners, grant } = keys
  const hash = toHex(91n, { size: 32 })
  const id = 'signed-replacement'
  const authority = walletPaymentAuthority(
    db,
    history.client,
    history.clock,
    { ...grant, cosigner: owners.c },
    async (_tx, operation, saved) => {
      assert.equal(operation, id)
      assert.equal(saved, hash)
      return window
    },
  )
  history.config = null
  const original = await authority.resolve(owner)
  assert.equal(original.signing.phase, 'primitive')
  assert.equal(original.signing.wallet, owner)

  if (phase === 'primitive') return authority

  const initial = enrollment(owners).config
  const plan = replacement(owners, grant, window)
  const signer = (role: 'H' | 'B') => {
    const key = role === 'H' ? keys.keyH : keys.keyB
    return PublicKey.toHex(P256.getPublicKey({ privateKey: key }), { includePrefix: false })
  }
  await db.transaction((tx) =>
    tx.query(
      `INSERT INTO recovery_signers
    VALUES ($1,$2,$3,$4,'H',0,'enroll',$5)`,
      [
        owner.slice(2) + 'H',
        signer('H'),
        owners.h.toLowerCase(),
        owner,
        AccountConfig.getCommitment(initial),
      ],
    ),
  )
  await assert.rejects(authority.resolve(owner), /Unexpected configurable account commitment/)
  history.config = initial
  assert.equal((await authority.resolve(owner)).signing.phase, 'enrolled')

  if (phase === 'enrolled') return authority

  const b = owner.slice(2) + 'B'
  await db.transaction(async (tx) => {
    await tx.query(`INSERT INTO recovery_signers VALUES ($1,$2,$3,$4,'B',0,$5,$6)`, [
      b,
      signer('B'),
      grant.b.toLowerCase(),
      owner,
      id,
      AccountConfig.getCommitment(initial),
    ])
    await tx.query('INSERT INTO recovery_submissions VALUES ($1,$2,$3)', [id, owner, hash])
  })
  await assert.rejects(authority.resolve(owner), /Recovery is not finalized/)
  await db.transaction((tx) =>
    tx.query(
      `INSERT INTO recovery_activations
    (id,operation_id,transaction_hash,block_hash,block_number,config_commitment,token,cap_units,
    activated_at,expires_at) VALUES($1,$2,$3,$4,7,$5,$6,$7,to_timestamp($8),to_timestamp($9))`,
      [
        b,
        id,
        hash,
        toHex(7n, { size: 32 }),
        AccountConfig.getCommitment(plan.nextConfig),
        grant.token.toLowerCase(),
        String(grant.capUnits),
        history.timestamp,
        Number(plan.expiry),
      ],
    ),
  )
  history.config = plan.nextConfig
  const context = await db.transaction((tx) =>
    paymentIdentity(tx, authority, { credentialId: b, wallet: owner, publicKey: signer('B') }),
  )
  assert.equal(context.signing.phase, 'limited')
  assert.equal(context.signing.wallet, owner)
  assert.equal(context.signing.remainingUnits, String(history.remaining))
  await assert.rejects(
    db.transaction((tx) =>
      paymentIdentity(tx, authority, {
        credentialId: owner,
        wallet: owner,
        publicKey: keys.publicA,
      }),
    ),
  )
  return authority
}
