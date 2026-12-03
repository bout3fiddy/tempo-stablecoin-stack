import { useCallback, useMemo, useRef, useState } from 'react'
import type { Address } from 'viem'
import type { Deployment } from '../deployment'
import { HttpError } from '../http'
import { linkApi, type Expiry, type LinkDelivery, type OwnerLink, type Received } from './links'
import { useLinkReads } from './useLinkReads'
import { ReadLane } from './readLane'
import { units } from './terms'

type Page<T> = { items: T[]; next: string | null }

/** Paged list state: the cursors of the pages above the shown one, newest first. */
type Pager<T> = { page: Page<T> | null; cursor: string | null; above: (string | null)[] }

const emptyPager = { page: null, cursor: null, above: [] }

/** Newer pages kept for "Newer"; deeper paging restarts from Newest. */
const maxDepth = 50

function message(error: unknown) {
  return error instanceof Error ? error.message : 'Request failed. Try again.'
}

function pagerControls<T>(
  state: Pager<T>,
  read: (cursor: string | null, above: (string | null)[]) => Promise<void>,
) {
  return {
    older: () => {
      const next = state.page?.next

      if (next && state.above.length < maxDepth) void read(next, [...state.above, state.cursor])
    },
    newer: () => {
      if (state.above.length) void read(state.above.at(-1)!, state.above.slice(0, -1))
    },
    newest: () => void read(null, []),
  }
}

/**
 * The Receive dashboard's data: the owner's payment links and incoming payments, each a paged,
 * polled read; one selected link's details; and link creation with a request key kept across
 * retries of the same terms, so a lost response never creates a second link.
 */
export function useReceive(owner: Address, m: Deployment, expire: () => void) {
  const api = useMemo(() => linkApi(owner, m), [owner, m])
  const lanes = useMemo(() => ({ links: new ReadLane(), received: new ReadLane() }), [])
  const detailLane = useMemo(() => new ReadLane(), [])
  const [links, setLinks] = useState<Pager<OwnerLink>>(emptyPager)
  const [received, setReceived] = useState<Pager<Received>>(emptyPager)
  const [selected, setSelected] = useState<(OwnerLink & { deliveries: LinkDelivery[] }) | null>(
    null,
  )
  const [readNote, setNote] = useState('')
  const [actionNote, setActionNote] = useState('')
  const [busy, setBusy] = useState(false)
  const failures = useRef(0)
  const pending = useRef<{ terms: string; key: string } | null>(null)
  const cursors = useRef({
    links: null as string | null,
    received: null as string | null,
    selected: null as string | null,
  })

  const failed = useCallback(
    (error: unknown, latest: boolean) => {
      failures.current++
      if (error instanceof HttpError && error.status === 401) expire()
      else if (latest) setNote(`Receive data unavailable. ${message(error)}`)
    },
    [expire],
  )

  const readLinks = useCallback(
    (cursor: string | null, above: (string | null)[]) =>
      lanes.links.read(
        () => api.list(cursor),
        (page) => {
          cursors.current.links = cursor
          setLinks({ page, cursor, above })
        },
        failed,
        setNote,
      ),
    [api, lanes, failed],
  )
  const readReceived = useCallback(
    (cursor: string | null, above: (string | null)[]) =>
      lanes.received.read(
        () => api.received(cursor),
        (page) => {
          cursors.current.received = cursor
          setReceived({ page, cursor, above })
        },
        failed,
        setNote,
      ),
    [api, lanes, failed],
  )
  const readDetail = useCallback(
    (id: string) =>
      detailLane.read(
        () => api.detail(id),
        (detail) => {
          if (cursors.current.selected === id) setSelected(detail)
        },
        failed,
        setNote,
      ),
    [api, detailLane, failed],
  )
  const poll = useCallback(async () => {
    const before = failures.current
    const id = cursors.current.selected
    await Promise.all([
      readLinks(cursors.current.links, links.above),
      readReceived(cursors.current.received, received.above),
      id ? readDetail(id) : Promise.resolve(),
    ])
    const ok = before === failures.current
    if (ok) setNote('')
    return ok
  }, [readLinks, readReceived, readDetail, links.above, received.above])
  const refresh = useLinkReads(poll)

  async function create(amount: string, expiry: Expiry) {
    if (busy) return null

    const exact = String(units(amount, 'transfer'))
    const terms = `${exact}:${expiry}`

    if (pending.current?.terms !== terms) pending.current = { terms, key: crypto.randomUUID() }

    setBusy(true)
    setActionNote('')

    try {
      const link = await api.create(amount, expiry, pending.current.key)
      pending.current = null
      cursors.current.selected = link.id
      setSelected({ ...link, deliveries: [] })
      await readLinks(null, [])
      refresh()
      return link
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) expire()
      else setActionNote(`Payment link not created. ${message(error)}`)

      return null
    } finally {
      setBusy(false)
    }
  }

  function open(id: string | null) {
    cursors.current.selected = id
    setSelected((s) => (s?.id === id ? s : null))

    if (id) void readDetail(id)
  }

  return {
    links: links.page,
    linksDepth: links.above.length,
    received: received.page,
    receivedDepth: received.above.length,
    selected,
    note: [actionNote, readNote].filter(Boolean).join(' '),
    busy,
    create,
    open,
    refresh,
    linkPages: pagerControls(links, readLinks),
    receivedPages: pagerControls(received, readReceived),
  }
}

export type ReceiveState = ReturnType<typeof useReceive>
