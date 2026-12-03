import { AccountConfig, TxEnvelopeTempo } from 'ox/tempo'
import { Account } from 'viem/tempo'
import { limitedExpiry, recoveryPeriod } from '../../chain/recovery/plan.ts'
import { preparePromotion } from '../../chain/recovery/promotion.ts'
import { firstWeekMaxUnits } from '../../shared/protocol/recovery-service.ts'
import { address, hex, record, requireThat, text, uint, uuid } from '../values'
import { millis } from './client'
import type { Target } from './review'

function key(raw: unknown) {
  const k = record(raw)
  const credentialId = text(k.id, 1366)
  requireThat(/^[\w-]+$/.test(credentialId), 'Invalid credential ID.')
  const publicKey = hex(k.publicKey, 64)
  const signer = address(k.address)
  const account = Account.fromWebAuthnP256({ id: credentialId, publicKey })
  requireThat(address(account.address) === signer, 'Credential does not match its signer.')
  return { credentialId, publicKey, signer }
}

function checkedPromotionAnchor(
  r: Record<string, unknown>,
  window: { validAfter: number; validBefore: number },
  expiresMs: number,
) {
  const finalizedAt = uint(r.originalFinalizedAt)
  const expiry = uint(r.limitedExpiry)
  requireThat(expiry * 1000n === BigInt(expiresMs), 'Different original grant.')
  const quoteSeconds = window.validBefore - window.validAfter
  const period = recoveryPeriod(r.recoveryPeriodSeconds)
  const originalStart = millis(r.originalValidAfter)
  const replacementWindow = {
    recoveryPeriodSeconds: period,
    validAfter: originalStart,
    validBefore: originalStart + quoteSeconds,
  }
  const invalid = 'Invalid replacement anchor or signing window.'
  requireThat(quoteSeconds > 0, invalid)
  requireThat(quoteSeconds <= 120, invalid)
  requireThat(expiry === BigInt(limitedExpiry(replacementWindow)), invalid)
  requireThat(finalizedAt >= BigInt(originalStart), invalid)
  requireThat(finalizedAt < BigInt(replacementWindow.validBefore), invalid)
  const epoch = millis(r.epoch)
  const transactionHash = hex(r.originalTransactionHash, 32)
  return {
    replacementWindow,
    epoch,
    original: { transactionHash, epoch, finalizedAt, expiry },
  }
}

// Never forward a service-supplied challenge to an authenticator. The original grant, both
// credentials, calls, fee and window must produce the same canonical packet on this device.
export function promotionReview(raw: unknown, target: Target, expiresMs: number) {
  const r = record(raw)
  const wallet = address(r.wallet)
  const token = address(r.token)
  requireThat(wallet === target.wallet, 'Wrong wallet or token.')
  requireThat(token === target.token, 'Wrong wallet or token.')
  const b = key(r.b)
  const h = key(r.h)
  const sponsor = address(r.sponsor)
  const owners = { a: wallet, h: h.signer, c: address(r.cosigner) }
  requireThat(b.credentialId !== h.credentialId, 'Overlapping recovery keys.')
  requireThat(
    new Set([...Object.values(owners), b.signer, sponsor]).size === 5,
    'Overlapping recovery keys.',
  )
  const id = uuid(r.id)
  const window = { validAfter: millis(r.validAfter), validBefore: millis(r.validBefore) }
  millis(window.validBefore * 1000)
  const { replacementWindow, epoch, original } = checkedPromotionAnchor(r, window, expiresMs)
  const intentNonce = hex(r.intentNonce, 32)
  const grant = { b: b.signer, token, capUnits: uint(r.limitedCapUnits, firstWeekMaxUnits) }
  const f = record(r.fee)
  const fee = {
    feeToken: token,
    gas: uint(f.gas),
    maxFeePerGas: uint(f.maxFeePerGas),
    maxPriorityFeePerGas: uint(f.maxPriorityFeePerGas),
  }
  const plan = preparePromotion({
    owners,
    grant,
    original,
    replacementWindow,
    currentEpoch: epoch,
    intentNonce,
    window,
    fee,
  })
  const current = AccountConfig.getCommitment(plan.currentConfig)
  const next = AccountConfig.getCommitment(plan.nextConfig)
  const mismatch = 'Promotion review does not match the canonical transaction.'
  requireThat(current === r.currentConfig, mismatch)
  requireThat(next === r.nextConfig, mismatch)
  requireThat(plan.digest === r.digest, mismatch)
  requireThat(plan.possession === r.possession, mismatch)
  requireThat(
    TxEnvelopeTempo.serialize(plan.transaction).toLowerCase() ===
      text(r.unsignedTransaction, 32770).toLowerCase(),
    mismatch,
  )
  return {
    id,
    owners,
    b,
    h,
    sponsor,
    grant,
    original,
    intentNonce,
    fee,
    current,
    next,
    ...window,
    digest: plan.digest,
    possession: plan.possession,
  }
}

export type CheckedPromotion = ReturnType<typeof promotionReview>
