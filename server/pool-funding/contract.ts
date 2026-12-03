/**
 * The whole interface between the serving app and the pool funding broker. A request carries a
 * reviewed request ID and an action: `fund` accepts the ID if it is new, `status` never does;
 * both advance an accepted request as far as it safely goes. It never carries bytes, digests,
 * addresses, amounts or fees, which the broker derives itself. A reply reports one truthful
 * outcome. Both directions are parsed strictly; anything else is refused or treated as unknown.
 */

export type BrokerAction = 'fund' | 'status'

export type BrokerRequest = { requestId: string; action: BrokerAction }

/**
 * pending: accepted and still moving (waiting, reserved, signing, sent or awaiting finality).
 * refused: nothing was signed and nothing will be. expired: signed or reserved, provably never
 * included. reverted: included and reverted (only the fee was spent). final: finalized with the
 * reviewed effects. unknown: the broker cannot prove the outcome yet (unreachable, unsent, or an
 * impossible state halted it for an operator).
 */
export type Outcome = 'pending' | 'refused' | 'expired' | 'reverted' | 'final' | 'unknown'

/**
 * Stages only the app's capability reports, never the broker: `unsent` means this call
 * certainly did not run the broker (throttled, relay busy or down, invoke refused); `unreachable`
 * means it may have. Either way the request keeps its ID, and asking again settles it.
 */
export const clientStages = ['unsent', 'unreachable'] as const

export const stages = [
  'absent',
  'waiting',
  'reserved',
  'signing',
  'signed',
  'final',
  'reverted',
  'expired',
  'refused',
  'uncertain',
  ...clientStages,
] as const

export type ReplyStage = (typeof stages)[number]

export type BrokerReply = {
  requestId: string
  outcome: Outcome
  stage: ReplyStage
  notice: string | null
  transaction: `0x${string}` | null
  effects: { block: string; validatorUnits: string; liquidity: string; feeUnits: string } | null
}

/** The broker invoke was throttled, or the relay's bounded queue is full; it did not run. */
export class BrokerBusy extends Error {}

/** The invoke was refused before the broker ran (permissions, configuration, relay down). */
export class BrokerRefusedInvoke extends Error {}

/**
 * Delivers one serialized request to the pinned broker and returns its serialized reply. Throws
 * BrokerBusy or BrokerRefusedInvoke when the broker did not run; any other error leaves the
 * outcome unknown, and asking again with the same request ID is always safe.
 */
export type BrokerInvoke = (payload: string) => Promise<string>

/** Request IDs are lowercase random UUIDs, as the service journal issues them. */
export const requestIdPattern =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/

/** Largest request and reply the broker, relay and client accept. */
export const maxRequestBytes = 256
export const maxReplyBytes = 2_048

const outcomes = new Set<string>(['pending', 'refused', 'expired', 'reverted', 'final', 'unknown'])
const brokerStages = new Set<string>(
  stages.filter((s) => !(clientStages as readonly string[]).includes(s)),
)
const units = /^(0|[1-9]\d{0,39})$/

const keysAre = (value: unknown, keys: string) =>
  !!value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).sort().join(' ') === keys.split(' ').sort().join(' ')

/** The only request shape the broker and relay accept; throws on anything else. */
export function parseBrokerRequest(input: unknown): BrokerRequest {
  const value = typeof input === 'string' ? parseLimited(input, maxRequestBytes) : input

  if (!keysAre(value, 'requestId action')) throw new Error('Expected only requestId and action')

  const { requestId, action } = value as BrokerRequest

  if (typeof requestId !== 'string' || !requestIdPattern.test(requestId))
    throw new Error('Invalid request ID')

  if (action !== 'fund' && action !== 'status') throw new Error('Invalid action')

  return { requestId, action }
}

/** A reply for `requestId`, checked field by field; throws on anything unexpected. */
export function parseBrokerReply(input: string, requestId: string): BrokerReply {
  const value = parseLimited(input, maxReplyBytes) as BrokerReply
  const fail = (what: string) => {
    throw new Error(`Unexpected broker reply: ${what}`)
  }

  if (!keysAre(value, 'requestId outcome stage notice transaction effects')) fail('fields')

  if (value.requestId !== requestId) fail('request ID')

  if (!outcomes.has(value.outcome) || !brokerStages.has(value.stage)) fail('outcome')

  if (value.notice !== null && (typeof value.notice !== 'string' || value.notice.length > 200))
    fail('notice')

  if (value.transaction !== null && !/^0x[\da-f]{64}$/.test(value.transaction)) fail('hash')

  const e = value.effects

  if (e !== null) {
    if (!keysAre(e, 'block validatorUnits liquidity feeUnits')) fail('effects')

    if (![e.block, e.validatorUnits, e.liquidity, e.feeUnits].every((n) => units.test(n)))
      fail('effect units')
  }

  if ((value.outcome === 'final') !== (value.stage === 'final')) fail('final stage')

  if (value.outcome === 'final' && (e === null || value.transaction === null)) fail('evidence')

  return value
}

function parseLimited(text: string, limit: number): unknown {
  if (typeof text !== 'string' || Buffer.byteLength(text) > limit) throw new Error('Too large')

  return JSON.parse(text)
}
