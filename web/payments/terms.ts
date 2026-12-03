import { formatUnits, type Address, type Hex } from 'viem'
import { address, choice, fields, hex, requireThat, text } from '../values'
import {
  MAX_BANK_CENTS,
  centsToUnits,
  tokenUnits,
  type FeeUnits,
  type TokenUnits,
} from '../../shared/units'

export const bankAliases = ['fake:checking', 'fake:savings'] as const

/** How a demo bank alias reads in the UI; the alias itself is what the API takes. */
export const accountLabel = (alias: (typeof bankAliases)[number]) =>
  alias === 'fake:checking' ? 'Checking' : 'Savings'

/** Stored link IDs: 16 random bytes, base64url without padding (the server's pattern). */
export const linkIdPattern = /^[A-Za-z0-9_-]{22}$/

/** Present only after the owner explicitly chose to pay the network fee in demoUSD. */
type WalletFee = { fee?: 'wallet' }

type Transfer = { kind: 'transfer'; amount: string; recipient: Address }

/**
 * A payment-link checkout: the link's stored amount, recipient and memo, read from the server's
 * row, never from the URL. Its request carries only the link ID and the payer's fee choice.
 */
export type LinkTerms = Transfer & { link: string; memo: Hex } & WalletFee

export type Terms =
  | (Transfer & { link?: undefined; memo?: undefined } & WalletFee)
  | LinkTerms
  | ({ kind: 'redemption'; amount: string; alias: (typeof bankAliases)[number] } & WalletFee)
  | { kind: 'deposit'; amount: string; alias: (typeof bankAliases)[number] }
export type Kind = Terms['kind']

export const walletPaid = (t: Terms) => t.kind !== 'deposit' && t.fee === 'wallet'

/** The same instruction, now explicitly paying its own network fee in demoUSD. */
export function payingFee(t: Terms): Terms {
  requireThat(t.kind !== 'deposit', 'Deposits have no network fee to pay.')
  return { ...t, fee: 'wallet' }
}

/** The token units an entered amount moves; a bank amount is whole cents of a dollar. */
export function units(amount: string, kind: Kind): TokenUnits {
  const bank = kind !== 'transfer'
  const parts = /^(0|[1-9]\d*)(?:\.(\d+))?$/.exec(text(amount, 79))
  requireThat(parts, 'Enter a number such as 10.50, without signs or letters.')
  const decimals = parts[2]?.length ?? 0
  requireThat(
    decimals <= (bank ? 2 : 6),
    kind === 'deposit'
      ? 'Enter dollars and whole cents only.'
      : kind === 'redemption'
        ? 'Redemptions pay out in whole cents: use at most two decimal places.'
        : 'Enter up to six decimal places.',
  )
  const n = tokenUnits(BigInt(parts[1]! + (parts[2] ?? '').padEnd(6, '0')))
  requireThat(n > 0n, 'Enter an amount greater than zero.')
  requireThat(n < 1n << 256n, 'That amount is too large.')
  requireThat(
    !bank || n <= centsToUnits(MAX_BANK_CENTS),
    kind === 'deposit'
      ? 'Deposits are limited to $100.'
      : 'Redemptions are limited to 100 demoUSD.',
  )
  return n
}

/**
 * What the owner typed, tidied into the plain decimal `units` checks: surrounding spaces, a
 * leading `$`, a decimal comma (`10,50`), a bare leading or trailing point and leading zeros.
 * Text that could mean a different amount (`1,000`: a thousand, or one?) is refused, never
 * guessed.
 */
export function normalizeAmount(typed: string) {
  let s = typed.trim().replace(/^\$\s*/, '')
  requireThat(s !== '', 'Enter an amount.')
  requireThat(
    !/^\d{1,3}(?:,\d{3})+(?:\.\d*)?$/.test(s),
    'Use a dot for decimals and no thousands separators, for example 10.50.',
  )

  if (/^\d*,\d+$/.test(s)) s = s.replace(',', '.')

  if (s.startsWith('.')) s = `0${s}`

  if (s.endsWith('.')) s = s.slice(0, -1)

  return s.replace(/^0+(?=\d)/, '')
}

export const displayUnits = (n: TokenUnits | FeeUnits) => formatUnits(n, 6)

function linkTerms(link: unknown, memo: unknown) {
  const id = text(link, 22)
  requireThat(linkIdPattern.test(id), 'Invalid payment link.')
  const m = hex(memo, 32)
  requireThat(BigInt(m) !== 0n, 'Invalid payment link memo.')
  return { link: id, memo: m }
}

export function parseTerms(value: unknown): Terms {
  const t = fields(value, 'kind amount recipient alias fee link memo')
  const kind = choice(t.kind, ['deposit', 'transfer', 'redemption'])
  const amount = text(t.amount)
  units(amount, kind)
  if (t.fee !== undefined) {
    const err = 'Unexpected fee payment.'
    requireThat(t.fee === 'wallet', err)
    requireThat(kind !== 'deposit', err)
  }

  const fee = t.fee === 'wallet' ? { fee: 'wallet' as const } : {}

  if (kind === 'transfer') {
    requireThat(t.alias === undefined, 'Unexpected bank alias.')
    const recipient = address(t.recipient)

    if (t.link === undefined && t.memo === undefined) return { kind, amount, recipient, ...fee }

    return { kind, amount, recipient, ...linkTerms(t.link, t.memo), ...fee }
  }

  const err = 'Unexpected transfer fields.'
  requireThat(t.recipient === undefined, err)
  requireThat(t.link === undefined, err)
  requireThat(t.memo === undefined, err)
  const alias = choice(t.alias, bankAliases)
  return kind === 'deposit' ? { kind, amount, alias } : { kind, amount, alias, ...fee }
}

/** Where an instruction is created. A link checkout pays its stored row by link ID. */
export function createPath(t: Terms): `/api/${string}` {
  if (t.kind === 'transfer' && t.link !== undefined) {
    requireThat(linkIdPattern.test(t.link), 'Invalid payment link.')
    return `/api/links/${t.link}/payments`
  }

  return t.kind === 'deposit'
    ? '/api/deposits'
    : t.kind === 'transfer'
      ? '/api/transfers'
      : '/api/redemptions'
}

/** A link checkout sends no terms: the server pays the link's stored row. */
export function requestBody(t: Terms) {
  const terms = parseTerms(t)
  const fee = walletPaid(terms) ? { feePayment: 'wallet' } : {}

  if (terms.kind === 'transfer' && terms.link !== undefined) return fee

  return terms.kind === 'transfer'
    ? { amount: terms.amount, recipient: terms.recipient, ...fee }
    : { amount: terms.amount, alias: terms.alias, ...fee }
}

/**
 * Whether the server's terms are the instruction the owner made: the same kind, token units and
 * destination, and for a checkout the same link and memo. A plain transfer never matches a link
 * checkout. The fee payer is not part of the server's terms; the quote and receipt check it.
 */
export function sameTerms(actual: Terms, expected: Terms) {
  if (
    actual.kind !== expected.kind ||
    units(actual.amount, actual.kind) !== units(expected.amount, expected.kind)
  )
    return false

  if (actual.kind === 'transfer' && expected.kind === 'transfer')
    return (
      actual.recipient === expected.recipient &&
      actual.link === expected.link &&
      actual.memo === expected.memo
    )

  return (
    actual.kind !== 'transfer' && expected.kind !== 'transfer' && actual.alias === expected.alias
  )
}
