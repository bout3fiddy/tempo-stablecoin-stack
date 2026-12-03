import { feeUnits, type FeeUnits } from '../../shared/units.ts'

// Tempo gas prices use 18 decimals. TIP-20 fee debits use six (viem tempo/actions/zone).
export function feeCeiling(gas: bigint, maxFeePerGas: bigint): FeeUnits {
  if (gas <= 0n || maxFeePerGas <= 0n) throw new Error('Missing fee bound')

  const scale = 1_000_000_000_000n
  return feeUnits((gas * maxFeePerGas + scale - 1n) / scale)
}
