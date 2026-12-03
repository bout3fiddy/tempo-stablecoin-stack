import type { ReactNode } from 'react'
import { percent } from './format'

// Static SVG for a strict CSP: geometry in attributes (percentages, so bars stretch with their
// column), colour through classes. Series hues are a validated categorical palette (page.ts
// .series-*); status colours never mark a series. Every chart has an accessible name and sits
// beside text that carries its numbers, so colour is never the only channel.

export type Part = { key: string; label: string; series: number; value: bigint; text: string }

const total = (parts: Part[]) => parts.reduce((n, p) => n + (p.value > 0n ? p.value : 0n), 0n)
const pct = (value: bigint, whole: bigint) =>
  whole > 0n ? Number((value * 1_000_000n) / whole) / 10_000 : 0

/** Parts laid end to end on one bar, with 2px canvas gaps; widths are shares of `scale`. */
function Segments({ parts, scale, height }: { parts: Part[]; scale: bigint; height: number }) {
  const shown = parts.filter((p) => p.value > 0n)
  let x = 0
  const marks = shown.map((p) => {
    const width = pct(p.value, scale)
    const mark = { key: p.key, series: p.series, x, width }
    x += width
    return mark
  })
  return (
    <>
      {marks.map((m) => (
        <rect
          key={m.key}
          className={`series-${m.series}`}
          x={`${m.x}%`}
          width={`${m.width}%`}
          height={height}
        />
      ))}
      {marks.slice(1).map((m) => (
        <rect key={`gap-${m.key}`} className="gap" x={`${m.x}%`} width="2" height={height} />
      ))}
    </>
  )
}

/** One whole split into parts, read beside a list that gives each part's figures. */
export function SegmentBar({ parts, label }: { parts: Part[]; label: string }) {
  return (
    <svg className="segment-bar" height="12" role="img" aria-label={label}>
      <rect className="track" width="100%" height="12" />
      <Segments parts={parts} scale={total(parts) || 1n} height={12} />
    </svg>
  )
}

/** Several wholes stacked on one shared scale; each row names its whole and total. */
export function StackRows({ rows }: { rows: { label: string; text: string; parts: Part[] }[] }) {
  const scale = rows.reduce((n, r) => (total(r.parts) > n ? total(r.parts) : n), 0n) || 1n
  return (
    <div className="stack-rows">
      {rows.map((r) => (
        <div className="stack-row" key={r.label}>
          <span className="stack-label">{r.label}</span>
          <span className="stack-total">{r.text}</span>
          <svg
            className="stack-bar"
            height="20"
            role="img"
            aria-label={`${r.label} ${r.text}: ${r.parts
              .filter((p) => p.value > 0n)
              .map((p) => `${p.label} ${p.text}`)
              .join(', ')}`}
          >
            <Segments parts={r.parts} scale={scale} height={20} />
          </svg>
        </div>
      ))}
    </div>
  )
}

/** Key for parts drawn without inline labels: swatch, name, figure and optional share. */
export function Key({ parts, whole, inline }: { parts: Part[]; whole?: bigint; inline?: boolean }) {
  return (
    <ul className={inline ? 'key key-inline' : 'key'}>
      {parts.map((p) => (
        <li key={p.key}>
          <svg className="swatch" width="10" height="10" aria-hidden="true">
            <rect className={`series-${p.series}`} width="10" height="10" />
          </svg>
          <span className="key-label">{p.label}</span>
          <span className="key-value">{p.text}</span>
          {whole !== undefined && (
            <span className="key-share">{percent(p.value > 0n ? p.value : 0n, whole) ?? '—'}</span>
          )}
        </li>
      ))}
    </ul>
  )
}

/** Ranked horizontal bars on one baseline, largest first, value at each bar's tip. */
export function RankedBars({
  rows,
  label,
}: {
  rows: { key: string; name: ReactNode; series: number; value: bigint; text: string }[]
  label: string
}) {
  const max = rows.reduce((n, r) => (r.value > n ? r.value : n), 0n) || 1n
  return (
    <ol className="ranked" aria-label={label}>
      {rows.map((r) => (
        <li key={r.key}>
          <span className="ranked-name mono">{r.name}</span>
          <svg className="ranked-bar" height="12" aria-hidden="true">
            <rect
              className={`series-${r.series}`}
              width={`${Math.max(pct(r.value, max), 0.4)}%`}
              height="12"
            />
          </svg>
          <span className="ranked-value">{r.text}</span>
        </li>
      ))}
    </ol>
  )
}

/**
 * One figure against its limits: a filled track whose fill carries the status, with a tick at
 * each threshold named in the key beneath (labels inside the bar collide on narrow screens). The
 * figure itself is printed beside the meter.
 */
export function Meter({
  value,
  max,
  tone,
  marks,
  label,
}: {
  value: bigint
  max: bigint
  tone: 'ok' | 'warning' | 'critical'
  marks: { at: bigint; text: string }[]
  label: string
}) {
  const x = (n: bigint) => `${pct(n > max ? max : n, max || 1n)}%`
  return (
    <>
      <svg className="meter" height="24" role="img" aria-label={label}>
        <rect className="track" y="4" width="100%" height="16" />
        <rect className={`meter-fill meter-${tone}`} y="4" width={x(value)} height="16" />
        {marks.map((m) => (
          <rect key={m.text} className="meter-mark" x={x(m.at)} width="2" height="24" />
        ))}
      </svg>
      <ul className="meter-key" aria-hidden="true">
        {marks.map((m) => (
          <li key={m.text}>{m.text}</li>
        ))}
      </ul>
    </>
  )
}
