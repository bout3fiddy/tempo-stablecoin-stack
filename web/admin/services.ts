// Service wallets that pay network fees or hold working float, and whether they need a top up.
// Runway is how many transactions the balance covers at the deployment's per-transaction fee cap:
// a worst case, so a top up is never late.

import { feeUnits, type FeeUnits } from '../../shared/units'

/** Fewer transactions than this left: Low. */
export const lowBelow = 200n

/** Fewer than this: Top up. */
export const topUpBelow = 50n

export type ServiceStatus = 'ok' | 'low' | 'topup' | 'unknown'
export type ServiceBalance = {
  key: string
  name: string

  /** What the service does, in a few words. */
  role: string
  token: string

  /** Balance in base units of `token`; null when it could not be read. */
  units: FeeUnits | null

  /** Worst-case spend per transaction in base units of `token`. */
  perTx: FeeUnits
}
export type Service = ServiceBalance & { runway: bigint | null; status: ServiceStatus }

export function assessService(s: ServiceBalance): Service {
  if (s.units === null || s.perTx <= 0n) return { ...s, runway: null, status: 'unknown' }

  const runway = s.units / s.perTx
  return { ...s, runway, status: runway < topUpBelow ? 'topup' : runway < lowBelow ? 'low' : 'ok' }
}

/** Read-only facts about the ordered Fee AMM pool at a finalized block. */
export type Pool = {
  at: {
    block?: string
    userUnits: string
    validatorUnits: string
    shares: string
    totalShares: string
    m: string
    n: string
    scale: string
  }
}

/** Validator token the pool pays out for one sponsored fee at the cap (fee swaps pay M/SCALE). */
export const feeOut = (pool: Pool, maxFeeUnits: FeeUnits) =>
  feeUnits((maxFeeUnits * BigInt(pool.at.m)) / BigInt(pool.at.scale))

/** The pool's validator reserve as a service: it converts every sponsored fee. */
export function poolService(pool: Pool, maxFeeUnits: FeeUnits, token: string): ServiceBalance {
  return {
    key: 'fee-amm',
    name: 'Fee AMM',
    role: 'converts sponsored fees',
    token,
    units: feeUnits(BigInt(pool.at.validatorUnits)),
    perTx: feeOut(pool, maxFeeUnits),
  }
}

export const statusText: Record<ServiceStatus, string> = {
  ok: 'OK',
  low: 'Low',
  topup: 'Top up',
  unknown: 'Unknown',
}
