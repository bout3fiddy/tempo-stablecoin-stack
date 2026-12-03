import assert from 'node:assert/strict'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createPublicClient, http, keccak256, toHex } from 'viem'
import { tempoModerato } from 'viem/chains'
import { system } from '../../shared/runtime/index.ts'
import { feeUnits } from '../../shared/units.ts'
import { appLedger } from '../../server/recovery-bridge/ledger.ts'
import { purposeJournal } from '../../server/recovery-bridge/journal.ts'
import { publicBindings } from '../../server/recovery-bridge/pins.ts'
import { ledgerListener } from '../../server/recovery-bridge/listener.ts'
import { connectLedger, ledgerBindings } from '../../server/recovery-bridge/client.ts'
import { tlsIdentity } from '../../server/recovery-bridge/tls.ts'
import { account, bridgePort, rpId, site } from '../../server/recovery-bridge/protocol.ts'
import { imagePeers } from './image-peers.ts'
import { firstReservation, imageStage } from './image-stage.ts'
import { finalBlock, fixtureGenesis as genesis } from './image-receipt.ts'
import { openLedger } from './private-world.ts'
import { checkRestore, feeBudget, onSocket, setupOriginal, waitFor } from './image-journey.ts'

// Runs in an isolated container, never on a hosted wallet or external RPC. Only the identity,
// mail, fence and chain peers are scripted. No signing input or SQL result is fabricated.
imageStage('ledger')
const { deployment: pins } = publicBindings(system.env)

const peers = imagePeers(system.env.RECOVERY_EXPECTED_SIGNER!, genesis)
peers.server.listen(9988, '0.0.0.0')
await once(peers.server, 'listening')
const client = createPublicClient({
  chain: tempoModerato,
  cacheTime: 0,
  transport: http('http://127.0.0.1:9988', { retryCount: 0 }),
})
const { db, close } = await openLedger()
const policy = {
  chainId: 42431,
  token: pins.token,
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
const journal = purposeJournal(db, client, system, pins, policy, toHex(881n, { size: 32 }))
const ledger = appLedger(db, client, system, pins, policy, journal)
let reservationStarted = false
let committedWithoutReply = false
let recoveredReplies = 0
const server = ledgerListener(
  tlsIdentity(system, 'ledger'),
  1n,
  ledger,
  {
    ...ledger,
    async sponsor(...args) {
      if (reservationStarted) return ledger.sponsor(...args)

      reservationStarted = true
      await firstReservation(() => ledger.sponsor(...args))
      committedWithoutReply = true
      throw new Error('Injected loss after ledger commit')
    },
    async sealed(...args) {
      const bytes = await ledger.sealed(...args)

      if (bytes !== null) recoveredReplies++

      return bytes
    },
  },
  system.scheduler,
)
const target = { host: system.env.RECOVERY_BRIDGE_IP!, port: bridgePort }
const visitor = tlsIdentity(system, 'recovery')
const call = connectLedger(system, '1', target, visitor)
const signal = system.scheduler.timeout(150000)

try {
  imageStage('mtls')
  server.listen(bridgePort, target.host)
  await once(server, 'listening')
  assert.deepEqual(await call('deployment', {}, signal), pins)
  const unpinned = connectLedger(system, '1', target, { ...visitor, peer: '0'.repeat(64) })
  await assert.rejects(unpinned('deployment', {}, signal))
  await assert.rejects(call('sponsor', { digest: genesis }, signal))

  // Eight outstanding reads exhaust this client. Hold them in the same JS turn, before any
  // TLS completion, and prove that capacity is released when they finish.
  const reads = Array.from({ length: 8 }, () => call('deployment', {}, signal))
  await assert.rejects(call('deployment', {}, signal))
  await Promise.all(reads)
  imageStage('ready')
  await writeFile('/tmp/bridge-ready', 'ready')
  await waitFor(
    async () => (await onSocket('readyz').catch(() => null))?.status === 204,
    240,
    'verified authority never opened its private socket',
  )
  const { id, signature, operation } = await setupOriginal(
    db,
    pins,
    () => peers.state.mail,
    async (wallet) => {
      imageStage('review-policy')
      const bridge = await ledgerBindings(system, pins, call)
      const terms = await bridge.reviewPolicy(wallet, signal)
      assert.deepEqual(terms, { policy, policyVersion: journal.policyVersion })
      return terms
    },
  )

  if (!reservationStarted) imageStage('journal-release')

  await waitFor(async () => committedWithoutReply, 80, 'fee reservation did not commit')
  imageStage('journal-packet')
  const read = () =>
    db.transaction(
      async (tx) =>
        (
          await tx.query(
            `SELECT evidence,bytes,hash,day,sends,settled FROM recovery_bridge.packet WHERE id=$1`,
            [id],
          )
        ).rows[0],
    )
  const packet = await read()
  assert.ok(packet)
  assert.equal(keccak256(packet.bytes), packet.hash)
  const sponsor = (evidence: unknown) =>
    call('sponsor', { id, claimId: null, senderSignature: signature, evidence }, signal)
  imageStage('journal-proof-control')
  const altered = structuredClone(packet.evidence)
  altered.possession.proofJSON = '{}'
  await assert.rejects(sponsor(altered))
  imageStage('journal-fee-control')
  const changed = structuredClone(packet.evidence)
  changed.review.fee.gas = '1'
  await assert.rejects(sponsor(changed))
  imageStage('journal-idempotence')
  await sponsor(packet.evidence)
  imageStage('journal-reservation')
  const budget = () => feeBudget(db, pins, packet.evidence.review.wallet, packet.day)
  const reserved = { sponsor: 1n, wallet: 1n, spent: 0n }
  assert.deepEqual(await budget(), reserved)
  imageStage('replay')
  await waitFor(
    async () => peers.state.sends.length === 1,
    180,
    'worker did not dispatch after seal',
  )
  await waitFor(
    async () => peers.state.sends.length === 2,
    180,
    'worker did not replay after a lost broadcast response',
  )
  assert.deepEqual(peers.state.sends, [packet.bytes, packet.bytes])
  assert.equal((await read())?.sends, 2)
  assert.ok(committedWithoutReply && recoveredReplies > 0, 'split commit was not repaired')
  imageStage('receipt')
  peers.state.wrongFinal = true
  await assert.rejects(call('deliver', { hash: packet.hash }, signal))
  assert.equal((await read())?.settled, null, 'unproved receipt released the reservation')
  assert.deepEqual(await budget(), reserved)
  peers.state.config = packet.evidence.review.nextConfig
  peers.state.final = finalBlock(
    packet.bytes,
    genesis,
    account(packet.evidence.review.wallet),
    pins.token,
    pins.sponsor,
  )
  await waitFor(
    async () => (await onSocket('status', { operation })).body.phase === 'enrolled',
    180,
    'independent receipt and identity verification did not complete',
  )
  assert.equal((await read())?.settled, peers.state.final.receipt.blockHash)
  imageStage('settlement')
  const charged = { sponsor: 0n, wallet: 0n, spent: 1n }
  assert.deepEqual(await budget(), charged)
  assert.equal(await call('deliver', { hash: packet.hash }, signal), peers.state.final.block.hash)
  assert.deepEqual(await budget(), charged)
  assert.equal(peers.state.sends.length, 2)
  assert.ok(peers.state.revision > 0n, 'no external mutation reservation')
  await checkRestore(() => peers.state.revision++, 'status', operation)
  console.log('Verified native ledger, worker, private socket, receipt refusal and replay.')
} finally {
  peers.server.closeAllConnections()
  peers.server.close()

  if (server.listening) await server.drain()

  await close()
}
