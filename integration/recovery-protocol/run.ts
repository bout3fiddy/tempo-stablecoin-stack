// Live Moderato only: node --import tsx integration/recovery-protocol/run.ts --live-disposable
// No arguments for keys, addresses, RPCs or sponsors. Two faucet grants, only fresh in-memory keys.
// Test token in base units: budget 10, no periodic reset, expires seven days after validAfter.
// No retry after uncertain broadcast. Inspect the printed hash; never resume with an existing key.
import { SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import { keccak256, stringToHex } from 'viem'
import { enrollment, RecoveryError, requireRecovery } from '../../chain/recovery/plan.ts'
import { reviewReplacement } from '../../chain/recovery/review.ts'
import { verifyOwners } from '../../chain/recovery/verify.ts'
import { verifyConfig, verifyLimitedKey } from '../../chain/recovery/state.ts'
import {
  balance,
  broadcast,
  client,
  envelope,
  fund,
  head,
  rpcDetail,
  terms,
  token,
} from './network.ts'
import { checkPrimitiveRetirement, checkQuorum, disposableKeys, quorum } from './quorum.ts'
import { checkSpending } from './spend.ts'
import { AdmissionError } from './admission.ts'

let stage = 'opt-in'

async function run() {
  requireRecovery(
    process.argv.length === 3 && process.argv[2] === '--live-disposable',
    'Requires --live-disposable',
  )
  stage = 'chain identity and birth block'
  const birth = (await head()).number
  const keys = disposableKeys()
  const { a, b, owners, sponsor } = keys
  const account = a.address
  const grant = { b: b.accessKeyAddress, token, capUnits: 10n }
  const challenge = keccak256(stringToHex(`demoUSD:protocol-proof:42431:${account}:${grant.b}`))
  const initial = enrollment(owners)
  stage = 'initial root authority'
  await verifyConfig(client, account, birth, null)
  stage = 'disposable faucet funding'
  await fund(sponsor.address)
  await fund(account)
  const funded = (await head()).number
  requireRecovery(
    (await balance(account, funded)) > grant.capUnits &&
      (await balance(sponsor.address, funded)) > 1_000_000n,
    'Insufficient faucet balance',
  )
  stage = 'in-place upgrade'
  const upgrade = await envelope(account, [initial.call])
  const root = SignatureEnvelope.from(
    await a.sign({ hash: TxEnvelopeTempo.getSignPayload(upgrade) }),
  )
  const enrolled = await broadcast(account, upgrade, root, sponsor)
  requireRecovery(enrolled.status === 'success', 'Upgrade reverted')
  await verifyConfig(client, account, enrolled.blockNumber, initial.config)
  stage = 'A alone and H+C quorum, H or C insufficient'
  await checkQuorum(keys, initial.config, challenge, enrolled.blockNumber, true)
  stage = 'H+C atomic update and scoped grant'
  const { fee, window } = await terms(account)
  const plan = await reviewReplacement(client, { now: Date.now }, owners, grant, window, fee)
  const approvals = await quorum(keys, plan.currentConfig, plan.payload)
  const changed = TxEnvelopeTempo.getSignPayload({
    ...plan.transaction,
    validBefore: window.validBefore + 1,
  })
  const checkedAt = (await head()).number
  requireRecovery(
    (await verifyOwners(client, account, plan.payload, approvals, checkedAt)) &&
      !(await verifyOwners(client, account, changed, approvals, checkedAt)),
    'Recovery signatures did not bind the reviewed deadline',
  )
  const updated = await broadcast(account, plan.transaction, approvals, sponsor)

  if (updated.status === 'reverted') {
    await verifyConfig(client, account, updated.blockNumber, plan.currentConfig)
    throw new RecoveryError(
      'Atomic replacement reverted; original owners verified',
    )
  }

  requireRecovery(updated.status === 'success', 'Replacement did not settle')
  stage = 'committed replacement, B scope and cumulative cap'
  await verifyConfig(client, account, updated.blockNumber, plan.nextConfig)
  await verifyLimitedKey(client, account, grant, plan.expiry, grant.capUnits, updated.blockNumber)

  stage = 'retired A and retained H+C'
  await checkQuorum(keys, plan.nextConfig, challenge, updated.blockNumber, false)
  stage = 'primitive A admission and matching H+C positive control'
  const approvalCall = await checkPrimitiveRetirement(keys, plan.nextConfig)
  stage = 'B signature, denied approval, cumulative transfers'
  await checkSpending(keys, grant, plan, challenge, approvalCall)
  const end = (await head()).number
  await verifyConfig(client, account, end, plan.nextConfig)
  console.log('Verified disposable recovery:', { account, token, block: end.toString() })
}

// Never log library errors wholesale: they may contain signed envelopes or assertion metadata.
const timeout = setTimeout(() => {
  console.error('Deadline exceeded at:', stage)
  process.exit(1)
}, 180_000)

try {
  await run()
} catch (error) {
  const reason = rpcDetail(error)
  const diagnostic = [
    'method not found',
    'invalid transaction signature',
    'execution reverted',
    'insufficient funds',
    'root key retired',
    'rate limit',
  ].find((message) => reason.toLowerCase().includes(message))
  const detail =
    error instanceof RecoveryError || error instanceof AdmissionError ? error.message : diagnostic
  console.error(
    'Recovery not verified:',
    stage,
    detail ?? (error instanceof Error ? error.name : 'unknown error'),
  )
  process.exitCode = 1
} finally {
  clearTimeout(timeout)
}
