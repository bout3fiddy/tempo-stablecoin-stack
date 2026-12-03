import { useSyncExternalStore, type ButtonHTMLAttributes } from 'react'
import { Button } from './primitives'
import { activeTheme, type Theme } from './theme'

const unsubscribed = () => {}
const subscribe = (listener: () => void) => activeTheme()?.subscribe(listener) ?? unsubscribed
const snapshot = (): Theme => activeTheme()?.current() ?? 'dark'
const serverSnapshot = (): Theme => 'dark'

type ViewProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'role' | 'children'> & {
  dark: boolean
}

/**
 * The switch's markup, on while the dark theme shows: a ghost button named "Dark mode"; its
 * square track and knob are drawn by components.css. The server-rendered admin page renders this
 * same view (web/admin/page.ts) and wires it from its own script.
 */
export function ThemeSwitchView({ dark, ...rest }: ViewProps) {
  return (
    <Button
      variant="ghost"
      size="sm"
      className="theme-switch"
      role="switch"
      aria-checked={dark}
      {...rest}
    >
      Dark mode
    </Button>
  )
}

/**
 * The one appearance control. It subscribes on its own, so flipping it repaints through CSS and
 * re-renders only this button: no reload, no remount, drafts and focus stay where they were.
 */
export function ThemeSwitch() {
  const theme = useSyncExternalStore(subscribe, snapshot, serverSnapshot)
  const dark = theme === 'dark'

  return (
    <ThemeSwitchView
      dark={dark}
      onClick={() => {
        const controller = activeTheme()

        // startTheme runs before the first render (web/main.tsx); a missing one is a wiring bug.
        if (!controller) throw new Error('Theme controller not started')

        controller.choose(dark ? 'light' : 'dark')
      }}
    />
  )
}
