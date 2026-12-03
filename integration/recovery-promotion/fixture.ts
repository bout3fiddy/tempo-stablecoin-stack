import { P256, Secp256k1 } from 'ox'
import { AccountConfig, SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import { isAddressEqual, keccak256, type Hex } from 'viem'
import { Account } from 'viem/tempo'
import { requireRecovery } from '../../chain/recovery/plan.ts'

export const rp = { rpId: 'promotion.invalid', origin: 'https://promotion.invalid' }

export function wallet(secrets: readonly [Hex, Hex, Hex, Hex, Hex]) {
  const [privateA, privateH, privateC, privateB, payer] = secrets
  const a = Account.fromHeadlessWebAuthn(privateA, rp)
  const h = Account.fromHeadlessWebAuthn(privateH, rp)
  const c = Account.fromSecp256k1(privateC)
  const b = Account.fromHeadlessWebAuthn(privateB, rp)
  const wrapped = Account.fromHeadlessWebAuthn(privateB, { ...rp, access: a })
  const sponsor = { privateKey: payer, address: Account.fromSecp256k1(payer).address }
  const owners = { a: a.address, h: h.address, c: c.address }
  requireRecovery(
    isAddressEqual(b.address, wrapped.accessKeyAddress) &&
      new Set([...Object.values(owners), b.address, sponsor.address]).size === 5,
    'Fixture key overlap',
  )
  return { a, h, c, b, wrapped, owners, sponsor }
}

export function freshWallet() {
  return wallet([
    P256.randomPrivateKey(),
    P256.randomPrivateKey(),
    Secp256k1.randomPrivateKey(),
    P256.randomPrivateKey(),
    Secp256k1.randomPrivateKey(),
  ])
}

export type Wallet = ReturnType<typeof wallet>
export type Envelope = TxEnvelopeTempo.TxEnvelopeTempo

export async function approvals(keys: Wallet, config: AccountConfig.Config, payload: Hex) {
  const hash = AccountConfig.getSignPayload({ account: keys.a.address, config, payload })
  return { h: await keys.h.sign({ hash }), c: await keys.c.sign({ hash }) }
}

export function sponsored(
  keys: Wallet,
  tx: Envelope,
  signature: SignatureEnvelope.SignatureEnvelope,
) {
  const payload = TxEnvelopeTempo.getFeePayerSignPayload(tx, { sender: keys.a.address })
  const feePayerSignature = Secp256k1.sign({ payload, privateKey: keys.sponsor.privateKey })
  const bytes = TxEnvelopeTempo.serialize(tx, { signature, feePayerSignature })
  return { bytes, hash: keccak256(bytes), sponsor: keys.sponsor.address }
}
