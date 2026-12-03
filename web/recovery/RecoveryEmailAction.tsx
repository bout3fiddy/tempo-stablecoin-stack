import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { Button, Fact } from '../design'
import { choice, requireThat, uuid } from '../values'
import { code, post, readReply } from './client'
import { useTask } from './useTask'

// Heading, button, explanation and the receipt line for each link. Action first, plain words.
const actions = {
  'verify-inbox': {
    title: 'Confirm your recovery email',
    button: 'Confirm this email',
    about:
      'Someone set up wallet recovery with this email address. Confirm only if it was you. ' +
      'This email never gets access to the wallet; it only receives recovery notices.',
    received:
      'Email confirmed. Go back to the page where you were setting up recovery: it has ' +
      'already moved on to the next step. You can close this page.',
  },
  veto: {
    title: 'Stop this recovery?',
    button: 'Stop recovery',
    about:
      'Someone asked to replace the passkey of a wallet that uses this email for recovery. If ' +
      'it was not you, stop it now. If it was you, close this page: nothing else is needed. ' +
      'Stopping cannot be undone; a new recovery would have to start again.',
    received:
      'Received. If the replacement has not been claimed, this recovery is stopped. The person ' +
      'recovering sees the result when they check status.',
  },
} as const

const unconfirmed =
  'Not confirmed. The link may have expired or been used, or the recovery already finished. ' +
  'You can try again.'

// Recovery mail links to /recovery/mail#<action>:<id>:<token> on the wallet origin (older links:
// /recover/action#action=...&id=...&token=...). An email scanner can GET the page; no GET or
// mount can verify or veto. The secret never enters a DOM attribute. A recovery notice needs no
// answer; its veto link stays usable after a failed attempt.
function readFragment() {
  try {
    requireThat(!location.search, 'Invalid link.')
    requireThat(location.hash.length <= 256, 'Invalid link.')
    const fragment = location.hash.slice(1)
    const p = new URLSearchParams(fragment)
    const parts = fragment.includes('=')
      ? [p.get('action'), p.get('id'), p.get('token')]
      : fragment.split(':')
    requireThat(parts.length === 3, 'Invalid link.')
    requireThat(!fragment.includes('=') || p.size === 3, 'Invalid link.')
    const action = choice(parts[0], ['verify-inbox', 'veto'] as const)
    return { action, id: uuid(parts[1]), token: code(parts[2]) }
  } catch {
    return null
  }
}

// The wallet's own record of the confirmed inbox. The recovery service acts only after it.
async function witnessInbox(id: string, token: string, signal: AbortSignal) {
  const response = await fetch('/api/identity/recovery-inbox', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, token }),
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    mode: 'same-origin',
    referrerPolicy: 'strict-origin',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  })
  requireThat((await readReply(response, signal, 1024)).received === true, 'No receipt.')
}

export function RecoveryEmailAction() {
  const [link, setLink] = useState(readFragment)
  const [declined, setDeclined] = useState(false)

  // The action whose receipt arrived. The link is dropped then, so the page cannot repeat it.
  const [received, setReceived] = useState<keyof typeof actions | null>(null)
  const id = useId()
  const task = useTask()
  const current = link?.action ?? received
  const heading = useRef<HTMLHeadingElement>(null)
  const actionRow = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (location.hash || location.search) history.replaceState(history.state, '', location.pathname)
  }, [])

  // The pressed button leaves the page in both cases: keep keyboard focus on what replaced it.
  // After Review again, focus the heading rather than the destructive button that returns.
  const shownDeclined = useRef(declined)
  useEffect(() => {
    if (shownDeclined.current !== declined) {
      if (declined) actionRow.current?.querySelector('button')?.focus()
      else heading.current?.focus()
    }

    shownDeclined.current = declined
  }, [declined])
  useEffect(() => {
    if (received) heading.current?.focus()
  }, [received])

  function confirm() {
    if (!link || received || declined) return

    const { action, id, token } = link
    void task.run(async (signal) => {
      if (action === 'verify-inbox') await witnessInbox(id, token, signal)

      const reply = await post(action, { id, token }, signal)
      requireThat(reply.received === true, 'No receipt.')
      setReceived(action)
      setLink(null)
    }, unconfirmed)
  }

  return (
    <section className="card" aria-labelledby={id} data-testid="recovery-email-action">
      <h2 className="card-title" id={id} ref={heading} tabIndex={-1}>
        {current ? actions[current].title : 'Recovery email link'}
      </h2>
      {link && (
        <div className="flow">
          <p className="card-subtitle">{actions[link.action].about}</p>
          <dl className="facts">
            <Fact label="Request ID" mono>
              {link.id}
            </Fact>
          </dl>
          <div className="form-actions" ref={actionRow}>
            {declined ? (
              <Button onClick={() => setDeclined(false)}>Review again</Button>
            ) : (
              <>
                <Button variant="primary" onClick={confirm} pending={task.busy}>
                  {actions[link.action].button}
                </Button>
                <Button disabled={task.busy} onClick={() => setDeclined(true)}>
                  Decline
                </Button>
              </>
            )}
          </div>
        </div>
      )}
      <p role="status" className="aside-status">
        {received
          ? actions[received].received
          : declined
            ? 'Declined. Nothing was sent. The link still works if you change your mind.'
            : !link
              ? 'This page works only from the complete link in your email. Open that link again.'
              : task.error}
      </p>
    </section>
  )
}
