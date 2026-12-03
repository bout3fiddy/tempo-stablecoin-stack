import { useEffect, useState, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { cn } from './cn'
import { Icon, type IconName } from './Icon'

type Variant = 'primary' | 'secondary' | 'ghost' | 'link' | 'icon'

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: Variant | undefined
  size?: 'sm' | 'md' | 'lg' | undefined
  icon?: IconName | undefined
  block?: boolean | undefined

  /** Busy: looks and acts disabled but keeps keyboard focus (aria-disabled, clicks ignored). */
  pending?: boolean | undefined
}

/** The only button primitive. Defaults to type="button"; pass type="submit" inside forms. */
export function Button({
  variant = 'secondary',
  size = 'md',
  icon,
  block,
  pending,
  className,
  children,
  type = 'button',
  onClick,
  ...rest
}: ButtonProps) {
  return (
    <button

      // oxlint-disable-next-line react/button-has-type -- callers pass a literal type.
      type={type}
      aria-disabled={pending || undefined}
      onClick={(event) => {
        if (pending) event.preventDefault()
        else onClick?.(event)
      }}
      className={cn(
        'btn',
        `btn-${variant}`,
        size !== 'md' && `btn-${size}`,
        block && 'btn-block',
        className,
      )}
      {...rest}
    >
      {icon && <Icon name={icon} />}
      {children}
    </button>
  )
}

export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

/** Status pill: always text plus colour, never colour alone. */
export function Badge({
  tone = 'neutral',
  live,
  children,
}: {
  tone?: Tone

  /** Announce changes politely (e.g. a payment's progress). */
  live?: boolean
  children: ReactNode
}) {
  return (
    <span
      className={cn('badge', tone !== 'neutral' && `badge-${tone}`)}
      role={live ? 'status' : undefined}
    >
      {children}
    </span>
  )
}

/** One label/value row of a <dl className="facts">. Keeps <dt> and <dd> as siblings. */
export function Fact({
  label,
  mono,
  children,
}: {
  label: ReactNode
  mono?: boolean
  children: ReactNode
}) {
  return (
    <div className="fact">
      <dt>{label}</dt>
      <dd className={mono ? 'mono' : undefined}>{children}</dd>
    </div>
  )
}

export function CopyButton({
  value,
  label,
  copied,
  failed,
  size = 'sm',
  iconOnly,
}: {
  value: string
  label: string
  copied: string
  failed: string
  size?: 'sm' | 'md'

  /** A small copy icon beside the value it copies; the label becomes its accessible name. */
  iconOnly?: boolean
}) {
  const [message, setMessage] = useState('')

  // Confirmation is transient; a failure stays until the next attempt.
  useEffect(() => {
    if (message !== copied) return

    const timer = setTimeout(() => setMessage(''), 4000)
    return () => clearTimeout(timer)
  }, [message, copied])

  return (
    <div className="button-row">
      <Button
        size={size}
        variant={iconOnly ? 'ghost' : undefined}
        className={iconOnly ? 'btn-square' : undefined}
        aria-label={iconOnly ? label : undefined}
        title={iconOnly ? label : undefined}
        data-state={message === copied ? 'copied' : undefined}
        icon={message === copied ? 'check' : 'copy'}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value)
            setMessage(copied)
          } catch {
            setMessage(failed)
          }
        }}
      >
        {!iconOnly && label}
      </Button>
      {/* Beside an icon, success is the check itself; the words stay for screen readers. */}
      <span
        role="status"
        className={cn('copy-status', iconOnly && message === copied && 'sr-only')}
      >
        {message}
      </span>
    </div>
  )
}

export const shortAddress = (value: string) => `${value.slice(0, 6)}…${value.slice(-4)}`

/**
 * A long value (address, hash, reference) that ends in an ellipsis when space runs short. It is
 * one text node: copying it, reading its text or its accessible name always gives the whole
 * value, and the full value shows on hover.
 */
export function Hex({ value }: { value: string }) {
  if (value.length <= 16) return <>{value}</>

  return (
    <span className="hex" title={value}>
      {value}
    </span>
  )
}
