import {
  BrokerBusy,
  BrokerRefusedInvoke,
  parseBrokerReply,
  parseBrokerRequest,
  type BrokerAction,
  type BrokerInvoke,
  type BrokerReply,
} from './contract.ts'

/** Broker calls one app process makes at once; more are answered `unsent` without a call. */
export const maxCallsInFlight = 2

/**
 * The serving app's only pool funding capability. `fund` asks the isolated broker to carry out
 * the fixed Fee AMM top-up for a reviewed, confirmed request ID; `status` never starts one, and
 * reports `refused` at stage `absent` for an ID the broker never accepted.
 * Both send the request ID alone and are safe to repeat: the broker signs at most once per ID
 * and reconciles every repeat from its own journal and the chain.
 *
 * The reply is always truthful. A call that certainly did not run the broker (busy, relay down,
 * invoke refused, or this process already has `maxCallsInFlight` calls open) is `unknown` at
 * stage `unsent`. When the broker may have run but its answer was lost or unreadable, the result
 * is `unknown` at stage `unreachable`. Either way, asking again with the same ID settles it.
 * Service-wide limits (the dashboard's own journal) still apply before `fund` is called; the
 * broker enforces its own as well.
 */
export type PoolFundingCapability = {
  fund(requestId: string): Promise<BrokerReply>
  status(requestId: string): Promise<BrokerReply>
}

/**
 * The capability as a deployment provides it: `available` reports whether this deployment's
 * pinned broker can be reached now (its relay socket and configuration exist for the serving
 * manifest). It never invokes the broker, so the public catalog can ask it on every read.
 */
export type PoolFundingPort = PoolFundingCapability & { available(): Promise<boolean> }

export function poolFundingCapability(invoke: BrokerInvoke): PoolFundingCapability {
  let inFlight = 0

  async function call(requestId: string, action: BrokerAction): Promise<BrokerReply> {

    // A malformed ID is the caller's defect, not a broker outcome.
    const request = parseBrokerRequest({ requestId, action })

    if (inFlight >= maxCallsInFlight)
      return unknown(requestId, 'unsent', 'The pool funding broker is busy; ask again shortly')

    inFlight++
    let text: string

    try {
      text = await invoke(JSON.stringify(request))
    } catch (error) {
      if (error instanceof BrokerBusy)
        return unknown(requestId, 'unsent', 'The pool funding broker is busy; ask again shortly')

      if (error instanceof BrokerRefusedInvoke)
        return unknown(requestId, 'unsent', 'The pool funding broker is not reachable from here')

      return unknown(
        requestId,
        'unreachable',
        'The pool funding broker did not answer; outcome unknown',
      )
    } finally {
      inFlight--
    }

    if (inFlight < 0) throw new Error('Pool funding invariant: calls in flight went negative')

    try {
      return parseBrokerReply(text, requestId)
    } catch {
      return unknown(requestId, 'unreachable', 'The pool funding broker answered unexpectedly')
    }
  }

  return {
    fund: (requestId) => call(requestId, 'fund'),
    status: (requestId) => call(requestId, 'status'),
  }
}

function unknown(requestId: string, stage: 'unsent' | 'unreachable', notice: string): BrokerReply {
  return {
    requestId,
    outcome: 'unknown',
    stage,
    notice,
    transaction: null,
    effects: null,
  }
}
