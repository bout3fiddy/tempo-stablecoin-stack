import { Base64, WebAuthnP256 } from 'ox'
import { AccountConfig, SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import {
  encodePacked,
  isAddressEqual,
  keccak256,
  parseEventLogs,
  type Address,
  type Hex,
} from 'viem'
import { Abis, Actions, Addresses } from 'viem/tempo'
import type { Clock } from '../../shared/runtime/index.ts'
import { chainSnapshot, type Client } from '../deploy/network.ts'
import { successfulInclusion } from './inclusion.ts'
import { recoveryApproval } from './approvals.ts'
import {
  prepareReplacement,
  replacement,
  requireRecovery,
  recoveryPeriod,
  type FeeTerms,
  type LimitedKey,
  type Owners,
  type Window,
} from './plan.ts'
import { verifyConfig, verifyRevokedKey } from './state.ts'

// Private service inputs, never an HTTP request DTO. Read original from settled recovery state
// and currentEpoch under the journal fence. Mint intentNonce (32 random bytes) only on an explicit
// new promotion request; neither a timer nor an old recovery approval is a request. Review before
// prompting H/B or invoking C. Recheck the epoch under the fence before releasing signed bytes.
export type PromotionIntent = {
  owners: Owners
  grant: LimitedKey
  original: {
    transactionHash: Hex
    finalizedAt: bigint // Unix seconds of the canonical inclusion block, not submission time.
    expiry: bigint // The original limited key's on-chain expiry, also Unix seconds.
    epoch: number
  }
  replacementWindow?: Window
  currentEpoch: number
  intentNonce: Hex
  window: Window
  fee: Omit<FeeTerms, 'nonce'>
}

export function preparePromotion(intent: PromotionIntent) {
  const { original, currentEpoch, owners, grant, window, fee, intentNonce } = intent
  requireRecovery(Number.isSafeInteger(currentEpoch), 'Promotion enrollment epoch changed')
  requireRecovery(currentEpoch > 0, 'Promotion enrollment epoch changed')
  requireRecovery(currentEpoch === original.epoch, 'Promotion enrollment epoch changed')
  requireRecovery(/^0x[0-9a-f]{64}$/i.test(original.transactionHash), 'Invalid promotion identity')
  requireRecovery(/^0x[0-9a-f]{64}$/i.test(intentNonce), 'Invalid promotion identity')
  const delay = BigInt(recoveryPeriod(intent.replacementWindow?.recoveryPeriodSeconds))
  requireRecovery(
    original.finalizedAt > 0n,
    'Promotion before end of recovery period or limited key expiry',
  )
  requireRecovery(
    original.expiry > 0n,
    'Promotion before end of recovery period or limited key expiry',
  )
  requireRecovery(
    BigInt(window.validAfter) >= original.finalizedAt + delay,
    'Promotion before end of recovery period or limited key expiry',
  )
  requireRecovery(
    BigInt(window.validAfter) >= original.expiry,
    'Promotion before end of recovery period or limited key expiry',
  )

  // Reuse the validated recovery config, identities, sponsored fee and native window schema.
  // Do not copy its calls: the only promotion calls are revocation followed by config update.
  const limited = prepareReplacement(owners, grant, window, { ...fee, nonce: 0n })
  const currentConfig = limited.nextConfig
  const nextConfig = AccountConfig.update(currentConfig, {
    threshold: 2,
    owners: [...currentConfig.owners, { owner: grant.b, weight: 2 }],
  })
  const update = Actions.accounts.updateConfig.call({ currentConfig, nextConfig })
  const revoke = Actions.accessKey.revoke.call({ accessKey: grant.b })

  // A fresh nonce lane binds even identically priced and timed requests to this epoch and intent.
  // Sponsored sender signatures otherwise omit the fee token. Commit to it here as well.
  const nonceKey = BigInt(
    keccak256(
      encodePacked(
        ['string', 'bytes32', 'uint64', 'bytes32', 'address'],
        [
          'demoUSD/promote/v1',
          original.transactionHash,
          BigInt(currentEpoch),
          intentNonce,
          fee.feeToken,
        ],
      ),
    ),
  )
  requireRecovery(nonceKey > 0n, 'Reserved promotion nonce lane')
  requireRecovery(nonceKey < 2n ** 256n - 1n, 'Reserved promotion nonce lane')
  const transaction = TxEnvelopeTempo.from({
    ...limited.transaction,
    nonceKey,
    calls: [
      { to: revoke.to, data: revoke.data },
      { to: update.to, data: update.data },
    ],
  })
  const payload = TxEnvelopeTempo.getSignPayload(transaction)
  const digest = AccountConfig.getSignPayload({ account: owners.a, config: currentConfig, payload })
  const possession = promotionPossessionChallenge(digest)
  return { transaction, payload, digest, possession, currentConfig, nextConfig }
}

function promotionPossessionChallenge(digest: Hex) {
  return keccak256(encodePacked(['string', 'bytes32'], ['demoUSD/promote/B/v1', digest]))
}

// B signs a separate possession challenge, NOT an owner approval or an access-key wrapper.
export function verifyPromotionPossession(
  address: Address,
  digest: Hex,
  proof: Hex,
  relyingParty: { origin: string; rpId: string },
) {
  requireRecovery(typeof relyingParty.rpId === 'string', 'Missing pinned RP')
  requireRecovery(relyingParty.rpId.length > 0, 'Missing pinned RP')
  requireRecovery(typeof relyingParty.origin === 'string', 'Missing pinned RP')
  requireRecovery(relyingParty.origin.length > 0, 'Missing pinned RP')
  const possession = promotionPossessionChallenge(digest)
  requireRecovery(proof.length <= 2 + 2 * AccountConfig.maxOwnerSignatureBytes, 'Oversized B proof')
  const b = SignatureEnvelope.from(proof)
  requireRecovery(b.type === 'webAuthn', 'Expected unwrapped B possession signature')
  const data = JSON.parse(b.metadata.clientDataJSON)
  requireRecovery(
    data.crossOrigin === undefined || data.crossOrigin === false,
    'Invalid promotion B possession proof',
  )
  requireRecovery(data.topOrigin === undefined, 'Invalid promotion B possession proof')
  requireRecovery(
    data.challenge === Base64.fromHex(possession, { url: true, pad: false }),
    'Invalid promotion B possession proof',
  )
  requireRecovery(
    isAddressEqual(
        SignatureEnvelope.extractAddress({ signature: b, payload: possession }),
        address,
      ),
    'Invalid promotion B possession proof',
  )
  requireRecovery(
    WebAuthnP256.verify({
        challenge: possession,
        publicKey: b.publicKey,
        metadata: { ...b.metadata, userVerificationRequired: true },
        signature: b.signature,
        rpId: relyingParty.rpId,
        origin: relyingParty.origin,
      }),
    'Invalid promotion B possession proof',
  )
}

// H signs digest and C signs the same 32 bytes with KMS DIGEST. Rebuild from persisted terms;
// callers cannot inject calldata, another config, a nested key authorization or an extra owner.
export async function authorizePromotion(
  client: Client,
  clock: Pick<Clock, 'now'>,
  intent: PromotionIntent,
  proofs: { b: Hex; h: Hex; c: Hex },
  relyingParty: { origin: string; rpId: string },
) {
  const plan = preparePromotion(intent)
  verifyPromotionPossession(intent.grant.b, plan.digest, proofs.b, relyingParty)
  const signature = recoveryApproval(
    intent.owners,
    plan.currentConfig,
    plan.payload,
    proofs,
    relyingParty,
  )
  const reviewed = await reviewPromotion(client, clock, intent)
  requireRecovery(reviewed.digest === plan.digest, 'Promotion intent changed during review')
  return { ...reviewed, signature }
}

// Bind the original successful replacement to its exact native actions. Looking up this
// transaction and its inclusion block requires no historical contract state or grant inventory.
// recoveryPeriodSeconds is the period frozen in the reviewed replacement; absent means legacy.
export async function replacementInclusion(
  client: Client,
  head: bigint,
  hash: Hex,
  owners: Owners,
  grant: LimitedKey,
  expiry: bigint,
  recoveryPeriodSeconds: number | undefined,
) {
  const [{ receipt, block }, tx] = await Promise.all([
    successfulInclusion(client, head, hash),
    client.getTransaction({ hash }),
  ])
  requireRecovery(isAddressEqual(receipt.from, owners.a), 'Original finalized recovery mismatch')
  requireRecovery(tx.type === 'tempo', 'Original finalized recovery mismatch')
  requireRecovery(tx.hash === hash, 'Original finalized recovery mismatch')
  requireRecovery(tx.blockHash === block.hash, 'Original finalized recovery mismatch')
  requireRecovery(isAddressEqual(tx.from, owners.a), 'Original finalized recovery mismatch')
  requireRecovery(!tx.keyAuthorization, 'Original finalized recovery mismatch')
  requireRecovery(!tx.authorizationList?.length, 'Original finalized recovery mismatch')
  requireRecovery(tx.validAfter, 'Original finalized recovery mismatch')
  requireRecovery(tx.validBefore, 'Original finalized recovery mismatch')
  requireRecovery(BigInt(tx.validAfter) <= block.timestamp, 'Original finalized recovery mismatch')
  requireRecovery(block.timestamp < BigInt(tx.validBefore), 'Original finalized recovery mismatch')
  const plan = replacement(owners, grant, {
    validAfter: tx.validAfter,
    validBefore: tx.validBefore,
    ...(recoveryPeriodSeconds !== undefined && {
      recoveryPeriodSeconds: recoveryPeriod(recoveryPeriodSeconds),
    }),
  })
  requireRecovery(plan.expiry === expiry, 'Original signed replacement actions differ')
  requireRecovery(
    tx.calls.length === plan.calls.length,
    'Original signed replacement actions differ',
  )
  requireRecovery(
    plan.calls.every((call, i) => {
        const actual = tx.calls[i]
        return (
          actual?.to &&
          isAddressEqual(call.to, actual.to) &&
          call.data === actual.data &&
          (actual.value ?? 0n) === 0n
        )
      }),
    'Original signed replacement actions differ',
  )
  return block
}

async function verifyAnchor(client: Client, intent: PromotionIntent, head: bigint) {
  const { transactionHash, expiry, finalizedAt } = intent.original
  const block = await replacementInclusion(
    client,
    head,
    transactionHash,
    intent.owners,
    intent.grant,
    expiry,
    intent.replacementWindow?.recoveryPeriodSeconds,
  )
  requireRecovery(block.timestamp === finalizedAt, 'Original finalized recovery mismatch')
}

export async function reviewPromotion(
  client: Client,
  clock: Pick<Clock, 'now'>,
  intent: PromotionIntent,
) {
  const plan = preparePromotion(intent)
  const head = await chainSnapshot(client, clock)
  const blockNumber = head.number
  const account = intent.owners.a
  requireRecovery(
    head.timestamp >= BigInt(intent.window.validAfter),
    'Promotion review outside native window',
  )
  requireRecovery(
    head.timestamp < BigInt(intent.window.validBefore),
    'Promotion review outside native window',
  )
  const read = {
    address: Addresses.accountKeychain,
    abi: Abis.accountKeychain,
    args: [account, intent.grant.b],
    blockNumber,
  } as const
  const [nonce, key, admin] = await Promise.all([
    Actions.nonce.getNonce(client, { account, nonceKey: plan.transaction.nonceKey, blockNumber }),
    client.readContract({ ...read, functionName: 'getKey' }),
    client.readContract({ ...read, functionName: 'isAdminKey' }),
    verifyAnchor(client, intent, blockNumber),
    verifyConfig(client, account, blockNumber, plan.currentConfig),
  ])
  requireRecovery(nonce === 0n, 'Expected unused intent and expired limited B')
  requireRecovery(!admin, 'Expected unused intent and expired limited B')
  requireRecovery(!key.isRevoked, 'Expected unused intent and expired limited B')
  requireRecovery(key.enforceLimits, 'Expected unused intent and expired limited B')
  requireRecovery(
    isAddressEqual(key.keyId, intent.grant.b),
    'Expected unused intent and expired limited B',
  )
  requireRecovery(key.signatureType === 2, 'Expected unused intent and expired limited B')
  requireRecovery(
    key.expiry === intent.original.expiry,
    'Expected unused intent and expired limited B',
  )
  requireRecovery(
    (await client.getBlock({ blockNumber })).hash === head.hash,
    'Review head changed',
  )
  requireRecovery(clock.now() < intent.window.validBefore * 1000, 'Promotion review expired')
  return plan
}

function verifyPromotionEnvelope(
  intent: PromotionIntent,
  plan: ReturnType<typeof preparePromotion>,
  expected: { bytes: Hex; hash: Hex },
) {
  requireRecovery(expected.bytes.length <= 32770, 'Wrong finalized promotion bytes')
  requireRecovery(expected.bytes.startsWith('0x76'), 'Wrong finalized promotion bytes')
  requireRecovery(keccak256(expected.bytes) === expected.hash, 'Wrong finalized promotion bytes')
  const tx = TxEnvelopeTempo.deserialize(expected.bytes as `0x76${string}`)
  requireRecovery(tx.signature?.type === 'configurable', 'Promotion envelope differs from intent')
  requireRecovery(
    isAddressEqual(tx.signature.account, intent.owners.a),
    'Promotion envelope differs from intent',
  )
  requireRecovery(tx.signature.signatures.length === 2, 'Promotion envelope differs from intent')
  requireRecovery(
    AccountConfig.getCommitment(tx.signature.config) ===
      AccountConfig.getCommitment(plan.currentConfig),
    'Promotion envelope differs from intent',
  )
  requireRecovery(tx.feePayerSignature, 'Promotion envelope differs from intent')
  const canonical = TxEnvelopeTempo.serialize(plan.transaction, {
    signature: tx.signature,
    feePayerSignature: tx.feePayerSignature,
  })
  requireRecovery(
    canonical.toLowerCase() === expected.bytes.toLowerCase(),
    'Promotion envelope differs from intent',
  )
}

// The relay persists its own exact sponsored bytes/hash before first submission. Identity must not
// switch signing modes until this check succeeds. Unknown/reverted/mismatched means no promotion.
export async function verifyPromotionReceipt(
  client: Client,
  clock: Pick<Clock, 'now'>,
  intent: PromotionIntent,
  expected: { bytes: Hex; hash: Hex; sponsor: Address },
) {
  const plan = preparePromotion(intent)
  verifyPromotionEnvelope(intent, plan, expected)
  const head = await chainSnapshot(client, clock)
  const { receipt, block } = await successfulInclusion(client, head.number, expected.hash)
  const blockNumber = receipt.blockNumber
  const account = intent.owners.a
  requireRecovery(isAddressEqual(receipt.from, account), 'Unexpected promotion settlement')
  requireRecovery(receipt.feePayer, 'Unexpected promotion settlement')
  requireRecovery(
    isAddressEqual(receipt.feePayer, expected.sponsor),
    'Unexpected promotion settlement',
  )
  requireRecovery(receipt.feeToken, 'Unexpected promotion settlement')
  requireRecovery(
    isAddressEqual(receipt.feeToken, intent.fee.feeToken),
    'Unexpected promotion settlement',
  )
  requireRecovery(
    block.timestamp >= BigInt(intent.window.validAfter),
    'Unexpected promotion settlement',
  )
  requireRecovery(
    block.timestamp < BigInt(intent.window.validBefore),
    'Unexpected promotion settlement',
  )
  const events = parseEventLogs({
    abi: Abis.accountKeychain,
    eventName: 'KeyRevoked',
    logs: receipt.logs.filter((log) => isAddressEqual(log.address, Addresses.accountKeychain)),
  })
  const [revoked] = events
  requireRecovery(events.length === 1, 'Missing exact atomic revocation')
  requireRecovery(revoked, 'Missing exact atomic revocation')
  requireRecovery(isAddressEqual(revoked.args.account, account), 'Missing exact atomic revocation')
  requireRecovery(
    isAddressEqual(revoked.args.publicKey, intent.grant.b),
    'Missing exact atomic revocation',
  )
  await Promise.all([
    verifyRevokedKey(client, account, intent.grant.b, head.number),
    verifyAnchor(client, intent, blockNumber),
    verifyConfig(client, account, head.number, plan.nextConfig),
  ])
  requireRecovery(
    (await client.getBlock({ blockNumber: head.number })).hash === head.hash,
    'Promotion head changed',
  )
  return {
    account,
    blockNumber,
    blockHash: receipt.blockHash,
    transactionHash: expected.hash,
    config: plan.nextConfig,
  }
}
