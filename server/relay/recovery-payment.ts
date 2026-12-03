import { AccountConfig, SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import { decodeFunctionData, encodeFunctionData, isAddressEqual, type Address } from 'viem'
import { Abis, Addresses } from 'viem/tempo'
import { chainSnapshot, type Client } from '../../chain/deploy/network.ts'
import { chainId } from '../../chain/protocol.ts'
import {
  enrollment,
  replacement,
  replacedConfig,
  type Owners,
  type LimitedKey,
  type Window,
} from '../../chain/recovery/plan.ts'
import { verifyConfig, verifyLimitedKey } from '../../chain/recovery/state.ts'
import { verifyLimitedSignature, verifyOwners } from '../../chain/recovery/verify.ts'
import type { Clock } from '../../shared/runtime/index.ts'
import { checkPasskey } from './passkey.ts'
import { requirePolicy, type Policy, type Review } from './prepare.ts'

// The service loads these identities from its credential registry and finalized recovery journal.
// Unavailable or ambiguous state must throw, not return primitive. No HTTP fields select a role.
export type WalletAuthority =
  | { phase: 'primitive' }
  | { phase: 'enrolled'; owners: Owners }
  | { phase: 'limited'; owners: Owners; grant: LimitedKey; replacementWindow: Window }
  | { phase: 'promoted'; owners: Owners; grant: LimitedKey }

export function dailyOwner(state: Exclude<WalletAuthority, { phase: 'primitive' }>) {
  if (state.phase === 'enrolled')
    return { key: state.owners.a, config: enrollment(state.owners).config }

  requirePolicy(state.phase === 'promoted', 'No daily owner during limited access')
  const nextConfig = replacedConfig(state.owners)
  return { key: state.grant.b, config: promotedConfig(nextConfig, state.grant.b) }
}

export function promotedConfig(current: AccountConfig.Config, b: Address) {
  return AccountConfig.update(current, {
    owners: [...current.owners, { owner: b, weight: 2 }],
    threshold: 2,
  })
}

export interface PaymentAuthority {
  client: Client
  clock: Pick<Clock, 'now'>
  load(account: Address): Promise<WalletAuthority>
}

export async function checkPaymentAuthority(
  { client, clock, load }: PaymentAuthority,
  envelope: TxEnvelopeTempo.TxEnvelopeTempo,
  review: Review,
  policy: Policy,
) {
  const account = review.transaction.from
  requirePolicy(policy.chainId === chainId && envelope.chainId === chainId, 'Wrong chain')
  const [head, state] = await Promise.all([chainSnapshot(client, clock), load(account)])
  const block = head.number
  const payload = TxEnvelopeTempo.getSignPayload(envelope)
  const signature = envelope.signature

  if (state.phase === 'primitive') {
    checkPasskey(signature, account, payload, policy)
    return verifyConfig(client, account, block, null)
  }

  requirePolicy(isAddressEqual(state.owners.a, account), 'Wallet registry mismatch')

  if (state.phase === 'enrolled' || state.phase === 'promoted') {
    const { key, config } = dailyOwner(state)
    requirePolicy(
      signature?.type === 'configurable' &&
        isAddressEqual(signature.account, account) &&
        AccountConfig.getCommitment(config) === AccountConfig.getCommitment(signature.config) &&
        signature.signatures.length === 1,
      'Expected the current daily owner',
    )
    const digest = AccountConfig.getSignPayload({ account, config, payload })
    checkPasskey(signature.signatures[0], key, digest, policy)
    await verifyConfig(client, account, block, config)
    requirePolicy(
      await verifyOwners(client, account, payload, signature, block),
      'Invalid daily owner approval',
    )
    return
  }

  requirePolicy(state.phase === 'limited', 'Unsupported wallet authority')
  return verifyLimitedSpend(client, head, state, envelope, review, policy)
}

async function verifyLimitedSpend(
  client: Client,
  head: Awaited<ReturnType<typeof chainSnapshot>>,
  state: Extract<WalletAuthority, { phase: 'limited' }>,
  envelope: TxEnvelopeTempo.TxEnvelopeTempo,
  review: Review,
  policy: Policy,
) {
  const { signature } = envelope
  const account = review.transaction.from
  const block = head.number
  const { grant, replacementWindow } = state
  const plan = replacement(state.owners, grant, replacementWindow)
  requirePolicy(
    review.payment === 'sponsor' &&
      signature?.type === 'keychain' &&
      isAddressEqual(grant.token, policy.token) &&
      head.timestamp < plan.expiry &&
      BigInt(review.transaction.validBefore) <= plan.expiry,
    'Invalid limited transfer window or payer',
  )
  const units = limitedTransfer(review, grant.token)
  const [remaining] = await client.readContract({
    address: Addresses.accountKeychain,
    abi: Abis.accountKeychain,
    functionName: 'getRemainingLimitWithPeriod',
    args: [account, grant.b, grant.token],
    blockNumber: block,
  })
  requirePolicy(units <= remaining && remaining <= grant.capUnits, 'Insufficient B allowance')
  checkPasskey(
    signature.inner,
    grant.b,
    TxEnvelopeTempo.getSignPayload(envelope, { from: account }),
    policy,
  )
  await Promise.all([
    verifyConfig(client, account, block, plan.nextConfig),
    verifyLimitedKey(client, account, grant, plan.expiry, remaining, block),
    verifyLimitedSignature(
      client,
      account,
      grant.b,
      TxEnvelopeTempo.getSignPayload(envelope),
      SignatureEnvelope.serialize(signature),
      block,
    ),
  ])
}

function limitedTransfer(review: Review, token: Address) {
  const [call] = review.transaction.calls
  requirePolicy(
    review.transaction.calls.length === 1 &&
      call &&
      isAddressEqual(call.to, token) &&
      call.value === 0n,
    'Only one demoUSD transfer permitted',
  )
  const decoded = decodeFunctionData({ abi: Abis.tip20, data: call.data })
  requirePolicy(decoded.functionName === 'transfer', 'Only plain transfers permitted')
  const [recipient, units] = decoded.args
  requirePolicy(
    units > 0n &&
      isAddressEqual(recipient, review.receiver) &&
      encodeFunctionData({
        abi: Abis.tip20,
        functionName: 'transfer',
        args: [recipient, units],
      }) === call.data,
    'Noncanonical limited transfer',
  )
  return units
}
