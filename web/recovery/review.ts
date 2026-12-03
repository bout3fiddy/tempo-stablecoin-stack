import { PublicKey } from 'ox'
import { AccountConfig, SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import { Authentication } from 'ox/webauthn'
import { keccak256, stringToHex, zeroHash, type Address } from 'viem'
import { Account } from 'viem/tempo'
import {
  enrollment,
  limitedExpiry,
  prepareReplacement,
  recoveryPeriod,
} from '../../chain/recovery/plan.ts'
import {
  firstWeekMaxUnits,
  reviewedVetoSeconds,
  type RecoveryReview,
} from '../../shared/protocol/recovery-service.ts'
import { address, hex, record, requireThat, text, uint, uuid } from '../values'
import { browserGet } from '../wallet/prompt'
import { millis } from './client'

export type Target = { action: RecoveryReview['action']; wallet: Address; token: Address }

function checkedFee(raw: unknown, token: Address) {
  const f = record(raw)
  const fee = {
    gas: uint(f.gas, 5_000_000n),
    nonce: uint(f.nonce, (1n << 64n) - 1n),
    maxFeePerGas: uint(f.maxFeePerGas),
    maxPriorityFeePerGas: uint(f.maxPriorityFeePerGas),
    feeToken: token,
  }
  requireThat(fee.gas > 0n, 'Invalid sponsored fee.')
  requireThat(fee.maxFeePerGas > 0n, 'Invalid sponsored fee.')
  requireThat(fee.maxPriorityFeePerGas <= fee.maxFeePerGas, 'Invalid sponsored fee.')
  requireThat(fee.gas * fee.maxFeePerGas <= 10n ** 18n, 'Invalid sponsored fee.')
  return fee
}

function checkedWindow(r: Record<string, unknown>) {
  const validAfter = millis(r.validAfter)
  const validBefore = millis(r.validBefore)
  const windowSeconds = validBefore - validAfter
  requireThat(windowSeconds === r.quoteSeconds, 'Unexpected signing window.')
  requireThat(windowSeconds >= millis(r.minSigningSeconds), 'Unexpected signing window.')
  requireThat(windowSeconds <= 120, 'Unexpected signing window.')
  millis(validBefore * 1000)
  return {
    validAfter,
    validBefore,
    ...(r.recoveryPeriodSeconds !== undefined && {
      recoveryPeriodSeconds: recoveryPeriod(r.recoveryPeriodSeconds),
    }),
  }
}

function buildActionTx(
  action: RecoveryReview['action'],
  owners: { a: Address; h: Address; c: Address },
  b: Address | null,
  token: Address,
  cap: bigint,
  window: ReturnType<typeof checkedWindow>,
  fee: ReturnType<typeof checkedFee>,
) {
  const initial = enrollment(owners)

  if (action === 'replace') {
    requireThat(b !== null, 'Invalid limited passkey.')
    requireThat(cap > 0n, 'Invalid limited passkey.')
    millis(limitedExpiry(window) * 1000)
    const plan = prepareReplacement(owners, { b, token, capUnits: cap }, window, fee)
    return {
      digest: plan.digest,
      currentConfig: AccountConfig.getCommitment(plan.currentConfig),
      nextConfig: AccountConfig.getCommitment(plan.nextConfig),
      unsignedTransaction: TxEnvelopeTempo.serialize(plan.transaction),
    }
  }

  requireThat(b === null, 'Unexpected replacement authority.')
  requireThat(cap === 0n, 'Unexpected replacement authority.')
  const tx = TxEnvelopeTempo.from({
    chainId: 42431,
    nonceKey: 0n,
    calls: [initial.call],
    feePayerSignature: null,
    ...window,
    ...fee,
  })
  return {
    digest: TxEnvelopeTempo.getSignPayload(tx),
    currentConfig: zeroHash as `0x${string}`,
    nextConfig: AccountConfig.getCommitment(initial.config),
    unsignedTransaction: TxEnvelopeTempo.serialize(tx),
  }
}

function sponsorIntentHash(
  r: Record<string, unknown>,
  action: RecoveryReview['action'],
  addrs: [Address, Address, Address, Address, Address],
  built: ReturnType<typeof buildActionTx>,
  recoveryPeriodSeconds: number | undefined,
) {
  const operationId = uuid(r.operationId)
  const policyVersion = text(r.policyVersion, 128)
  const legacy = r.historyFrom === undefined ? [] : [String(uint(r.historyFrom, (1n << 64n) - 1n))]
  const intent = keccak256(
    stringToHex(
      JSON.stringify([
        'demoUSD/recovery-sponsor/v1',
        operationId,
        action === 'upgrade' ? 'enroll' : 'replace',
        policyVersion,
        ...legacy,
        ...addrs.map((a) => a.toLowerCase()),
        built.nextConfig,
        recoveryPeriodSeconds ?? null,
        built.unsignedTransaction.toLowerCase(),
      ]),
    ),
  )
  const mismatch = 'Sponsor intent does not match the transaction.'
  requireThat(built.currentConfig === r.currentConfig, mismatch)
  requireThat(built.nextConfig === r.nextConfig, mismatch)
  requireThat(built.unsignedTransaction === r.unsignedTransaction, mismatch)
  requireThat(intent === r.intent, mismatch)
  return { operationId, intent }
}

// The service returns SavedReview. Its additional fee tuple is necessary for an independent
// digest check; never sign an opaque digest if an older responder omits the tuple.
export function checkedReview(reply: unknown, target: Target) {
  const r = record(reply)
  const wallet = address(r.wallet)
  const backup = address(r.backup)
  const cosigner = address(r.cosigner)
  const token = address(r.token)
  const owners = { a: wallet, h: backup, c: cosigner }
  requireThat(new Set(Object.values(owners)).size === 3, 'Recovery owners overlap.')
  requireThat(r.action === target.action, 'Review does not match the requested wallet action.')
  requireThat(wallet === target.wallet, 'Review does not match the requested wallet action.')
  requireThat(token === target.token, 'Review does not match the requested wallet action.')
  const window = checkedWindow(r)
  const fee = checkedFee(r.fee, token)
  const credentialId = text(r.credentialId, 1366)
  requireThat(/^[\w-]+$/.test(credentialId), 'Invalid signing credential.')
  const publicKey = hex(r.publicKey, 64)
  const signer = Account.fromWebAuthnP256(
    { id: credentialId, publicKey },
    { rpId: location.hostname },
  )
  requireThat(
    address(signer.address) === (target.action === 'replace' ? backup : wallet),
    'Unexpected signing credential.',
  )
  const cap = uint(r.capUnits, firstWeekMaxUnits)
  const b = r.replacement === null ? null : address(r.replacement)
  const action = target.action
  const sponsor = address(r.sponsor)
  const identities = [wallet, backup, cosigner, sponsor, ...(b ? [b] : [])]
  requireThat(new Set(identities).size === identities.length, 'Overlapping recovery identities.')
  const built = buildActionTx(action, owners, b, token, cap, window, fee)
  requireThat(built.digest === hex(r.digest, 32), 'Transaction does not match the review.')
  const { operationId, intent } = sponsorIntentHash(
    r,
    action,
    [wallet, backup, cosigner, sponsor, token],
    built,
    window.recoveryPeriodSeconds,
  )
  return {
    operationId,
    intent,
    sponsor,
    action,
    wallet,
    backup,
    cosigner,
    token,
    credentialId,
    publicKey,
    cap,
    b,
    vetoSeconds: reviewedVetoSeconds(r.vetoSeconds),
    minSigningSeconds: millis(r.minSigningSeconds),
    digest: built.digest,
    ...window,
  }
}

export type CheckedReview = ReturnType<typeof checkedReview>

export async function signReview(review: CheckedReview, signal: AbortSignal) {
  return signCredential(review, signal, review.action === 'replace' ? 'replacement' : 'daily')
}

type SigningTerms = Pick<CheckedReview, 'credentialId' | 'digest' | 'publicKey' | 'validBefore'> &
  Partial<Pick<CheckedReview, 'vetoSeconds' | 'minSigningSeconds'>>

export async function signCredential(
  {
    credentialId,
    digest,
    publicKey: point,
    validBefore,
    vetoSeconds,
    minSigningSeconds,
  }: SigningTerms,
  signal: AbortSignal,
  purpose: 'daily' | 'replacement' | 'promotion-B' | 'promotion-H',
) {
  const rpId = location.hostname
  requireThat(window.top === window, 'Wrong recovery site.')
  requireThat(window.isSecureContext, 'Wrong recovery site.')
  requireThat(
    location.origin === 'https://demousd.example' || rpId === 'localhost',
    'Wrong recovery site.',
  )

  function checkTime() {
    const now = Date.now()
    requireThat(now < validBefore * 1000, 'Transaction window expired.')

    if (purpose === 'replacement') {
      requireThat(vetoSeconds !== undefined, 'No time for a full veto period.')
      requireThat(minSigningSeconds !== undefined, 'No time for a full veto period.')
      requireThat(
        now + (vetoSeconds + minSigningSeconds) * 1000 <= validBefore * 1000,
        'No time for a full veto period.',
      )
    }
  }

  checkTime()
  const options = Authentication.getOptions({
    challenge: digest,
    credentialId,
    rpId,
    userVerification: 'required',
    timeout: 120_000,
  })

  // The library's types forbid its own `getFn` beside prepared options; it honours it at runtime.
  const { id, signature, metadata } = await Authentication.sign({
    ...options,
    signal,
    getFn: browserGet(signal, credentialId),
  } as unknown as Authentication.sign.Options)
  signal.throwIfAborted()
  checkTime()
  requireThat(id === credentialId, 'Signing not confirmed.')
  const publicKey = PublicKey.fromHex(point)
  requireThat(
    Authentication.verify({
      challenge: digest,
      rpId,
      origin: location.origin,
      metadata,
      publicKey,
      signature,
    }),
    'Invalid device signature.',
  )
  return SignatureEnvelope.serialize({ type: 'webAuthn', publicKey, metadata, signature })
}
