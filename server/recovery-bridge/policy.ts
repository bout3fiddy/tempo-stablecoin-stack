import { feeUnits } from '../../shared/units.ts'
import { checkConfig, type Policy } from '../relay/prepare.ts'
import { account, fields, requireBridge, rpId, site } from './protocol.ts'

export interface ReviewPolicy {
  policy: Policy
  policyVersion: string
}

// Project the live policy explicitly. The payment configuration may carry other operational fields.
export function publicPolicy(p: Policy): Policy {
  const {
    chainId,
    token,
    controller,
    nonceKey,
    minSigningSeconds,
    quoteSeconds,
    gasLimit,
    feePerGasLimit,
    priorityLimit,
    perOperation,
    perWalletDay,
    rpId,
    origin,
  } = p
  return {
    chainId,
    token,
    controller,
    nonceKey,
    minSigningSeconds,
    quoteSeconds,
    gasLimit,
    feePerGasLimit,
    priorityLimit,
    perOperation,
    perWalletDay,
    rpId,
    origin,
  }
}

// The ledger returns its deployed sponsor policy, not recovery-process defaults. Keep all units
// exact across JSON. The route is read-only; the sponsor repeats admission before binding bytes.
export function readPolicy(value: unknown, token: string): ReviewPolicy {
  const result = fields(value, ['policy', 'policyVersion'])
  const p = fields(result.policy, [
    'chainId',
    'token',
    'controller',
    'nonceKey',
    'minSigningSeconds',
    'quoteSeconds',
    'gasLimit',
    'feePerGasLimit',
    'priorityLimit',
    'perOperation',
    'perWalletDay',
    'rpId',
    'origin',
  ])
  const uint = (v: unknown) => {
    requireBridge(typeof v === 'string')
    requireBridge(/^(0|[1-9]\d{0,77})$/.test(v))
    const n = BigInt(v)
    requireBridge(n < 2n ** 256n)
    return n
  }
  const { policyVersion } = result
  requireBridge(typeof policyVersion === 'string')
  requireBridge(/^[\w.:/-]{1,128}$/.test(policyVersion))
  requireBridge(p.origin === site)
  requireBridge(p.rpId === rpId)
  requireBridge(p.chainId === 42431)
  requireBridge(account(p.token) === account(token))
  requireBridge(typeof p.minSigningSeconds === 'number')
  requireBridge(typeof p.quoteSeconds === 'number')
  requireBridge(p.quoteSeconds <= 120)
  const policy: Policy = {
    origin: site,
    rpId,
    chainId: 42431,
    token: account(p.token),
    controller: account(p.controller),
    nonceKey: uint(p.nonceKey),
    gasLimit: uint(p.gasLimit),
    feePerGasLimit: uint(p.feePerGasLimit),
    priorityLimit: uint(p.priorityLimit),
    perOperation: feeUnits(uint(p.perOperation)),
    perWalletDay: feeUnits(uint(p.perWalletDay)),
    minSigningSeconds: p.minSigningSeconds,
    quoteSeconds: p.quoteSeconds,
  }
  checkConfig(policy)
  return { policy, policyVersion }
}
