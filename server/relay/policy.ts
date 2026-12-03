import { Address, Secp256k1 } from 'ox'
import { SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import type { Hex } from 'viem'
import { checkPaymentAuthority, type PaymentAuthority } from './recovery-payment.ts'
import { checkPasskey } from './passkey.ts'
import { type privateKeyToAccount } from 'viem/accounts'
import { Transaction } from 'viem/tempo'
import { requirePolicy, type Policy, type Review } from './prepare.ts'

// Sponsored handoffs are 0x78 sender payloads; a wallet-paid transaction is a final 0x76 one.
async function verifyEnvelope(raw: Hex, r: Review, prefix: '0x76' | '0x78') {
  requirePolicy(
    raw.length <= 2 + 16_384 * 2 &&
      raw.slice(0, 4).toLowerCase() === prefix &&
      /^0x(?:[\da-f]{2})+$/i.test(raw),
    'Invalid handoff',
  )
  const tx = Transaction.deserialize(raw as `0x76${string}`)
  const sig = tx.signature
  requirePolicy(sig, 'Missing sender signature')

  // Rebuild from the stored review, never from decoded fields. Also rejects unknown RLP tails,
  // noncanonical numbers, a different fee token or payer, authorizations and a spoofed sender.
  const expected = await Transaction.serialize(r.transaction, sig)
  requirePolicy(expected.toLowerCase() === raw.toLowerCase(), 'Review mismatch')
  const envelope = TxEnvelopeTempo.deserialize(raw as `0x76${string}`)
  return { sig, envelope }
}

export async function verifyHandoff(raw: Hex, r: Review, p: Policy, authority?: PaymentAuthority) {

  // Do not propagate SDK exceptions: some include replayable transaction bytes.
  try {
    requirePolicy(r.payment === 'sponsor' && r.transaction.feePayer === true, 'Not sponsored')
    const { sig, envelope } = await verifyEnvelope(raw, r, '0x78')
    const challenge = TxEnvelopeTempo.getSignPayload(envelope)
    await checkPaymentSigner(envelope, r, p, authority)
    requirePolicy(envelope.signature, 'Missing verified signature')
    return { sig, challenge, assertionBytes: SignatureEnvelope.serialize(envelope.signature) }
  } catch {
    throw new Error('Rejected signed action')
  }
}

/** A wallet-paid transaction is final as signed: verify it, never add a fee payer to it. */
export async function verifyWalletPaid(
  raw: Hex,
  r: Review,
  p: Policy,
  authority?: PaymentAuthority,
) {
  try {
    requirePolicy(r.payment === 'wallet' && r.transaction.feePayer === undefined, 'Not wallet-paid')
    const { envelope } = await verifyEnvelope(raw, r, '0x76')
    requirePolicy(
      envelope.feeToken &&
        Address.isEqual(envelope.feeToken, p.token) &&
        Address.isEqual(envelope.feeToken, r.transaction.feeToken) &&
        envelope.feePayerSignature == null &&
        envelope.from &&
        Address.isEqual(envelope.from, r.transaction.from),
      'Wallet-paid terms changed',
    )
    await checkPaymentSigner(envelope, r, p, authority)
    return raw.toLowerCase() as Hex
  } catch {
    throw new Error('Rejected signed action')
  }
}

async function checkPaymentSigner(
  envelope: TxEnvelopeTempo.TxEnvelopeTempo,
  r: Review,
  p: Policy,
  authority?: PaymentAuthority,
) {
  if (authority) return checkPaymentAuthority(authority, envelope, r, p)

  checkPasskey(envelope.signature, r.transaction.from, TxEnvelopeTempo.getSignPayload(envelope), p)
}

export async function coSign(
  payer: ReturnType<typeof privateKeyToAccount>,
  r: Review,
  verified: Awaited<ReturnType<typeof verifyHandoff>>,
  p: Policy,
) {
  try {
    requirePolicy(r.payment === 'sponsor', 'Never co-sign a wallet-paid review')
    requirePolicy(Address.isEqual(r.transaction.feeToken, p.token), 'Wrong reviewed fee token')
    const raw = await Transaction.serialize(
      {
        ...r.transaction,
        feeToken: p.token,
        feePayer: payer,
      },
      verified.sig,
    )
    requirePolicy(raw.startsWith('0x76'), 'Invalid final prefix')
    const final = TxEnvelopeTempo.deserialize(raw as `0x76${string}`)
    requirePolicy(final.feeToken && Address.isEqual(final.feeToken, p.token), 'Wrong fee token')
    requirePolicy(final.feePayerSignature && final.signature, 'Missing signer')
    requirePolicy(TxEnvelopeTempo.getSignPayload(final) === verified.challenge, 'Action changed')
    requirePolicy(
      SignatureEnvelope.serialize(final.signature) === verified.assertionBytes,
      'Sender signature changed',
    )
    requirePolicy(final.from && Address.isEqual(final.from, r.transaction.from), 'Sender changed')
    const digest = TxEnvelopeTempo.getFeePayerSignPayload(final, { sender: r.transaction.from })
    requirePolicy(
      Secp256k1.verify({
        address: payer.address,
        payload: digest,
        signature: final.feePayerSignature,
      }),
      'Wrong payer',
    )
    return raw
  } catch {
    throw new Error('Sponsor signing failed')
  }
}
