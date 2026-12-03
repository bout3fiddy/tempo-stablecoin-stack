import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react'
import { ExplorerLink } from './ExplorerLink'
import type { Address } from 'viem'
import { Button, Icon, Logo, ThemeSwitch, shortAddress } from '../design'
import { followLink, navigate } from '../navigation/router'

export type Account = { address: Address; busy: boolean; signOut: () => void }

function useShellChrome(
  header: RefObject<HTMLElement | null>,
  toggle: RefObject<HTMLButtonElement | null>,
  menu: string,
  open: boolean,
  close: () => void,
) {
  // Phones: the sticky header (taller while the menu is open) sets the page's top scroll padding,
  // so scrolled-to and focused content always lands below it.
  useEffect(() => {
    const root = document.documentElement
    const bar = header.current

    if (!bar) return

    const observer = new ResizeObserver(() =>
      root.style.setProperty('--header-space', `${bar.offsetHeight}px`),
    )
    observer.observe(bar)
    return () => {
      observer.disconnect()
      root.style.removeProperty('--header-space')
    }
  }, [header])

  // Escape closes the phone menu and returns focus to its button (capture phase, so the same
  // keypress does not also close the details panel).
  useEffect(() => {
    if (!open) return

    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return

      event.preventDefault()
      close()
      toggle.current?.focus()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [open, close, toggle])

  // The open phone menu holds the page: it does not scroll behind the menu, a tap outside
  // closes it, and focus moves to its first destination.
  useEffect(() => {
    if (!open) return

    const root = document.documentElement
    root.classList.add('menu-open')
    document.querySelector<HTMLElement>(`#${CSS.escape(menu)} .nav-item`)?.focus()
    return () => root.classList.remove('menu-open')
  }, [open, menu])

  // Page notes are fixed toasts. Measure them so they stack, and so the page reserves exactly
  // their height at the end and for keyboard focus, however tall they wrap. The notes stay
  // mounted (live regions), so one observer for the page's lifetime sees every change.
  useEffect(() => {
    const root = document.documentElement
    const notices = [...document.querySelectorAll<HTMLElement>('main > .notice')]
    const update = () => {
      let offset = 0

      for (const notice of notices) {
        notice.style.setProperty('--toast-offset', `${offset}px`)

        if (notice.textContent) offset += notice.offsetHeight + 8
      }

      root.style.setProperty('--toast-space', `${offset}px`)
    }
    const observer = new ResizeObserver(update)
    notices.forEach((notice) => observer.observe(notice))
    update()
    return () => {
      observer.disconnect()
      root.style.removeProperty('--toast-space')
    }
  }, [])
}

function renderSidebarFoot(account: Account) {
  return (
    <div className="sidebar-foot">
      <div className="account">
        <span className="avatar avatar-accent">
          <Icon name="key" />
        </span>
        <span className="account-text">
          <strong>Passkey wallet</strong>
          <span className="mono" title={account.address}>
            <ExplorerLink value={account.address}>{shortAddress(account.address)}</ExplorerLink>
          </span>
        </span>
      </div>
      <Button
        size="sm"
        variant="ghost"
        icon="logout"
        pending={account.busy}
        onClick={account.signOut}
      >
        Sign out
      </Button>
      <ThemeSwitch />
    </div>
  )
}

function renderSidebarHeader(
  header: RefObject<HTMLElement | null>,
  toggle: RefObject<HTMLButtonElement | null>,
  panel: RefObject<HTMLDivElement | null>,
  menu: string,
  open: boolean,
  instant: boolean,
  nav: ReactNode,
  account: Account,
  onToggle: () => void,
  onChoose: () => void,
) {
  return (
    <header ref={header} className="sidebar" data-open={open} data-instant={instant || undefined}>
      <div className="sidebar-bar">
        <a className="brand" href="/" onClick={(event) => followLink(event, () => navigate('/'))}>
          <Logo />
          demoUSD
        </a>
        <button
          ref={toggle}
          type="button"
          className="menu-toggle"
          aria-expanded={open}
          aria-controls={menu}
          aria-label="Menu"
          onClick={onToggle}
        >
          <Icon name={open ? 'close' : 'menu'} />
        </button>
      </div>
      <div
        className="sidebar-menu"
        id={menu}
        // A choice frees the page before the choice runs, so it can take focus at once.
        onClickCapture={(event) => {
          const choice = (event.target as Element).closest('button, a')

          if (choice && choice.getAttribute('role') !== 'switch' && panel.current)
            panel.current.inert = false
        }}
        // Any choice in the menu closes it (phones); the panel is always open on desktop. The
        // appearance switch is a setting, not a destination: the menu and its focus stay put.
        onClick={(event) => {
          const choice = (event.target as Element).closest('button, a')

          if (choice && choice.getAttribute('role') !== 'switch') onChoose()
        }}
      >
        <div className="sidebar-menu-inner">
          {nav}
          {renderSidebarFoot(account)}
        </div>
      </div>
    </header>
  )
}

/**
 * Left action panel + main panel. On phones the panel collapses into a compact header whose
 * menu holds navigation and the account (local_pulse's mobile pattern); money actions move to
 * the balance (see Wallet). Pages pass their own nav so actions stay next to state.
 */
export function Shell({
  title,
  nav,
  account,
  status,
  notice,
  children,
}: {
  title: string
  nav: ReactNode
  account: Account
  status?: ReactNode
  notice?: ReactNode
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)

  // Closing because of a choice skips the animation (see .sidebar[data-instant]).
  const [instant, setInstant] = useState(false)
  const menu = useId()
  const toggle = useRef<HTMLButtonElement>(null)
  const header = useRef<HTMLElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const close = () => {
    setInstant(false)
    setOpen(false)
  }
  useShellChrome(header, toggle, menu, open, close)

  return (
    <div className="app">
      <button
        type="button"
        className="skip-link"
        onClick={() => document.querySelector<HTMLElement>('.topbar h1')?.focus()}
      >
        Skip to content
      </button>
      {renderSidebarHeader(
        header,
        toggle,
        panel,
        menu,
        open,
        instant,
        nav,
        account,
        () => {
          setInstant(false)
          setOpen((o) => !o)
        },
        () => {
          setInstant(true)
          setOpen(false)
        },
      )}
      {open && <div className="menu-backdrop" aria-hidden="true" onClick={close} />}
      {/* The open phone menu holds keyboard focus too: the page behind it is inert. */}
      <div ref={panel} className="main-panel" inert={open || undefined}>
        <main className="main-inner">
          <div className="topbar">
            <h1 tabIndex={-1}>{title}</h1>
            {status}
          </div>
          {notice}
          {children}
        </main>
      </div>
    </div>
  )
}
