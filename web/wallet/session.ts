import { signingContext } from './authority'
import { HttpError, request } from '../http'
import { address, record, requireThat } from '../values'
import { cancelled, createPasskey, discover, identity, type Identity } from './passkey'

import { walletReports, type WalletReports } from './diagnostics'
import { printable } from '../../server/observability/schema'

type Attempt = ReturnType<WalletReports['begin']>

const lastKey = 'demousd:last-passkey:v1'
const pendingKey = 'demousd:first-use:v1'

function cached(key: string) {
  const saved = localStorage.getItem(key)

  if (saved === null) return null

  const c = record(JSON.parse(saved))
  const local = identity(c, location.hostname)
  return {
    ...local,
    wallet: address(c.wallet ?? local.address),
    contextual: c.wallet !== undefined,
  }
}

function sessionIdentity(c: Record<string, unknown>) {
  const rpId = location.hostname
  const signing = c.signing === undefined ? undefined : signingContext(c.signing, address(c.wallet))
  requireThat(
    c.authority === undefined ||
      c.authority ===
        (signing?.phase === 'limited' || signing?.phase === 'promoted'
          ? signing.phase
          : 'original'),
    'Missing session authority.',
  )
  return identity(
    {
      id: c.credentialId,
      publicKey: c.publicKey,
      address: c.wallet,
      rpId: c.rpId === undefined ? rpId : c.rpId,
    },
    rpId,
    signing,
  )
}

function remember(wallet: Identity) {
  const previous = cached(lastKey)
  requireThat(
    previous?.id !== wallet.id || previous.publicKey === wallet.publicKey,
    'The registered public key for this credential changed.',
  )
  const { signing, ...credential } = wallet
  localStorage.setItem(
    lastKey,
    JSON.stringify(
      signing
        ? {
            ...credential,
            address: signing.signer,
            wallet: signing.wallet,
          }
        : credential,
    ),
  )
  return wallet
}

export class SessionInvalidatedError extends Error {}

function requireSession(condition: unknown, message: string): asserts condition {
  if (!condition) throw new SessionInvalidatedError(message)
}

export async function currentSession() {
  const saved = cached(lastKey)

  try {
    const session = record(await request('/api/identity/session', { wallet: saved?.wallet }))
    const owner = address(session.wallet)
    requireSession(!saved || saved.wallet === owner, 'Session changed. Return with your passkey.')

    requireSession(!saved?.contextual || session.signing !== undefined, 'Missing signing context.')

    if (session.signing !== undefined) {
      const credErr = 'Sign in with the active payment credential.'
      requireSession(saved?.id === session.credentialId, credErr)
      requireSession(saved?.publicKey === session.publicKey, credErr)
    }

    if (session.credentialId !== undefined || session.publicKey !== undefined) {
      return remember(sessionIdentity(session))
    }

    // A wallet-only GET confirms the cookie, not a new credential binding.
    return saved
  } catch (error) {
    if (error instanceof HttpError && (error.status === 401 || error.status === 403)) return null

    throw error
  }
}

// A passkey created by an earlier Create whose first sign-in never finished is finished now,
// with one prompt for that passkey, rather than refused: refusing kept Create blocked for good in
// this browser once that passkey was deleted or never kept.
async function beginFirstUse(rpId: string, attempt: Attempt) {
  return window.navigator.locks.request(pendingKey, { ifAvailable: true }, async (lock) => {
    requireThat(lock, 'Another tab is creating a wallet.')
    const pending = cached(pendingKey)

    if (pending) return { created: pending, resumed: true }

    attempt.stage = 'create_credential'
    const created = await createPasskey(rpId)
    attempt.stage = 'local_binding'
    localStorage.setItem(pendingKey, JSON.stringify(created))
    return { created, resumed: false }
  })
}

export async function openWallet(mode: 'register' | 'return', reports = walletReports) {
  const attempt = reports.begin()

  try {
    return await authenticate(mode, attempt)
  } catch (error) {
    void reports.failure(attempt, error)
    throw error
  }
}

async function authenticate(mode: 'register' | 'return', attempt: Attempt) {
  const rpId = location.hostname
  const first = mode === 'register' ? await beginFirstUse(rpId, attempt) : undefined
  const created = first?.created

  try {
    return await finish(rpId, attempt, created)
  } catch (error) {

    // The resumed passkey is gone or its prompt was refused: drop the stale entry so the next
    // Create starts a fresh passkey. If the server had registered it, plain Sign in still works.
    if (first?.resumed && cancelled(error) && cached(pendingKey)?.id === created?.id)
      localStorage.removeItem(pendingKey)

    throw error
  }
}

async function finish(rpId: string, attempt: Attempt, created: Identity | undefined) {
  attempt.stage = 'challenge'
  const options = record(await request('/api/identity/challenge', { body: {}, key: attempt.key }))

  if (printable(options.supportRef)) attempt.ref = options.supportRef

  attempt.stage = 'request_options'
  const { assertion, verifyKey } = await discover(options, rpId, created?.id, () => {
    attempt.stage = 'get_assertion'
  })
  attempt.stage = 'local_binding'
  const pending = cached(pendingKey)
  const expected = created ?? (pending?.id === assertion.id ? pending : undefined)
  attempt.stage = 'session'
  const response = await request('/api/identity/session', {
    key: attempt.key,
    body: {
      challenge: options.challenge,
      assertion,
      ...(expected && { publicKey: expected.publicKey, address: expected.address }),
    },
  })
  attempt.stage = 'local_binding'
  const session = sessionIdentity(record(response))
  const matchErr = 'Session did not match the selected passkey.'
  requireThat(session.id === assertion.id, matchErr)
  requireThat(!expected || session.address === expected.address, matchErr)
  verifyKey(session.publicKey)
  const wallet = remember(session)

  if (cached(pendingKey)?.id === wallet.id) localStorage.removeItem(pendingKey)

  return wallet
}

export const signOut = (wallet: Identity) =>
  request('/api/identity/logout', { wallet: wallet.address, body: {} })
