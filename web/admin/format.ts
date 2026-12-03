// Operator figures. Ledger values are integers: cents for bank cash and base units (six
// decimals) for demoUSD. The page shows decimals; drill-downs keep the raw integers as evidence.
// tools/local-journey/admin.ts formats expected values with these same functions.

import { cents, centsToUnits, tokenUnits, type FeeUnits, type TokenUnits } from '../../shared/units'

const unitsPerToken = 1_000_000n
const grouped = (digits: string) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',')

/** A whole number with thousands separators. */
export const count = (n: bigint) => grouped(n.toString())
const minus = '−'

/** Base units as a decimal: at least `min` places, at most six, trailing zeros trimmed. */
export function decimal(units: TokenUnits | FeeUnits, min = 2) {
  const abs = units < 0n ? -units : units
  let fraction = (abs % unitsPerToken).toString().padStart(6, '0').replace(/0+$/, '')

  if (fraction.length < min) fraction = fraction.padEnd(min, '0')

  const whole = grouped((abs / unitsPerToken).toString())
  return `${units < 0n ? minus : ''}${whole}${fraction ? `.${fraction}` : ''}`
}

/** Dollars from base units (1 demoUSD = $1): cents always, sub-cent digits only when present. */
export const usd = (units: TokenUnits) =>
  units < 0n ? `${minus}$${decimal(tokenUnits(-units))}` : `$${decimal(units)}`

/** The token units a ledger cents figure (text or bigint) is worth, to show it in dollars. */
export const centsAsUnits = (value: string | bigint) => centsToUnits(cents(BigInt(value)))

/** part / whole as a percentage, floored to `places` decimals; null when the whole is zero. */
export function percent(part: bigint, whole: bigint, places = 1) {
  if (whole <= 0n) return null

  const scale = 10n ** BigInt(places)
  const value = (part * 100n * scale) / whole
  const abs = value < 0n ? -value : value
  const text = `${abs / scale}${places ? `.${(abs % scale).toString().padStart(places, '0')}` : ''}`
  return `${value < 0n ? minus : ''}${text}%`
}

/** Short wallet for charts and headings; the full address is always one step away. */
export const short = (wallet: string) => `${wallet.slice(0, 6)}…${wallet.slice(-4)}`

/** FNV-1a: a cheap, stable fingerprint for "did this change" comparisons, not security. */
export function fingerprint(value: unknown) {
  let hash = 0x811c9dc5

  const text = JSON.stringify(value, (_key, v: unknown) =>
    typeof v === 'bigint' ? v.toString() : v,
  )

  for (const ch of text) {
    hash ^= ch.charCodeAt(0)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }

  return hash.toString(16).padStart(8, '0')
}
