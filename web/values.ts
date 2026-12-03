import { getAddress, isAddress, zeroAddress, type Address, type Hex } from 'viem'

export function requireThat(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

export function record(value: unknown): Record<string, unknown> {
  const err = 'Expected an object.'
  requireThat(value !== null, err)
  requireThat(typeof value === 'object', err)
  requireThat(!Array.isArray(value), err)
  return value as Record<string, unknown>
}

export function fields(value: unknown, names: string) {
  const object = record(value)
  const allowed = names.split(' ')
  requireThat(
    Object.keys(object).every((key) => allowed.includes(key)),
    'Unexpected fields.',
  )
  return object
}

export function text(value: unknown, max = 160) {
  const err = 'Invalid text.'
  requireThat(typeof value === 'string', err)
  requireThat(value.length > 0, err)
  requireThat(value.length <= max, err)
  return value
}

export function address(value: unknown): Address {
  const err = 'Enter a valid nonzero Tempo address.'
  requireThat(typeof value === 'string', err)
  requireThat(value.length === 42, err)
  requireThat(isAddress(value), err)
  requireThat(value !== zeroAddress, err)
  return getAddress(value)
}

export function hex(value: unknown, bytes: number): Hex {
  const s = text(value, bytes * 2 + 2)
  const err = 'Invalid hex value.'
  requireThat(s.length === bytes * 2 + 2, err)
  requireThat(/^0x[\da-f]+$/i.test(s), err)
  return s.toLowerCase() as Hex
}

export function uuid(value: unknown) {
  const s = text(value, 36)
  requireThat(/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(s), 'Invalid operation ID.')
  return s
}

export function uint(value: unknown, max = (1n << 256n) - 1n) {
  const s = text(value, 78)
  const err = 'Invalid integer quantity.'
  requireThat(/^(0|[1-9]\d*)$/.test(s), err)
  requireThat(BigInt(s) <= max, err)
  return BigInt(s)
}

export function list(value: unknown, max: number) {
  const err = 'Unexpected list size.'
  requireThat(Array.isArray(value), err)
  requireThat(value.length <= max, err)
  return value as unknown[]
}

export function choice<const T extends string>(value: unknown, options: readonly T[]) {
  requireThat(
    options.some((option) => option === value),
    'Unrecognized response.',
  )
  return value as T
}
