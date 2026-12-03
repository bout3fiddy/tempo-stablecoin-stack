import { isAddressEqual, type Address, type Hex } from 'viem'
import {
  parseBrokerRequest,
  type BrokerAction,
  type BrokerReply,
  type Outcome,
} from './contract.ts'
import {
  acceptedPerHour,
  faucetCooldownSeconds,
  faucetPerDay,
  freshLane,
  laneUsage,
  shortNotice,
  within,
  type BrokerJournal,
  type LaneRecord,
  type RequestRecord,
  type Stage,
  type Versioned,
} from './journal.ts'
import {
  checkTerms,
  daySeconds,
  EffectMismatch,
  feeCeilingUnits,
  floatRequiredUnits,
  maxFeePerGas,
  maxFeeUnits,
  maxGas,
  maxPriorityFeePerGas,
  mintUnits,
  need,
  PoolRefused,
  quoteAgeSeconds,
  sendMarginSeconds,
  signedMint,
  signingDigest,
  validitySeconds,
  verifyMintEffects,
  verifySignedMint,
  type BrokerPins,
  type MintEvidence,
  type MintReceipt,
  type MintTerms,
} from './terms.ts'

/** The finalized chain as the broker reads it. Every method may throw on transport failure. */
export interface BrokerChain {
  chainId(): Promise<number>
  finalized(): Promise<{ number: bigint; hash: Hex; timestamp: number }>

  /** The canonical hash at `number`, or null when the node has no such block. */
  blockHash(number: bigint): Promise<Hex | null>

  /** FeeManager code hash, the ordered pair's pool ID and its LP shares at `block`. */
  pool(block: bigint): Promise<{
    codeHash: Hex
    poolId: Hex
    treasuryShares: bigint
    totalShares: bigint
  }>

  /** The float's nonce at `block`, its pending nonce and validator-token balance at `block`. */
  float(block: bigint): Promise<{ nonce: number; pendingNonce: number; balance: bigint }>
  fees(): Promise<{ baseFeePerGas: bigint; priorityFeePerGas: bigint }>

  /** Gas estimate and simulated liquidity of the float's mint at `block`. */
  simulate(
    terms: Pick<MintTerms, 'nonce' | 'maxFeePerGas' | 'maxPriorityFeePerGas' | 'validBefore'>,
    block: bigint,
  ): Promise<{ gas: bigint; liquidity: bigint }>

  /** Submits signed bytes. Throws when the node's answer is missing or unclear. */
  send(bytes: Hex): Promise<void>
  receipt(hash: Hex): Promise<MintReceipt | null>
  evidence(block: bigint): Promise<MintEvidence>
}

/** KMS Sign of a 32-byte digest with the float key; returns the DER signature. */
export type DigestSigner = (digest: Uint8Array) => Promise<Uint8Array>

/** The Moderato testnet faucet, asked only for the float's own address. */
export type FloatFaucet = (float: Address) => Promise<readonly Hex[]>

/** A request waits at most this long for the lane, the cooldown or the float. */
export const waitSeconds = 600

/** A moved float nonce gets this long to show its receipt before the lane halts. */
export const receiptGraceSeconds = 300

/** Journal transitions one invocation may make; each is one conditional write. */
export const maxStepsPerInvocation = 8

/** A request is refused before the faucet cooldown ends: one ID meets the faucet at most once. */
if (waitSeconds >= faucetCooldownSeconds)
  throw new Error('Pool funding invariant: requests stop waiting within one faucet cooldown')

/** Every later read of signed bytes: they were sent at most once and are never sent again. */
const sentOnceNotice =
  'Signed and sent at most once; never resent. Waiting for the finalized chain or expiry'

/** The one send's answer was unclear: the transaction may or may not be on the network. */
const unclearSendNotice =
  "The network's answer to the one send was unclear; it is never resent, and the finalized " +
  'chain or expiry decides'

/** Temporary conditions: the request keeps its place and the reply explains why. */
class Unavailable extends Error {}

type Step = { moved: true } | { moved: false; notice: string | null; refused?: true }
type LaneHeld = Versioned<LaneRecord>
type RequestHeld = Versioned<RequestRecord>

const moved: Step = { moved: true }
const stay = (notice: string | null): Step => ({ moved: false, notice })

const outcomeOf: Record<Stage, Outcome> = {
  waiting: 'pending',
  reserved: 'pending',
  signing: 'pending',
  signed: 'pending',
  final: 'final',
  reverted: 'reverted',
  expired: 'expired',
  refused: 'refused',
  uncertain: 'unknown',
}

/**
 * The isolated pool funding broker. One call takes one request ID and advances that request as
 * far as it safely can: accept, wait for the lane, cooldown or float, reserve the nonce and
 * spend, mark signing, sign once, store the bytes, send them once, and prove the finalized
 * outcome. It never signs a request twice and never submits signed bytes twice: only the
 * invocation whose `signed` commit wins sends, once, and an unclear answer, a crash before that
 * send, a lost signature or an interrupted step waits for the reviewed expiry. Recovery and status
 * reads only observe the stored hash until finality proves its outcome or expiry proves it unsent.
 */
export function poolBroker(deps: {
  pins: BrokerPins
  journal: BrokerJournal
  chain: BrokerChain
  sign: DigestSigner
  faucet: FloatFaucet
  now: () => number
}) {
  const { pins, journal, chain } = deps

  function clock() {
    const now = deps.now()

    if (!Number.isSafeInteger(now) || now <= 0) throw new Error('Broker clock is not in seconds')

    return now
  }

  async function handle(input: unknown): Promise<BrokerReply> {
    let request

    try {
      request = parseBrokerRequest(input)
    } catch {
      return reply('', null, 'Malformed request', 'refused')
    }

    const { requestId: id, action } = request
    let current: RequestRecord | null = null
    let notice: string | null = null
    let refused = false

    try {
      for (let step = 0; step < maxStepsPerInvocation; step++) {
        const read = await journal.read(id)
        current = read.request?.value ?? null
        const next = await advance(id, action, read.lane, read.request)

        if (!next.moved) {
          notice = next.notice
          refused = next.refused === true
          break
        }
      }

      current = (await journal.read(id)).request?.value ?? null
    } catch (error) {
      notice =
        error instanceof Unavailable || error instanceof PoolRefused
          ? error.message
          : 'Pool funding is briefly unavailable; this request keeps its place'
      refused = false

      if (!current) return reply(id, null, notice, 'unknown')
    }

    return reply(id, current, notice, refused || action === 'status' ? 'refused' : 'unknown')
  }

  async function advance(
    id: string,
    action: BrokerAction,
    lane: LaneHeld | null,
    request: RequestHeld | null,
  ): Promise<Step> {
    if (lane && !isAddressEqual(lane.value.float, pins.float))
      throw new Unavailable('The journal belongs to another float key')

    if (!request)
      return action === 'fund' ? accept(id, lane) : stay('No pool top-up has this request ID')

    if (request.value.stage !== 'waiting' && !lane)
      throw new Error('Pool funding invariant: a request outlived its lane')

    switch (request.value.stage) {
      case 'waiting':
        return reserve(request, lane!, action)
      case 'reserved':
        return signOnce(request, lane!)
      case 'signing':
        return interrupted(request, lane!)
      case 'signed':
        return observe(request, lane!)
      default:
        return stay(null)
    }
  }

  /**
   * One step of the request holding the lane, taken for another request; it is past waiting, so
   * this never reserves. A `status` read never signs for another request: it only expires a
   * reservation whose validity has passed, or observes what is already signed. Nothing here sends.
   */
  async function advanceInFlight(id: string, action: BrokerAction): Promise<Step> {
    const { lane, request } = await journal.read(id)

    if (!lane || !request || lane.value.inFlight !== id) return moved

    switch (request.value.stage) {
      case 'reserved':
        if (action === 'status' && clock() + sendMarginSeconds < request.value.terms!.validBefore)
          return stay(null)

        return signOnce(request, lane)
      case 'signing':
        return interrupted(request, lane)
      case 'signed':
        return observe(request, lane)
      default:
        throw new Error('Pool funding invariant: the lane holds an unfinished request')
    }
  }

  // ---------------------------------------------------------------- acceptance and reservation

  async function accept(id: string, lane: LaneHeld | null): Promise<Step> {
    const now = clock()
    const value = lane?.value ?? freshLane(pins.float)
    const accepted = within(value.accepted, now, 3_600)

    if (accepted.length >= acceptedPerHour)
      return { moved: false, notice: 'Too many new pool top-ups this hour', refused: true }

    await journal.commit({
      lane: { expected: lane?.version ?? 0, value: { ...value, accepted: [...accepted, now] } },
      request: {
        expected: 0,
        value: {
          id,
          stage: 'waiting',
          acceptedAt: now,
          terms: null,
          hash: null,
          bytes: null,
          notice: null,
          effects: null,
        },
      },
    })
    return moved
  }

  async function reserveWithFacts(
    request: RequestHeld,
    lane: LaneHeld,
    usage: ReturnType<typeof laneUsage>,
    now: number,
  ): Promise<Step> {
    const r = request.value
    const l = lane.value
    let facts

    try {
      facts = await chainFacts(now)
    } catch (error) {
      if (error instanceof PoolRefused) return finish(request, 'refused', error.message)

      throw error
    }

    if (l.nonce !== null && facts.float.nonce !== l.nonce) {
      return halt(request, lane, 'refused', 'The float nonce differs from the journal')
    }

    if (facts.float.pendingNonce !== facts.float.nonce) {
      return stay('The float has an unfinalized transaction; waiting')
    }

    if (facts.float.balance < floatRequiredUnits) return provision(request, lane, now)

    let terms

    try {
      terms = await quote(facts, now)
    } catch (error) {
      if (error instanceof PoolRefused) return finish(request, 'refused', error.message)

      throw error
    }

    await journal.commit({
      lane: {
        expected: lane.version,
        value: { ...l, inFlight: r.id, nonce: terms.nonce, reservations: [...usage.day, now] },
      },
      request: { expected: request.version, value: { ...r, stage: 'reserved', terms } },
    })
    return moved
  }

  async function reserve(
    request: RequestHeld,
    lane: LaneHeld | null,
    action: BrokerAction,
  ): Promise<Step> {
    const now = clock()
    const r = request.value
    need(lane, 'Pool funding invariant: a waiting request has a lane')
    const l = lane.value

    if (l.halted) return finish(request, 'refused', `Pool funding is halted: ${l.halted}`)

    if (now - r.acceptedAt > waitSeconds) {
      return finish(
        request,
        'refused',
        'Waited too long for the float or the lane; nothing was signed',
      )
    }

    if (l.inFlight !== null) {
      need(l.inFlight !== r.id, 'Pool funding invariant: waiting request in flight')

      // Nobody may be polling the request that holds the lane: move it along from here.
      if ((await advanceInFlight(l.inFlight, action)).moved) return moved

      return stay('Another pool top-up is in flight; this one waits its turn')
    }

    const usage = laneUsage(l, now)

    if (usage.full) return finish(request, 'refused', 'Daily pool funding limit reached')

    if (usage.coolingUntil !== null && usage.coolingUntil > now) {
      return stay('Pool funding is cooling down; this request waits its turn')
    }

    return reserveWithFacts(request, lane, usage, now)
  }

  async function finalizedHead(now: number) {
    need((await chain.chainId()) === pins.chainId, 'The RPC is not Tempo Moderato')
    const head = await chain.finalized()
    const age = now - head.timestamp

    if (age < -10 || age > quoteAgeSeconds) throw new Unavailable('The finalized chain is stale')

    return head
  }

  async function chainFacts(now: number) {
    const head = await finalizedHead(now)
    const [pool, float, fees] = await Promise.all([
      chain.pool(head.number),
      chain.float(head.number),
      chain.fees(),
    ])
    need(pool.codeHash.toLowerCase() === pins.codeHash, 'FeeManager code differs from the manifest')
    need(pool.poolId.toLowerCase() === pins.poolId, 'The pool differs from the manifest token pair')
    need(
      pool.totalShares > 0n && pool.treasuryShares > 0n && pool.treasuryShares <= pool.totalShares,
      'The treasury holds no LP position in the manifest pool',
    )
    need(
      Number.isSafeInteger(float.nonce) && float.nonce >= 0 && float.pendingNonce >= float.nonce,
      'Unreadable float nonce',
    )
    return { head, pool, float, fees }
  }

  async function quote(
    facts: Awaited<ReturnType<typeof chainFacts>>,
    now: number,
  ): Promise<MintTerms> {
    const tip = facts.fees.priorityFeePerGas
    const base = facts.fees.baseFeePerGas

    if (base <= 0n || tip < 0n) throw new Unavailable('Network fees are unreadable')

    const price = base * 2n + tip
    need(tip <= maxPriorityFeePerGas && price <= maxFeePerGas, 'Network fees are above the cap')
    const validBefore = facts.head.timestamp + validitySeconds

    if (validBefore <= now + sendMarginSeconds) throw new Unavailable('The quote is too old')

    const simulated = await chain.simulate(
      {
        nonce: facts.float.nonce,
        maxFeePerGas: String(price),
        maxPriorityFeePerGas: String(tip),
        validBefore,
      },
      facts.head.number,
    )
    const gas = (simulated.gas * 12n) / 10n + 5_000n
    need(simulated.gas > 0n && gas <= maxGas, 'The gas estimate is above the cap')
    need(feeCeilingUnits(gas, price) <= maxFeeUnits, 'The fee ceiling is above the cap')
    need(simulated.liquidity > 0n, 'The mint would add no liquidity')
    return checkTerms({
      nonce: facts.float.nonce,
      gas: String(gas),
      maxFeePerGas: String(price),
      maxPriorityFeePerGas: String(tip),
      validBefore,
      quoteBlock: String(facts.head.number),
      quoteBlockHash: facts.head.hash.toLowerCase() as Hex,
      quoteTimestamp: facts.head.timestamp,
      quoteLiquidity: String(simulated.liquidity),
    })
  }

  // A faucet request is journaled before it is made and never repeated within its cooldown, so
  // neither a lost answer nor many waiting requests can turn into a storm of requests. A request
  // ID that has seen a faucet request since its acceptance never asks again, whatever the answer.
  async function provision(request: RequestHeld, lane: LaneHeld, now: number): Promise<Step> {
    const l = lane.value
    const grants = l.faucet.filter((g) => g.at > now - daySeconds)
    const last = grants.at(-1)

    if (grants.some((g) => g.at >= request.value.acceptedAt))
      return stay('The float is low; its one faucet request for this top-up is not repeated')

    if (last && last.at + faucetCooldownSeconds > now)
      return stay('The float is low; testnet faucet funding is under way')

    if (grants.length >= faucetPerDay)
      return finish(request, 'refused', "The float is low and today's faucet allowance is used")

    const faucet = [...grants, { at: now, hashes: null }]

    if (!(await journal.commit({ lane: { expected: lane.version, value: { ...l, faucet } } })))
      return moved

    let hashes: readonly Hex[]

    try {
      hashes = await deps.faucet(pins.float)
    } catch {
      return stay('The float is low; the faucet did not answer and is not asked again')
    }

    if (hashes.length > 0 && hashes.length <= 16 && hashes.every((h) => /^0x[\da-f]{64}$/i.test(h)))
      await recordGrant(
        request.value.id,
        now,
        hashes.map((h) => h.toLowerCase() as Hex),
      )

    return stay('The float is low; testnet faucet funding was requested')
  }

  async function recordGrant(id: string, at: number, hashes: Hex[]) {
    const { lane } = await journal.read(id)
    const grant = lane?.value.faucet.find((g) => g.at === at && g.hashes === null)

    if (!lane || !grant) return

    const faucet = lane.value.faucet.map((g) => (g === grant ? { at, hashes } : g))

    // Best effort: the grant already holds its slot; its hashes only help an operator.
    await journal.commit({ lane: { expected: lane.version, value: { ...lane.value, faucet } } })
  }

  // ---------------------------------------------------------------- signing

  async function signOnce(request: RequestHeld, lane: LaneHeld): Promise<Step> {
    const now = clock()
    const r = request.value
    const terms = r.terms!

    if (lane.value.inFlight !== r.id)
      throw new Error('Pool funding invariant: a reserved request holds the lane')

    if (now + sendMarginSeconds >= terms.validBefore)
      return release(request, lane, 'expired', 'Expired before signing; nothing was signed', null)

    // Durable before KMS is called: whoever wins this write is the only one that may sign.
    const signing = { ...r, stage: 'signing' as const }

    if (!(await journal.commit({ request: { expected: request.version, value: signing } })))
      return moved

    let der: Uint8Array

    try {
      der = await deps.sign(signingDigest(pins, terms))
    } catch {
      return stay('The signer did not answer; this request expires without a second signature')
    }

    let signed

    try {
      signed = signedMint(pins, terms, der)
    } catch (error) {
      if (!(error instanceof PoolRefused)) throw error

      const { lane: current, request: marked } = await journal.read(r.id)

      if (!current || marked?.version !== request.version + 1) return moved

      return halt(marked, current, 'refused', error.message)
    }

    // Durable before sending: bytes that were never stored are never sent. Winning this commit
    // is the only authority to send them, once; a lost acknowledgement throws and sends nothing.
    const stored = await journal.commit({
      request: {
        expected: request.version + 1,
        value: { ...signing, stage: 'signed', bytes: signed.bytes, hash: signed.hash },
      },
    })

    if (!stored) return moved

    return sendOnce(terms, signed.bytes, signed.hash)
  }

  async function interrupted(request: RequestHeld, lane: LaneHeld): Promise<Step> {
    const terms = request.value.terms!
    const head = await finalizedHead(clock())

    if (head.timestamp < terms.validBefore)
      return stay('Signing was interrupted; the request expires without a second signature')

    const float = await chain.float(head.number)

    if (float.nonce === terms.nonce)
      return release(request, lane, 'expired', 'Signing was interrupted; nothing was sent', null)

    return halt(request, lane, 'uncertain', 'The float nonce moved without stored bytes')
  }

  // ---------------------------------------------------------------- sending and finality

  /**
   * The single network submission of stored bytes, made only by the winner of their `signed`
   * commit. Its answer is never retried: an unclear answer may still have reached the network,
   * so resolution belongs to `observe`, which reads the chain and never sends.
   */
  async function sendOnce(terms: MintTerms, bytes: Hex, hash: Hex): Promise<Step> {
    if (verifySignedMint(pins, terms, bytes) !== hash)
      throw new Error('Pool funding invariant: only stored bytes are sent')

    try {
      await chain.send(bytes)
    } catch {
      return stay(unclearSendNotice)
    }

    return stay('Sent once; waiting for the finalized chain')
  }

  async function observe(request: RequestHeld, lane: LaneHeld): Promise<Step> {
    const r = request.value
    const terms = r.terms!

    if (verifySignedMint(pins, terms, r.bytes!) !== r.hash)
      throw new Error('Pool funding invariant: stored bytes match their hash')

    const head = await finalizedHead(clock())
    const receipt = await chain.receipt(r.hash!)

    if (receipt) {
      if (receipt.blockNumber > head.number) return stay('Included; waiting for finality')

      if ((await chain.blockHash(receipt.blockNumber)) !== receipt.blockHash)
        throw new Unavailable('The receipt is not yet on the canonical chain')

      let effects

      try {
        effects = verifyMintEffects(
          pins,
          terms,
          r.hash!,
          receipt,
          await chain.evidence(receipt.blockNumber),
        )
      } catch (error) {
        if (error instanceof EffectMismatch)
          return halt(request, lane, 'uncertain', `Finalized effects differ: ${error.message}`)

        throw error
      }

      const { status, ...proof } = effects
      return status === 'success'
        ? release(request, lane, 'final', null, proof)
        : release(request, lane, 'reverted', 'Reverted; only the fee was spent', proof)
    }

    if (head.timestamp >= terms.validBefore) {
      const float = await chain.float(head.number)

      if (float.nonce === terms.nonce)
        return release(
          request,
          lane,
          'expired',
          'Expired before inclusion; nothing was spent',
          null,
        )

      if (head.timestamp < terms.validBefore + receiptGraceSeconds)
        return stay('The float nonce moved; waiting for the receipt')

      return halt(request, lane, 'uncertain', 'The float nonce moved without a readable receipt')
    }

    // Still valid and not included: the one send already happened or never will. Never resend.
    return stay(sentOnceNotice)
  }

  // ---------------------------------------------------------------- transitions

  /** Ends a request that holds no lane (refused before any reservation). */
  async function finish(request: RequestHeld, stage: 'refused', notice: string): Promise<Step> {
    if (request.value.stage !== 'waiting')
      throw new Error('Pool funding invariant: only waiting requests end without the lane')

    await journal.commit({
      request: {
        expected: request.version,
        value: { ...request.value, stage, notice: shortNotice(notice) },
      },
    })
    return moved
  }

  /** Ends the in-flight request and frees the lane; a consumed nonce advances it. */
  async function release(
    request: RequestHeld,
    lane: LaneHeld,
    stage: 'final' | 'reverted' | 'expired',
    notice: string | null,
    effects: RequestRecord['effects'],
  ): Promise<Step> {
    const terms = request.value.terms!

    if (lane.value.inFlight !== request.value.id)
      throw new Error('Pool funding invariant: only the in-flight request releases the lane')

    if ((stage === 'expired') !== (effects === null))
      throw new Error('Pool funding invariant: inclusion and effects travel together')

    const nonce = stage === 'expired' ? terms.nonce : terms.nonce + 1
    await journal.commit({
      lane: { expected: lane.version, value: { ...lane.value, inFlight: null, nonce } },
      request: {
        expected: request.version,
        value: { ...request.value, stage, notice, effects },
      },
    })
    return moved
  }

  /** Stops all signing until an operator reviews the journal and the chain. */
  async function halt(
    request: RequestHeld,
    lane: LaneHeld,
    stage: 'refused' | 'uncertain',
    reason: string,
  ): Promise<Step> {
    const notice = shortNotice(reason)
    const inFlight = lane.value.inFlight === request.value.id ? null : lane.value.inFlight
    await journal.commit({
      lane: { expected: lane.version, value: { ...lane.value, inFlight, halted: notice } },
      request: { expected: request.version, value: { ...request.value, stage, notice } },
    })
    return moved
  }

  function reply(
    id: string,
    record: RequestRecord | null,
    notice: string | null,
    absent: 'refused' | 'unknown',
  ): BrokerReply {
    if (!record)
      return {
        requestId: id,
        outcome: absent,
        stage: 'absent',
        notice: notice && shortNotice(notice),
        transaction: null,
        effects: null,
      }

    const outcome = outcomeOf[record.stage]
    const said = outcome === 'pending' ? (notice ?? record.notice) : (record.notice ?? notice)
    const effects = record.effects && {
      ...record.effects,
      validatorUnits: record.stage === 'final' ? String(mintUnits) : '0',
    }
    return {
      requestId: id,
      outcome,
      stage: record.stage,
      notice: said && shortNotice(said),
      transaction: record.hash,
      effects,
    }
  }

  return { handle }
}

export type PoolBroker = ReturnType<typeof poolBroker>
