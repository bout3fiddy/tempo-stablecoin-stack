import { AccountConfig, TxEnvelopeTempo } from 'ox/tempo'
import { encodeFunctionData, type Address } from 'viem'
import { Abis, Actions, Addresses, Selectors } from 'viem/tempo'
import { address, chainId } from '../protocol.ts'

// Only constant policy messages belong here; they are safe for the live probe to report.
export class RecoveryError extends Error {}

export function requireRecovery(condition: unknown, message: string): asserts condition {
  if (!condition) throw new RecoveryError(message)
}

// A is the primitive root upgraded in place. B is only a WebAuthn access key, never an owner.
export type Owners = { a: Address; h: Address; c: Address }
export type LimitedKey = { b: Address; token: Address; capUnits: bigint }
export type Window = { validAfter: number; validBefore: number; recoveryPeriodSeconds?: number }
export const weekSeconds = 7 * 24 * 60 * 60

// No policy field on a historical review means the original seven-day schedule.
export function recoveryPeriod(value: unknown = weekSeconds): number {
  requireRecovery(typeof value === 'number', 'Invalid recovery period')
  requireRecovery(Number.isSafeInteger(value), 'Invalid recovery period')
  requireRecovery(value >= 1, 'Invalid recovery period')
  requireRecovery(value <= weekSeconds, 'Invalid recovery period')
  return value
}

export function limitedExpiry(window: Window) {
  const period = recoveryPeriod(window.recoveryPeriodSeconds)

  // A short pre-signed grant must remain usable even at the last legal inclusion time.
  // Never extend access past the historical maximum, even for a near-week period.
  const expires = Math.min(window.validAfter + weekSeconds, window.validBefore + period)
  requireRecovery(Number.isSafeInteger(expires), 'Invalid grant expiry')
  requireRecovery(expires > window.validAfter, 'Invalid grant expiry')
  return expires
}

export function enrollment({ a, h, c }: Owners) {
  const owners = [
    { owner: address(a, 'A'), weight: 2 },
    { owner: address(h, 'H'), weight: 1 },
    { owner: address(c, 'C'), weight: 1 },
  ]
  const config = AccountConfig.fromUpgrade(a, { owners, threshold: 2 })
  const { to, data } = Actions.accounts.upgrade.call(config)
  return { config, call: { to, data } }
}

// Both calls are top-level calls in ONE Tempo envelope. Do not split on simulation or RPC error.
// Limit period zero means a single, non-renewing budget.
export function replacement(owners: Owners, grant: LimitedKey, window: Window) {
  const { config: currentConfig } = enrollment(owners)
  const b = address(grant.b, 'B')
  requireRecovery(
    !currentConfig.owners.some((o) => o.owner.toLowerCase() === b.toLowerCase()),
    'B overlaps an owner',
  )
  requireRecovery(grant.capUnits > 0n, 'Invalid limited budget')
  requireRecovery(grant.capUnits < 2n ** 128n, 'Invalid limited budget')
  const token = address(grant.token, 'limited token')
  requireRecovery(/^0x20c000000000000000000000/i.test(token), 'Expected native TIP-20 token')
  requireRecovery(Number.isSafeInteger(window.validAfter), 'Invalid recovery window')
  requireRecovery(window.validAfter > 0, 'Invalid recovery window')
  requireRecovery(Number.isSafeInteger(window.validBefore), 'Invalid recovery window')
  requireRecovery(window.validBefore > window.validAfter, 'Invalid recovery window')
  requireRecovery(window.validBefore - window.validAfter <= 300, 'Invalid recovery window')
  const expiry = BigInt(limitedExpiry(window))
  const nextConfig = replacedConfig(owners, currentConfig)
  const { to, data } = Actions.accounts.updateConfig.call({ currentConfig, nextConfig })
  const grantData = encodeFunctionData({
    abi: Abis.accountKeychain,
    functionName: 'authorizeKey',
    args: [
      b,
      2,
      {
        expiry,
        enforceLimits: true,
        limits: [{ token, amount: grant.capUnits, period: 0n }],
        allowAnyCalls: false,
        allowedCalls: [
          {
            target: token,
            selectorRules: [
              {
                selector: Selectors.tip20.transfer,
                recipients: [],
              },
            ],
          },
        ],
      },
    ],
  })
  return {
    currentConfig,
    nextConfig,
    expiry,
    calls: [
      { to, data },
      { to: Addresses.accountKeychain, data: grantData },
    ] as const,
  }
}

export function replacedConfig(owners: Owners, enrolled = enrollment(owners).config) {
  return AccountConfig.update(enrolled, {
    threshold: 2,
    owners: [
      { owner: owners.h, weight: 1 },
      { owner: owners.c, weight: 1 },
    ],
  })
}

export type FeeTerms = {
  feeToken: Address
  gas: bigint
  maxFeePerGas: bigint
  maxPriorityFeePerGas: bigint
  nonce: bigint
}

// Build from reviewed values, never spread an external transaction into the signing preimage.
export function prepareReplacement(
  owners: Owners,
  grant: LimitedKey,
  window: Window,
  fee: FeeTerms,
) {
  const plan = replacement(owners, grant, window)
  requireRecovery(fee.nonce >= 0n, 'Invalid fee or nonce')
  requireRecovery(fee.nonce < 2n ** 64n, 'Invalid fee or nonce')
  requireRecovery(fee.gas > 0n, 'Invalid fee or nonce')
  requireRecovery(fee.gas <= 5_000_000n, 'Invalid fee or nonce')
  requireRecovery(fee.maxPriorityFeePerGas >= 0n, 'Invalid fee or nonce')
  requireRecovery(fee.maxFeePerGas >= fee.maxPriorityFeePerGas, 'Invalid fee or nonce')
  requireRecovery(fee.maxFeePerGas > 0n, 'Invalid fee or nonce')
  requireRecovery(fee.gas * fee.maxFeePerGas <= 10n ** 18n, 'Invalid fee or nonce')
  const transaction = TxEnvelopeTempo.from({
    chainId,
    nonceKey: 0n,
    nonce: fee.nonce,
    validAfter: window.validAfter,
    validBefore: window.validBefore,
    gas: fee.gas,
    maxFeePerGas: fee.maxFeePerGas,
    maxPriorityFeePerGas: fee.maxPriorityFeePerGas,
    feeToken: address(fee.feeToken, 'fee token'),
    feePayerSignature: null,
    calls: plan.calls,
  })
  const payload = TxEnvelopeTempo.getSignPayload(transaction)
  const digest = AccountConfig.getSignPayload({
    account: owners.a,
    config: plan.currentConfig,
    payload,
  })
  return { ...plan, transaction, payload, digest }
}
