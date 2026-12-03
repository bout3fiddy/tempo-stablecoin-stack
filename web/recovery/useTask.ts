import { useEffect, useRef, useState } from 'react'

// At most one user action per mounted panel. Unmounting aborts both fetch and the device prompt.
export function useTask() {
  const active = useRef<AbortController | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => () => active.current?.abort(), [])

  async function run(work: (signal: AbortSignal) => Promise<void>, failure: string) {
    if (active.current) return

    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    setError('')

    try {
      await work(controller.signal)
    } catch {
      if (!controller.signal.aborted) setError(failure)
    } finally {
      active.current = null

      if (!controller.signal.aborted) setBusy(false)
    }
  }

  return { busy, error, run }
}
