import { useState } from 'react'
import { formatUnits } from 'viem'
import { cn, type IconName, type Tone } from '../design'
import type { Operation, State } from '../payments/api'
import type { usePayments } from '../payments/usePayments'
import { units, type Kind, type Terms } from '../payments/terms'
import { unitsToCents, type TokenUnits } from '../../shared/units'

export const tones: Record<State, Tone> = {
  prepared: 'accent',
  funded: 'warning',
  queued: 'warning',
  submitted: 'warning',
  burned: 'warning',
  unknown: 'warning',
  finalized: 'success',
  failed: 'danger',
  expired: 'neutral',
}

export const kindLabel: Record<Kind, string> = {
  deposit: 'Deposit',
  transfer: 'Transfer',
  redemption: 'Redemption',
}

export const kindIcon: Record<Kind, IconName> = {
  deposit: 'deposit',
  transfer: 'send',
  redemption: 'redeem',
}

/**
 * One formatting rule for an amount everywhere it is named: dollars (a deposit) in dollars and
 * cents, demoUSD as the token's own decimal with no trailing zeros, the same as the balance.
 */
export function kindAmount(kind: Kind, n: TokenUnits) {
  if (kind !== 'deposit') return `${formatUnits(n, 6)} demoUSD`

  const cents = unitsToCents(n)
  return `${cents / 100n}.${String(cents % 100n).padStart(2, '0')} USD`
}

export const termsAmount = (t: Terms) => kindAmount(t.kind, units(t.amount, t.kind))

/**
 * This tab's own signature delivery for a handed-off instruction: `sending` while its signature
 * request is in flight, `sent` once the relay accepted it and until the next read of the
 * operation. Null when this tab does not know (a reload, another tab, or a failed request): only
 * then is a handed-off signature uncertain.
 */
export type Delivery = 'sending' | 'sent' | null

type DeliveryInputs = Pick<ReturnType<typeof usePayments>, 'entry' | 'op' | 'busy' | 'note'>

/**
 * Derive `Delivery` from the payment session. Only `sign` hands off while busy, so busy with a
 * handed-off, still prepared instruction is this tab's signature request in flight. A request
 * that ended without any error or notice was accepted: `sent` holds until the next operation read
 * replaces the pre-signature copy. Any error, notice, reload or other tab yields null.
 */
export function useDelivery({ entry, op: read, busy, note }: DeliveryInputs): Delivery {
  const op = entry?.id && read?.id === entry.id ? read : null
  const awaiting = !!entry?.handedOff && (!op || op.state === 'prepared')
  const sending = busy && awaiting
  const [wasSending, setWasSending] = useState(false)

  // The pre-signature operation copy at the moment an error-free delivery ended.
  const [sentFrom, setSentFrom] = useState<Operation | null>(null)

  // Adjusted during render (React discards this pass), so the warning never paints in between.
  if (wasSending !== sending) {
    setWasSending(sending)
    setSentFrom(!sending && awaiting && !note ? op : null)
  }

  if (sending) return 'sending'

  const sent = sentFrom !== null && awaiting && op === sentFrom && !note

  if (sentFrom && !sent && wasSending === sending) setSentFrom(null)

  return sent ? 'sent' : null
}

type StepState = 'done' | 'active' | 'uncertain' | 'error' | 'todo'

const spoken: Record<StepState, string> = {
  done: ' (complete)',
  active: ' (in progress)',
  uncertain: ' (uncertain)',
  error: ' (stopped)',
  todo: '',
}

const flows: Record<Kind, [string, string, string]> = {
  deposit: ['Bank credit', 'Mint on Tempo', 'Finalized'],
  transfer: ['Review and sign', 'Submitted', 'Delivered'],
  redemption: ['Review and sign', 'Burn', 'Bank payout'],
}

// Index of the step a state is waiting on. Pending is never shown as paid.
function position(
  kind: Kind,
  state: State | null,
  handedOff: boolean,
  delivery: Delivery,
): [number, StepState] {

  // This tab is delivering, or its delivery was accepted and the read-back is on its way. A
  // delivery without a handoff cannot happen; it falls back to the read state, never to done.
  if (delivery && handedOff && (state === null || state === 'prepared'))
    return delivery === 'sending' ? [0, 'active'] : [1, 'active']

  switch (state) {
    case null:

      // Not read back yet: nothing is known to be in progress, but a handed-off signature is
      // already uncertain and must never look like an invitation to sign.
      return handedOff ? [0, 'uncertain'] : [-1, 'todo']
    case 'prepared':
      return [0, handedOff ? 'uncertain' : 'active']
    case 'funded':
    case 'queued':
    case 'submitted':
      return [1, 'active']
    case 'unknown':
      return [1, 'uncertain']
    case 'burned':
      return [2, 'active']
    case 'finalized':
      return [3, 'done']
    case 'failed':
      return [1, 'error']
    case 'expired':
      return [kind === 'deposit' ? 1 : 0, 'error']
  }
}

/** Three-step progress for a saved instruction; status is text as well as colour. */
export function Steps({
  kind,
  state,
  handedOff,
  held,
  delivery = null,
}: {
  kind: Kind
  state: State | null
  handedOff: boolean
  held?: boolean
  delivery?: Delivery
}) {
  const [at, current] = position(kind, state, handedOff, delivery)
  const labels = [...flows[kind]]

  if (held) labels[2] = 'Held by policy'

  return (
    <ol className="steps" aria-label="Progress">
      {labels.map((label, index) => {
        const status: StepState =
          held && index === 2 ? 'error' : index < at ? 'done' : index === at ? current : 'todo'
        return (
          <li
            key={label}
            className={cn('step', `is-${status}`)}
            aria-current={index === at ? 'step' : undefined}
          >
            {label}
            {status !== 'todo' && <span className="sr-only">{spoken[status]}</span>}
          </li>
        )
      })}
    </ol>
  )
}
