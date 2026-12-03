import { HttpError } from '../http'
import {
  browserStages,
  member,
  printable,
  validNonce,
  type BrowserCause,
  type BrowserStage,
  type Capability,
} from '../../server/observability/schema'

function capability(): Capability {
  if (!window.isSecureContext) return 'insecure'

  if (typeof PublicKeyCredential === 'undefined') return 'no_passkey'

  return typeof PublicKeyCredential.prototype.toJSON === 'function' ? 'available' : 'no_json'
}

function classify(error: unknown): BrowserCause {
  if (error instanceof HttpError) return 'server_denied'

  for (let depth = 0; depth < 6 && error instanceof Error; depth++, error = error.cause) {
    switch (error.name) {
      case 'NotAllowedError':
        return 'not_allowed_ambiguous'
      case 'AbortError':
        return 'aborted'
      case 'SecurityError':
        return 'security'
      case 'NotSupportedError':
        return 'unsupported'
    }
  }

  return 'unknown'
}

// The welcome page handles auth errors generically. Keep this separate live region outside the
// React root; no console, persistent identifier, storage, URL or third-party reporting service.
function status(message: string) {
  if (typeof document === 'undefined') return

  let node = document.getElementById('wallet-support-status')

  if (!message) {
    node?.remove()
    return
  }

  if (!node) {
    node = document.createElement('p')
    node.id = 'wallet-support-status'
    node.className = 'notice'
    node.setAttribute('role', 'status')
    // Beside the sign-in actions when the page offers a slot; otherwise after the page.
    ;(document.getElementById('wallet-support-slot') ?? document.body).append(node)
  }

  node.textContent = message
}

export class WalletReports {
  private until = 0
  private pending = false
  private latest?: object

  begin() {
    const attempt: { key?: string; stage: BrowserStage; ref?: string } = { stage: 'first_use' }
    this.latest = attempt

    try {
      status('')
      attempt.key = crypto.randomUUID()
    } catch {
      /* Diagnostics are optional in restricted browsers. */
    }

    return attempt
  }

  async failure(attempt: ReturnType<WalletReports['begin']>, error: unknown) {
    try {
      const { stage, key } = attempt

      if (!member(browserStages, stage)) return

      const cause = classify(error)
      const note =
        cause === 'not_allowed_ambiguous'
          ? 'Your device ended the request without saying why. ' +
            'It may have been cancelled, timed out or had no passkey for this site.'
          : ''
      const show = (ref: unknown) => {
        if (this.latest === attempt)
          status(
            [note, printable(ref) ? `Support reference: ${ref}` : ''].filter(Boolean).join(' '),
          )
      }
      show(attempt.ref)
      const now = performance.now()

      if (now < this.until || this.pending) return

      this.until = now + 10_000
      this.pending = true

      try {
        const headers = new Headers({ 'Content-Type': 'application/json' })

        if (validNonce(key)) headers.set('Idempotency-Key', key)

        const response = await fetch('/api/diagnostics/wallet-failure', {
          method: 'POST',
          mode: 'same-origin',
          credentials: 'omit',
          redirect: 'error',
          cache: 'no-store',
          referrerPolicy: 'strict-origin',
          signal: AbortSignal.timeout(2500),
          headers,
          body: JSON.stringify({ stage, cause, capability: capability() }),
        })

        if (response.status === 204) show(response.headers.get('X-Support-Ref'))
      } finally {
        this.pending = false
      }
    } catch {
      /* Offline, throttled and disabled reporting never alter the auth result. */
    }
  }
}

export const walletReports = new WalletReports()
