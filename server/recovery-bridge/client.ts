import { Secp256k1, Signature } from 'ox'
import type { Runtime } from '../../shared/runtime/index.ts'
import type { DurableBindings } from '../recovery-runtime/production.ts'
import { readPolicy } from './policy.ts'
import { validMailbox } from '../recovery-mail/proof.ts'
import {
  account,
  data,
  fields,
  height,
  key,
  requireBridge,
  type Action,
  type PublicPins,
} from './protocol.ts'

export { connectLedger } from './https-client.ts'

// This side cannot sign an attestation, talk SQL to the ledger, or choose a private endpoint.
// Require a deployment match before the authority binds its private Unix socket.
export async function ledgerBindings(
  runtime: Runtime,
  expected: PublicPins,
  call: (action: Action, value: object, signal: AbortSignal) => Promise<unknown>,
) {
  const observed = fields(
    await call('deployment', {}, runtime.scheduler.timeout(3000)),
    Object.keys(expected),
  )

  for (const [name, value] of Object.entries(expected)) requireBridge(observed[name] === value)

  const generation = height(expected.generation)
  return {
    async reviewPolicy(wallet, signal) {
      return readPolicy(await call('policy', { wallet }, signal), expected.token)
    },
    async stageInbox(notice, signal) {
      requireBridge((await call('stage-inbox', notice, signal)) === null)
    },
    async enrollment(wallet, epoch, signal) {
      requireBridge(epoch === generation)
      const value = await call('enrollment', { wallet }, signal)

      if (value === null) return null

      const r = fields(value, ['wallet', 'generation', 'daily', 'holder', 'cosigner', 'inbox'])
      requireBridge(r.generation === expected.generation)
      requireBridge(account(r.wallet) === account(wallet))
      requireBridge(account(r.cosigner) === expected.cosigner)
      requireBridge(typeof r.inbox === 'string')
      requireBridge(validMailbox(r.inbox))
      return {
        wallet,
        generation,
        daily: key(r.daily),
        holder: key(r.holder),
        cosigner: expected.cosigner,
        inbox: r.inbox,
      }
    },
    async promotionSponsor(id, claim, sender, evidence, signal) {
      return data(await call('promotion-sponsor', { id, claim, sender, evidence }, signal), 65)
    },
    async promotionSealed(id, claim, digest, signal) {
      const bytes = await call('promotion-sealed', { id, claim, digest }, signal)
      return bytes === null ? null : data(bytes, 1, 16384)
    },
    async prepareOwner(hash, block, signal) {
      requireBridge((await call('owner-prepare', { hash, block }, signal)) === null)
    },
    async commitOwner(hash, block, signal) {
      return data(await call('owner-commit', { hash, block }, signal), 32)
    },
    async sponsorPacket(input, signal, evidence) {
      requireBridge(input.generation === generation)
      const { id, claimId, senderSignature, feePayload } = input
      const serialized = await call('sponsor', { id, claimId, senderSignature, evidence }, signal)
      const signature = Signature.fromHex(data(serialized, 65))
      requireBridge(
        account(Secp256k1.recoverAddress({ payload: feePayload, signature })) === expected.sponsor,
      )
      return signature
    },
    async sealed(id, claimId, intent, signal) {
      const bytes = await call('sealed', { id, claimId, intent }, signal)
      return bytes === null ? null : data(bytes, 1, 16384)
    },
    async deliver(hash, signal) {
      const block = await call('deliver', { hash }, signal)
      return block === null ? null : data(block, 32)
    },
    async activateLimited(input, signal) {
      requireBridge(input.generation === generation)
      requireBridge((await call('activate', { hash: input.transactionHash }, signal)) === null)
    },
  } satisfies Pick<
    DurableBindings,
    | 'stageInbox'
    | 'enrollment'
    | 'activateLimited'
    | 'sponsorPacket'
    | 'promotionSponsor'
    | 'promotionSealed'
    | 'prepareOwner'
    | 'commitOwner'
    | 'reviewPolicy'
    | 'sealed'
    | 'deliver'
  >
}
