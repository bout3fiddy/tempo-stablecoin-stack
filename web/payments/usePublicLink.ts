import { useCallback, useMemo, useState } from 'react'
import type { Deployment } from '../deployment'
import { HttpError } from '../http'
import { readPublicLink, type PublicLink } from './links'
import { useLinkReads } from './useLinkReads'
import { ReadLane } from './readLane'

/** A payment link's public terms and status, polled while the page is visible. */
export function usePublicLink(id: string, m: Deployment | null) {
  const lane = useMemo(() => new ReadLane(), [])
  const [link, setLink] = useState<PublicLink | null>(null)
  const [note, setNote] = useState('Loading payment link…')

  const read = useCallback(async () => {
    if (!m) {
      setNote('Payments are unavailable until the reviewed deployment is configured.')
      return false
    }

    let ok = false
    await lane.read(
      () => readPublicLink(id, m),
      (next) => {
        ok = true
        setLink(next)
        setNote('')
      },
      (error, latest) => {
        if (!latest) return

        setNote(
          error instanceof HttpError && error.status === 404
            ? 'This payment link does not exist. Check the link with the person who sent it.'
            : `Payment link unavailable. ${error instanceof Error ? error.message : ''}`.trim(),
        )
      },
      setNote,
    )
    return ok
  }, [id, m, lane])

  const refresh = useLinkReads(read)

  return {
    link,
    note,

    /** Read the stored terms now; resolves to the fresh link or throws. */
    async current() {
      if (!m) throw new Error('Payments are unavailable.')

      const fresh = await readPublicLink(id, m)
      setLink(fresh)
      return fresh
    },
    refresh,
  }
}
