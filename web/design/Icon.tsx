import { cn } from './cn'

// 24px stroke icons. Decorative by default: pair with visible text or an aria-label on the control.
const paths = {
  home: ['M3.5 10.5 12 3.5l8.5 7', 'M5.5 9v11h4.5v-6h4v6h4.5V9'],
  activity: ['M7 7h13', 'm16 3 4 4-4 4', 'M17 17H4', 'm8 13-4 4 4 4'],
  deposit: [
    'M12 3.5v11',
    'm7.5 10 4.5 4.5 4.5-4.5',
    'M4 16.5v2A2.5 2.5 0 0 0 6.5 21h11a2.5 2.5 0 0 0 2.5-2.5v-2',
  ],
  send: ['M7 17 17 7', 'M8.5 7H17v8.5'],
  receive: ['M17 7 7 17', 'M15.5 17H7V8.5'],
  redeem: [
    'M3.5 9.5 12 4.5l8.5 5',
    'M3.5 20.5h17',
    'M5.5 10.5v7',
    'M10 10.5v7',
    'M14 10.5v7',
    'M18.5 10.5v7',
  ],
  copy: [
    'M10 9h9a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 19 21h-9' +
      'a1.5 1.5 0 0 1-1.5-1.5v-9A1.5 1.5 0 0 1 10 9z',
    'M15.5 9V5A1.5 1.5 0 0 0 14 3.5H5A1.5 1.5 0 0 0 3.5 5v9A1.5 1.5 0 0 0 5 15.5h3.5',
  ],
  check: ['m5 12.5 4.5 4.5L19 7.5'],
  external: [
    'M14 4h6v6',
    'M20 4l-9 9',
    'M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4',
  ],
  clock: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M12 7.5V12l3 2'],
  alert: [
    'M10.3 4.3 2.7 17.5a2 2 0 0 0 1.7 3h15.2a2 2 0 0 0 1.7-3L13.7 4.3a2 2 0 0 0-3.4 0z',
    'M12 9.5v4',
    'M12 17h.01',
  ],
  shield: ['M12 3.5 5 6.5v5c0 4.3 2.9 7.9 7 9.5 4.1-1.6 7-5.2 7-9.5v-5z', 'm9 12 2 2 4-4'],
  key: [
    'M8 20a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9z',
    'm11.2 12.3 8.3-8.3',
    'm16.5 7.3 2.5 2.5',
    'm14 9.8 2 2',
  ],
  logout: [
    'M9.5 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h3.5',
    'm15.5 16.5 4.5-4.5-4.5-4.5',
    'M20 12H9',
  ],
  refresh: ['M20 11.5a8 8 0 1 0-2.4 5.9', 'M20 5v6.5h-6.5'],
  close: ['M6.5 6.5l11 11', 'M17.5 6.5l-11 11'],
  wallet: [
    'M4 7.5h14.5A1.5 1.5 0 0 1 20 9v9.5a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5z',
    'M4 7.5 15.2 4.1a1 1 0 0 1 1.3 1V7.5',
    'M16 14h.01',
  ],
  info: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M12 11v5', 'M12 8h.01'],
  bolt: ['M13 3 4.5 13.5H11L10 21l8.5-10.5H12z'],
  topUp: ['M12 20V5', 'm5.5 11.5 6.5-6.5 6.5 6.5', 'M5 20h14'],
  globe: [
    'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z',
    'M3 12h18',
    'M12 3c2.5 2.6 3.7 5.6 3.7 9s-1.2 6.4-3.7 9c-2.5-2.6-3.7-5.6-3.7-9S9.5 5.6 12 3z',
  ],
  lock: [
    'M6 11h12a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1z',
    'M8 11V8a4 4 0 0 1 8 0v3',
  ],
  back: ['M19 12H5', 'm11 18-6-6 6-6'],
  menu: ['M4 7h16', 'M4 12h16', 'M4 17h16'],
} as const

export type IconName = keyof typeof paths

export function Icon({ name, className }: { name: IconName; className?: string }) {
  return (
    <svg
      className={cn('icon', className)}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {paths[name].map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  )
}

/**
 * The demoUSD token: a flat coin with a crossed D (Đ). Decorative; pair it with the word
 * "demoUSD" or an amount, never use it as the only label.
 */
export function TokenIcon({ size = 20, className }: { size?: number; className?: string }) {
  return (
    <svg
      className={cn('token-icon', className)}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="12" cy="12" r="12" fill="currentColor" />
      <circle cx="12" cy="12" r="10.4" fill="none" stroke="white" strokeOpacity="0.3" />
      <g fill="none" stroke="white" strokeLinecap="round" strokeLinejoin="round">
        <path d="M9.25 6.75H12a5.25 5.25 0 0 1 0 10.5H9.25z" strokeWidth="2" />
        <path d="M6.9 12h5.4" strokeWidth="1.6" />
      </g>
    </svg>
  )
}

/** Brand mark: the token coin. */
export function Logo() {
  return <TokenIcon size={28} className="logo" />
}
