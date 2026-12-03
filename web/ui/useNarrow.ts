import { useSyncExternalStore } from 'react'

/** Where the list and the details column stack (shell.css uses the same breakpoint). */
export const narrowQuery = '(max-width: 78rem)'

function subscribe(change: () => void) {
  const query = matchMedia(narrowQuery)
  query.addEventListener('change', change)
  return () => query.removeEventListener('change', change)
}

/** True while the layout is a single column. Server rendering assumes the wide layout. */
export function useNarrow() {
  return useSyncExternalStore(
    subscribe,
    () => matchMedia(narrowQuery).matches,
    () => false,
  )
}
