// Who pays a transfer's or redemption's network fee, and how a refused preparation reads.
// The service and the browser share these exact strings: the HTTP error body carries only
// `{ error }`, so a refusal class is its message prefix, never a guessed status mapping.

/** `sponsor`: Demo Issuer's fee payer co-signs. `wallet`: the owner pays in the deployed demoUSD. */
export const feePayments = ['sponsor', 'wallet'] as const
export type FeePayment = (typeof feePayments)[number]

/** Status of a preparation refusal. It rolls back: the request key holds no reservation. */
export const refusalStatus = 422

/** A deliberate, confirmed sponsor refusal. Only this refusal may offer a wallet-paid fee. */
export const sponsorRefusal = 'Sponsorship declined: '

/** The delivery route is not safe to sign. No fee payment changes this. */
export const unsafeRoute = 'Unsafe delivery route: '

/** demoUSD refuses this wallet as a sender while its recovery request is pending. */
export const outgoingPaused = 'Outgoing payments paused: '

/** The one sentence a wallet sees for a paused sender. Refused before anything is signed. */
export const outgoingPausedReason =
  outgoingPaused + 'this wallet has a pending recovery request. Payments resume when it ends.'

export type Refusal = 'sponsor' | 'route' | 'paused' | 'other'

/** Classify a refusal message. Bounded: a refusal is one short sentence. */
export function refusalKind(message: string): Refusal {
  if (message.length > 200) return 'other'

  if (message.startsWith(sponsorRefusal)) return 'sponsor'

  if (message.startsWith(unsafeRoute)) return 'route'

  if (message.startsWith(outgoingPaused)) return 'paused'

  return 'other'
}
