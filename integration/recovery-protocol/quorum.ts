import { P256, Secp256k1, Signature } from 'ox'
import { AccountConfig, SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import { toHex, type Hex } from 'viem'
import { Account, Actions } from 'viem/tempo'
import { verifyOwners } from '../../chain/recovery/verify.ts'
import { kmsApproval, recoveryApproval } from '../../chain/recovery/approvals.ts'
import { RecoveryError, requireRecovery } from '../../chain/recovery/plan.ts'
import { broadcast, client, envelope, token } from './network.ts'
import { AdmissionError } from './admission.ts'

const relyingParty = { origin: 'https://recovery.invalid', rpId: 'recovery.invalid' }

export function disposableKeys() {
  const a = Account.fromHeadlessWebAuthn(P256.randomPrivateKey(), relyingParty)
  const h = Account.fromHeadlessWebAuthn(P256.randomPrivateKey(), relyingParty)
  const privateC = Secp256k1.randomPrivateKey()
  const c = Account.fromSecp256k1(privateC)
  const b = Account.fromHeadlessWebAuthn(P256.randomPrivateKey(), { ...relyingParty, access: a })
  const privateKey = Secp256k1.randomPrivateKey()
  const sponsor = { privateKey, address: Account.fromSecp256k1(privateKey).address }
  const owners = { a: a.address, h: h.address, c: c.address }
  requireRecovery(
    new Set(
      [...Object.values(owners), b.accessKeyAddress, sponsor.address].map((address) =>
        address.toLowerCase(),
      ),
    ).size === 5,
    'Disposable key overlap',
  )
  return { a, h, privateC, b, sponsor, owners }
}

export type Keys = ReturnType<typeof disposableKeys>

// Exercise the KMS digest/DER boundary without importing a cloud credential or contacting AWS.
export async function quorum(keys: Keys, config: AccountConfig.Config, payload: Hex) {
  const digest = AccountConfig.getSignPayload({ account: keys.a.address, config, payload })
  const h = await keys.h.sign({ hash: digest })
  const low = Secp256k1.sign({ payload: digest, privateKey: keys.privateC })
  const order = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
  const der = Signature.toDerBytes({ r: low.r, s: toHex(order - BigInt(low.s), { size: 32 }) })
  const c = kmsApproval(digest, keys.owners.c, der)
  return recoveryApproval(keys.owners, config, payload, { h, c }, relyingParty)
}

// Same payload, same account, same finalized state; change only the approval(s) under test.
export async function checkQuorum(
  keys: Keys,
  config: AccountConfig.Config,
  payload: Hex,
  blockNumber: bigint,
  hasA: boolean,
) {
  const both = await quorum(keys, config, payload)
  const verify = (signature: SignatureEnvelope.Configurable) =>
    verifyOwners(client, keys.a.address, payload, signature, blockNumber)
  requireRecovery(await verify(both), 'H+C not accepted by configurable verifier')
  requireRecovery(both.signatures.length === 2, 'Expected exactly H+C')

  for (const signature of both.signatures) {
    requireRecovery(
      !(await verify({ ...both, signatures: [signature] })),
      'Single owner reached quorum',
    )
  }

  const digest = AccountConfig.getSignPayload({ account: keys.a.address, config, payload })
  const a = SignatureEnvelope.from(await keys.a.sign({ hash: digest }))
  requireRecovery(a.type === 'webAuthn', 'Expected WebAuthn A')
  requireRecovery((await verify({ ...both, signatures: [a] })) === hasA, 'Unexpected A authority')
  return both
}

export async function checkPrimitiveRetirement(keys: Keys, config: AccountConfig.Config) {
  const account = keys.a.address
  const { to, data } = Actions.token.approve.call({ token, spender: keys.h.address, amount: 0n })
  const call = { to, data }
  const tx = await envelope(account, [call])
  const payload = TxEnvelopeTempo.getSignPayload(tx)
  const primitive = SignatureEnvelope.from(await keys.a.sign({ hash: payload }))
  requireRecovery(
    SignatureEnvelope.verify(primitive, { address: account, payload }),
    'Malformed primitive A control',
  )

  // No new allowance even on unexpected inclusion. A receipt (including a revert) is a failure.
  try {
    await broadcast(account, tx, primitive, keys.sponsor)
    throw new RecoveryError('Retired primitive A reached inclusion')
  } catch (error) {
    if (!(error instanceof AdmissionError) || error.denial !== 'signer') throw error

    console.log('Retired A denied:', error.message)
  }

  // Change only sender authentication, not the nonce, calls, sponsor, gas or native time bounds.
  const both = await quorum(keys, config, payload)
  requireRecovery(
    (await broadcast(account, tx, both, keys.sponsor)).status === 'success',
    'H+C failed the matching positive control',
  )
  return call
}
