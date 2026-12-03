import type { ServerCause } from './diagnostics.ts'

/** Bounded, secret-safe error classification for worker and service telemetry (TS-04). */
export type ErrorClass =
  | 'abort'
  | 'timeout'
  | 'refused'
  | 'capacity'
  | 'database'
  | 'io'
  | 'invalid'
  | 'unknown'

const ioCodes = new Set(['ENOENT', 'EACCES', 'EPERM', 'EROFS', 'EISDIR', 'ENOSPC', 'EIO'])
const timeoutCodes = new Set(['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH'])

/** Classify an exception without retaining raw error text, signed bytes, or connection strings. */
export function classifyError(error: unknown): ErrorClass {
  if (!error || typeof error !== 'object') return 'unknown'

  const candidate = error as { name?: unknown; code?: unknown; status?: unknown }
  const name = typeof candidate.name === 'string' ? candidate.name : ''
  const code = typeof candidate.code === 'string' ? candidate.code : ''
  const status = typeof candidate.status === 'number' ? candidate.status : 0

  if (name === 'AbortError') return 'abort'

  if (name === 'TimeoutError' || timeoutCodes.has(code) || code === '57014') return 'timeout'

  if (status === 429 || code === '53300') return 'capacity'

  if (status === 401 || status === 403 || status === 409 || status === 422) return 'refused'

  if (ioCodes.has(code) || code.startsWith('SQLITE_')) return 'io'

  if (/^[0-9A-Z]{5}$/.test(code)) return 'database'

  if (name === 'TypeError' || name === 'RangeError' || name === 'SyntaxError') return 'invalid'

  return 'unknown'
}

/** Map a classified exception onto the strict Diagnostics `serverCauses` allowlist. */
export function serverCauseOf(error: unknown): ServerCause {
  const kind = classifyError(error)

  if (kind === 'timeout' || kind === 'abort') return 'probe_timeout'

  if (kind === 'capacity') return 'capacity'

  if (kind === 'refused' || kind === 'io' || kind === 'invalid') return 'refused'

  return 'unknown'
}
