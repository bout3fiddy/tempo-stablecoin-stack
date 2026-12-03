import assert from 'node:assert/strict'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createPublicClient, http, keccak256, toHex, type Hex } from 'viem'
import { tempoModerato } from 'viem/chains'
import { system } from '../../shared/runtime/index.ts'
import { feeUnits } from '../../shared/units.ts'
import type { PromotionReview } from '../../shared/protocol/recovery-service.ts'
import { bridgePort, account, site, rpId } from '../../server/recovery-bridge/protocol.ts'
import { publicBindings } from '../../server/recovery-bridge/pins.ts'
import { ledgerListener } from '../../server/recovery-bridge/listener.ts'
import { tlsIdentity } from '../../server/recovery-bridge/tls.ts'
import { appLedger } from '../../server/recovery-bridge/ledger.ts'
import { purposeJournal } from '../../server/recovery-bridge/journal.ts'
import { connectLedger } from '../../server/recovery-bridge/client.ts'
import { firstReservation, imageStage } from './image-stage.ts'
import { openLedger } from './private-world.ts'
import { imagePeers } from './image-peers.ts'
import { fixtureGenesis as genesis } from './image-receipt.ts'
import { promotionChain } from './image-promotion-chain.ts'
import { matureSource, actor } from './image-history.ts'
import { checkSourceAnchor, importLedger } from './image-import.ts'
import { checkRestore, feeBudget, waitFor, onSocket } from './image-journey.ts'

imageStage('ledger')
const { deployment: pins } = publicBindings(system.env)

const { db, close } = await openLedger()
const client = createPublicClient({
  chain: tempoModerato,
  cacheTime: 0,
  transport: http('http://127.0.0.1:9988', { retryCount: 0 }),
})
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
const source = await matureSource({ policy, policyVersion: journal.policyVersion })
const chain = promotionChain(genesis, source, pins.token, pins.sponsor)
const peers = imagePeers(system.env.RECOVERY_EXPECTED_SIGNER!, genesis, chain)
const ledger = appLedger(db, client, system, pins, policy, journal)
let sealedReplies = 0
let feeCalls = 0
const listener = ledgerListener(
  tlsIdentity(system, 'ledger'),
  1n,
  ledger,
  {
    ...ledger,
    async promotionSponsor(...args) {
      await firstReservation(() => ledger.promotionSponsor(...args))
      feeCalls++
      throw Error('Injected loss after durable promotion fee reservation')
    },
    async promotionSealed(...args) {
      const bytes = await ledger.promotionSealed(...args)

      if (bytes) sealedReplies++

      return bytes
    },
  },
  system.scheduler,
)
const target = { host: system.env.RECOVERY_BRIDGE_IP!, port: bridgePort }
const call = connectLedger(system, '1', target, tlsIdentity(system, 'recovery'))
const signal = system.scheduler.timeout(260000)

try {
  peers.server.listen(9988, '0.0.0.0')
  await once(peers.server, 'listening')
  await importLedger(db, source, pins.token)

  imageStage('source-anchor')
  await checkSourceAnchor(db, client, genesis, source)
  listener.listen(bridgePort, target.host)
  await once(listener, 'listening')
  imageStage('mtls')
  assert.deepEqual(await call('deployment', {}, signal), pins)
  await writeFile('/fixture/history', JSON.stringify(source), { mode: 0o600 })
  imageStage('ready')
  await writeFile('/tmp/bridge-ready', 'ready')
  await waitFor(
    async () => (await onSocket('readyz').catch(() => null))?.status === 204,
    240,
    'Authority not ready',
  )
  imageStage('promotion-open')
  const operation = source.bearer
  const opened = await onSocket('promotion-open', { operation })
  assert.equal(opened.status, 200)
  const r = opened.body as PromotionReview
  assert.equal(r.originalTransactionHash, source.hash)
  chain.state.review = r
  imageStage('promotion-approval')
  const h = await actor(402n).account.sign({ hash: r.digest as Hex })
  const b = await actor(403n).account.sign({ hash: r.possession as Hex })
  const approve = (possession: Hex, holder: Hex) =>
    onSocket('promotion-approve', { operation, id: r.id, b: possession, h: holder })
  assert.equal((await approve(h, b)).status, 400)
  assert.equal(peers.state.signatures, 0)
  imageStage('journal-release')
  assert.equal((await approve(b, h)).status, 400, 'lost fee reply must not claim success')
  assert.equal(feeCalls, 1)
  imageStage('journal-idempotence')
  assert.equal((await approve(b, h)).status, 400)
  imageStage('journal-packet')
  const row = async () =>
    (
      await db.transaction((tx) =>
        tx.query(`SELECT hash,bytes,settled,day FROM recovery_bridge.packet WHERE id=$1`, [r.id]),
      )
    ).rows[0]
  const packet = await row()
  assert.ok(packet && keccak256(packet.bytes) === packet.hash)
  assert.equal(feeCalls, 1)
  assert.equal(peers.state.signatures, 1)
  imageStage('journal-reservation')
  const budget = () => feeBudget(db, pins, r.wallet, packet.day)
  const reserved = { sponsor: 1n, wallet: 1n, spent: 0n }
  assert.deepEqual(await budget(), reserved)
  imageStage('replay')
  await waitFor(async () => chain.state.sends.length >= 2, 480, 'Sealed promotion did not replay')
  assert.ok(sealedReplies > 0)
  assert.deepEqual(chain.state.sends, [packet.bytes, packet.bytes])
  imageStage('receipt')
  chain.finalize(packet.bytes)
  chain.state.wrongDebit = true
  await assert.rejects(call('deliver', { hash: packet.hash }, signal))
  assert.equal((await row())?.settled, null)
  assert.deepEqual(await budget(), reserved)
  chain.state.wrongDebit = false
  imageStage('settlement')
  await waitFor(
    async () => (await onSocket('promotion-status', { operation })).body.phase === 'recorded',
    360,
    'No finalized ownership',
  )
  const final = chain.state.final!.block.hash
  assert.equal((await row())?.settled, final)
  const { rows } = await db.transaction((tx) =>
    tx.query(
      `SELECT p.block_hash,p.transaction_hash FROM recovery_promotions p
       JOIN recovery_signers b USING(id) WHERE p.operation_id=$1 AND b.wallet=$2`,
      [r.id, r.wallet],
    ),
  )
  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.transaction_hash, packet.hash)
  assert.equal(rows[0]!.block_hash, final)
  const charged = { sponsor: 0n, wallet: 0n, spent: 1n }
  assert.deepEqual(await budget(), charged)
  assert.equal(await call('deliver', { hash: packet.hash }, signal), final)
  assert.deepEqual(await budget(), charged)
  assert.equal(chain.state.sends.length, 2)
  assert.equal(peers.state.signatures, 1)
  await checkRestore(() => peers.state.revision++, 'promotion-status', operation)
} finally {
  await listener.drain()
  peers.server.closeAllConnections()
  peers.server.close()
  await close()
}
