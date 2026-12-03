import { AccountConfig, TxEnvelopeTempo } from 'ox/tempo'
import { isAddressEqual, zeroHash, type Address } from 'viem'
import type { FeeTerms } from '../../chain/recovery/plan.ts'
import { defaultVetoSeconds, reviewedVetoSeconds } from '../../shared/protocol/recovery-service.ts'
import { checkConfig } from '../relay/prepare.ts'
import { feeCeiling } from '../submission/fees.ts'
import { updateIntent, updatePlan, type RecoveryUpdate } from '../relay/recovery-update.ts'
import { requireRecovery as check } from '../recovery-store/database.ts'
import type { Operation, ReviewPolicy, SavedReview, Settings } from './model.ts'

function describe(update: RecoveryUpdate) {
  const plan = updatePlan(update)
  const payload = TxEnvelopeTempo.getSignPayload(plan.transaction)
  const digest = plan.current
    ? AccountConfig.getSignPayload({
        account: update.wallet.owners.a,
        config: plan.current,
        payload,
      })
    : payload
  return {
    plan,
    payload,
    fields: {
      digest,
      intent: updateIntent(update, plan),
      currentConfig: plan.current ? AccountConfig.getCommitment(plan.current) : zeroHash,
      nextConfig: AccountConfig.getCommitment(plan.next),
      unsignedTransaction: TxEnvelopeTempo.serialize(plan.transaction),
    },
  }
}

function updateFor(
  op: Operation,
  settings: Settings,
  fee: FeeTerms,
  terms: {
    historyFrom?: string
    policyVersion: string
    recoveryPeriodSeconds?: number
    validAfter: number
    validBefore: number
  },
): RecoveryUpdate {
  check(op.keys.H)
  check(op.inbox_verified)
  check(op.keys.A.address === op.wallet)
  check(op.source ? op.keys.B : !op.keys.B)
  check(isAddressEqual(fee.feeToken, settings.token))
  check(fee.nonce >= 0n)
  check(fee.nonce < 2n ** 64n)
  check(fee.gas > 0n)
  check(fee.gas <= 5_000_000n)
  check(fee.maxPriorityFeePerGas >= 0n)
  check(fee.maxPriorityFeePerGas <= fee.maxFeePerGas)
  check(fee.maxFeePerGas > 0n)
  check(fee.gas * fee.maxFeePerGas <= 10n ** 18n)
  const owners = { a: op.wallet, h: op.keys.H.address as Address, c: settings.cosigner }
  const identities = [...Object.values(owners), settings.sponsor]

  if (op.keys.B) identities.push(op.keys.B.address as Address)

  check(new Set(identities.map((a) => a.toLowerCase())).size === identities.length)
  const legacy = terms.historyFrom
  check(legacy === undefined || /^(0|[1-9]\d{0,19})$/.test(legacy))
  check(typeof terms.policyVersion === 'string')
  check(/^[\w.:/-]{1,128}$/.test(terms.policyVersion))
  return {
    id: op.id,
    wallet: { owners, ...(legacy === undefined ? {} : { historyFrom: BigInt(legacy) }),
      policyVersion: terms.policyVersion },
    purpose: op.source
      ? {
          kind: 'replace',
          grant: {
            b: op.keys.B!.address as Address,
            token: settings.token,
            capUnits: settings.capUnits,
          },
        }
      : { kind: 'enroll' },
    sponsor: settings.sponsor,
    fee,
    window: {
      validAfter: terms.validAfter,
      validBefore: terms.validBefore,
      ...(terms.recoveryPeriodSeconds !== undefined && {
        recoveryPeriodSeconds: terms.recoveryPeriodSeconds,
      }),
    },
  }
}

function checkPolicy(settings: Settings, fee: FeeTerms, { policy: p }: ReviewPolicy) {
  checkConfig(p)
  check(p.chainId === 42431)
  check(p.origin === settings.origin)
  check(p.rpId === new URL(p.origin).hostname)
  check(isAddressEqual(p.token, settings.token))
  check(fee.gas > 0n)
  check(fee.gas <= p.gasLimit)
  check(fee.maxFeePerGas <= p.feePerGasLimit)
  check(fee.maxPriorityFeePerGas <= p.priorityLimit)
  check(fee.maxPriorityFeePerGas >= 0n)
  check(fee.maxPriorityFeePerGas <= fee.maxFeePerGas)
  check(feeCeiling(fee.gas, fee.maxFeePerGas) <= p.perOperation)
}

export function makeReview(
  op: Operation,
  settings: Settings,
  fee: FeeTerms,
  pins: ReviewPolicy,
  now: number,
): SavedReview {
  checkPolicy(settings, fee, pins)
  const { policy: p } = pins

  // Keep the historical setup allowance for day-long holds. For shorter holds the signed
  // execution window itself accommodates signing and SES latency; never pad the demo wait.
  const vetoSeconds = reviewedVetoSeconds(settings.vetoSeconds)
  const leadSeconds = vetoSeconds + (vetoSeconds === defaultVetoSeconds ? 900 : 0)
  const validAfter = Math.floor(now / 1000) + (op.source ? leadSeconds : 0)
  const terms = {
    ...(op.source &&
      settings.recoveryPeriodSeconds !== undefined && {
        recoveryPeriodSeconds: settings.recoveryPeriodSeconds,
      }),
    validAfter,
    validBefore: validAfter + p.quoteSeconds,
    policyVersion: pins.policyVersion,
    minSigningSeconds: p.minSigningSeconds,
    quoteSeconds: p.quoteSeconds,
  }
  const update = updateFor(op, settings, fee, terms)
  const { fields } = describe(update)
  check(fields.currentConfig === op.config)
  const signer = op.source ? op.keys.H! : op.keys.A
  return {
    ...terms,
    ...fields,
    ...(op.source && { vetoSeconds }),
    action: op.source ? 'replace' : 'upgrade',
    wallet: op.wallet,
    operationId: op.id,
    epoch: op.epoch,
    generation: op.generation,
    sponsor: settings.sponsor,
    credentialId: signer.id,
    publicKey: signer.publicKey,
    token: settings.token,
    backup: update.wallet.owners.h,
    cosigner: settings.cosigner,
    replacement: op.keys.B?.address ?? null,
    capUnits: op.source ? String(settings.capUnits) : '0',
    fee: {
      gas: String(fee.gas),
      nonce: String(fee.nonce),
      maxFeePerGas: String(fee.maxFeePerGas),
      maxPriorityFeePerGas: String(fee.maxPriorityFeePerGas),
    },
  }
}

// Re-read live policy before consuming the journal claim. A policy rotation is not approval
// to replace any field of the signed review.
export function checkReleasePolicy(settings: Settings, update: RecoveryUpdate, pins: ReviewPolicy) {
  checkPolicy(settings, update.fee, pins)
  check(update.wallet.policyVersion === pins.policyVersion)
  const width = update.window.validBefore - update.window.validAfter
  check(width >= pins.policy.minSigningSeconds)
  check(width <= pins.policy.quoteSeconds)
}

export function reviewed(op: Operation, settings: Settings) {
  const r = op.review
  check(r)
  check(r.operationId === op.id)
  check(r.epoch === op.epoch)
  check(r.generation === op.generation)
  check(r.generation === String(settings.generation))
  check(r.sponsor === settings.sponsor)
  check(r.wallet === op.wallet)
  check(r.backup === op.keys.H?.address)
  check(r.cosigner === settings.cosigner)
  check(r.token === settings.token)
  check(r.replacement === (op.keys.B?.address ?? null))
  check(r.action === (op.source ? 'replace' : 'upgrade'))
  check(r.capUnits === (op.source ? String(settings.capUnits) : '0'))
  const signer = op.source ? op.keys.H : op.keys.A
  check(signer)
  check(r.publicKey === signer.publicKey)
  check(r.credentialId === signer.id)
  check(Number.isSafeInteger(r.validAfter))
  check(r.validAfter > 0)
  check(Number.isSafeInteger(r.validBefore))
  check(r.validBefore - r.validAfter === r.quoteSeconds)
  check(r.quoteSeconds >= r.minSigningSeconds)
  check(r.minSigningSeconds > 0)
  check(Number.isSafeInteger(r.minSigningSeconds))
  const fee = {
    gas: BigInt(r.fee.gas),
    nonce: BigInt(r.fee.nonce),
    feeToken: settings.token,
    maxFeePerGas: BigInt(r.fee.maxFeePerGas),
    maxPriorityFeePerGas: BigInt(r.fee.maxPriorityFeePerGas),
  }
  const update = updateFor(op, settings, fee, r)
  const { plan, fields, payload } = describe(update)
  check(fields.currentConfig === op.config)
  check(fields.currentConfig === r.currentConfig)
  check(fields.nextConfig === r.nextConfig)
  check(fields.digest === r.digest)
  check(fields.intent === r.intent)
  check(fields.unsignedTransaction === r.unsignedTransaction)
  return { update, payload, plan }
}
