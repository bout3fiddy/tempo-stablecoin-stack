// Client routing for the wallet: every view has its own path, switching views pushes a history
// entry, and Back/Forward move between views without reloading. The server serves index.html for
// these paths (server/main/app.ts) and a 404 page for anything else.
import { useSyncExternalStore, type MouseEvent } from 'react'
import type { Kind } from '../payments/terms'

export type View = 'overview' | 'activity' | 'receive' | 'settings' | Kind
export type Route =
  | { page: 'wallet'; view: View; details: string | null }
  | { page: 'pay'; id: string }
  | { page: 'recover' | 'recovery-action' }
  | { page: 'not-found' }

export const paths: Record<View, string> = {
  overview: '/',
  activity: '/activity',
  settings: '/settings',
  receive: '/receive',
  deposit: '/deposit',
  transfer: '/send',
  redemption: '/redeem',
}

const views = Object.fromEntries(Object.entries(paths).map(([v, p]) => [p, v as View]))
const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/

/** The route a location names. Only an operation UUID may be opened as details. */
export function parse({ pathname, search, hash }: Pick<Location, 'pathname' | 'search' | 'hash'>) {
  const pay = /^\/pay\/([A-Za-z0-9_-]{22})$/.exec(pathname)?.[1]

  if (pay) return { page: 'pay', id: pay } satisfies Route

  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname

  // Recovery mail links to /recovery/mail; /recover/action is the older address of the same page.
  if (path === '/recover/action' || path === '/recovery/mail')
    return { page: 'recovery-action' } satisfies Route

  if (path === '/recover') return { page: 'recover' } satisfies Route

  // The legacy /#activity link (before views had paths) still opens Activity.
  const view: View | undefined = path === '/' && hash === '#activity' ? 'activity' : views[path]

  if (!view) return { page: 'not-found' } satisfies Route

  const details = new URLSearchParams(search).get('details')
  return {
    page: 'wallet',
    view,
    details: details && uuid.test(details) ? details : null,
  } satisfies Route
}

const change = 'demousd:navigate'

function subscribe(notify: () => void) {
  addEventListener('popstate', notify)
  addEventListener(change, notify)
  return () => {
    removeEventListener('popstate', notify)
    removeEventListener(change, notify)
  }
}

const snapshot = () => location.pathname + location.search + location.hash

/** The current location as a string; components re-render when it changes. */
export function useLocation() {
  return useSyncExternalStore(subscribe, snapshot, () => '/')
}

export function useRoute(): Route {
  useLocation()
  return parse(location)
}

/** State kept on each wallet history entry: where the page was scrolled when the user left. */
type EntryState = { scroll?: number; details?: string }

export const entryState = (): EntryState =>
  history.state && typeof history.state === 'object' ? (history.state as EntryState) : {}

/**
 * Go to a wallet path. A new destination adds a history entry (Back returns); the same
 * destination does nothing. The leaving entry remembers its scroll position for Back.
 */
export function navigate(to: string, { replace = false, state = {} as EntryState } = {}) {
  if (to === snapshot() && !replace) return false

  if (!replace) history.replaceState({ ...entryState(), scroll: scrollY }, '')

  history[replace ? 'replaceState' : 'pushState'](state, '', to)
  dispatchEvent(new Event(change))
  return true
}

/** The URL of `view`, keeping no details. */
export const href = (view: View) => paths[view]

/** Only a plain primary click navigates in place; modified clicks open tabs as usual. */
export function followLink(event: MouseEvent<HTMLAnchorElement>, go: () => void) {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  )
    return

  event.preventDefault()
  go()
}

/** Path for `view` with operation `details` open (or none). */
export function withDetails(view: View, details: string | null) {
  return details ? `${paths[view]}?details=${details}` : paths[view]
}

// Scroll is the app's to manage: it restores each entry's position after its view renders.
if (typeof history !== 'undefined' && 'scrollRestoration' in history)
  history.scrollRestoration = 'manual'
