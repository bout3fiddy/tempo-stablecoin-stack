import { useEffect, useRef } from 'react'
import { browserEnvironment, LiveStatus } from '../live-status/liveStatus'

/** One read loop per mounted view. A manual refresh joins an in-flight read. */
export function useLinkReads(poll: () => Promise<boolean>) {
  const read = useRef(poll)
  const loop = useRef<LiveStatus | null>(null)
  read.current = poll

  useEffect(() => {
    const status = new LiveStatus(() => read.current(), browserEnvironment(), () => {})
    loop.current = status
    status.start()
    return () => {
      status.stop()
      loop.current = null
    }
  }, [])

  return () => loop.current?.refresh()
}
