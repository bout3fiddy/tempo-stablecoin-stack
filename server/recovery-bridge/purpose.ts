import { AccountConfig, TxEnvelopeTempo } from 'ox/tempo'
import { recoveryPeriod } from '../../chain/recovery/plan.ts'
import { zeroHash } from 'viem'
import { reviewedVetoSeconds } from '../../shared/protocol/recovery-service.ts'
import { boundChallenge } from '../recovery-credential/index.ts'
import { operationBinding } from '../recovery-credential/operation.ts'
import { verifyCredential } from '../recovery-credential/proof.ts'
import { updateIntent, updatePlan, type RecoveryUpdate } from '../relay/recovery-update.ts'
import {
  account,
  data,
  fields,
  height,
  key,
  operation,
  requireBridge,
  rpId,
  site,
} from './protocol.ts'

const reviewRequiredFields = [
  'action',
  'wallet',
  'credentialId',
  'publicKey',
  'digest',
  'intent',
  'operationId',
  'epoch',
  'generation',
  'sponsor',
  'policyVersion',
  'minSigningSeconds',
  'quoteSeconds',
  'currentConfig',
  'nextConfig',
  'unsignedTransaction',
  'validAfter',
  'validBefore',
  'token',
  'capUnits',
  'fee',
  'backup',
  'cosigner',
  'replacement',
]

// Only legacy signed reviews carry historyFrom; it is digest input, not an authority check.
const reviewOptionalFields = ['historyFrom', 'recoveryPeriodSeconds', 'vetoSeconds']

function parseReviewUpdate(r: Record<string, unknown>): RecoveryUpdate {
  if ('vetoSeconds' in r) {
    requireBridge(r.action === 'replace')
    reviewedVetoSeconds(r.vetoSeconds)
  }

  const f = fields(r.fee, ['gas', 'nonce', 'maxFeePerGas', 'maxPriorityFeePerGas'])
  const owners = { a: account(r.wallet), h: account(r.backup), c: account(r.cosigner) }
  const feeToken = account(r.token)
  const capUnits = height(r.capUnits)
  requireBridge(r.action === 'replace' || r.action === 'upgrade')

  if (r.action === 'replace') {
    requireBridge(capUnits > 0n)
  } else {
    requireBridge(capUnits === 0n)
    requireBridge(r.replacement === null)
  }

  requireBridge(typeof r.policyVersion === 'string')
  requireBridge(/^[\w.:/-]{1,128}$/.test(r.policyVersion))
  const { validAfter, validBefore, minSigningSeconds, quoteSeconds } = r
  requireBridge(typeof validAfter === 'number')
  requireBridge(Number.isSafeInteger(validAfter))
  requireBridge(validAfter > 0)
  requireBridge(typeof validBefore === 'number')
  requireBridge(Number.isSafeInteger(validBefore))
  requireBridge(quoteSeconds === validBefore - validAfter)
  requireBridge(quoteSeconds <= 120)
  requireBridge(typeof minSigningSeconds === 'number')
  requireBridge(Number.isSafeInteger(minSigningSeconds))
  requireBridge(minSigningSeconds > 0)
  requireBridge(minSigningSeconds <= quoteSeconds)
  return {
    id: operation(r.operationId),
    sponsor: account(r.sponsor),
    wallet: {
      owners,
      policyVersion: r.policyVersion,
      ...(r.historyFrom === undefined ? {} : { historyFrom: height(r.historyFrom) }),
    },
    window: {
      validAfter,
      validBefore,
      ...(r.recoveryPeriodSeconds !== undefined && {
        recoveryPeriodSeconds: recoveryPeriod(r.recoveryPeriodSeconds),
      }),
    },
    fee: {
      feeToken,
      gas: height(f.gas),
      nonce: height(f.nonce),
      maxFeePerGas: height(f.maxFeePerGas),
      maxPriorityFeePerGas: height(f.maxPriorityFeePerGas),
    },
    purpose:
      r.action === 'replace'
        ? { kind: 'replace', grant: { b: account(r.replacement), token: feeToken, capUnits } }
        : { kind: 'enroll' },
  }
}

// Interpret the reviewed transaction independently on the fee-paying side. Neither a digest nor a
// serialized transaction received over mTLS is a signing instruction.
export function readReview(value: unknown) {
  const r = fields(value, reviewRequiredFields, reviewOptionalFields)
  const update = parseReviewUpdate(r)
  const plan = updatePlan(update)
  const payload = TxEnvelopeTempo.getSignPayload(plan.transaction)
  const digest = plan.current
    ? AccountConfig.getSignPayload({
        account: update.wallet.owners.a,
        config: plan.current,
        payload,
      })
    : payload
  const config = plan.current ? AccountConfig.getCommitment(plan.current) : zeroHash
  const reviewed = updateIntent(update, plan)
  requireBridge(r.digest === digest)
  requireBridge(r.intent === reviewed)
  requireBridge(r.currentConfig === config)
  requireBridge(r.nextConfig === AccountConfig.getCommitment(plan.next))
  requireBridge(
    data(r.unsignedTransaction, 1, 4096) ===
      TxEnvelopeTempo.serialize(plan.transaction).toLowerCase(),
  )
  return { update, reviewed, config, review: r }
}

function readPurposeKeys(rawKeys: unknown, review: Record<string, unknown>) {
  const k = fields(rawKeys, ['A', 'H', 'B'])
  const keys = { A: key(k.A), H: key(k.H), B: k.B === null ? null : key(k.B) }
  const role: 'H' | 'B' = review.action === 'upgrade' ? 'H' : 'B'
  const selected = keys[role]
  const owner = role === 'H' ? keys.A : keys.H
  requireBridge(selected)
  requireBridge(owner.id === review.credentialId)
  requireBridge(owner.publicKey === review.publicKey)
  requireBridge(keys.A.address === review.wallet)
  requireBridge(keys.H.address === review.backup)
  requireBridge((keys.B?.address ?? null) === review.replacement)
  return { keys, role, selected }
}

export async function authenticatePurpose(value: unknown, id: string, generation: string) {
  const e = fields(value, ['review', 'keys', 'possession'])
  const { update, reviewed, config, review } = readReview(e.review)
  requireBridge(update.id === id)
  requireBridge(review.generation === generation)
  requireBridge(Number.isSafeInteger(review.epoch))
  requireBridge(review.epoch === (review.action === 'upgrade' ? 0 : 1))
  const { keys, role, selected } = readPurposeKeys(e.keys, review)
  const ev = fields(e.possession, ['pending', 'previousCounter', 'verifiedAtMs', 'proofJSON'])
  const p = fields(ev.pending, [
    'operationId',
    'replayContext',
    'binding',
    'challenge',
    'nonce',
    'issuedAtMs',
    'expiresAtMs',
  ])
  const replayContext = `${generation}:${review.epoch}:possess-${role}`
  requireBridge(p.operationId === id)
  requireBridge(p.replayContext === replayContext)
  requireBridge(typeof ev.previousCounter === 'number')
  requireBridge(typeof ev.proofJSON === 'string')
  const context = {
    operationId: id,
    replayContext,
    wallet: update.wallet.owners.a,
    configCommitment: config,
    intent: reviewed,
    role,
  } as const
  const ceremony = {
    ...context,
    kind: 'possess' as const,
    keys: { ...keys, [role]: { ...selected, counter: ev.previousCounter } },
  }
  const binding = operationBinding(ceremony, site, rpId)
  const { issuedAtMs, expiresAtMs, nonce } = p
  requireBridge(typeof nonce === 'string')
  requireBridge(typeof issuedAtMs === 'number')
  requireBridge(typeof expiresAtMs === 'number')
  const challenge = boundChallenge(binding, { issuedAtMs, expiresAtMs, nonce })
  requireBridge(binding === p.binding)
  requireBridge(challenge === p.challenge)
  const at = ev.verifiedAtMs
  requireBridge(typeof at === 'number')
  requireBridge(Number.isSafeInteger(at))
  requireBridge(at >= issuedAtMs)
  requireBridge(at < expiresAtMs)
  requireBridge(at < update.window.validBefore * 1000)
  const credential = await verifyCredential(
    ev.proofJSON,
    { expectedChallenge: challenge, expectedOrigin: site, expectedRPID: rpId },
    ceremony,
  )
  requireBridge(credential.counter === selected.counter)
  return {
    update,
    reviewed,
    ceremony,
    replayContext,
    review,
    possession: { ...context, kind: 'possession-verified' as const, credential },
  }
}
