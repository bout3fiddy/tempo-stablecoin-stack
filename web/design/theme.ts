// Appearance: light or dark. Follows the system preference until the user flips the switch, then
// keeps that choice in local storage. Presentational state only: nothing in payments/ or wallet/
// reads it, and changing it repaints through CSS without re-rendering the app.

export type Theme = 'light' | 'dark'

/** The storage subset the controller uses. Any call may throw (blocked, private or full). */
export type ThemeStorage = Pick<Storage, 'getItem' | 'setItem'>

/** The system preference: `(prefers-color-scheme: dark)`. */
export type SystemScheme = Pick<MediaQueryList, 'matches' | 'addEventListener'>

/** Every browser surface the controller touches, so tests can supply deterministic ones. */
export type ThemeEnvironment = {

  /** null where the browser refuses access to local storage. */
  storage: ThemeStorage | null

  /** null where matchMedia is unavailable; the theme is then dark (the original palette). */
  system: SystemScheme | null

  /** Paints a resolved theme. Called once at start and after every change of theme. */
  paint: (theme: Theme) => void
}

export type ThemeController = {

  /** The theme on screen. */
  current: () => Theme

  /** The user's explicit choice, or null while the system preference decides. */
  choice: () => Theme | null

  /** Records a manual choice (kept for this page if storage refuses it) and repaints. */
  choose: (theme: Theme) => void

  /** For useSyncExternalStore; returns the unsubscribe function. */
  subscribe: (listener: () => void) => () => void
}

export const themeStorageKey = 'demousd:theme:v1'

// One switch is mounted at a time; the bound only catches a leak of subscriptions.
const listenersMax = 8

export const isTheme = (value: unknown): value is Theme => value === 'light' || value === 'dark'

/** The stored choice, or null when absent, unreadable or not a theme (ignored, never trusted). */
function readChoice(storage: ThemeStorage | null): Theme | null {
  try {
    const value = storage?.getItem(themeStorageKey) ?? null
    return isTheme(value) ? value : null
  } catch {
    return null
  }
}

function writeChoice(storage: ThemeStorage | null, theme: Theme) {
  try {
    storage?.setItem(themeStorageKey, theme)
  } catch {
    // Blocked or full storage: the choice still applies, for this page only.
  }
}

const resolve = (choice: Theme | null, system: SystemScheme | null): Theme =>
  choice ?? (system && !system.matches ? 'light' : 'dark')

export function createThemeController(environment: ThemeEnvironment): ThemeController {
  const listeners = new Set<() => void>()
  let choice = readChoice(environment.storage)
  let theme = resolve(choice, environment.system)

  const update = () => {
    const next = resolve(choice, environment.system)

    if (next === theme) return

    theme = next
    environment.paint(theme)

    for (const listener of listeners) listener()
  }

  // A live system change matters only while no manual choice exists (resolve ignores it then).
  environment.system?.addEventListener('change', update)
  environment.paint(theme)

  return {
    current: () => theme,
    choice: () => choice,
    choose(next) {
      if (!isTheme(next)) throw new TypeError(`Unknown theme: ${String(next)}`)

      choice = next
      writeChoice(environment.storage, next)
      update()
    },
    subscribe(listener) {
      if (listeners.size >= listenersMax) throw new Error('Too many theme subscriptions')

      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

// Browser environment ---------------------------------------------------------------------------

function browserStorage(): ThemeStorage | null {
  try {

    // The getter itself throws where storage is disabled (e.g. blocked site data).
    return window.localStorage
  } catch {
    return null
  }
}

function browserSystem(): SystemScheme | null {
  return typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null
}

/** Pins the scheme on <html> and tints the browser chrome with the resolved canvas token. */
function paintDocument(theme: Theme) {
  const root = document.documentElement
  root.dataset.theme = theme

  let meta = document.head.querySelector<HTMLMetaElement>('meta[name="theme-color"]')

  if (!meta) {
    meta = document.createElement('meta')
    meta.name = 'theme-color'
    document.head.append(meta)
  }

  // Read back from tokens.css, so no colour literal lives outside it.
  meta.content = getComputedStyle(root).backgroundColor
}

let active: ThemeController | null = null

/** Starts the document's theme once, before the first render (web/main.tsx). Idempotent. */
export function startTheme(): ThemeController {
  active ??= createThemeController({
    storage: browserStorage(),
    system: browserSystem(),
    paint: paintDocument,
  })
  return active
}

/** The document's controller; null before startTheme (and in server rendering). */
export const activeTheme = (): ThemeController | null => active
