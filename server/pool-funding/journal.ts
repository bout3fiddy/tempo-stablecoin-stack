import { getAddress, type Address, type Hex } from 'viem'
import { requestIdPattern as uuid } from './contract.ts'
import { checkTerms, cooldownSeconds, daySeconds, mintsPerDay, type MintTerms } from './terms.ts'

/**
 * The broker's durable journal: one lane record (the float's nonce, in-flight request, rolling
 * mint and faucet windows) and one record per request ID. Every change is a conditional write on
 * record versions, applied all or nothing, so a reservation, a signature marker or stored bytes
 * exist durably before the step that depends on them, and concurrent invocations cannot both
 * advance the same record. The store is replaceable: DynamoDB in production, PostgreSQL in the
 * integration tests.
 */

/** Records as the store keeps them: an opaque body and a version (0 means absent). */
export interface RecordStore {

  /** Strongly consistent read of at most two keys; absent keys are missing from the map. */
  read(keys: readonly string[]): Promise<Map<string, { version: number; body: string }>>

  /**
   * Writes every entry or none. Each applies only while its stored version equals `expected`
   * (0: the key must not exist) and stores version `expected + 1`. Returns false when any
   * condition failed and nothing was written. Throws when the outcome is unknown.
   */
  write(entries: readonly { key: string; expected: number; body: string }[]): Promise<boolean>
}

export type Stage =
  | 'waiting'
  | 'reserved'
  | 'signing'
  | 'signed'
  | 'final'
  | 'reverted'
  | 'expired'
  | 'refused'
  | 'uncertain'

export const terminalStages: readonly Stage[] = [
  'final',
  'reverted',
  'expired',
  'refused',
  'uncertain',
]

export type RequestRecord = {
  id: string
  stage: Stage
  acceptedAt: number
  terms: MintTerms | null
  hash: Hex | null
  bytes: Hex | null
  notice: string | null
  effects: { block: string; liquidity: string; feeUnits: string } | null
}

export type FaucetGrant = { at: number; hashes: Hex[] | null }

export type LaneRecord = {
  float: Address
  inFlight: string | null

  /** The float nonce the next reservation expects; null before the first one. */
  nonce: number | null

  /** Reservation times (seconds) within the last 24 hours. */
  reservations: number[]

  /** Faucet requests within the last 24 hours, recorded before each request is made. */
  faucet: FaucetGrant[]

  /** New request records within the last hour. */
  accepted: number[]

  /** Set on an impossible state; nothing is signed until an operator clears it. */
  halted: string | null
}

export type Versioned<T> = { version: number; value: T }

/** Faucet requests: one per hour, three per rolling day. */
export const faucetCooldownSeconds = 3_600
export const faucetPerDay = 3

/** New request records per rolling hour, bounding journal growth. */
export const acceptedPerHour = 30

export const laneKey = 'lane'

const stages = new Set<string>(['waiting', 'reserved', 'signing', 'signed', ...terminalStages])
const hash32 = /^0x[\da-f]{64}$/
const noticeLimit = 200

function corrupt(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(`Corrupt pool funding journal: ${what}`)
}

const keysAre = (value: object, keys: string) =>
  Object.keys(value).sort().join(' ') === keys.split(' ').sort().join(' ')

const seconds = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0

function decodeRequest(key: string, body: string): RequestRecord {
  const r = JSON.parse(body) as RequestRecord
  corrupt(r && keysAre(r, 'id stage acceptedAt terms hash bytes notice effects'), 'request fields')
  corrupt(key === `request:${r.id}` && uuid.test(r.id), 'request key')
  corrupt(stages.has(r.stage) && seconds(r.acceptedAt), 'request stage')
  corrupt(r.notice === null || (typeof r.notice === 'string' && r.notice.length <= 200), 'notice')
  corrupt(r.terms === null || checkTerms(r.terms), 'terms')
  corrupt((r.hash === null) === (r.bytes === null), 'hash and bytes travel together')
  corrupt(r.hash === null || hash32.test(r.hash), 'hash')
  corrupt(r.bytes === null || /^0x76[\da-f]+$/.test(r.bytes), 'bytes')
  corrupt(['waiting', 'refused'].includes(r.stage) || r.terms !== null, 'stage without terms')
  corrupt(r.hash === null || r.terms !== null, 'bytes without terms')
  corrupt(r.stage !== 'signed' || r.bytes !== null, 'signed without bytes')
  corrupt(r.stage !== 'final' || r.effects !== null, 'final without effects')
  corrupt(r.effects === null || keysAre(r.effects, 'block liquidity feeUnits'), 'effects fields')
  return r
}

function decodeLane(body: string): LaneRecord {
  const l = JSON.parse(body) as LaneRecord
  corrupt(
    l && keysAre(l, 'float inFlight nonce reservations faucet accepted halted'),
    'lane fields',
  )
  corrupt(getAddress(l.float) === l.float, 'float address')
  corrupt(l.inFlight === null || uuid.test(l.inFlight), 'in-flight request')
  corrupt(l.nonce === null || (Number.isSafeInteger(l.nonce) && l.nonce >= 0), 'nonce')
  corrupt(
    Array.isArray(l.reservations) &&
      l.reservations.length <= mintsPerDay &&
      l.reservations.every(seconds),
    'reservations',
  )
  corrupt(
    Array.isArray(l.faucet) &&
      l.faucet.length <= faucetPerDay &&
      l.faucet.every(
        (g) =>
          keysAre(g, 'at hashes') &&
          seconds(g.at) &&
          (g.hashes === null ||
            (Array.isArray(g.hashes) &&
              g.hashes.length <= 16 &&
              g.hashes.every((h) => hash32.test(h)))),
      ),
    'faucet grants',
  )
  corrupt(
    Array.isArray(l.accepted) && l.accepted.length <= acceptedPerHour && l.accepted.every(seconds),
    'accepted',
  )
  corrupt(l.halted === null || typeof l.halted === 'string', 'halt reason')
  return l
}

export const freshLane = (float: Address): LaneRecord => ({
  float,
  inFlight: null,
  nonce: null,
  reservations: [],
  faucet: [],
  accepted: [],
  halted: null,
})

/** Window helpers: entries still inside the rolling window ending at `now`. */
export const within = (times: readonly number[], now: number, windowSeconds: number) =>
  times.filter((t) => t > now - windowSeconds)

export function laneUsage(lane: LaneRecord, now: number) {
  const day = within(lane.reservations, now, daySeconds)
  const last = day.length ? Math.max(...day) : null
  return {
    day,
    full: day.length >= mintsPerDay,
    coolingUntil: last === null ? null : last + cooldownSeconds,
  }
}

export const shortNotice = (text: string) => text.slice(0, noticeLimit)

/** Typed, validated access to one store. */
export function brokerJournal(store: RecordStore) {
  async function read(id: string) {
    const key = `request:${id}`
    const found = await store.read([laneKey, key])
    corrupt(found.size <= 2, 'unexpected keys')
    const lane = found.get(laneKey)
    const request = found.get(key)
    return {
      lane: lane ? { version: lane.version, value: decodeLane(lane.body) } : null,
      request: request
        ? { version: request.version, value: decodeRequest(key, request.body) }
        : null,
    }
  }

  /** Commits the given records atomically; false when another writer moved first. */
  async function commit(change: {
    lane?: { expected: number; value: LaneRecord }
    request?: { expected: number; value: RequestRecord }
  }) {
    const entries: { key: string; expected: number; body: string }[] = []

    if (change.lane) {
      const body = JSON.stringify(change.lane.value)
      decodeLane(body)
      entries.push({ key: laneKey, expected: change.lane.expected, body })
    }

    if (change.request) {
      const key = `request:${change.request.value.id}`
      const body = JSON.stringify(change.request.value)
      decodeRequest(key, body)
      entries.push({ key, expected: change.request.expected, body })
    }

    corrupt(entries.length > 0, 'empty commit')
    return store.write(entries)
  }

  return { read, commit }
}

export type BrokerJournal = ReturnType<typeof brokerJournal>

/** Reads only the lane: no request record has this ID. */
const laneProbe = '00000000-0000-4000-8000-000000000000'

/** The float's nonce at the finalized head, and its pending nonce. */
export type FloatNonces = (float: Address) => Promise<{ finalized: number; pending: number }>

function refuse(ok: unknown, why: string): asserts ok {
  if (!ok) throw new Error(`Un-halt refused: ${why}`)
}

/**
 * The operator's un-halt (deploy/pool-broker/unhalt), after reviewing the journal and the
 * explorer at lane version `reviewed`. One conditional write on that version clears `halted`
 * and takes the float's finalized nonce. So a halt raised after the review is never cleared
 * unseen, and no stale whole-lane write can bring the cleared halt back. Clearing `halted` alone
 * keeps the journal's old nonce, and the next reservation halts again on it.
 */
export async function unhaltLane(journal: BrokerJournal, nonces: FloatNonces, reviewed: number) {
  const { lane } = await journal.read(laneProbe)
  refuse(lane?.value.halted, 'the lane is not halted')
  refuse(lane.version === reviewed, `the lane is at version ${lane.version}; review it again`)
  const n = await nonces(lane.value.float)
  refuse(Number.isSafeInteger(n.finalized) && n.finalized >= 0, 'unreadable float nonce')
  refuse(n.pending === n.finalized, 'the float has an unfinalized transaction; wait')
  refuse(
    lane.value.nonce === null || n.finalized >= lane.value.nonce,
    'the finalized float nonce is behind the journal',
  )
  const committed = await journal.commit({
    lane: { expected: lane.version, value: { ...lane.value, halted: null, nonce: n.finalized } },
  })
  refuse(committed, 'the lane changed meanwhile; review it again')
  return { cleared: lane.value.halted, nonce: n.finalized, version: lane.version + 1 }
}
