import { terminal } from '../payments/api'
import type { Kind } from '../payments/terms'
import type { usePayments } from '../payments/usePayments'

type Payments = Pick<ReturnType<typeof usePayments>, 'entry' | 'op' | 'snapshot' | 'ready' | 'busy'>

/** Project payment data into the user's chosen panel. A response never chooses a destination. */
export function moneyPanel(kind: Kind, { entry, op, snapshot, ready, busy }: Payments) {
  const original = entry?.id && op?.id === entry.id ? op : null
  const resolved = original !== null && terminal(original.state)
  const saved = entry?.terms.kind === kind ? entry : null
  const pending = snapshot?.pending.filter((row) => row.kind === kind && row.id !== saved?.id) ?? []
  const canCreate =
    ready &&
    !busy &&
    (!entry || resolved) &&
    snapshot?.pending.length === 0 &&
    !snapshot.pendingMore &&
    (kind === 'deposit' || !!snapshot.finalized?.units)

  return {
    saved,
    op: saved ? original : null,
    pending,
    resolved,
    showForm: !saved || resolved,
    canCreate,
  }
}
