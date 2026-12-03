import type { Service } from '../main/lifecycle.ts'
import { ledgerIntake } from './https-intake.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import {
  account,
  actions,
  bridgeHost,
  data,
  fields,
  height,
  operation,
  prefix,
  requireBridge,
  type Action,
  type LedgerBridge,
} from './protocol.ts'
import { validMailbox } from '../recovery-mail/proof.ts'
import { decodeMessage, encodeMessage, type Identity } from './tls.ts'

type Observations = Pick<LedgerBridge, 'enrollment' | 'stageInbox'>
type Mutations = Omit<LedgerBridge, keyof Observations>

function scopedBody(
  input: unknown,
  generation: bigint,
  names: string[],
  signal: AbortSignal,
) {
  const b = fields(input, ['generation', ...names])
  requireBridge(height(b.generation) === generation)
  signal.throwIfAborted()
  return b
}

async function dispatchPromotion(
  signing: Mutations,
  generation: bigint,
  action: 'promotion-sponsor' | 'promotion-sealed' | 'owner-prepare' | 'owner-commit',
  input: unknown,
  signal: AbortSignal,
) {
  if (action === 'promotion-sponsor') {
    const b = scopedBody(input, generation, ['id', 'claim', 'sender', 'evidence'], signal)
    return signing.promotionSponsor(
      operation(b.id),
      operation(b.claim),
      data(b.sender, 1, 8192),
      b.evidence,
      signal,
    )
  }

  if (action === 'promotion-sealed') {
    const b = scopedBody(input, generation, ['id', 'claim', 'digest'], signal)
    return signing.promotionSealed(operation(b.id), operation(b.claim), data(b.digest, 32), signal)
  }

  const b = scopedBody(input, generation, ['hash', 'block'], signal)
  const hash = data(b.hash, 32)
  const block = data(b.block, 32)

  if (action === 'owner-commit') return signing.commitOwner(hash, block, signal)

  await signing.prepareOwner(hash, block, signal)
  return null
}

async function dispatchSigning(
  signing: Mutations,
  generation: bigint,
  action: Exclude<Action, 'stage-inbox' | 'enrollment'>,
  input: unknown,
  signal: AbortSignal,
) {
  switch (action) {
    case 'policy': {
      const b = scopedBody(input, generation, ['wallet'], signal)
      return signing.reviewPolicy(account(b.wallet), signal)
    }
    case 'deployment':
      scopedBody(input, generation, [], signal)
      return signing.deployment(signal)
    case 'sponsor': {
      const b = scopedBody(
        input,
        generation,
        ['id', 'claimId', 'senderSignature', 'evidence'],
        signal,
      )
      const claimId = b.claimId === null ? null : operation(b.claimId)
      return signing.sponsor(
        operation(b.id),
        claimId,
        data(b.senderSignature, 1, 8192),
        b.evidence,
        signal,
      )
    }
    case 'promotion-sponsor':
    case 'promotion-sealed':
    case 'owner-prepare':
    case 'owner-commit':
      return dispatchPromotion(signing, generation, action, input, signal)
    case 'sealed': {
      const b = scopedBody(input, generation, ['id', 'claimId', 'intent'], signal)
      return signing.sealed(
        operation(b.id),
        b.claimId === null ? null : operation(b.claimId),
        data(b.intent, 32),
        signal,
      )
    }
    case 'deliver': {
      const b = scopedBody(input, generation, ['hash'], signal)
      return signing.deliver(data(b.hash, 32), signal)
    }
    case 'activate': {
      const b = scopedBody(input, generation, ['hash'], signal)
      await signing.activate(data(b.hash, 32), signal)
      return null
    }
  }
}

async function dispatch(
  ledger: Observations,
  signing: Mutations | null,
  generation: bigint,
  action: Action,
  input: unknown,
  signal: AbortSignal,
) {
  if (action === 'stage-inbox') {
    const b = scopedBody(input, generation, ['id', 'bridgeId', 'wallet', 'inbox', 'digest'], signal)
    requireBridge(typeof b.digest === 'string')
    requireBridge(/^[a-f0-9]{64}$/.test(b.digest))
    requireBridge(typeof b.inbox === 'string')
    requireBridge(validMailbox(b.inbox))
    await ledger.stageInbox(
      {
        id: operation(b.id),
        bridgeId: operation(b.bridgeId),
        wallet: account(b.wallet),
        inbox: b.inbox,
        digest: b.digest,
      },
      signal,
    )
    return null
  }

  if (action === 'enrollment') {
    const b = scopedBody(input, generation, ['wallet'], signal)
    return ledger.enrollment(account(b.wallet), generation, signal)
  }

  requireBridge(signing)
  return dispatchSigning(signing, generation, action, input, signal)
}

// Production supplies only complete frames from the authenticated intake. In-process callers
// can deliver the same requests without constructing a TLS socket or choosing a real runtime.
export function ledgerService(
  generation: bigint,
  ledger: Observations,
  signing: Mutations | null,
): Pick<Service, 'fetch'> {
  requireBridge(generation > 0n)
  return {
    async fetch(request) {
      try {
        const audience = request.headers.get('x-recovery-audience')
        const action = actions.find((name) => audience === bridgeHost + prefix + name)
        requireBridge(action)
        requireBridge(request.method === 'POST')
        requireBridge(request.url === 'https://' + audience)
        const input = decodeMessage(new Uint8Array(await request.arrayBuffer()))
        const result = await dispatch(ledger, signing, generation, action, input, request.signal)
        request.signal.throwIfAborted()
        return new Response(encodeMessage(result))
      } catch {
        return new Response(null, { status: 403 })
      }
    },
  }
}

export function ledgerListener(
  identity: Identity,
  generation: bigint,
  ledger: Observations,
  signing: Mutations | null,
  scheduler: Runtime['scheduler'],
) {
  return ledgerIntake(identity, scheduler, ledgerService(generation, ledger, signing).fetch)
}
