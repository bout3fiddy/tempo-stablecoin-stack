// Host only: node --import tsx integration/recovery-promotion/live.ts --live-disposable
// Fresh faucet wallets only. A 30-second disposable expiry exercises native transaction behavior,
// NOT seven days of wall time. No RPC/key/address arguments, retries, stored secrets or resumption.
import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { AccountConfig, SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import {
  decodeFunctionData,
  encodeFunctionData,
  encodePacked,
  isAddressEqual,
  keccak256,
  parseEventLogs,
  toHex,
} from 'viem'
import { Abis, Addresses } from 'viem/tempo'
import { recoveryApproval } from '../../chain/recovery/approvals.ts'
import {
  enrollment,
  prepareReplacement,
  RecoveryError,
  requireRecovery,
  weekSeconds,
} from '../../chain/recovery/plan.ts'
import { preparePromotion, verifyPromotionPossession } from '../../chain/recovery/promotion.ts'
import { verifyConfig, verifyLimitedKey } from '../../chain/recovery/state.ts'
import { verifyOwners } from '../../chain/recovery/verify.ts'
import { AdmissionError } from '../recovery-protocol/admission.ts'
import {
  broadcast,
  client,
  envelope,
  fund,
  head,
  terms,
  token,
} from '../recovery-protocol/network.ts'
import { proveAuthority, transfer } from './authority.ts'
import { approvals, freshWallet, rp, type Wallet } from './fixture.ts'

const shortSeconds = 30
let stage = 'opt-in'

async function installLimited(keys: Wallet, birth: bigint) {
  const account = keys.a.address
  await verifyConfig(client, account, birth, null)
  await fund(keys.sponsor.address)
  await fund(account)

  // Existing app approvals do not prevent upgrading this same wallet. This disposable spender
  // receives one base unit of authority, not a recovery credential.
  const approve = encodeFunctionData({
    abi: Abis.tip20,
    functionName: 'approve',
    args: [keys.sponsor.address, 1n],
  })
  const prior = await envelope(account, [{ to: token, data: approve }])
  const consent = SignatureEnvelope.from(
    await keys.a.sign({ hash: TxEnvelopeTempo.getSignPayload(prior) }),
  )
  const approvedApp = await broadcast(account, prior, consent, keys.sponsor)
  requireRecovery(approvedApp.status === 'success', 'Prior app approval did not finalize')
  const initial = enrollment(keys.owners)
  const upgrade = await envelope(account, [initial.call])
  const root = SignatureEnvelope.from(
    await keys.a.sign({ hash: TxEnvelopeTempo.getSignPayload(upgrade) }),
  )
  const upgraded = await broadcast(account, upgrade, root, keys.sponsor)
  requireRecovery(upgraded.status === 'success', 'Upgrade failed')
  await verifyConfig(client, account, upgraded.blockNumber, initial.config)
  const { fee, window } = await terms(account)
  const grant = { b: keys.b.address, token, capUnits: 10n }
  const plan = prepareReplacement(keys.owners, grant, window, fee)
  const [update, issue] = plan.calls
  const decoded = decodeFunctionData({ abi: Abis.accountKeychain, data: issue.data })
  requireRecovery(
    decoded.functionName === 'authorizeKey' && decoded.args.length === 3,
    'Expected scoped grant template',
  )
  const [b, signatureType, limits] = decoded.args
  requireRecovery(typeof limits === 'object' && 'allowedCalls' in limits, 'Missing call limits')
  const expiry = BigInt(window.validAfter + shortSeconds)
  const data = encodeFunctionData({
    abi: Abis.accountKeychain,
    functionName: 'authorizeKey',
    args: [b, signatureType, { ...limits, expiry }],
  })
  const tx = TxEnvelopeTempo.from({ ...plan.transaction, calls: [update, { to: issue.to, data }] })
  const payload = TxEnvelopeTempo.getSignPayload(tx)
  const signatures = await approvals(keys, initial.config, payload)
  const approved = recoveryApproval(keys.owners, initial.config, payload, signatures, rp)
  const receipt = await broadcast(account, tx, approved, keys.sponsor)
  requireRecovery(receipt.status === 'success', 'Short limited recovery failed')
  const recovered = await client.getBlock({ blockNumber: receipt.blockNumber })
  const original = {
    transactionHash: receipt.transactionHash,
    expiry,
    finalizedAt: recovered.timestamp,
    epoch: 1,
  }
  await verifyConfig(client, account, receipt.blockNumber, plan.nextConfig)
  await verifyLimitedKey(client, account, grant, expiry, 10n, receipt.blockNumber)
  const spend = await transfer(keys)
  const wrapped = SignatureEnvelope.from(
    await keys.wrapped.sign({ hash: TxEnvelopeTempo.getSignPayload(spend) }),
  )
  const spent = await broadcast(account, spend, wrapped, keys.sponsor)
  requireRecovery(spent.status === 'success', 'Wrapped positive control failed before expiry')
  await verifyLimitedKey(client, account, grant, expiry, 9n, spent.blockNumber)
  return { original, grant, approved }
}

async function expiredLimitedKey(keys: Wallet, expiry: bigint, blockNumber: bigint) {
  const read = {
    address: Addresses.accountKeychain,
    abi: Abis.accountKeychain,
    args: [keys.a.address, keys.b.address],
    blockNumber,
  } as const
  const [key, admin] = await Promise.all([
    client.readContract({ ...read, functionName: 'getKey' }),
    client.readContract({ ...read, functionName: 'isAdminKey' }),
  ])
  requireRecovery(
    !admin &&
      !key.isRevoked &&
      key.enforceLimits &&
      key.signatureType === 2 &&
      isAddressEqual(key.keyId, keys.b.address) &&
      key.expiry === expiry,
    'Expired B state mismatch',
  )
}

async function run() {
  requireRecovery(
    process.argv.length === 3 && process.argv[2] === '--live-disposable',
    'Requires --live-disposable',
  )
  stage = 'fresh wallet, H+C and short limited B'
  const birth = (await head()).number
  const keys = freshWallet()
  const account = keys.a.address
  const { original, grant, approved } = await installLimited(keys, birth)
  stage = 'disposable native timing boundary (not a seven-day wall-time test)'
  const notBefore = original.finalizedAt + BigInt(shortSeconds)

  for (let polls = 0; polls < shortSeconds + 5; polls++) {
    if ((await head()).timestamp >= notBefore) break

    await delay(1000)
  }

  const { fee, window } = await terms(account)
  requireRecovery(
    BigInt(window.validAfter) >= notBefore && BigInt(window.validAfter) >= original.expiry,
    'Short disposable wait incomplete',
  )
  const weekStart = Number(original.finalizedAt) + weekSeconds
  const plan = preparePromotion({
    owners: keys.owners,
    grant,
    original,
    currentEpoch: 1,
    intentNonce: toHex(randomBytes(32)),
    fee,
    window: { validAfter: weekStart, validBefore: weekStart + 180 },
  })

  // Only this fresh-wallet executable shortens the window. All signers sign the actual short tx.
  const tx = TxEnvelopeTempo.from({ ...plan.transaction, ...window })
  const payload = TxEnvelopeTempo.getSignPayload(tx)
  const digest = AccountConfig.getSignPayload({ account, config: plan.currentConfig, payload })
  const possession = keccak256(
    encodePacked(['string', 'bytes32'], ['demoUSD/promote/B/v1', digest]),
  )
  verifyPromotionPossession(grant.b, digest, await keys.b.sign({ hash: possession }), rp)
  const checked = (await head()).number
  await verifyConfig(client, account, checked, plan.currentConfig)
  await expiredLimitedKey(keys, original.expiry, checked)
  const both = recoveryApproval(
    keys.owners,
    plan.currentConfig,
    payload,
    await approvals(keys, plan.currentConfig, payload),
    rp,
  )
  requireRecovery(
    (await verifyOwners(client, account, payload, both, checked)) &&
      !(await verifyOwners(client, account, payload, approved, checked)),
    'Expected only fresh promotion approvals',
  )
  stage = 'atomic revoke expired B and install B2 (no split fallback)'
  const receipt = await broadcast(account, tx, both, keys.sponsor)

  if (receipt.status !== 'success') {
    await verifyConfig(client, account, receipt.blockNumber, plan.currentConfig)
    await expiredLimitedKey(keys, original.expiry, receipt.blockNumber)
    throw new RecoveryError('Atomic promotion reverted; H+C remains installed; no split fallback')
  }

  const events = parseEventLogs({
    abi: Abis.accountKeychain,
    eventName: 'KeyRevoked',
    logs: receipt.logs.filter((log) => isAddressEqual(log.address, Addresses.accountKeychain)),
  })
  const [revoked] = events
  requireRecovery(
    events.length === 1 &&
      revoked &&
      isAddressEqual(revoked.args.account, account) &&
      isAddressEqual(revoked.args.publicKey, grant.b),
    'Atomic revocation not found',
  )
  const key = await client.readContract({
    address: Addresses.accountKeychain,
    abi: Abis.accountKeychain,
    functionName: 'getKey',
    args: [account, grant.b],
    blockNumber: receipt.blockNumber,
  })
  requireRecovery(key.isRevoked, 'Key not revoked at finalized receipt')
  await verifyConfig(client, account, receipt.blockNumber, plan.nextConfig)
  stage = 'owner and retired-path spend controls'
  await proveAuthority(keys, plan.nextConfig, (control) => {
    stage = control
  })
  stage = 'final owner set and retired key'
  const end = (await head()).number
  await verifyConfig(client, account, end, plan.nextConfig)
  console.log('Verified short disposable promotion:', { account, hash: receipt.transactionHash })
}

const deadline = setTimeout(() => {
  console.error('Probe deadline:', stage)
  process.exit(1)
}, 180_000)

try {
  await run()
} catch (error) {
  const reason =
    error instanceof RecoveryError || error instanceof AdmissionError ? error.message : 'unverified'
  console.error('Promotion not verified:', stage, reason)
  process.exitCode = 1
} finally {
  clearTimeout(deadline)
}
