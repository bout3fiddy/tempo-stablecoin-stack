import { lazy, Suspense } from 'react'
import type { RecoveryPanelProps } from './RecoveryPanel'

const Panel = lazy(async () => ({ default: (await import('./RecoveryPanel')).RecoveryPanel }))

// Load the ceremony and signing code before the form accepts a recovery request, not on boot.
export function DeferredRecovery(props: RecoveryPanelProps) {
  return (
    <Suspense fallback={<p role="status">Loading wallet recovery…</p>}>
      <Panel {...props} />
    </Suspense>
  )
}
