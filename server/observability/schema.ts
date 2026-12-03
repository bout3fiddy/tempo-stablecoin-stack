// Shared vocabulary only. No reporter, environment access or transport in the browser bundle.
export const browserStages = [
  'first_use',
  'create_credential',
  'challenge',
  'request_options',
  'get_assertion',
  'session',
  'local_binding',
] as const
export const browserCauses = [
  'not_allowed_ambiguous',
  'aborted',
  'security',
  'unsupported',
  'server_denied',
  'unknown',
] as const
export const capabilities = ['insecure', 'no_passkey', 'no_json', 'available', 'unknown'] as const
export type BrowserStage = (typeof browserStages)[number]
export type BrowserCause = (typeof browserCauses)[number]
export type Capability = (typeof capabilities)[number]

export function member<const T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && list.some((item) => item === value)
}

export function validNonce(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length === 36 &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
  )
}

export function printable(value: unknown): value is string {
  return typeof value === 'string' && value.length === 18 && /^S-[0-9a-f]{16}$/.test(value)
}
