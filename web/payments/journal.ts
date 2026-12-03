import type { Address } from 'viem'
import type { Deployment } from '../deployment'
import { HttpError } from '../http'
import { record, requireThat, uuid } from '../values'
import { parseTerms, type Terms } from './terms'

// One unresolved user instruction per wallet/deployment. No session, signed bytes or finality.
export type Entry = { key: string; terms: Terms; id?: string | undefined; handedOff: boolean }
export class Journal {
  readonly name: string
  constructor(
    private storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
    wallet: Address,
    m: Deployment,
  ) {
    this.name = `demousd:operation:v1:${m.chainId}:${m.token}:${wallet}`
  }
  read(): Entry | null {
    const saved = this.storage.getItem(this.name)

    if (saved === null) return null

    requireThat(saved.length <= 2048, 'Unreadable request record. Do not start another payment.')
    const j = record(JSON.parse(saved))
    const bad = 'Invalid handoff record.'
    requireThat(typeof j.handedOff === 'boolean', bad)
    requireThat(!j.handedOff || j.id, bad)
    return {
      key: uuid(j.key),
      terms: parseTerms(j.terms),
      id: j.id === undefined ? undefined : uuid(j.id),
      handedOff: j.handedOff,
    }
  }
  begin(terms: Terms) {
    const original = this.read()

    if (original) {
      requireThat(
        JSON.stringify(original.terms) === JSON.stringify(terms),
        'Resolve the saved instruction before starting another.',
      )
      return original
    }

    const entry = { key: crypto.randomUUID(), terms: parseTerms(terms), handedOff: false }
    this.storage.setItem(this.name, JSON.stringify(entry))
    return entry
  }
  bind(key: string, id: string) {
    const e = this.read()
    const err = 'Saved operation identity changed.'
    requireThat(e, err)
    requireThat(e.key === key, err)
    requireThat(!e.id || e.id === id, err)
    this.storage.setItem(this.name, JSON.stringify({ ...e, id: uuid(id) }))
  }
  handOff(id: string) {
    const e = this.read()
    const err = 'Signature already handed off. Check status only.'
    requireThat(e !== null, err)
    requireThat(e.id === id, err)
    requireThat(!e.handedOff, err)
    this.storage.setItem(this.name, JSON.stringify({ ...e, handedOff: true }))
  }

  // Only after a definitive 412: this signature was not and cannot be accepted.
  staleQuoteRejected(id: string) {
    const e = this.read()
    const err = 'No matching handoff to reconcile.'
    requireThat(e !== null, err)
    requireThat(e.id === id, err)
    requireThat(e.handedOff, err)
    this.storage.setItem(this.name, JSON.stringify({ ...e, handedOff: false }))
  }
  close(key: string) {
    requireThat(this.read()?.key === key, 'Saved request changed.')
    this.storage.removeItem(this.name)
  }
}

export async function recover(
  journal: Journal,
  api: Pick<ReturnType<typeof import('./api').payments>, 'create' | 'get'>,
  assertActive = () => {},
) {
  const entry = journal.read()
  requireThat(entry, 'No request to recover.')

  if (entry.id) return api.get(entry.id, entry.terms)

  try {
    const op = await api.create(entry.terms, entry.key)
    assertActive()
    journal.bind(entry.key, op.id)
    return op
  } catch (error) {

    // Only create's 422 guarantees that this key has no reservation.
    if (error instanceof HttpError && error.status === 422) {
      assertActive()
      journal.close(entry.key)
    }

    throw error
  }
}
