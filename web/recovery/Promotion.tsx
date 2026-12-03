import { useEffect, useId, useRef, useState } from 'react'
import type { Hex } from 'viem'
import { Button, Fact } from '../design'
import { choice, requireThat, uuid } from '../values'
import { post } from './client'
import { promotionReview, type CheckedPromotion } from './promotion'
import { PromotionTerms } from './PromotionTerms'
import { signCredential, type Target } from './review'
import { useTask } from './useTask'

import { clientClockSkewSeconds } from '../payments/review'

const clientClockSkewMs = clientClockSkewSeconds * 1000

// The integration journeys read these exact sentences; the hosted journey reads typed JSON only.
const messages = {
  none: 'Ready when you are. Nothing has been requested yet.',
  pending: 'Submitted, not final yet. Check again in a minute. Do not approve again.',
  uncertain: 'Result not known yet. Do not approve again. Check again later.',
  expired: 'That review timed out. Request full access again to review and approve both steps.',
  reverted: 'The network rejected the change. Full access was not granted. You can try again.',
  recorded: 'Done. Your replacement passkey now has full access to this wallet.',
}
const refused =
  'No valid full access review. It opens only after limited access expires ' +
  'and the recovery wait ends. Nothing was signed.'

type State =
  | { phase: 'check' | keyof typeof messages; id?: string }
  | { phase: 'review'; terms: CheckedPromotion; possession?: Hex }

export function Promotion({
  operation,
  target,
  expiresMs,
}: {
  operation: string
  target: Target
  expiresMs: number
}) {
  const task = useTask()
  const [state, setState] = useState<State>({ phase: 'check' })
  const [note, setNote] = useState('')
  const heading = useId()
  const region = useRef<HTMLElement>(null)
  const terms = state.phase === 'review' ? state.terms : null
  useEffect(() => {
    if (document.activeElement === document.body) region.current?.focus({ preventScroll: true })
  }, [state])
  useEffect(() => {
    if (!terms) return

    const timer = setTimeout(
      () => {
        setState({ phase: 'check' })
        setNote('The review timed out. Nothing was sent. Press Check full access status.')
      },
      Math.max(0, terms.validBefore * 1000 - Date.now()),
    )
    return () => clearTimeout(timer)
  }, [terms])

  function read(open: boolean) {
    setNote('')
    setState({ phase: 'check' })
    void task.run(async (signal) => {
      const status = open
        ? { phase: 'review' as const, review: await post('promotion-open', { operation }, signal) }
        : await post('promotion-status', { operation }, signal)

      if (status.phase === 'review') {
        const terms = promotionReview(status.review, target, expiresMs)
        const now = Date.now()
        requireThat(
          now + clientClockSkewMs >= terms.validAfter * 1000,
          'Not within promotion window.',
        )
        requireThat(now < terms.validBefore * 1000, 'Not within promotion window.')
        setState({ phase: 'review', terms })
      } else {
        const phase = choice(status.phase, [
          'none',
          'expired',
          'reverted',
          'recorded',
          'pending',
          'uncertain',
        ])
        setState(status.phase === 'none' ? { phase } : { phase, id: uuid(status.id) })
      }
    }, refused)
  }

  function sign() {
    if (state.phase !== 'review') return

    const { terms, possession } = state
    void task.run(async (signal) => {
      requireThat(
        Date.now() + clientClockSkewMs >= terms.validAfter * 1000,
        'Promotion window has not opened.',
      )
      const key = possession ? terms.h : terms.b
      const digest = possession ? terms.digest : terms.possession
      const signature = await signCredential(
        { ...key, digest, validBefore: terms.validBefore },
        signal,
        possession ? 'promotion-H' : 'promotion-B',
      ).catch((error: unknown) => {
        if (!signal.aborted) setState({ phase: 'check' })

        throw error
      })

      if (!possession) {
        setState({ phase: 'review', terms, possession: signature })
        return
      }

      // Discard both proofs before I/O. A lost reply is recoverable only through a status read.

      setState({ phase: 'check' })
      const reply = await post(
        'promotion-approve',
        {
          operation,
          id: terms.id,
          b: possession,
          h: signature,
        },
        signal,
      )
      requireThat(reply.phase === 'pending', 'Submission not confirmed.')
      requireThat(reply.id === terms.id, 'Submission not confirmed.')
      setState({ phase: 'pending', id: terms.id })
    }, 'Approval cancelled or not confirmed. Press Check full access status before retrying.')
  }

  return (
    <section className="flow" aria-labelledby={heading} ref={region} tabIndex={-1}>
      <h3 id={heading}>Full access</h3>
      <p className="field-hint">
        Removes the limited transfer budget. It never happens automatically. You need your
        replacement passkey on this device and your backup key. Review the change, confirm
        with the replacement passkey, then approve with the backup key.
      </p>
      <p role="status">{promotionStatusText(state, task.error, note)}</p>
      {state.phase !== 'review' && state.id && (
        <dl className="facts">
          <Fact label="Request ID" mono>
            {state.id}
          </Fact>
        </dl>
      )}
      {terms && <PromotionTerms review={terms} />}
      <PromotionActions
        state={state}
        busy={task.busy}
        sign={sign}
        read={read}
        decline={() => {
          setState({ phase: 'check' })
          setNote('Declined. Nothing was sent.')
        }}
      />
    </section>
  )
}

function promotionStatusText(state: State, error: string, note: string) {
  if (error) return error

  if (note) return note

  if (state.phase === 'review') {
    return state.possession
      ? 'Replacement passkey confirmed. Now approve with your backup key.'
      : 'Review the change, then confirm with your replacement passkey.'
  }

  return state.phase === 'check'
    ? 'First check whether a request is already in progress.'
    : messages[state.phase]
}

function PromotionActions({
  state,
  busy,
  sign,
  read,
  decline,
}: {
  state: State
  busy: boolean
  sign: () => void
  read: (open: boolean) => void
  decline: () => void
}) {
  return (
    <div className="form-actions">
      {state.phase === 'review' ? (
        <>
          <Button className="btn-wrap" variant="primary" pending={busy} onClick={sign}>
            {state.possession ? 'Approve with backup key' : 'Verify replacement passkey'}
          </Button>
          <Button disabled={busy} onClick={decline}>
            Decline
          </Button>
        </>
      ) : (
        <>
          {['none', 'expired', 'reverted'].includes(state.phase) && (
            <Button variant="primary" pending={busy} onClick={() => read(true)}>
              Request full access
            </Button>
          )}
          <Button className="btn-wrap" pending={busy} onClick={() => read(false)}>
            Check full access status
          </Button>
        </>
      )}
    </div>
  )
}
