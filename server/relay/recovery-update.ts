import { Address as OxAddress, Secp256k1 } from 'ox'
import { AccountConfig, SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import { isAddressEqual, keccak256, stringToHex, zeroHash, type Address, type Hex } from 'viem'
import { Actions } from 'viem/tempo'
import { chainId } from '../../chain/protocol.ts'
import { chainSnapshot, type Client } from '../../chain/deploy/network.ts'
import { recoveryApproval } from '../../chain/recovery/approvals.ts'
import {
  enrollment,
  prepareReplacement,
  replacement,
  recoveryPeriod,
  type Owners,
  type FeeTerms,
  type Window,
  type LimitedKey,
} from '../../chain/recovery/plan.ts'
import { verifyConfig, verifyLimitedKey } from '../../chain/recovery/state.ts'
import { replacementInclusion } from '../../chain/recovery/promotion.ts'
import { reviewReplacementAt } from '../../chain/recovery/review.ts'
import { verifyOwners } from '../../chain/recovery/verify.ts'
import type { VerifiedRecoveryCredential } from '../../shared/protocol/recovery-credential.ts'
import type { Clock } from '../../shared/runtime/index.ts'
import { feeCeiling } from '../submission/fees.ts'
import { checkPasskey } from './passkey.ts'
import type { PromotionIntent } from '../../chain/recovery/promotion.ts'
import { promotedConfig } from './recovery-payment.ts'
import { checkConfig, requirePolicy, type Policy } from './prepare.ts'

// Only the authorized journal supplies work. The request can supply signatures, never a plan.
// Legacy signed journals include historyFrom in the digest; it is not an authority check.
export interface RecoveryWallet {
  owners: Owners
  historyFrom?: bigint
  policyVersion: string
}
export type RecoveryPurpose =
  | { kind: 'enroll' }
  | { kind: 'replace'; grant: LimitedKey }
  | {
      kind: 'promote'
      grant: LimitedKey
      originalWindow: Window
      replacementBlock: bigint
      replacementHash: Hex
    }

export interface RecoveryUpdate {
  id: string
  wallet: RecoveryWallet
  purpose: RecoveryPurpose
  window: Window
  fee: FeeTerms
  sponsor: Address
}
export interface LockedUpdate {
  update: RecoveryUpdate
  reviewed: Hex
  replayContext: string
  possession: VerifiedRecoveryCredential
}
export type UpdateApprovals = { a: Hex } | { h: Hex; c: Hex }

// Bind under the journal's operation and wallet nonce lock. Reserve the fee budget and consume
// the one-shot approval in the same commit as bytes/hash. Never broadcast from this callback.
export interface RecoveryBinding {
  bindOnce(
    id: string,
    build: (work: LockedUpdate) => Promise<{ bytes: Hex; hash: Hex }>,
  ): Promise<Hex>
}

export function updatePlan(u: RecoveryUpdate) {
  const { owners } = u.wallet
  const initial = enrollment(owners)
  const { purpose, window, fee } = u
  const envelope = (calls: TxEnvelopeTempo.TxEnvelopeTempo['calls']) =>
    TxEnvelopeTempo.from({
      chainId,
      nonceKey: 0n,
      nonce: fee.nonce,
      gas: fee.gas,
      maxFeePerGas: fee.maxFeePerGas,
      maxPriorityFeePerGas: fee.maxPriorityFeePerGas,
      feeToken: fee.feeToken,
      validAfter: window.validAfter,
      validBefore: window.validBefore,
      feePayerSignature: null,
      calls,
    })

  if (purpose.kind === 'enroll') {
    return { current: null, next: initial.config, transaction: envelope([initial.call]) }
  }

  if (purpose.kind === 'replace') {
    const plan = prepareReplacement(owners, purpose.grant, window, fee)
    return { current: plan.currentConfig, next: plan.nextConfig, transaction: plan.transaction }
  }

  requirePolicy(purpose.kind === 'promote', 'Unsupported recovery purpose')
  const current = replacement(owners, purpose.grant, purpose.originalWindow).nextConfig
  const next = promotedConfig(current, purpose.grant.b)
  const { to, data } = Actions.accounts.updateConfig.call({
    currentConfig: current,
    nextConfig: next,
  })

  // Never sign the old config-only promotion. Adding B as an owner and retiring its restricted
  // key are atomic. This sequential-lane review is not interchangeable with a journal claim.
  const revoke = Actions.accessKey.revoke.call({ accessKey: purpose.grant.b })
  return {
    current,
    next,
    transaction: envelope([
      { to: revoke.to, data: revoke.data },
      { to, data },
    ]),
  }
}

// A sponsored Tempo sender signature does not cover fee token or sponsor. The possession
// ceremony binds those fields separately along with the journal's one-shot operation ID.
export function updateIntent(u: RecoveryUpdate, plan = updatePlan(u)) {
  const { a, h, c } = u.wallet.owners
  return keccak256(
    stringToHex(
      JSON.stringify([
        'demoUSD/recovery-sponsor/v1',
        u.id,
        u.purpose.kind,
        u.wallet.policyVersion,
        ...(u.wallet.historyFrom === undefined ? [] : [String(u.wallet.historyFrom)]),
        a.toLowerCase(),
        h.toLowerCase(),
        c.toLowerCase(),
        u.sponsor.toLowerCase(),
        u.fee.feeToken.toLowerCase(),
        AccountConfig.getCommitment(plan.next),
        u.purpose.kind === 'promote'
          ? [
              u.purpose.replacementHash,
              u.purpose.replacementBlock.toString(),
              u.purpose.originalWindow.validAfter,
              u.purpose.originalWindow.validBefore,
              u.purpose.grant.capUnits.toString(),
              u.purpose.grant.token.toLowerCase(),
            ]
          : (u.window.recoveryPeriodSeconds ?? null),
        TxEnvelopeTempo.serialize(plan.transaction).toLowerCase(),
      ]),
    ),
  )
}

function checkWindowAndFee(window: Window, fee: FeeTerms, p: Policy) {
  requirePolicy(Number.isSafeInteger(window.validAfter), 'Recovery fee or window exceeds policy')
  requirePolicy(Number.isSafeInteger(window.validBefore), 'Recovery fee or window exceeds policy')
  requirePolicy(window.validAfter > 0, 'Recovery fee or window exceeds policy')
  const duration = window.validBefore - window.validAfter
  requirePolicy(duration <= p.quoteSeconds, 'Recovery fee or window exceeds policy')
  requirePolicy(duration >= p.minSigningSeconds, 'Recovery fee or window exceeds policy')
  requirePolicy(fee.nonce >= 0n, 'Recovery fee or window exceeds policy')
  requirePolicy(fee.nonce < 2n ** 64n, 'Recovery fee or window exceeds policy')
  requirePolicy(fee.gas <= p.gasLimit, 'Recovery fee or window exceeds policy')
  requirePolicy(fee.maxFeePerGas <= p.feePerGasLimit, 'Recovery fee or window exceeds policy')
  requirePolicy(fee.maxPriorityFeePerGas >= 0n, 'Recovery fee or window exceeds policy')
  requirePolicy(
    fee.maxPriorityFeePerGas <= p.priorityLimit,
    'Recovery fee or window exceeds policy',
  )
  requirePolicy(
    fee.maxPriorityFeePerGas <= fee.maxFeePerGas,
    'Recovery fee or window exceeds policy',
  )
  requirePolicy(
    feeCeiling(fee.gas, fee.maxFeePerGas) <= p.perOperation,
    'Recovery fee or window exceeds policy',
  )
}

function checkPossession(
  work: LockedUpdate,
  id: string,
  p: Policy,
  plan: Plan,
  role: 'H' | 'B',
  key: Address,
) {
  const { update: u, possession: proof } = work
  const intent = updateIntent(u, plan)
  const expectedCommitment = plan.current ? AccountConfig.getCommitment(plan.current) : zeroHash
  requirePolicy(work.reviewed === intent, 'Missing purpose-bound possession')
  requirePolicy(proof.intent === intent, 'Missing purpose-bound possession')
  requirePolicy(proof.operationId === id, 'Missing purpose-bound possession')
  requirePolicy(proof.replayContext === work.replayContext, 'Missing purpose-bound possession')
  requirePolicy(
    proof.wallet === u.wallet.owners.a.toLowerCase(),
    'Missing purpose-bound possession',
  )
  requirePolicy(proof.configCommitment === expectedCommitment, 'Missing purpose-bound possession')
  requirePolicy(proof.kind === 'possession-verified', 'Missing purpose-bound possession')
  requirePolicy(proof.role === role, 'Missing purpose-bound possession')
  requirePolicy(proof.credential.rpId === p.rpId, 'Missing purpose-bound possession')
  requirePolicy(proof.credential.address === key.toLowerCase(), 'Missing purpose-bound possession')
}

function checkWork(work: LockedUpdate, id: string, p: Policy, sponsor: Address, cap: bigint) {
  const { update: u } = work
  const { owners } = u.wallet
  const { fee, window, purpose } = u
  const role = purpose.kind === 'enroll' ? 'H' : 'B'
  const key = purpose.kind === 'enroll' ? owners.h : purpose.grant.b
  const identities = [owners.a, owners.h, owners.c, sponsor]

  if (purpose.kind !== 'enroll') {
    identities.push(purpose.grant.b)
    requirePolicy(
      isAddressEqual(purpose.grant.token, p.token),
      'Unexpected limited budget or token',
    )
    requirePolicy(purpose.grant.capUnits === cap, 'Unexpected limited budget or token')
  }

  requirePolicy(
    new Set(identities.map((a) => a.toLowerCase())).size === identities.length,
    'Recovery identities overlap',
  )
  requirePolicy(id === u.id, 'Recovery deployment mismatch')
  requirePolicy(isAddressEqual(sponsor, u.sponsor), 'Recovery deployment mismatch')
  requirePolicy(p.chainId === chainId, 'Recovery deployment mismatch')
  requirePolicy(isAddressEqual(fee.feeToken, p.token), 'Recovery deployment mismatch')
  checkWindowAndFee(window, fee, p)
  const plan = updatePlan(u)
  checkPossession(work, id, p, plan, role, key)
  return plan
}

export interface RecoveryPins {
  sponsor: Address
  cap: bigint
  policyVersion: string

  // Current enrolled identities, or the approved setup ceremony's verified targets.
  // C is the public identity of the provisioned cosigner; this port cannot request a signature.
  wallet(account: Address): Promise<RecoveryWallet>
}

type Plan = ReturnType<typeof updatePlan>
type Time = Pick<Clock, 'now'>

async function preflight(
  client: Client,
  clock: Time,
  pins: RecoveryPins,
  u: RecoveryUpdate,
  plan: Plan,
) {
  const { owners } = u.wallet
  const pinned = await pins.wallet(owners.a)
  requirePolicy(isAddressEqual(pinned.owners.a, owners.a), 'Recovery enrollment or policy changed')
  requirePolicy(isAddressEqual(pinned.owners.h, owners.h), 'Recovery enrollment or policy changed')
  requirePolicy(isAddressEqual(pinned.owners.c, owners.c), 'Recovery enrollment or policy changed')
  requirePolicy(
    pinned.policyVersion === u.wallet.policyVersion,
    'Recovery enrollment or policy changed',
  )
  requirePolicy(
    pins.policyVersion === u.wallet.policyVersion,
    'Recovery enrollment or policy changed',
  )
  const head = await chainSnapshot(client, clock)
  requirePolicy(BigInt(u.window.validAfter) <= head.timestamp, 'Outside recovery window')
  requirePolicy(BigInt(u.window.validBefore) > head.timestamp, 'Outside recovery window')
  const blockNumber = head.number

  if (u.purpose.kind === 'replace') {
    const checked = await reviewReplacementAt(
      client,
      head,
      owners,
      u.purpose.grant,
      u.window,
      u.fee,
    )
    requirePolicy(
      checked.payload === TxEnvelopeTempo.getSignPayload(plan.transaction),
      'Replacement review changed',
    )
  } else {
    const [nonce] = await Promise.all([
      client.getTransactionCount({ address: owners.a, blockNumber }),
      verifyConfig(client, owners.a, blockNumber, plan.current),
    ])
    requirePolicy(BigInt(nonce) === u.fee.nonce, 'Stale recovery nonce')
  }

  if (u.purpose.kind === 'promote') {
    await verifyPromotion(client, u, blockNumber, u.purpose)
  }

  requirePolicy((await client.getBlock({ blockNumber })).hash === head.hash, 'Review head changed')
  return blockNumber
}

async function verifyPromotion(
  client: Client,
  u: RecoveryUpdate,
  blockNumber: bigint,
  purpose: Extract<RecoveryPurpose, { kind: 'promote' }>,
) {
  const { owners } = u.wallet
  requirePolicy(purpose.replacementBlock <= blockNumber, 'Replacement not finalized')
  const { grant, replacementBlock, replacementHash, originalWindow } = purpose
  const { expiry } = replacement(owners, grant, originalWindow)
  const replaced = await replacementInclusion(
    client,
    blockNumber,
    replacementHash,
    owners,
    grant,
    expiry,
    originalWindow.recoveryPeriodSeconds,
  )
  requirePolicy(replaced.number === replacementBlock, 'Wrong replacement inclusion block')
  const delay = BigInt(recoveryPeriod(originalWindow.recoveryPeriodSeconds))
  requirePolicy(
    BigInt(u.window.validAfter) >= replaced.timestamp + delay,
    'Recovery period not complete',
  )
  requirePolicy(BigInt(u.window.validAfter) >= expiry, 'Recovery period not complete')
  await verifyLimitedKey(client, owners.a, grant, expiry, null, blockNumber)
}

async function approve(
  client: Client,
  p: Policy,
  owners: Owners,
  plan: Plan,
  blockNumber: bigint,
  approvals: UpdateApprovals,
) {
  const payload = TxEnvelopeTempo.getSignPayload(plan.transaction)
  let signature

  if (plan.current) {
    requirePolicy(Object.keys(approvals).length === 2, 'Expected exactly H+C')
    requirePolicy(Object.hasOwn(approvals, 'h'), 'Expected exactly H+C')
    requirePolicy(Object.hasOwn(approvals, 'c'), 'Expected exactly H+C')
    requirePolicy('h' in approvals, 'Expected exactly H+C')
    requirePolicy('c' in approvals, 'Expected exactly H+C')
    signature = recoveryApproval(owners, plan.current, payload, approvals, p)
    const h = signature.signatures.find((sig) => sig.type === 'webAuthn')
    checkPasskey(
      h,
      owners.h,
      AccountConfig.getSignPayload({ account: owners.a, config: plan.current, payload }),
      p,
    )
    requirePolicy(
      await verifyOwners(client, owners.a, payload, signature, blockNumber),
      'H+C did not authorize update',
    )
  } else {
    requirePolicy('a' in approvals, 'Expected only A')
    requirePolicy(!('h' in approvals), 'Expected only A')
    requirePolicy(!('c' in approvals), 'Expected only A')
    requirePolicy(approvals.a.length <= 2802, 'Expected only A')
    signature = SignatureEnvelope.from(approvals.a)
    checkPasskey(signature, owners.a, payload, p)
  }

  return signature
}

function seal(
  feeKey: Hex,
  owners: Owners,
  plan: Plan,
  signature: SignatureEnvelope.SignatureEnvelope,
) {
  const payload = TxEnvelopeTempo.getSignPayload(plan.transaction)
  const feePayerSignature = Secp256k1.sign({
    privateKey: feeKey,
    payload: TxEnvelopeTempo.getFeePayerSignPayload(plan.transaction, { sender: owners.a }),
  })
  const bytes = TxEnvelopeTempo.serialize(plan.transaction, {
    signature,
    feePayerSignature,
  }).toLowerCase() as `0x76${string}`
  const final = TxEnvelopeTempo.deserialize(bytes)
  requirePolicy(bytes.length <= 32770, 'Recovery action changed')
  requirePolicy(final.from, 'Recovery action changed')
  requirePolicy(isAddressEqual(final.from, owners.a), 'Recovery action changed')
  requirePolicy(final.signature, 'Recovery action changed')
  requirePolicy(
    SignatureEnvelope.serialize(final.signature).toLowerCase() ===
      SignatureEnvelope.serialize(signature).toLowerCase(),
    'Recovery action changed',
  )
  requirePolicy(TxEnvelopeTempo.getSignPayload(final) === payload, 'Recovery action changed')
  return { bytes, hash: keccak256(bytes) }
}

// The promotion journal owns its one-shot nonce lane and revoke-then-update packet. Do not
// rebuild that review through updatePlan or substitute a signature on another recovery update.
export function checkPromotionPolicy(intent: PromotionIntent, policy: Policy, origin: string) {
  checkConfig(policy)
  const { fee, window } = intent
  const seconds = window.validBefore - window.validAfter
  requirePolicy(policy.chainId === chainId, 'Promotion exceeds current sponsor policy')
  requirePolicy(policy.origin === origin, 'Promotion exceeds current sponsor policy')
  requirePolicy(
    policy.rpId === new URL(origin).hostname,
    'Promotion exceeds current sponsor policy',
  )
  requirePolicy(
    isAddressEqual(policy.token, fee.feeToken),
    'Promotion exceeds current sponsor policy',
  )
  requirePolicy(seconds >= policy.minSigningSeconds, 'Promotion exceeds current sponsor policy')
  requirePolicy(seconds <= policy.quoteSeconds, 'Promotion exceeds current sponsor policy')
  requirePolicy(fee.gas <= policy.gasLimit, 'Promotion exceeds current sponsor policy')
  requirePolicy(
    fee.maxFeePerGas <= policy.feePerGasLimit,
    'Promotion exceeds current sponsor policy',
  )
  requirePolicy(
    fee.maxPriorityFeePerGas <= policy.priorityLimit,
    'Promotion exceeds current sponsor policy',
  )
  requirePolicy(
    feeCeiling(fee.gas, fee.maxFeePerGas) <= policy.perOperation,
    'Promotion exceeds current sponsor policy',
  )
}

export function recoverySponsor(
  client: Client,
  clock: Time,
  p: Policy,
  pins: RecoveryPins,
  feeKey: Hex,
  journal: RecoveryBinding,
) {
  const { sponsor, cap } = pins
  const feeAddress = OxAddress.fromPublicKey(Secp256k1.getPublicKey({ privateKey: feeKey }))
  requirePolicy(cap > 0n, 'Invalid recovery sponsor')
  requirePolicy(cap < 2n ** 128n, 'Invalid recovery sponsor')
  requirePolicy(isAddressEqual(feeAddress, sponsor), 'Invalid recovery sponsor')
  let active = 0
  return async (id: string, approvals: UpdateApprovals) => {
    requirePolicy(active < 8, 'Recovery sponsor busy')
    active++

    try {
      return await journal.bindOnce(id, async (work) => {
        try {
          const plan = checkWork(work, id, p, sponsor, cap)
          const { wallet, window } = work.update
          const block = await preflight(client, clock, pins, work.update, plan)
          const signature = await approve(client, p, wallet.owners, plan, block, approvals)
          const now = Math.floor(clock.now() / 1000)
          requirePolicy(now >= window.validAfter, 'Recovery review expiring')
          requirePolicy(now + p.minSigningSeconds <= window.validBefore, 'Recovery review expiring')
          return seal(feeKey, wallet.owners, plan, signature)
        } catch {
          throw new Error('Rejected recovery sponsorship')
        }
      })
    } finally {
      active--
    }
  }
}
