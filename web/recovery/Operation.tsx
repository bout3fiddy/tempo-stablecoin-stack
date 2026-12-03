import { useEffect, useRef, useState } from 'react'
import type { RecoveryRequest } from '../../shared/protocol/recovery-credential'
import type { RecoveryStatus } from '../../shared/protocol/recovery-service'
import { Button, Fact } from '../design'
import { record, requireThat, text } from '../values'
import { backupStart } from './ceremony'
import { phaseText, post, readStatus, rememberBackup, selfAdvancing } from './client'
import { Promotion } from './Promotion.tsx'
import { keyName, RecoveryCeremony, refusalText } from './RecoveryCeremony'
import { ReviewCard, When } from './ReviewCard'
import { checkedReview, signReview, type CheckedReview, type Target } from './review'
import { useTask } from './useTask'

// `terms` on a status: the change the next passkey prompt is bound to, already prepared.
type Step =
  | { status: RecoveryStatus; terms?: CheckedReview }
  | { request: RecoveryRequest; terms?: CheckedReview; from: RecoveryStatus }
  | { review: CheckedReview }

const pollMs = 3000

// One press per passkey prompt: the label names what the prompt will ask for.
function promptLabel(phase: string, setup: boolean) {
  const role = phase.slice(-1) as keyof typeof keyName

  if (phase.startsWith('register-')) return role === 'H' ? 'Add backup key' : 'Create new passkey'

  return role === 'H' && setup ? 'Test backup key' : `Confirm with ${keyName[role]}`
}

function useExpired(deadline?: number) {
  const [, setClock] = useState(0)
  useEffect(() => {
    if (!deadline) return

    const tick = () => setClock(Date.now())
    const timer = setTimeout(tick, Math.max(0, Math.min(2_147_483_647, deadline - Date.now())))
    document.addEventListener('visibilitychange', tick)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [deadline])
  return deadline !== undefined && Date.now() >= deadline
}

function operationStatusLine(
  error: string,
  message: string,
  status: RecoveryStatus | null,
  expired: boolean,
) {
  if (error) return error

  if (message) return message

  const phase = status?.phase

  if (!phase) return ''

  if (phase === 'expired' && status.expiresMs) {
    return (
      'Limited access has expired. Your replacement passkey cannot send until you ' +
      'request full access below. It never happens automatically.'
    )
  }

  if (expired) {
    return phase === 'limited'
      ? 'Limited access has ended. Press Check status to continue.'
      : 'This request has passed its end time. Press Check status for the result.'
  }

  return phaseText[phase]
}

function OperationTimestamps({ status }: { status: RecoveryStatus | null }) {
  return (
    <>
      {status?.notBeforeMs && (
        <dl className="facts">
          <Fact label="Come back after">
            <When ms={status.notBeforeMs} />
          </Fact>
          <Fact label="Request ends">
            <When ms={status.expiresMs!} />
          </Fact>
        </dl>
      )}
      {status?.phase === 'limited' && (
        <dl className="facts">
          <Fact label="Limited access ends">
            <When ms={status.expiresMs!} />
          </Fact>
        </dl>
      )}
    </>
  )
}

type OperationStepViewProps = {
  step: Step | null
  status: RecoveryStatus | null
  review: CheckedReview | null
  expired: boolean
  ceremony: boolean | undefined
  waiting: boolean
  busy: boolean
  operation: string
  target: Target
  next: () => void
  refresh: (after?: string) => void
  sign: () => void
  setStep: (step: Step | null) => void
  setMessage: (message: string) => void
}

function OperationStepView(props: OperationStepViewProps) {
  const { step, status, review, expired, ceremony, waiting, busy, operation, target } = props
  const { next, refresh, sign, setStep, setMessage } = props

  if (step && 'request' in step) {
    return (
      <>
        {step.terms && <ReviewCard review={step.terms} />}
        <RecoveryCeremony
          request={step.request}
          auto
          onRefused={(reason) => {
            setStep({ status: step.from, ...(step.terms && { terms: step.terms }) })
            setMessage(refusalText(reason, keyName[step.request.role]))
          }}
          submitProof={async (proofJSON, signal) => {
            try {
              const s = readStatus(
                await post('finish', { operation, proofJSON }, signal),
                target.action,
              )

              if (step.request.kind === 'register' && step.request.role === 'H') {
                const start = await Promise.resolve()
                  .then(() => backupStart(text(record(JSON.parse(proofJSON)).id, 1366)))
                  .catch(() => null)

                if (start) rememberBackup({ wallet: target.wallet, start })
              }

              requireThat(
                s.phase ===
                  (step.terms
                    ? 'approve'
                    : step.request.kind === 'register'
                      ? 'prepare'
                      : step.request.role === 'A'
                        ? 'register-H'
                        : 'register-B'),
                'Unexpected next step.',
              )
              setStep({ status: s })
            } catch {
              if (!signal.aborted) {
                setStep(null)
                refresh('That step was not confirmed. If it is offered again, try once more.')
              }

              throw new Error('Credential not confirmed.')
            }
          }}
        />
      </>
    )
  }

  if (review && !expired) {
    return (
      <ReviewCard
        review={review}
        busy={busy}
        sign={sign}
        decline={() => {
          setStep(null)
          setMessage('Declined. Nothing was signed. Press Check status to review again.')
        }}
      />
    )
  }

  const phase = status?.phase
  return (
    <>
      {status && 'terms' in step! && step.terms && <ReviewCard review={step.terms} />}
      <div className="form-actions">
        {(ceremony || phase === 'prepare' || phase === 'approve') && (
          <Button className="btn-wrap" variant="primary" onClick={next} pending={busy}>
            {ceremony ? promptLabel(phase!, target.action === 'upgrade') : 'Review change'}
          </Button>
        )}
        {!waiting && (
          <Button onClick={() => refresh()} pending={busy}>
            Check status
          </Button>
        )}
      </div>
    </>
  )
}

function useOperationPolling(
  waiting: boolean,
  phase: RecoveryStatus['phase'] | undefined,
  operation: string,
  action: Target['action'],
  onUpdate: (status: RecoveryStatus) => void,
) {
  useEffect(() => {
    if (!waiting) return

    const controller = new AbortController()
    let reading = false
    const timer = setInterval(() => {
      if (reading || document.visibilityState !== 'visible') return

      reading = true
      post('status', { operation }, controller.signal)
        .then((reply) => {
          const s = readStatus(reply, action)

          if (!controller.signal.aborted && s.phase !== phase) onUpdate(s)
        })
        .catch(() => {})
        .finally(() => (reading = false))
    }, pollMs)
    return () => {
      clearInterval(timer)
      controller.abort()
    }
  }, [waiting, phase, operation, action, onUpdate])
}

function OperationFooter({
  operation,
  target,
  phase,
  status,
  expired,
  review,
}: {
  operation: string
  target: Target
  phase: RecoveryStatus['phase'] | undefined
  status: RecoveryStatus | null
  expired: boolean
  review: CheckedReview | null
}) {
  return (
    <>
      {expired && review && (
        <p role="status" className="field-hint">
          This review timed out unsigned. Press Check status for a new one.
        </p>
      )}
      {target.action === 'replace' && phase === 'expired' && status?.expiresMs ? (
        <Promotion operation={operation} target={target} expiresMs={status.expiresMs} />
      ) : (
        target.action === 'replace' &&
        phase === 'limited' && (
          <p className="field-hint">
            Full access never happens automatically. Come back after limited access ends to request
            it with your replacement passkey and backup key.
          </p>
        )
      )}
    </>
  )
}

type OperationProps = {
  operation: string
  target: Target
  initial: RecoveryStatus | null
  prompt?: boolean
  onStatus?: (status: RecoveryStatus) => void
}

function useOperationFocus(step: Step | null) {
  const region = useRef<HTMLElement>(null)
  const previous = useRef(step)
  useEffect(() => {
    if (previous.current !== step && document.activeElement === document.body) {
      region.current?.focus({ preventScroll: true })
    }

    previous.current = step
  }, [step])
  return region
}

export function Operation({
  operation,
  target,
  initial,
  prompt = false,
  onStatus,
}: OperationProps) {
  const [step, setStep] = useState<Step | null>(initial && { status: initial })
  const region = useOperationFocus(step)
  const [message, setMessage] = useState('')
  const task = useTask()
  const status = step && 'status' in step ? step.status : null
  const review = step && 'review' in step ? step.review : null
  const expired = useExpired(review ? review.validBefore * 1000 : status?.expiresMs)
  const phase = status?.phase
  const ceremony = phase?.startsWith('possess-') || phase?.startsWith('register-')
  const boundPhase = target.action === 'upgrade' ? 'possess-H' : 'possess-B'
  const report = useRef(onStatus)
  report.current = onStatus
  useEffect(() => {
    if (status) report.current?.(status)
  }, [status])

  const opened = useRef(false)
  useEffect(() => {
    if (opened.current || initial) return

    opened.current = true
    refresh()
  })

  const waiting = !!phase && selfAdvancing.includes(phase)
  useOperationPolling(waiting, phase, operation, target.action, (s) => {
    setMessage('')
    setStep({ status: s })
  })

  const advanced = useRef<RecoveryStatus | null>(null)
  const asking = useRef(prompt)
  useEffect(() => {
    if (!status || advanced.current === status || task.busy) return

    if (phase === 'prepare' || (phase === 'approve' && !expired)) {
      advanced.current = status
      next()
    } else if (asking.current && ceremony) {
      asking.current = false
      advanced.current = status
      next()
    }
  })

  function refresh(after = '') {
    setStep(null)
    setMessage('Checking status.')
    void task.run(async (signal) => {
      const s = readStatus(await post('status', { operation }, signal), target.action)
      setStep({ status: s })
      setMessage(after)
    }, 'Could not check status. Check your connection and press Check status again.')
  }

  function next() {
    if (!status) return

    setMessage('')
    void task.run(async (signal) => {
      if (phase === 'prepare') {
        const terms = checkedReview(await post('prepare', { operation }, signal), target)
        setStep({ status: { phase: boundPhase }, terms })
      } else if (ceremony) {
        const prepared = 'terms' in step! ? step.terms : undefined
        const request = await post('begin', { operation }, signal)
        requireThat(`${request.kind}-${request.role}` === phase, 'Unexpected credential step.')
        text(record(request.options).challenge, 100)
        const attached = record(request).review

        if (attached !== undefined) {
          requireThat(phase === boundPhase, 'Unexpected recovery terms.')
          const terms = checkedReview(attached, target)

          if (prepared) {
            requireThat(prepared.intent === terms.intent, 'Changed recovery terms.')
            requireThat(prepared.vetoSeconds === terms.vetoSeconds, 'Changed recovery terms.')
          }

          setStep({ request, terms, from: status })
        } else {
          requireThat(!prepared, 'Missing recovery terms.')
          setStep({ request, from: status })
        }
      } else {
        requireThat(phase === 'approve', 'Unexpected review step.')
        const r = checkedReview(await post('prepare', { operation }, signal), target)
        setStep({ review: r })
      }
    }, 'Could not open this step. Nothing was signed. Check your connection and try again.')
  }

  function sign() {
    if (!review || expired) return

    void task.run(async (signal) => {
      const signature = await signReview(review, signal)
      setStep(null)
      setMessage('Sending your signature. Do not close this page.')
      const s = readStatus(await post('approve', { operation, signature }, signal), target.action)
      requireThat(s.phase === 'pending', 'Unexpected submission status.')
      setMessage('')
      setStep({ status: s })
    }, 'Signing was cancelled or not confirmed. Do not sign again yet: press Check status first.')
  }

  return (
    <section ref={region} className="flow" aria-label="Recovery progress" tabIndex={-1}>
      <p role="status" className="aside-status">
        {operationStatusLine(task.error, message, status, expired)}
      </p>
      <OperationTimestamps status={status} />
      <OperationStepView
        step={step}
        status={status}
        review={review}
        expired={expired}
        ceremony={ceremony}
        waiting={waiting}
        busy={task.busy}
        operation={operation}
        target={target}
        next={next}
        refresh={refresh}
        sign={sign}
        setStep={setStep}
        setMessage={setMessage}
      />
      <OperationFooter
        operation={operation}
        target={target}
        phase={phase}
        status={status}
        expired={expired}
        review={review}
      />
    </section>
  )
}
