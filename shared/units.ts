// Money units. Each is a bigint at run time, tagged at compile time with what it counts, so that
// passing one unit where another is expected does not typecheck:
//
// - Cents: bank money and the ledger's cents columns (100 = $1.00).
// - TokenUnits: demoUSD base units, six decimals (1_000_000 = 1 demoUSD = $1): mints, transfers,
//   burns, balances and supply.
// - FeeUnits: fee-token base units (six decimals) that a sponsored transaction may debit: fee
//   ceilings, budgets, reservations and the sponsor's capacity to pay them. The Fee AMM's
//   validator-token side is in these units too: its reserve backs that capacity, and the
//   treasury pays its own fees, adds liquidity and keeps its gas inventory in that token.
//
// Only the constructors below tag a value, and only the conversions change its unit. Arithmetic
// on tagged values gives a plain bigint: tag the result with the unit it is in.

declare const unit: unique symbol

export type Unit<Name extends string> = bigint & { readonly [unit]: Name }
export type Cents = Unit<'cents'>
export type TokenUnits = Unit<'token units'>
export type FeeUnits = Unit<'fee units'>

export const cents = (n: bigint) => n as Cents
export const tokenUnits = (n: bigint) => n as TokenUnits
export const feeUnits = (n: bigint) => n as FeeUnits

/** Conversion is exact for a six-decimal USD token; bank inputs must already be cents. */
export const TOKEN_UNITS_PER_CENT = 10_000n;

/** The most one deposit or redemption moves: $100.00 (the ledger's CHECK, 001-payments.sql). */
export const MAX_BANK_CENTS = cents(10_000n)

/** The token units that a whole-cent bank amount mints or burns. */
export const centsToUnits = (c: Cents) => tokenUnits(c * TOKEN_UNITS_PER_CENT)

/** Whether token units are a whole number of cents, as every bank-side amount must be. */
export const wholeCents = (u: TokenUnits) => u % TOKEN_UNITS_PER_CENT === 0n

/** The cents that token units are worth; refuses a fraction of a cent rather than rounding. */
export function unitsToCents(u: TokenUnits): Cents {
  if (!wholeCents(u)) throw new RangeError('Token units are not a whole number of cents')

  return cents(u / TOKEN_UNITS_PER_CENT)
}
