import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import type { Address } from 'viem'
import { Button, Fact, Icon } from '../design'
import { address, requireThat } from '../values'
import { findBackupKey, PromptRefused } from './ceremony'
import {
  code,
  finished,
  post,
  remember,
  rememberBackup,
  remembered,
  rememberedBackup,
} from './client'
import { Operation } from './Operation'
import { refusalText } from './RecoveryCeremony'
import type { Target } from './review'
import { useTask } from './useTask'
import type { RecoveryStatus } from '../../shared/protocol/recovery-service'

export type RecoveryPanelProps = { token: Address } & (
  | {
      mode: 'profile'
      wallet: Address

      // Recovery is already set up for this wallet: say so instead of offering setup again.
      enrolled?: boolean
      issueBridge?: (inbox: string, signal: AbortSignal) => Promise<string>
    }
  | { mode: 'signed-out' }
)

// `prompt`: opened by a press that already chose the backup key, so its first step asks at once.
type Progress = { operation: string; target: Target; scope: string; prompt?: boolean }

const signedOut = 'signed-out'
const inboxRefusal = 'Enter an email address you can open, like name@example.com.'

// Accept what people paste (spaces around the address); refuse only what cannot be an inbox.
function readInbox(data: FormData) {
  const inbox = String(data.get('inbox') ?? '').trim()
  return inbox.length <= 254 &&
    /^[a-zA-Z0-9._%+-]{1,64}@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,63}$/.test(inbox)
    ? inbox
    : null
}

// The request this browser already has open: a signed-in wallet's own setup, or a replacement
// started on the signed-out page (which the replacement passkey later finishes from Settings).
function reopen(props: RecoveryPanelProps): Progress | null {
  const scopes = props.mode === 'profile' ? [props.wallet, signedOut] : [signedOut]

  for (const scope of scopes) {
    const saved = remembered(scope)

    try {
      if (!saved) continue

      const wallet = address(saved.wallet)

      if (props.mode === 'profile' && wallet !== props.wallet) continue

      return {
        operation: saved.operation,
        target: { action: saved.action, wallet, token: address(props.token) },
        scope,
      }
    } catch {
      remember(scope, null)
    }
  }

  return null
}

export function RecoveryPanel(props: RecoveryPanelProps) {
  const scope = props.mode === 'profile' ? props.wallet : props.mode
  return <Panel key={`${scope}:${props.token}`} {...props} />
}

function panelHeading(progress: Progress | null, done: boolean, profile: boolean) {
  if (progress) {
    return progress.target.action === 'upgrade' ? 'Set up wallet recovery' : 'Your recovery request'
  }

  if (done) return 'Wallet recovery'

  return profile ? 'Set up wallet recovery' : 'Replace a lost passkey'
}

type PanelStartBodyProps = {
  id: string
  done: boolean
  profile: boolean
  unavailable: boolean
  busy: boolean
  refusal: string
  clearRefusal: () => void
  setUp: (event: FormEvent<HTMLFormElement>) => void
  recover: () => void
}

type ProfileSetupProps = Pick<
  PanelStartBodyProps,
  'id' | 'unavailable' | 'busy' | 'refusal' | 'clearRefusal' | 'setUp'
>

function ProfileSetupForm({
  id,
  unavailable,
  busy,
  refusal,
  clearRefusal,
  setUp,
}: ProfileSetupProps) {
  return (
    <>
      <p className="card-subtitle">
        If you lose the passkey you sign in with, a backup key lets you replace it and keep this
        wallet. Three steps: confirm an email, add a backup key, sign once.
      </p>
      <form className="flow" onSubmit={setUp} autoComplete="off" noValidate>
        <Entry
          id={`${id}-inbox`}
          name="inbox"
          label="Recovery email"
          hint={
            'It receives a notice if anyone starts recovery and can stop it. ' +
            'It can never sign in or move money.'
          }
          refusal={refusal}
          clear={clearRefusal}
        />
        <div className="form-actions">
          <Button
            variant="primary"
            type="submit"
            pending={busy}
            disabled={unavailable}
            aria-describedby={unavailable ? `${id}-blocked` : undefined}
          >
            Set up recovery
          </Button>
        </div>
        {unavailable && (
          <p className="form-blocked" id={`${id}-blocked`}>
            <Icon name="info" className="icon-sm" />
            <span>
              Setup is not available in this session. Recovery may already be set up or started for
              this wallet, or you signed in with a replacement passkey.
            </span>
          </p>
        )}
      </form>
    </>
  )
}

function PanelStartBody(props: PanelStartBodyProps) {
  if (props.done) {
    return (
      <p className="card-subtitle">
        Recovery is set up for this wallet. If you lose the passkey you sign in with, choose “Lost
        your passkey?” on the sign-in page and use your backup key.
      </p>
    )
  }

  if (props.profile) return <ProfileSetupForm {...props} />

  return (
    <>
      <p className="card-subtitle">
        For when you lost the passkey you sign in with. Use the backup key you added when you set
        up recovery; it finds your wallet. If you still have your passkey on another device, sign in
        there instead.
      </p>
      <div className="form-actions">
        <Button variant="primary" className="btn-wrap" onClick={props.recover} pending={props.busy}>
          Recover with backup key
        </Button>
      </div>
    </>
  )
}

function useViewFocus(view: 'progress' | 'start') {
  const headingRef = useRef<HTMLHeadingElement>(null)
  const previous = useRef(view)
  useEffect(() => {
    if (previous.current !== view) headingRef.current?.focus({ preventScroll: true })

    previous.current = view
  }, [view])
  return headingRef
}

function Panel(props: RecoveryPanelProps) {
  const profile = props.mode === 'profile'
  const [progress, setProgress] = useState<Progress | null>(() => reopen(props))
  const [refusal, setRefusal] = useState('')
  const [note, setNote] = useState('')
  const id = useId()
  const headingRef = useViewFocus(progress ? 'progress' : 'start')
  const task = useTask()
  const unavailable = profile && !props.issueBridge
  const done = props.mode === 'profile' && !!props.enrolled
  const open = (next: Progress) => {
    const { operation, target, scope } = next
    remember(scope, { operation, action: target.action, wallet: target.wallet })
    setNote('')
    setProgress(next)
  }
  const close = () => {
    if (progress) remember(progress.scope, null)

    setRefusal('')
    setProgress(null)
  }
  const settle = (status: RecoveryStatus) => {
    if (!progress) return

    if (finished.includes(status.phase) || (status.phase === 'expired' && !status.expiresMs))
      remember(progress.scope, null)
  }

  function setUp(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()

    if (task.busy || props.mode !== 'profile' || !props.issueBridge) return

    const inbox = readInbox(new FormData(event.currentTarget))
    setRefusal(inbox ? '' : inboxRefusal)

    if (!inbox) return void document.getElementById(`${id}-inbox`)?.focus()

    const { issueBridge, wallet, token } = props
    void task.run(async (signal) => {
      const bridge = await issueBridge(inbox, signal)
      const result = await post('enroll', { bridge, inbox }, signal)
      open({
        operation: code(result.operation),
        target: { action: 'upgrade', wallet, token: address(token) },
        scope: wallet,
      })
    }, 'Setup did not start. Check your connection, reload this page and try again.')
  }

  function recover() {
    if (task.busy) return

    setNote('')
    void task.run(async (signal) => {
      const token = address(props.token)
      const known = rememberedBackup()

      if (known) {
        try {
          const result = await post('start', { locator: code(known.start) }, signal)
          const operation = code(result.operation)
          const first = await post('begin', { operation }, signal)
          requireThat(first.kind === 'possess', 'Unexpected first step.')
          requireThat(first.role === 'H', 'Unexpected first step.')
          return open({
            operation,
            target: { action: 'replace', wallet: address(known.wallet), token },
            scope: signedOut,
            prompt: true,
          })
        } catch {
          signal.throwIfAborted()
          rememberBackup(null)
        }
      }

      let found: Awaited<ReturnType<typeof findBackupKey>>

      try {
        found = await findBackupKey(signal)
      } catch (error) {
        if (!signal.aborted) {
          const reason = error instanceof PromptRefused ? error.reason : 'failed'
          setNote(refusalText(reason, 'backup key'))
        }

        return
      }

      const result = await post('start', { locator: code(found.start) }, signal)
      rememberBackup(found)
      open({
        operation: code(result.operation),
        target: { action: 'replace', wallet: found.wallet, token },
        scope: signedOut,
      })
    }, 'Recovery did not start. Check your connection, then try again.')
  }

  return (
    <section className="card" aria-labelledby={id} data-testid="recovery-panel">
      <div className="card-head">
        <h2 className="card-title" id={id} ref={headingRef} tabIndex={-1}>
          {panelHeading(progress, done, profile)}
        </h2>
        {progress && (
          <Button
            variant="ghost"
            className="btn-square btn-close"
            icon="close"
            aria-label="Close this request"
            onClick={close}
          />
        )}
      </div>
      <div className="flow">
        {(profile || progress) && (
          <dl className="facts">
            <Fact label={profile ? 'Current wallet' : 'Wallet to recover'} mono>
              {props.mode === 'profile' ? props.wallet : progress?.target.wallet}
            </Fact>
          </dl>
        )}
        {progress ? (
          <Operation
            key={progress.operation}
            operation={progress.operation}
            target={progress.target}
            initial={null}
            prompt={!!progress.prompt}
            onStatus={settle}
          />
        ) : (
          <PanelStartBody
            id={id}
            done={done}
            profile={profile}
            unavailable={unavailable}
            busy={task.busy}
            refusal={refusal}
            clearRefusal={() => setRefusal('')}
            setUp={setUp}
            recover={recover}
          />
        )}
        <p className="aside-status" role="status">{task.error || note}</p>
      </div>
    </section>
  )
}

function Entry({
  id,
  name,
  label,
  hint,
  refusal,
  clear,
}: {
  id: string
  name: string
  label: string
  hint: string
  refusal: string
  clear: () => void
}) {
  const described = [refusal && `${id}-error`, `${id}-hint`].filter(Boolean).join(' ')
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="control control-mono">
        <input
          id={id}
          name={name}
          type="email"
          required
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          maxLength={254}
          onChange={clear}
          aria-invalid={!!refusal || undefined}
          aria-describedby={described}
        />
      </div>
      {refusal && (
        <p role="alert" className="form-error" id={`${id}-error`}>
          {refusal}
        </p>
      )}
      <p className="field-hint" id={`${id}-hint`}>
        {hint}
      </p>
    </div>
  )
}
