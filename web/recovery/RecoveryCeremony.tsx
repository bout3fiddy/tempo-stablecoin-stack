import { useEffect, useRef, useState } from 'react'
import type { RecoveryRequest } from '../../shared/protocol/recovery-credential.ts'
import { Button } from '../design'
import { performRecoveryCeremony, PromptRefused, type PromptFailure } from './ceremony.ts'

interface Props {
  request: RecoveryRequest

  // Resolve only after the service verifies this step. If delivery is uncertain, reload the
  // authoritative operation before offering another attempt.
  submitProof(json: string, signal: AbortSignal): Promise<void>

  // Open the prompt as soon as the step is shown: the press that asked for it is the gesture.
  auto?: boolean

  // The prompt produced nothing and nothing was sent. The owner shows why and offers the step
  // again with a new request.
  onRefused?(reason: PromptFailure): void
}

// What to tell the person when a prompt produced nothing. Nothing was created, signed or sent.
export function refusalText(reason: PromptFailure, name: string) {
  return {
    closed:
      `The ${name} prompt was closed or timed out. Nothing changed. ` +
      'Press the button to try again.',
    held:
      'That device or password manager already holds a passkey for this wallet. Press the ' +
      'button again and choose a different place: a phone, a security key or another ' +
      'password manager.',
    'other-key':
      'That passkey is not a backup key. Press the button again and choose the one named ' +
      '“demoUSD backup key”.',
    failed:
      `Your browser could not use the ${name}. Nothing changed. ` +
      'Press the button to try again.',
  }[reason]
}

export const keyName = { A: 'passkey', H: 'backup key', B: 'new passkey' } as const

export function RecoveryCeremony(props: Props) {
  return <CeremonyStep key={props.request.options.challenge} {...props} />
}

function CeremonyStep({ request, submitProof, auto, onRefused }: Props) {
  const [message, setMessage] = useState('')
  const [stage, setStage] = useState<'ready' | 'waiting' | 'closed'>('ready')
  const active = useRef<AbortController | null>(null)
  useEffect(() => () => active.current?.abort(), [])
  const name = keyName[request.role]
  const label =
    request.kind === 'possess'
      ? `Confirm with ${name}`
      : request.role === 'H'
        ? 'Add backup key'
        : 'Create new passkey'
  const started = useRef(false)
  useEffect(() => {
    if (!auto || started.current) return

    started.current = true
    void proceed()
  })

  async function proceed() {
    if (active.current || stage !== 'ready') return

    const controller = new AbortController()
    active.current = controller
    setStage('waiting')
    setMessage('Follow the prompt from your browser or device.')
    let submitted = false

    try {
      const json = await performRecoveryCeremony(request, controller.signal)

      if (controller.signal.aborted) return

      submitted = true
      setMessage('Checking your credential.')
      await submitProof(json, controller.signal)

      if (controller.signal.aborted) return

      setMessage(
        request.kind === 'register'
          ? 'Credential created. Finish the remaining steps before relying on it.'
          : 'Credential verified. Nothing about your wallet has changed yet.',
      )
      setStage('closed')
    } catch (error) {
      if (controller.signal.aborted) return

      const reason = error instanceof PromptRefused ? error.reason : 'failed'

      if (!submitted && onRefused) return onRefused(reason)

      setMessage(
        submitted
          ? 'Could not confirm this step. Do not repeat it yet. Reopen recovery or press ' +
              'Check status to see whether it went through.'
          : refusalText(reason, name),
      )
      setStage(submitted ? 'closed' : 'ready')
    } finally {
      active.current = null
    }
  }

  return (
    <section className="flow" aria-label={label}>
      <p className="muted">
        {request.kind === 'possess'
          ? `Use your ${name} when your browser asks.`
          : request.role === 'H'
            ? 'Save the backup key somewhere other than your sign-in passkey: a phone (scan ' +
              'the QR code your browser shows), a security key or another password manager.'
            : 'Create a new passkey on this device when prompted. It replaces the lost one only ' +
              'after the steps that follow.'}
      </p>
      <Button
        className="btn-wrap"
        variant="primary"
        onClick={proceed}
        pending={stage === 'waiting'}
        disabled={stage === 'closed'}
      >
        {label}
      </Button>
      <p role="status" className="aside-status">
        {message}
      </p>
    </section>
  )
}
