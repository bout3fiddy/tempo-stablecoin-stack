import { useEffect, useRef, useState } from 'react'
import {
  browserEnvironment,
  current,
  LiveStatus,
  type Connection,
  type LiveSource,
} from './liveStatus'

/**
 * Runs one live-status loop per session for as long as the session is mounted. A new session
 * (sign-in as another wallet, expiry, sign-out) stops the old loop before the new one starts.
 * `cycle` changes (Check status, a finished action) ask the same loop for a check; they never
 * start a second loop.
 */
export function useLiveStatus(source: LiveSource, cycle: number): Connection {
  const [connection, setConnection] = useState<Connection>('connecting')
  const loop = useRef<LiveStatus | null>(null)
  const seen = useRef({ source, cycle })

  useEffect(() => {
    const status = new LiveStatus(
      async () => {
        await source.poll()
        return current(source)
      },
      browserEnvironment(),
      setConnection,
    )
    loop.current = status
    status.start()
    return () => {
      status.stop()

      if (loop.current === status) loop.current = null
    }
  }, [source])

  // Declared after the loop effect, so on a session change the new loop already exists here.
  useEffect(() => {
    const last = seen.current
    seen.current = { source, cycle }

    if (last.source === source && last.cycle !== cycle) loop.current?.refresh()
  }, [source, cycle])

  return connection
}
