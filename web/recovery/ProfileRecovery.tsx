import { useEffect, useState } from 'react'
import type { Address } from 'viem'
import { requireThat } from '../values'
import { readReply } from './client'
import { DeferredRecovery } from './DeferredRecovery'

export const issuerPath = '/api/identity/recovery-bridge'

async function issuer(wallet: Address, signal: AbortSignal, inbox?: string) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)])
  const response = await fetch(issuerPath, {
    method: inbox === undefined ? 'GET' : 'POST',
    mode: 'same-origin',
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    referrerPolicy: 'strict-origin',
    signal: deadline,
    headers: {
      Accept: 'application/json',
      'X-Expected-Wallet': wallet,
      ...(inbox === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: inbox === undefined ? null : JSON.stringify({ inbox }),
  })
  requireThat(response.status === 200, 'Original session issuer unavailable.')
  const reply = await readReply(response, deadline, 8192)
  requireThat(Object.keys(reply).length === 1, 'Unexpected issuer response.')
  return reply
}

export function ProfileRecovery({
  wallet,
  token,
  enrolled,
}: {
  wallet: Address
  token: Address

  // The session's signing mode already says this wallet has recovery.
  enrolled: boolean
}) {
  const [availableFor, setAvailableFor] = useState<Address | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    setAvailableFor(null)
    void issuer(wallet, controller.signal)
      .then(({ available }) => {
        if (available === true && !controller.signal.aborted) setAvailableFor(wallet)
      })
      .catch(() => {}) // A missing or refusing issuer never enables enrollment.
    return () => controller.abort()
  }, [wallet])

  async function issueBridge(inbox: string, signal: AbortSignal) {
    try {
      const { bridge } = await issuer(wallet, signal, inbox)
      requireThat(typeof bridge === 'string', 'Invalid original session proof.')
      requireThat(bridge.length <= 4096, 'Invalid original session proof.')
      requireThat(/^[\w-]+\.[\w-]{86}$/.test(bridge), 'Invalid original session proof.')
      return bridge
    } catch (error) {
      if (!signal.aborted) setAvailableFor(null)

      throw error
    }
  }

  return (
    <DeferredRecovery
      mode="profile"
      wallet={wallet}
      token={token}
      enrolled={enrolled}
      {...(availableFor === wallet && { issueBridge })}
    />
  )
}
