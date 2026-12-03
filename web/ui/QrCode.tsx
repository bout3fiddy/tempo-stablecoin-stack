import { useMemo } from 'react'
import { encodeQr } from './qr'

/** Quiet zone in modules on every side, as scanners require. */
const quiet = 4

// Scanners need dark modules on a light field in either theme: the symbol always resolves the
// design tokens in the light scheme. Only token references, never colour literals.
const symbolStyle = {
  colorScheme: 'light',
  display: 'block',
  width: '100%',
  maxWidth: '16rem',
  height: 'auto',
} as const

/**
 * A scannable QR code of exactly `value`, encoded in the page. Dark modules are one SVG path in
 * the ink colour on a light square, so it scans in both themes.
 */
export function QrCode({ value, label }: { value: string; label: string }) {
  const { size, path } = useMemo(() => {
    const qr = encodeQr(value)
    let d = ''

    for (let y = 0; y < qr.size; y++)
      for (let x = 0; x < qr.size; x++)
        if (qr.dark[y * qr.size + x]) d += `M${x + quiet} ${y + quiet}h1v1h-1z`

    return { size: qr.size + quiet * 2, path: d }
  }, [value])

  return (
    <svg
      className="qr"
      role="img"
      aria-label={label}
      data-value={value}
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
      style={symbolStyle}
    >
      <rect width={size} height={size} style={{ fill: 'var(--color-surface-raised)' }} />
      <path d={path} style={{ fill: 'var(--color-ink)' }} />
    </svg>
  )
}
