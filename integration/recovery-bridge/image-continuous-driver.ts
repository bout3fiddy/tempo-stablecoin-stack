// Continuous private-image journey on one wallet: Chromium enrollment from an original session,
// a vetoed replacement (negative control), a silent replacement released after the full 24-hour
// wait, limited B login and payment, expiry, promotion with fresh H+C approvals once the
// recovery week has passed, and a payment by promoted B as the daily configured owner. Real:
// Chromium WebAuthn, both PostgreSQL clusters, the exact authority image and entrypoint, the
// wallet ledger, identity and payment authority. Simulated: AWS (IMDS, KMS, DynamoDB, SES, SQS),
// Moderato (image-wallet-chain.ts) and wall time (the mounted fixture clock). Worker leases pass
// by moving that clock forward, never by shortening a product wait or lease.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { Secp256k1 } from 'ox'
import { SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import { Abis } from 'viem/tempo'
import { createPublicClient, encodeFunctionData, http, keccak256, toHex, type Hex } from 'viem'
import { tempoModerato } from 'viem/chains'
import { weekSeconds } from '../../chain/recovery/plan.ts'
import { reviewPromotion } from '../../chain/recovery/promotion.ts'
import {
  vetoDelayMs,
  type PromotionReview,
  type RecoveryReview,
} from '../../shared/protocol/recovery-service.ts'
import { system } from '../../shared/runtime/index.ts'
import { feeUnits } from '../../shared/units.ts'
import { connectLedger } from '../../server/recovery-bridge/client.ts'
import { pinnedSigner } from '../../server/recovery-bridge/cosigner.ts'
import { purposeJournal } from '../../server/recovery-bridge/journal.ts'
import { appLedger } from '../../server/recovery-bridge/ledger.ts'
import { ledgerListener } from '../../server/recovery-bridge/listener.ts'
import { publicBindings } from '../../server/recovery-bridge/pins.ts'
import { account, bridgePort, data, rpId, site } from '../../server/recovery-bridge/protocol.ts'
import { tlsIdentity } from '../../server/recovery-bridge/tls.ts'
import { verifySourceAnchor } from '../../server/recovery-bridge/source-anchor.ts'
import { bridgeBrowser } from './image-browser.ts'
import { fixtureClock } from './image-clock.ts'
import {
  enrollInBrowser,
  limitedTransfer,
  noticeFor,
  ownerTransfer,
  replacementAttempt,
  walletEdge,
} from './image-continuous.ts'
import { onSocket, waitFor } from './image-journey.ts'
import { imagePeers } from './image-peers.ts'
import { probeFacts, probeLabel } from './image-probe.ts'
import { failureLabel, imageDiagnostic, imageStage, type ImageStage } from './image-stage.ts'
import { fixtureGenesis as genesis } from './image-receipt.ts'
import { walletChain, type WalletEffect } from './image-wallet-chain.ts'
import { openLedger } from './private-world.ts'

imageStage('ledger')
const clock = fixtureClock()
const bindings = publicBindings(system.env)
const { deployment } = bindings
const cap = bindings.pins.capUnits
const { db, close } = await openLedger(clock)

// The failure probes replay checks with the pins each side actually composes. The authority
// (server/recovery-runtime/main.ts, production.ts) takes token, sponsor and cap from
// publicBindings but its cosigner from pinnedSigner, checksummed, and verifyFinal compares the
// reviewed cosigner by exact string; the ledger's lowercase deployment pin would refuse every
// replay. The ledger independently verifies the current key authority.
const authorityPins = {
  cosigner: pinnedSigner(system.env.RECOVERY_EXPECTED_SIGNER ?? ''),
  sponsor: bindings.pins.sponsor,
  token: bindings.pins.token,
  capUnits: cap,
}
assert.equal(account(authorityPins.cosigner), deployment.cosigner)

const client = createPublicClient({
  chain: tempoModerato,
  cacheTime: 0,
  transport: http('http://127.0.0.1:9988', { retryCount: 0 }),
})

const policy = {
  chainId: 42431,
  token: deployment.token,
  controller: account('0x' + '44'.repeat(20)),
  nonceKey: 1n,
  minSigningSeconds: 10,
  quoteSeconds: 120,
  gasLimit: 3000000n,
  feePerGasLimit: 4n,
  priorityLimit: 1n,
  perOperation: feeUnits(100n),
  perWalletDay: feeUnits(100n),
  origin: site,
  rpId,
}
const feeKey = toHex(881n, { size: 32 })
const journal = purposeJournal(db, client, system, deployment, policy, feeKey)
const ledger = appLedger(db, client, system, deployment, policy, journal)

// Activation requests the authority sends after its own finality proof passes, for the failure
// diagnostic: how many arrived and the fixed label of the latest ledger refusal. Behavior is
// unchanged; the refusal still reaches the authority, which retries one lease later.
const activation = { calls: 0, refused: 'none' }

// The promotion fee request the authority sends only after C has signed: "none" if it never
// arrived (the authority refused after KMS), "ok", or the fixed label of the ledger refusal.
// Behavior is unchanged; the refusal still reaches the authority.
const sponsorship = { calls: 0, outcome: 'none' }
const signing: typeof ledger = {
  ...ledger,
  async activate(hash, s) {
    activation.calls++

    try {
      await ledger.activate(hash, s)
    } catch (error) {
      activation.refused = probeLabel(error)
      throw error
    }
  },
  async promotionSponsor(...args) {
    sponsorship.calls++

    try {
      const signature = await ledger.promotionSponsor(...args)
      sponsorship.outcome = 'ok'
      return signature
    } catch (error) {
      sponsorship.outcome = probeLabel(error)
      throw error
    }
  },
}
const listener = ledgerListener(
  tlsIdentity(system, 'ledger'),
  1n,
  ledger,
  signing,
  system.scheduler,
)
const target = { host: system.env.RECOVERY_BRIDGE_IP!, port: bridgePort }
const call = connectLedger(system, '1', target, tlsIdentity(system, 'recovery'))
const signal = system.scheduler.timeout(540_000)
const edge = walletEdge(db, client, journal, bindings)
const keys = await bridgeBrowser()
imageStage('browser-credential')
const a = await keys.importOriginal()
imageStage('chain-peers')
const wallet = account(a.address)
const chain = walletChain(genesis, wallet, deployment.token, deployment.sponsor)
const peers = imagePeers(system.env.RECOVERY_EXPECTED_SIGNER!, genesis, chain)

// The fixture node finalizes mined blocks immediately; the heartbeat only refreshes time.
function beat() {
  chain.tick(20)
}

let heartbeat: { cancel(): void } | null = null

// Move the fixture clock, then wait for a fresh finalized head before anyone acts on it.
async function moveTo(ms: number) {
  clock.at(ms)
  await waitFor(
    async () => chain.head().timestamp >= Math.floor(ms / 1000),
    120,
    'head not refreshed after the clock moved',
  )
}

// The authority advances an operation at most once per worker lease: a recovery operation every
// 30 s (server/recovery-service/workflow.ts tick) and a sealed promotion every 60 s
// (server/recovery-promotion/workflow.ts advanceNext). Give the current step a real-time chance,
// then move the fixture clock past one lease, as wall time would, at most `count` times. A count
// above the steps the product needs allows one failed attempt; signed windows bound the rest.
type Lease = { ms: number; count: number }
const operationLease = (count: number): Lease => ({ ms: 30_000, count })
const promotionLease = (count: number): Lease => ({ ms: 60_000, count })
const leaseChanceAttempts = 32
let leasesPassed = 0

async function afterLeases(ready: () => Promise<boolean>, lease: Lease, label: string) {
  assert.ok(Number.isSafeInteger(lease.count) && lease.count >= 1 && lease.count <= 4)

  for (let passed = 0; passed <= lease.count; passed++) {
    if (passed > 0) {
      leasesPassed++
      await moveTo(system.clock.now() + lease.ms)
    }

    for (let i = 0; i < leaseChanceAttempts; i++) {
      if (await ready()) return

      await system.scheduler.sleep(250)
    }
  }

  assert.fail(label)
}

const arrival = (lease: Lease) => (ready: () => Promise<boolean>, label: string) =>
  afterLeases(ready, lease, label)

// Moderato finalizes about once a second; the 20-second heartbeat only keeps the head inside the
// 120-second freshness bound. A wall-time window (the upgrade quotes validAfter at prepare time)
// is released only once the finalized head reaches it, in both the authority preflight and the
// ledger sponsor. Publish a current head before such an approval, as the live network
// would, instead of leaving it up to 22 seconds behind and costing a 30-second worker lease.
async function freshHead(validAfter: number) {
  const now = Math.floor(system.clock.now() / 1000)
  assert.ok(Number.isSafeInteger(validAfter) && validAfter <= now, 'window not yet open')

  if (chain.tip().timestamp < validAfter) assert.ok(chain.tick(0))

  assert.ok(chain.head().timestamp >= validAfter)
}

async function status(operation: string) {
  return (await onSocket('status', { operation })).body
}

// An immediate phase (no worker lease involved, such as a veto) or one gated by `lease`.
async function phase(operation: string, expected: string, label: string, lease?: Lease) {
  const ready = async () => (await status(operation)).phase === expected

  if (lease) await afterLeases(ready, lease, label)
  else await waitFor(ready, 120, label)
}

// Every broadcast so far is either an already mined packet or the one being mined now.
const mined = new Set<Hex>()

async function packet(id: string) {
  const { rows } = await db.transaction((tx) =>
    tx.query('SELECT bytes,hash,settled FROM recovery_bridge.packet WHERE id=$1', [id]),
  )
  return rows[0] as { bytes: Hex; hash: Hex; settled: Hex | null } | undefined
}

// Mine exactly the ledger-sealed bytes the authority broadcast, with the reviewed effect.
async function mineSealed(id: string, effect: WalletEffect, stage: ImageStage, lease: Lease) {
  imageStage(stage)
  await afterLeases(
    async () => {
      const sealed = await packet(id)
      return !!sealed && chain.state.sends.includes(sealed.bytes)
    },
    lease,
    'sealed bytes not broadcast',
  )
  const sealed = (await packet(id))!
  assert.equal(keccak256(sealed.bytes), sealed.hash)
  assert.ok(chain.state.sends.every((bytes) => bytes === sealed.bytes || mined.has(bytes)))
  mined.add(sealed.bytes)
  const included = chain.mine(sealed.bytes, effect)
  assert.equal(chain.head().hash, included.blockHash)
  return included
}

// The operation, packet, window and reviewed terms the journey is currently driving, for
// failure diagnostics. `review` is null for a promotion; its finality is not replayed.
type Watch = {
  operation: string
  packet: string
  validAfter: number
  status: 'status' | 'promotion-status'
  review: RecoveryReview | null
}
let watch: Watch | null = null

function attempt({ operation, review }: { operation: string; review: RecoveryReview }): Watch {
  return {
    operation,
    packet: review.operationId,
    validAfter: review.validAfter,
    status: 'status',
    review,
  }
}

// The finalized replacement a promotion builds on, and the latest promotion-open attempt: its
// HTTP status (null before the first), the published head's seconds past promotion maturity
// when it was sent, and on refusal the first gate a read-only replay fails (openGate). The
// authority replies only "recovery_unavailable", so this replay is the only safe reason.
type PromotionSource = {
  operation: string
  review: RecoveryReview
  transactionHash: Hex
  blockNumber: bigint
  finalizedAt: number
}
let opening: {
  source: PromotionSource
  status: number | null
  reason: string
  matureS: number | null
} | null = null

// The authority opens a promotion only after both the limited grant's expiry and seven days
// after the finalized replacement block (chain/recovery/promotion.ts preparePromotion).
function maturity(s: PromotionSource) {
  const expiry = s.review.validAfter + weekSeconds
  assert.ok(s.finalizedAt >= s.review.validAfter && s.finalizedAt < s.review.validBefore)
  return Math.max(expiry, s.finalizedAt + weekSeconds)
}

// Where the ledger anchored the limited activation of a promotion's source packet, relative to
// the block that packet settled in. Both heights must agree with canonical blocks by number.
async function sourceAnchor(source: string) {
  const { rows } = await db.transaction((tx) =>
    tx.query(
      `SELECT p.hash,p.settled,a.block_hash,a.block_number FROM recovery_bridge.packet p
      JOIN recovery_activations a ON a.operation_id=p.id::text AND a.transaction_hash=p.hash
      WHERE p.id=$1 AND p.settled IS NOT NULL`,
      [source],
    ),
  )
  assert.ok(rows.length <= 1)
  const row = rows[0]

  if (!row) return 'none'

  await verifySourceAnchor(client, chain.head().number, {
    transactionHash: data(row.hash, 32),
    settled: data(row.settled, 32),
    anchor: { number: BigInt(row.block_number), hash: data(row.block_hash, 32) },
  })
  return row.block_hash === row.settled ? 'inclusion' : 'later'
}

async function optional<T>(read: () => Promise<T>) {
  try {
    return await read()
  } catch {
    return null
  }
}

// The image-probe.ts facts for the watched operation: the authority's journal row, the ledger
// enrollment witness and a replay of the authority's finality proof for its packet.
async function probeWatch(w: Watch | null, replays: boolean) {
  if (!w) return { probes: 'unwatched' }

  const sealed = await optional(() => packet(w.packet))
  const target = { id: w.packet, status: w.status, review: w.review }
  const hash = sealed?.hash ?? null
  return probeFacts(target, wallet, hash, client, ledger, authorityPins, replays)
}

// The first promotion-open gate the published service view fails, replayed read-only in the
// order of server/recovery-promotion/journal.ts open: a settled source, a fresh head, grant
// expiry, seven days after the finalized replacement block, policy and canonical replacement
// inclusion. "authority" means every replayed
// gate passes, so the refusal came from the authority's own journal, fee quote or fence.
async function openGate(s: PromotionSource) {
  if (!(await packet(s.review.operationId))?.settled) return 'source-unsettled'

  const head = chain.head()

  if (Math.floor(system.clock.now() / 1000) - head.timestamp > 120) return 'head-stale'

  if (head.timestamp < s.review.validAfter + weekSeconds) return 'grant-unexpired'

  const block = await client.getBlock({ blockNumber: s.blockNumber })
  assert.equal(Number(block.timestamp), s.finalizedAt, 'replacement block time changed')

  if (head.timestamp < s.finalizedAt + weekSeconds) return 'recovery-week'

  const signal = system.scheduler.timeout(9000)
  const pins = await ledger.reviewPolicy(wallet, signal).catch(() => null)

  if (!pins) return 'review-policy'

  const r = s.review
  const intent = {
    owners: { a: wallet, h: account(r.backup), c: authorityPins.cosigner },
    grant: { b: account(r.replacement!), token: authorityPins.token, capUnits: cap },
    original: {
      transactionHash: s.transactionHash,
      finalizedAt: BigInt(s.finalizedAt),
      expiry: BigInt(r.validAfter + weekSeconds),
      epoch: r.epoch,
    },
    currentEpoch: r.epoch,
    intentNonce: keccak256(toHex(s.operation)),
    window: {
      validAfter: head.timestamp,
      validBefore: head.timestamp + (r.validBefore - r.validAfter),
    },
    fee: {
      gas: 3_000_000n,
      maxFeePerGas: 3n,
      maxPriorityFeePerGas: 1n,
      feeToken: authorityPins.token,
    },
  }

  try {
    await reviewPromotion(client, system.clock, intent)
  } catch (error) {
    return probeLabel(error)
  }

  return 'authority'
}

// Ask the authority to open a promotion of the recorded source, as the wallet page does, and
// record the attempt for the diagnostic.
async function openPromotion() {
  assert.ok(opening)
  const s = opening.source
  opening.matureS = chain.head().timestamp - maturity(s)
  const reply = await onSocket('promotion-open', { operation: s.operation })
  opening.status = reply.status
  opening.reason = reply.status === 200 ? 'none' : ((await optional(() => openGate(s))) ?? 'error')
  return reply
}

// Negative control: a premature open is refused for the expected reason and records nothing.
// No promotion row exists, so the status route reports none, and no signer is asked.
async function refusedOpen(expected: 'grant-unexpired' | 'recovery-week') {
  assert.ok(opening)
  const signs = peers.state.signRequests
  assert.equal((await openPromotion()).status, 400, 'premature promotion opened')
  assert.equal(opening.reason, expected, 'premature promotion refused for another reason')
  const status = await onSocket('promotion-status', { operation: opening.source.operation })
  assert.equal(status.body.phase, 'none', 'refused promotion recorded')
  assert.equal(peers.state.signRequests, signs, 'refused promotion reached the signer')
}

// Bounded, secret-free failure facts for the host (see imageDiagnostic): authority readiness and
// phase, ledger packet state and send count, simulated sends and mining, published head age
// against the reviewed window, staged blocks, signer and notice
// counts, leases passed, the last session status, the last peer refusal label, ledger
// activation requests and their last refusal, the promotion fee outcome, the promotion source
// anchor, then probeWatch's facts. Once a promotion was attempted the source's retrospective
// replays give way to open-status, open-reason and mature-s (32 facts either way, the shell's
// limit; it drops a longer line).
async function diagnose(error: unknown) {
  const w = watch
  const head = chain.head()
  const tip = chain.tip()
  const now = Math.floor(system.clock.now() / 1000)
  const [ready, authorityPhase, row, anchor, probed] = await Promise.all([
    optional(async () => (await onSocket('readyz')).status === 204),
    optional(async () =>
      w ? `${(await onSocket(w.status, { operation: w.operation })).body.phase}` : 'unwatched',
    ),
    optional(async () => {
      if (!w) return null

      const { rows } = await db.transaction((tx) =>
        tx.query(
          'SELECT sends,settled IS NOT NULL AS settled FROM recovery_bridge.packet WHERE id=$1',
          [w.packet],
        ),
      )
      return (rows[0] as { sends: number | string; settled: boolean } | undefined) ?? 'none'
    }),
    optional(async () => (opening ? sourceAnchor(opening.source.review.operationId) : 'unwatched')),
    optional(() => probeWatch(w, opening === null)),
  ])
  const open = opening && {
    'open-status': opening.status ?? 'none',
    'open-reason': opening.reason,
    'mature-s': opening.matureS,
  }
  const packetRow = row !== null && typeof row === 'object' ? row : null
  const packetState = packetRow
    ? packetRow.settled
      ? 'settled'
      : 'sealed'
    : row === 'none'
      ? 'none'
      : 'unknown'
  imageDiagnostic({
    label: failureLabel(error),
    kind: error instanceof assert.AssertionError ? 'assertion' : 'error',
    ready,
    phase: authorityPhase,
    packet: w ? packetState : 'unwatched',
    'ledger-sends': packetRow ? Number(packetRow.sends) : null,
    'chain-sends': chain.state.sends.length,
    mined: mined.size,
    'head-age-s': now - head.timestamp,
    'head-from-valid-s': w ? head.timestamp - w.validAfter : null,
    staged: Number(tip.number - head.number),
    'sign-requests': peers.state.signRequests,
    notices: peers.state.notices.length,
    leases: leasesPassed,
    'login-status': edge.sessionStatus(),
    'peer-refusals': peers.state.refusals,
    refused: peers.state.refused,
    'act-calls': activation.calls,
    'act-refused': activation.refused,
    sponsor: sponsorship.outcome,
    'source-anchor': anchor,
    ...(probed ?? { probes: 'error' }),
    ...open,
  })
}

try {
  peers.server.listen(9988, '0.0.0.0')
  await once(peers.server, 'listening')
  heartbeat = system.scheduler.every(2000, beat)
  imageStage('bridge-listener')
  listener.listen(bridgePort, target.host)
  await once(listener, 'listening')
  imageStage('mtls')
  assert.deepEqual(await call('deployment', {}, signal), deployment)
  imageStage('ready')
  await writeFile('/tmp/bridge-ready', 'ready')
  await waitFor(
    async () => (await onSocket('readyz').catch(() => null))?.status === 204,
    240,
    'verified authority never opened its private socket',
  )

  // A uses the wallet before enrollment. No recovery participant is given this receipt.
  const app = policy.controller
  const data = encodeFunctionData({ abi: Abis.tip20, functionName: 'approve', args: [app, 1n] })
  const now = Math.floor(system.clock.now() / 1000)
  const prior = TxEnvelopeTempo.from({
    chainId: 42431,
    gas: 100000n,
    nonce: 0n,
    maxFeePerGas: 3n,
    maxPriorityFeePerGas: 1n,
    validAfter: now,
    validBefore: now + 120,
    feeToken: deployment.token,
    feePayerSignature: null,
    calls: [{ to: deployment.token, data }],
  })
  const signature = SignatureEnvelope.from(
    await keys.sign(a, TxEnvelopeTempo.getSignPayload(prior)),
  )
  const payload = TxEnvelopeTempo.getFeePayerSignPayload(prior, { sender: wallet })
  const feePayerSignature = Secp256k1.sign({ privateKey: feeKey, payload })
  const priorBytes = TxEnvelopeTempo.serialize(prior, { signature, feePayerSignature })
  chain.rpc('eth_sendRawTransaction', [priorBytes], 'service')
  mined.add(priorBytes)
  chain.mine(priorBytes, { kind: 'approve-app', spender: app })
  assert.equal(chain.appAllowance(), 1n)

  // 1. Enrollment from a live original-A session, every ceremony in Chromium.
  const enrollment = await enrollInBrowser(
    edge,
    keys,
    a,
    () => peers.state.mail,
    async (operation, review) => {
      imageStage('enroll-head')
      watch = attempt({ operation, review })
      await freshHead(review.validAfter)
    },
  )

  // Seal at the next tick, broadcast one lease later and settle one lease after that. Two
  // leases before broadcast stay inside the reviewed 120-second window.
  await mineSealed(
    enrollment.review.operationId,
    { kind: 'upgrade', config: enrollment.review.nextConfig },
    'enroll-broadcast',
    operationLease(2),
  )
  imageStage('enroll-final')
  await phase(enrollment.operation, 'enrolled', 'enrollment not finalized', operationLease(2))
  imageStage('daily-login')
  const daily = await edge.login(keys, a, wallet)
  assert.equal(daily.status, 200)
  assert.equal(daily.body.signing.phase, 'enrolled')
  assert.equal((await edge.send('session', wallet)).status, 200)
  const { locator, h } = enrollment

  // 2. Negative control: delivery evidence, then a veto. Nothing is claimed, signed or sent.
  imageStage('veto-request')
  const vetoed = await replacementAttempt(keys, locator, h, cap)
  watch = attempt(vetoed)
  imageStage('veto-notice')

  // Open at the next tick and mail one lease later; record delivery one lease after that.
  const first = await noticeFor(
    () => peers.state.notices,
    vetoed.review.operationId,
    arrival(operationLease(2)),
  )
  await phase(vetoed.operation, 'awaiting-delivery', 'notice not awaiting delivery')
  imageStage('veto-delivery')
  const firstDelivered = peers.deliver(first.id)
  await phase(vetoed.operation, 'waiting', 'delivery evidence not recorded', operationLease(2))
  const waitingFirst = await status(vetoed.operation)
  assert.ok(waitingFirst.notBeforeMs >= firstDelivered + vetoDelayMs)
  imageStage('veto')
  const sendsBefore = chain.state.sends.length
  await keys.post('veto', first)
  await phase(vetoed.operation, 'vetoed', 'veto not recorded')
  // The same link again (a lost reply, or the mail opened twice) answers received; another token
  // is still refused, and so is the link of a released request below.
  assert.deepEqual(await keys.post('veto', first), { received: true })
  await keys.post('veto', { ...first, token: '0x' + '00'.repeat(32) }, 400)
  await moveTo(system.clock.now() + vetoDelayMs + 30 * 60_000)
  assert.equal((await status(vetoed.operation)).phase, 'vetoed')
  assert.equal(peers.state.signRequests, 0, 'vetoed request reached the signer')
  assert.equal(chain.state.sends.length, sendsBefore)

  // 3. Silent request: no inbox action at all. Release only after the full wait.
  imageStage('silent-request')
  const vetoPosts = keys.posts.get('veto') ?? 0
  const verifyPosts = keys.posts.get('verify-inbox') ?? 0
  const silent = await replacementAttempt(keys, locator, h, cap)
  assert.notEqual(silent.review.operationId, vetoed.review.operationId)
  watch = attempt(silent)
  imageStage('silent-notice')
  const second = await noticeFor(
    () => peers.state.notices,
    silent.review.operationId,
    arrival(operationLease(2)),
  )
  const delivered = peers.deliver(second.id)
  await phase(
    silent.operation,
    'waiting',
    'silent delivery evidence not recorded',
    operationLease(2),
  )
  const waiting = await status(silent.operation)
  assert.ok(waiting.notBeforeMs >= delivered + vetoDelayMs)
  imageStage('silent-wait')
  await moveTo(waiting.notBeforeMs - 60_000)

  // Negative observation window: the worker ticks every second; give it five chances to claim.
  await system.scheduler.sleep(5000)
  assert.equal((await status(silent.operation)).phase, 'waiting')
  assert.equal(peers.state.signRequests, 0, 'signer reached before the full wait')
  assert.equal(chain.state.sends.length, sendsBefore)
  imageStage('release')
  const releaseMs = Math.max(waiting.notBeforeMs, silent.review.validAfter * 1000) + 1000
  assert.ok(releaseMs / 1000 + policy.minSigningSeconds + 60 < silent.review.validBefore)
  chain.state.digest = silent.review.digest
  await moveTo(releaseMs)
  const expiry = BigInt(silent.review.validAfter + weekSeconds)
  const replaced = await mineSealed(
    silent.review.operationId,
    {
      kind: 'replace',
      config: silent.review.nextConfig,
      b: account(silent.b.address),
      expiry,
      capUnits: cap,
    },
    'release-broadcast',
    operationLease(2),
  )
  assert.equal(peers.state.signatures, 1)
  assert.equal(peers.state.signRequests, 1, 'claim signed more than once')
  imageStage('replacement-final')

  // Three leases: reconcile the finalized outcome, enter activation, activate limited B.
  await phase(
    silent.operation,
    'limited',
    'replacement not finalized and activated',
    operationLease(4),
  )
  assert.equal((await packet(silent.review.operationId))?.settled, replaced.blockHash)
  assert.equal(keys.posts.get('veto') ?? 0, vetoPosts, 'silent path used the veto')
  assert.equal(keys.posts.get('verify-inbox') ?? 0, verifyPosts, 'silent path used the inbox')
  await keys.post('veto', second, 400)

  // 4. Limited B: login, one-unit native transfer within the cumulative cap, retired A.
  assert.equal((await edge.send('session', wallet)).status, 401, 'retired A session survived')
  imageStage('limited-login')
  await keys.attach('internal', silent.b.id)
  const limited = await edge.login(keys, silent.b, wallet)
  assert.equal(limited.status, 200)
  assert.equal(limited.body.signing.phase, 'limited')
  assert.equal(account(limited.body.signing.signer), account(silent.b.address))
  assert.equal(limited.body.signing.remainingUnits, String(cap))
  imageStage('limited-payment')
  const transfer = (units: bigint) =>
    limitedTransfer(edge, keys, silent.b, wallet, policy, chain.head(), units, feeKey)
  const paid = await transfer(1n)

  // Submission is the simulated node's: it debits B's cumulative on-chain budget once.
  chain.rpc('eth_sendRawTransaction', [paid], 'service')
  mined.add(paid)
  chain.mine(paid, { kind: 'payment', b: account(silent.b.address), units: 1n })
  const spent = await edge.login(keys, silent.b, wallet)
  assert.equal(spent.status, 200)
  assert.equal(spent.body.signing.remainingUnits, String(cap - 1n))
  await assert.rejects(transfer(cap), /Rejected signed action/, 'over-cap transfer accepted')
  imageStage('retired-original')
  await keys.attach('internal', a.id)
  assert.notEqual((await edge.login(keys, a, wallet)).status, 200, 'retired A logged in')

  // While B's grant is live, a promotion request is refused and records nothing.
  imageStage('promotion-early')
  const source: PromotionSource = {
    operation: silent.operation,
    review: silent.review,
    transactionHash: replaced.hash,
    blockNumber: replaced.number,
    finalizedAt: replaced.time,
  }
  opening = { source, status: null, reason: 'none', matureS: null }
  await refusedOpen('grant-unexpired')

  // 5. Expiry disables B; it grants nothing.
  imageStage('expiry')
  await moveTo(Number(expiry) * 1000 + 60_000)
  assert.equal((await status(silent.operation)).phase, 'expired')
  await keys.attach('internal', silent.b.id)
  assert.notEqual((await edge.login(keys, silent.b, wallet)).status, 200, 'expired B logged in')
  await assert.rejects(transfer(1n), /Rejected signed action/, 'expired B transfer accepted')

  // 6. Promotion on a fresh request: B possession, fresh H owner approval, C via KMS. Expiry
  // alone is not maturity: the replacement block may settle up to two operation leases after
  // its window opened, and the seven days run from that block. Before then the open is refused
  // (the branch a slow release takes); the clock then moves past maturity, as wall time would.
  const matureAt = maturity(source)

  if (chain.head().timestamp < matureAt) await refusedOpen('recovery-week')

  imageStage('promotion-mature')
  await moveTo(Math.max(system.clock.now(), (matureAt + 60) * 1000))
  imageStage('promotion-open')
  const opened = await openPromotion()
  assert.equal(opened.status, 200, 'promotion open refused')
  imageStage('promotion-terms')
  const r = opened.body as PromotionReview
  watch = {
    operation: silent.operation,
    packet: r.id,
    validAfter: r.validAfter,
    status: 'promotion-status',
    review: null,
  }
  assert.equal(r.originalTransactionHash, replaced.hash)
  assert.equal(r.originalFinalizedAt, String(replaced.time))
  assert.equal(r.limitedExpiry, String(expiry))
  assert.equal(r.limitedCapUnits, String(cap))
  assert.ok(r.validAfter >= matureAt)
  assert.equal(account(r.b.address), account(silent.b.address))
  assert.equal(account(r.h.address), account(h.address))
  assert.ok(BigInt(r.originalFinalizedAt) + BigInt(weekSeconds) <= BigInt(r.validAfter))
  imageStage('promotion-approval')
  const possession = await keys.sign(r.b, r.possession)
  await keys.attach('usb', h.id)
  const approval = await keys.sign(r.h, r.digest)
  const approve = (b: Hex, hSig: Hex) =>
    onSocket('promotion-approve', { operation: silent.operation, id: r.id, b, h: hSig })
  assert.equal((await approve(approval, possession)).status, 400, 'swapped approvals accepted')
  assert.equal(peers.state.signRequests, 1, 'swapped approvals reached the signer')
  chain.state.digest = r.digest

  // As for enrollment: once the reviewed window is open, publish a finalized head inside it before
  // the approval, as the live network would, instead of leaving it up to 22 seconds behind.
  if (r.validAfter <= Math.floor(system.clock.now() / 1000)) await freshHead(r.validAfter)

  assert.equal((await approve(possession, approval)).status, 200)
  assert.deepEqual(sponsorship, { calls: 1, outcome: 'ok' }, 'promotion fee refused')
  const promoted = await mineSealed(
    r.id,
    { kind: 'promote', config: r.nextConfig, b: account(r.b.address) },
    'promotion-broadcast',
    promotionLease(2),
  )
  imageStage('promotion-final')
  const promotion = async () =>
    (await onSocket('promotion-status', { operation: silent.operation })).body.phase
  await afterLeases(
    async () => (await promotion()) === 'recorded',
    promotionLease(2),
    'promotion not recorded',
  )
  assert.equal(peers.state.signatures, 2)
  assert.equal((await packet(r.id))?.settled, promoted.blockHash)
  imageStage('promoted-login')
  await keys.attach('internal', silent.b.id)
  const owner = await edge.login(keys, silent.b, wallet)
  assert.equal(owner.status, 200)
  assert.equal(owner.body.signing.phase, 'promoted')
  assert.equal(account(owner.body.signing.signer), account(silent.b.address))
  assert.ok(peers.state.deleted >= 2 && peers.state.queue.length === 0)

  // 7. Promoted B pays as the daily configured owner; its revoked access key cannot.
  imageStage('promoted-payment')
  const ownerConfig = owner.body.signing.config
  assert.ok(ownerConfig, 'promoted login without an owner configuration')
  await assert.rejects(transfer(1n), /Rejected signed action/, 'revoked B access key accepted')
  const ownerPaid = await ownerTransfer(
    edge,
    keys,
    silent.b,
    wallet,
    policy,
    chain.head(),
    ownerConfig,
    1n,
    feeKey,
  )
  chain.rpc('eth_sendRawTransaction', [ownerPaid], 'service')
  mined.add(ownerPaid)
  const ownerBlock = chain.mine(ownerPaid, { kind: 'owner-payment', b: account(silent.b.address) })
  assert.equal(chain.head().hash, ownerBlock.blockHash)
  const ownerReceipt = await client.getTransactionReceipt({ hash: ownerBlock.hash })
  assert.equal(ownerReceipt.status, 'success')
  assert.equal(ownerReceipt.blockHash, ownerBlock.blockHash)
  assert.equal(account(ownerReceipt.from), wallet)
  assert.equal(account(ownerReceipt.feePayer!), account(deployment.sponsor))
  assert.deepEqual(sponsorship, { calls: 1, outcome: 'ok' })
  assert.equal(chain.appAllowance(), 1n, 'recovery changed an unrelated allowance')
  console.log('Verified continuous Chromium enrollment, veto, silent replacement, limited B,')
  console.log('expiry, promotion and a promoted-owner payment on the production authority image')
  console.log('(simulated AWS, chain, time).')
} catch (error) {

  // Diagnostics are best effort and must not replace the journey's own failure.
  await diagnose(error).catch(() => undefined)
  throw error
} finally {
  heartbeat?.cancel()
  await keys.browser.close()

  if (listener.listening) await listener.drain()

  peers.server.closeAllConnections()
  peers.server.close()
  await close()
}
