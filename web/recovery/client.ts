import {
  recoveryPath,
  type RecoveryPhase,
  type RecoveryReview,
  type RecoveryRouteInputs,
  type RecoveryRouteOutputs,
  type RecoveryStatus,
} from '../../shared/protocol/recovery-service.ts'
import { choice, hex, record, requireThat } from '../values'

// The bridge, mail token, proofs and signatures never enter URLs or storage. The request's own
// bearer is kept in this browser (remembered below) so a reload or a later visit reopens it; it
// opens that one request and cannot sign anything.
export async function post<K extends keyof RecoveryRouteInputs>(
  route: K,
  input: RecoveryRouteInputs[K],
  signal: AbortSignal,
): Promise<RecoveryRouteOutputs[K]> {
  signal.throwIfAborted()
  const response = await fetch(recoveryPath + route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    mode: 'same-origin',

    // Same-origin POST must retain Origin for the service fence, never a path or fragment.
    referrerPolicy: 'strict-origin',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  })
  return (await readReply(response, signal, 65_536)) as RecoveryRouteOutputs[K]
}

export async function readReply(response: Response, signal: AbortSignal, limit: number) {
  requireThat(response.ok, 'Recovery request not confirmed.')
  requireThat(
    response.headers.get('content-type')?.split(';')[0] === 'application/json',
    'Unexpected response type.',
  )
  const reader = response.body?.getReader()
  requireThat(reader, 'Missing recovery response.')
  const buffer = new Uint8Array(limit)
  let size = 0

  for (;;) {
    const chunk = await reader.read()

    if (chunk.done) break

    if (!chunk.value.length || size + chunk.value.length > buffer.length) {
      await reader.cancel()
      throw new Error('Unexpected recovery response size.')
    }

    buffer.set(chunk.value, size)
    size += chunk.value.length
  }

  signal.throwIfAborted()
  const raw = new TextDecoder().decode(buffer.subarray(0, size))
  return record(JSON.parse(raw))
}

export function code(value: unknown) {
  const result = hex(value, 32)
  requireThat(result === value, 'Invalid recovery code.')
  return result
}

// Each line says what happened and what to do next, in that order. The integration journeys in
// integration/recovery-ui read these exact sentences; the hosted journey reads typed JSON only.
export const phaseText = {
  'verify-inbox':
    'Check your email: we sent a link to your recovery inbox. Open it and confirm. This page ' +
    'continues by itself.',
  'possess-A': 'Next: confirm it is you with the passkey you sign in with.',
  'register-H': 'Email confirmed. Next: add your backup key.',
  'possess-H': 'Next: confirm with your backup key.',
  'register-B': 'Next: create a new passkey on this device.',
  'possess-B': 'Next: confirm with the new passkey you just created.',
  prepare: 'Preparing the change for you to review. Nothing is signed yet.',
  approve: 'Next: review the exact change, then sign it.',
  pending:
    'Submitted. The network takes up to a minute to confirm. Until then the wallet may show ' +
    '“Offline”; that is expected. This page updates by itself.',
  enrolled:
    'Recovery is set up. If you lose the passkey you sign in with, choose “Lost your ' +
    'passkey?” on the sign-in page and use your backup key.',
  'awaiting-delivery':
    'We are emailing a notice to your recovery inbox. Nobody needs to reply. The veto period ' +
    'starts once delivery is confirmed; this page updates by itself.',
  waiting:
    'The notice was delivered. The recovery email can stop this change. Nothing to do until ' +
    'the time below.',
  limited:
    'Your replacement passkey works now, with limited access: sponsored sends only, at ' +
    'most the total you reviewed, until the time below.',
  expired: 'This request has ended and gives no further access. Start again if you need to.',
  vetoed: 'Stopped from the recovery email. Nothing changed. If this was you, start again.',
  refused: 'Not approved. No access changed. You can start a new recovery.',
  uncertain: 'Result not known yet. Do not sign again. Check status later.',
} satisfies Record<RecoveryPhase, string>

export function millis(value: unknown): number {
  requireThat(typeof value === 'number', 'Invalid recovery deadline.')
  requireThat(Number.isSafeInteger(value), 'Invalid recovery deadline.')
  requireThat(value > 0, 'Invalid recovery deadline.')
  requireThat(value < 8.64e15, 'Invalid recovery deadline.')
  return value
}

const phases = Object.keys(phaseText) as RecoveryPhase[]
const setupOnly = ['verify-inbox', 'possess-A', 'register-H', 'enrolled']
const replaceOnly = ['register-B', 'possess-B', 'awaiting-delivery', 'waiting', 'vetoed', 'limited']

export function readStatus(value: unknown, action: RecoveryReview['action']): RecoveryStatus {
  const s = record(value)
  const phase = choice(s.phase, phases)
  const other = action === 'upgrade' ? replaceOnly : setupOnly
  requireThat(!other.includes(phase), 'Code is for a different wallet action.')

  if (phase === 'waiting') {
    const notBeforeMs = millis(s.notBeforeMs)
    const expiresMs = millis(s.expiresMs)
    requireThat(notBeforeMs < expiresMs, 'Invalid veto window.')
    return { phase, notBeforeMs, expiresMs }
  }

  if (
    phase === 'limited' ||
    (phase === 'expired' && action === 'replace' && s.expiresMs !== undefined)
  )
    return { phase, expiresMs: millis(s.expiresMs) }

  return { phase }
}

// The request this browser has open, per scope (a signed-in wallet, or the signed-out recovery
// page). Storage may be unavailable or hold anything: a value that does not parse is no request.
export type Remembered = { operation: string; action: RecoveryReview['action']; wallet: string }

const slot = (scope: string) => `demousd.recovery.v1:${scope.toLowerCase()}`

export function remembered(scope: string): Remembered | null {
  try {
    const saved = record(JSON.parse(localStorage.getItem(slot(scope)) ?? 'null'))
    return {
      operation: code(saved.operation),
      action: choice(saved.action, ['upgrade', 'replace'] as const),
      wallet: hex(saved.wallet, 20),
    }
  } catch {
    return null
  }
}

export function remember(scope: string, request: Remembered | null) {
  try {
    if (request) localStorage.setItem(slot(scope), JSON.stringify(request))
    else localStorage.removeItem(slot(scope))
  } catch {
    // Private mode or a full store: the request still works until this page is closed.
  }
}

/** Phases that change by themselves; the page reads status until they do. */
export const selfAdvancing: readonly RecoveryPhase[] = [
  'verify-inbox',
  'pending',
  'awaiting-delivery',
]

/** Phases after which this request has nothing left to do or show again. */
export const finished: readonly RecoveryPhase[] = ['enrolled', 'vetoed', 'refused']

// The backup key this browser last set up or recovered with: its wallet and public-derived start
// handle. With it, recovery asks the backup key once (to prove itself) instead of twice (first to
// find the wallet). It grants nothing: the service still requires the key's own proof.
export type BackupKey = { wallet: string; start: string }

const backupSlot = 'demousd.backup.v1'

export function rememberedBackup(): BackupKey | null {
  try {
    const saved = record(JSON.parse(localStorage.getItem(backupSlot) ?? 'null'))
    return { wallet: hex(saved.wallet, 20), start: code(saved.start) }
  } catch {
    return null
  }
}

export function rememberBackup(key: BackupKey | null) {
  try {
    if (key) localStorage.setItem(backupSlot, JSON.stringify(key))
    else localStorage.removeItem(backupSlot)
  } catch {
    // Not remembered: recovery finds the wallet from the backup key itself.
  }
}
