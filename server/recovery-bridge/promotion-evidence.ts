import { recoveryPeriod } from '../../chain/recovery/plan.ts'
import type { Hex } from 'viem'
import type { ReviewedPromotion } from '../recovery-promotion/source.ts'
import { account, data, fields, height, operation, requireBridge } from './protocol.ts'

// Wire terms are not signing instructions. The peer checks the immutable source packet,
// activated holder, policy, canonical inclusion and both possession proofs before binding a fee.
export interface PromotionEvidence {
  source: string
  credentialId: string
  intent: ReviewedPromotion
  proofs: { b: Hex; h: Hex }
}

function whole(value: unknown) {
  requireBridge(typeof value === 'number')
  requireBridge(Number.isSafeInteger(value))
  requireBridge(value > 0)
  return value
}

function windowOf(value: unknown, replacement = false) {
  const w = fields(
    value,
    ['validAfter', 'validBefore'],
    replacement ? ['recoveryPeriodSeconds'] : [],
  )
  return {
    validAfter: whole(w.validAfter),
    validBefore: whole(w.validBefore),
    ...(w.recoveryPeriodSeconds !== undefined && {
      recoveryPeriodSeconds: recoveryPeriod(w.recoveryPeriodSeconds),
    }),
  }
}

export function promotionEvidence(value: unknown): PromotionEvidence {
  const e = fields(value, ['source', 'credentialId', 'intent', 'proofs'])
  const i = fields(e.intent, [
    'owners',
    'grant',
    'original',
    'currentEpoch',
    'replacementWindow',
    'intentNonce',
    'window',
    'fee',
  ])
  const owners = fields(i.owners, ['a', 'h', 'c'])
  const grant = fields(i.grant, ['b', 'token', 'capUnits'])
  const original = fields(i.original, [
    'transactionHash',
    'epoch',
    'expiry',

    // Retained packets from the previous release may include this unused field.
    ...(i.original && typeof i.original === 'object' && Object.hasOwn(i.original, 'birthBlock')
      ? ['birthBlock']
      : []),
    'finalizedAt',
  ])
  const fee = fields(i.fee, ['feeToken', 'gas', 'maxFeePerGas', 'maxPriorityFeePerGas'])
  const proofs = fields(e.proofs, ['b', 'h'])
  requireBridge(typeof e.credentialId === 'string')
  requireBridge(/^[a-zA-Z0-9_-]{1,1366}$/.test(e.credentialId))
  return {
    source: operation(e.source),
    credentialId: e.credentialId,
    proofs: { b: data(proofs.b, 1, 8192), h: data(proofs.h, 1, 8192) },
    intent: {
      owners: { a: account(owners.a), h: account(owners.h), c: account(owners.c) },
      grant: { b: account(grant.b), token: account(grant.token), capUnits: height(grant.capUnits) },
      currentEpoch: whole(i.currentEpoch),
      intentNonce: data(i.intentNonce, 32),
      window: windowOf(i.window),
      replacementWindow: windowOf(i.replacementWindow, true),
      original: {
        transactionHash: data(original.transactionHash, 32),
        epoch: whole(original.epoch),
        expiry: height(original.expiry),
        finalizedAt: height(original.finalizedAt),
      },
      fee: {
        feeToken: account(fee.feeToken),
        gas: height(fee.gas),
        maxFeePerGas: height(fee.maxFeePerGas),
        maxPriorityFeePerGas: height(fee.maxPriorityFeePerGas),
      },
    },
  }
}
