import type { ReactNode } from 'react'
import { Hex } from '../design'
import { explorerBase, identifier } from './explorer'

export function ExplorerLink({
  kind = 'address',
  value,
  children,
  className,
}: {
  kind?: keyof typeof identifier
  value: string | null
  children?: ReactNode
  className?: string
}) {
  const label = children ?? (value ? <Hex value={value} /> : value)

  if (!value || !identifier[kind].test(value)) return <span className={className}>{label}</span>

  return (
    <a
      className={className}
      href={`${explorerBase}/${kind}/${value}`}
      target="_blank"
      rel="noreferrer"
    >
      {label}
    </a>
  )
}
