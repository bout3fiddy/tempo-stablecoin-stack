import { getAddress, zeroAddress, type Address } from 'viem'
import { MAX_BANK_CENTS, cents, centsToUnits, tokenUnits } from '../../shared/units.ts'

export type BankRequest = { amount: string; alias: 'fake:checking' | 'fake:savings' }
export type TransferRequest = { amount: string; recipient: Address }
export type PublicKind = 'deposit' | 'transfer' | 'redemption'
export type Kind = PublicKind | 'corporate_deposit'
export class PaymentError extends Error {
  constructor(
    // 412: the request named a quote revision that is no longer current. Nothing was bound;
    // the client may drop its handoff and review the new quote (web/payments/orchestration.ts).
    readonly status: 400 | 404 | 409 | 412 | 422 | 429 | 503,
    message: string,
  ) {
    super(message)
  }
}
export const invalid = (field: string) => new PaymentError(400, `Invalid ${field}`)
export const SUPPLY_UNITS = tokenUnits(10_000_000_000n)
export const uuidPattern = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i

export function address(value: unknown): Address {
  if (typeof value !== 'string' || !/^0x[\da-fA-F]{40}$/.test(value)) throw invalid('address')

  const checksum = getAddress(value)
  const lower = value.toLowerCase()

  if ((value !== lower && checksum !== value) || lower === zeroAddress) throw invalid('address')

  return lower as Address
}

export function requestKey(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(value)) {
    throw invalid('Idempotency-Key')
  }

  return value
}

export type Terms = {
  units: string
  cents: string | null
  alias: string | null
  recipient: Address
}

export function canonical(kind: Kind, body: Record<string, unknown>, owner: Address): Terms {
  const isSend = kind === 'transfer'
  const keys = isSend ? ['amount', 'recipient'] : ['amount', 'alias']

  if (Object.keys(body).some((k) => !keys.includes(k))) throw invalid('payment fields')

  const { amount } = body
  const scale = isSend ? 6 : 2

  if (typeof amount !== 'string' || amount.length > 32 || !/^\d+(?:\.\d+)?$/.test(amount))
    throw invalid('amount')

  const [whole, fraction = ''] = amount.split('.')

  if (fraction.length > scale) throw invalid('amount precision')

  const n = BigInt(whole! + fraction.padEnd(scale, '0'))

  // A transfer amount is token units; a bank amount is cents, minted or burned as token units.
  if (isSend) {
    const units = tokenUnits(n)

    if (units <= 0n || units > SUPPLY_UNITS) throw invalid('amount bounds')

    return { units: String(units), cents: null, alias: null, recipient: address(body.recipient) }
  }

  const bank = cents(n)

  if (bank <= 0n || bank > MAX_BANK_CENTS) throw invalid('amount bounds')

  const validAliases =
    kind === 'corporate_deposit' ? ['fake:treasury'] : ['fake:checking', 'fake:savings']

  if (typeof body.alias !== 'string' || !validAliases.includes(body.alias)) throw invalid('alias')

  return {
    units: String(centsToUnits(bank)),
    cents: String(bank),
    alias: body.alias,
    recipient: owner,
  }
}

export { operationRef } from '../../shared/protocol/reference.ts'
