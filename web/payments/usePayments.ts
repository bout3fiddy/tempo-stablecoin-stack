import { useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { tokenUnits, type TokenUnits } from '../../shared/units'
import type { Deployment } from '../deployment'
import type { Identity } from '../wallet/passkey'
import { payments } from './api'
import { Journal } from './journal'
import { PaymentSession } from './paymentSession'
import { liveLabel } from '../live-status/liveStatus'
import { useLiveStatus } from '../live-status/useLiveStatus'

type Balance = { block: bigint; units: TokenUnits }

/** The last finalized balance this browser saw, shown while the first read is in flight. */
function readBalance(key: string): Balance | null {
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? 'null') as {
      block?: unknown
      units?: unknown
    }
    return typeof raw?.block === 'string' && typeof raw.units === 'string'
      ? { block: BigInt(raw.block), units: tokenUnits(BigInt(raw.units)) }
      : null
  } catch {
    return null
  }
}

function combineNotes(parts: string[]) {
  return [
    ...new Set(parts.flatMap((part) => (part ? part.split(/(?<=\.)\s+/) : []))),
  ].join(' ')
}

export function usePayments(
  wallet: Identity,
  m: Deployment,
  expire: (reason?: 'signing') => void,
) {
  const session = useMemo(
    () =>
      new PaymentSession(
        wallet,
        m,
        new Journal(localStorage, wallet.address, m),
        payments({ owner: wallet.address, deployment: m }),
        expire,
        navigator.locks,
      ),
    [wallet, m, expire],
  )
  const view = useSyncExternalStore(session.subscribe, session.view)
  useLayoutEffect(() => session.mount(), [session])
  const connection = useLiveStatus(session, view.cycle)
  const balanceKey = `demousd:balance:v1:${m.chainId}:${m.token}:${wallet.address}`
  const [cached] = useState(() => readBalance(balanceKey))
  const finalized = view.snapshot?.stale ? null : view.snapshot?.finalized

  useEffect(() => {
    if (!finalized) return

    try {
      localStorage.setItem(
        balanceKey,
        JSON.stringify({ block: String(finalized.block), units: String(finalized.units) }),
      )
    } catch {
      /* Without storage the next load waits for its first read. */
    }
  }, [balanceKey, finalized])

  return {
    sessionSigning: wallet.signing,
    signing: view.snapshot?.signing ?? wallet.signing,
    snapshot: view.snapshot,
    entry: view.entry,
    op: view.op,
    detail: view.detail,
    ready: view.ready,
    busy: view.busy,
    // Every sentence once: two reads failing for the same reason say it once.
    note: combineNotes([view.note, view.operationNotice, view.snapshotNotice]),
    detailNote: view.detailNotice,
    cached,
    loading: !view.snapshot && !view.snapshotNotice,
    syncLabel: liveLabel(connection, view.snapshot),
    declined: view.declined,
    payFee: session.payFee,
    decline: session.decline,
    create: session.create,
    sign: session.sign,
    close: session.close,
    cancel: session.cancel,
    refresh: session.refresh,
    open: session.open,
    dismiss: session.dismiss,
    history: view.history,
    older: session.older,
    newer: session.newer,
    newest: session.newest,
  }
}
