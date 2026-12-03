import assert from 'node:assert/strict'
import test from 'node:test'
import { P256, PublicKey, Secp256k1 } from 'ox'
import { AccountConfig, SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import { createPublicClient, http, encodeFunctionData, keccak256, toHex } from 'viem'
import { tempoModerato } from 'viem/chains'
import { Abis, Account } from 'viem/tempo'
import { weekSeconds } from '../../chain/recovery/plan.ts'
import {
  authorizePromotion,
  reviewPromotion,
  verifyPromotionReceipt,
} from '../../chain/recovery/promotion.ts'
import { testDatabase } from '../../db/test-database.ts'
import { verifySourceAnchor } from '../../server/recovery-bridge/source-anchor.ts'
import { createIdentity } from '../../server/identity/index.ts'
import { recoveryRotation } from '../../server/identity/rotation.ts'
import {
  recoverySponsor,
  updateIntent,
  updatePlan,
  type RecoveryUpdate,
} from '../../server/relay/recovery-update.ts'
import { recoveryDelivery } from '../../server/submission/recovery.ts'
import { system } from '../../shared/runtime/index.ts'
import { deployment, sponsorKey } from '../../sim/sponsored/world.ts'
import { fixtureGenesis } from '../recovery-bridge/image-receipt.ts'
import { walletChain } from '../recovery-bridge/image-wallet-chain.ts'
import { journalStore } from '../recovery-relay/journal.ts'
import { assertion, possession } from '../recovery-relay/possession.ts'
import { actors, policy } from '../recovery-relay/world.ts'

// In-process Moderato transport; actual signed bytes, sponsor, SQL outbox, WebAuthn and login.
// The node offers receipts and canonical blocks but no log search or old contract state.
test('used wallet retains its app approval through post-expiry promotion', async (t) => {
  const { db, close } = await testDatabase()
  t.after(close)
  const keys = actors(42431)
  const { owners, grant } = keys
  const sponsor = deployment.sponsor
  let seconds = 1_800_000_000
  const clock = { ...system.clock, now: () => seconds * 1000 }
  const chain = walletChain(fixtureGenesis, owners.a, grant.token, sponsor, clock)
  const client = createPublicClient({
    chain: tempoModerato,
    cacheTime: 0,
    transport: http('http://wallet.invalid', {
      retryCount: 0,
      async fetchFn(_, init) {
        const { id, method, params } = JSON.parse(String(init?.body))

        if (method === 'eth_call') assert.equal(params[1], toHex(chain.head().number))

        assert.notEqual(method, 'eth_getLogs')
        const result = chain.rpc(method, params ?? [], 'service')
        return Response.json({ id, result, jsonrpc: '2.0' })
      },
    }),
  })
  const identity = createIdentity({
    db,
    rpId: policy.rpId,
    origin: policy.origin,
    runtime: { ...system, clock },
    recovery: { client, ...grant },
  })
  const post = (name: string, body: object) =>
    identity.routes.request('/api/identity/' + name, {
      method: 'POST',
      headers: { origin: policy.origin, host: policy.rpId, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  let counter = 1

  async function login(role: 'A' | 'B') {
    const key = role === 'A' ? keys.keyA : keys.keyB
    const challenge = await post('challenge', {})
    assert.equal(challenge.status, 200)
    const { challenge: nonce } = await challenge.json()
    return post('session', {
      challenge: nonce,
      publicKey: PublicKey.toHex(P256.getPublicKey({ privateKey: key }), { includePrefix: false }),
      assertion: assertion(key, role === 'A' ? 'YQ' : 'Yg', nonce, ++counter, role),
    })
  }

  const daily = await login('A')
  assert.equal(daily.status, 200)
  const cookie = daily.headers.get('set-cookie')!.split(';')[0]!
  const session = () => identity.routes.request('/api/identity/session', { headers: { cookie } })
  const fee = { gas: 100000n, maxFeePerGas: 100n, maxPriorityFeePerGas: 1n, feeToken: grant.token }
  const window = { validAfter: seconds, validBefore: seconds + 60 }
  const app = policy.controller
  const data = encodeFunctionData({ abi: Abis.tip20, functionName: 'approve', args: [app, 1n] })
  const prior = TxEnvelopeTempo.from({
    chainId: 42431,
    ...window,
    ...fee,
    nonce: 0n,
    feePayerSignature: null,
    calls: [{ to: grant.token, data }],
  })
  const seal = (
    tx: TxEnvelopeTempo.TxEnvelopeTempo,
    signature: SignatureEnvelope.SignatureEnvelope,
  ) => {
    const payload = TxEnvelopeTempo.getFeePayerSignPayload(tx, { sender: owners.a })
    return TxEnvelopeTempo.serialize(tx, {
      signature,
      feePayerSignature: Secp256k1.sign({ payload, privateKey: sponsorKey }),
    })
  }
  const bytes = seal(
    prior,
    SignatureEnvelope.from(await keys.a.sign({ hash: TxEnvelopeTempo.getSignPayload(prior) })),
  )
  chain.rpc('eth_sendRawTransaction', [bytes], 'service')
  chain.mine(bytes, { kind: 'approve-app', spender: app })
  assert.equal(chain.appAllowance(), 1n)
  const wallet = { owners, policyVersion: 'used-wallet' }
  const pins = {
    sponsor,
    token: grant.token,
    cap: grant.capUnits,
    policyVersion: wallet.policyVersion,
    wallet: async () => wallet,
  }
  const store = await journalStore(db)
  const sign = recoverySponsor(client, clock, policy, pins, sponsorKey, store.restart())
  const deliver = recoveryDelivery(client, clock, store.restart(), pins)

  async function settle(kind: 'enroll' | 'replace') {
    const update: RecoveryUpdate = {
      id: kind,
      sponsor,
      wallet,
      window,
      fee: { ...fee, nonce: kind === 'enroll' ? 1n : 2n },
      purpose: kind === 'enroll' ? { kind } : { kind, grant },
    }
    const plan = updatePlan(update)
    const proof = await possession(update, keys, db)
    await store.write({
      update,
      reviewed: updateIntent(update),
      possession: proof,
      replayContext: '1',
    })
    const payload = TxEnvelopeTempo.getSignPayload(plan.transaction)
    const hash =
      plan.current &&
      AccountConfig.getSignPayload({ account: owners.a, config: plan.current, payload })
    const sealed = await sign(
      kind,
      hash
        ? { h: await keys.h.sign({ hash }), c: await keys.c.sign({ hash }) }
        : { a: await keys.a.sign({ hash: payload }) },
    )
    await deliver(kind)
    const config = AccountConfig.getCommitment(plan.next)
    const included = chain.mine(
      chain.state.sends.at(-1)!,
      kind === 'enroll'
        ? { kind: 'upgrade', config }
        : {
            kind: 'replace',
            config,
            b: grant.b,
            expiry: BigInt(window.validAfter + weekSeconds),
            capUnits: grant.capUnits,
          },
    )
    assert.equal(included.hash, sealed)
    await deliver(kind)
    assert.ok((await store.state(kind)).resolved)
    return included
  }

  await settle('enroll')
  assert.equal((await session()).status, 200)
  const replaced = await settle('replace')
  seconds++
  chain.tick(0)
  const anchor = chain.head()
  const link = { transactionHash: replaced.hash, settled: replaced.blockHash, anchor }
  await verifySourceAnchor(client, anchor.number, link)
  await assert.rejects(
    verifySourceAnchor(client, anchor.number, {
      ...link,
      anchor: { number: anchor.number, hash: replaced.blockHash },
    }),
  )
  const rotation = recoveryRotation({
    db,
    client,
    clock,
    cosigner: owners.c,
    ...grant,
    load: async () => ({
      operationId: 'replace',
      wallet: owners.a,
      transactionHash: replaced.hash,
      window,
    }),
  })
  await rotation.arm('replace')
  assert.equal(await rotation.activate('replace'), 'activated')
  assert.equal((await session()).status, 401)
  assert.equal((await login('A')).status, 401)
  const limited = await login('B')
  assert.equal(limited.status, 200)
  const identityB = await limited.json()
  assert.equal(identityB.wallet, owners.a.toLowerCase())
  assert.equal(identityB.authority, 'limited')
  seconds += weekSeconds
  chain.tick(0)
  assert.equal((await login('B')).status, 401)
  const intent = {
    owners,
    grant,
    currentEpoch: 1,
    intentNonce: toHex(1, { size: 32 }),
    fee,
    original: {
      epoch: 1,
      finalizedAt: BigInt(replaced.time),
      expiry: BigInt(window.validAfter + weekSeconds),
      transactionHash: replaced.hash,
    },
    window: { validAfter: seconds, validBefore: seconds + 60 },
  }
  const plan = await reviewPromotion(client, clock, intent)
  const b = Account.fromHeadlessWebAuthn(keys.keyB, policy)
  const authorized = await authorizePromotion(
    client,
    clock,
    intent,
    {
      b: await b.sign({ hash: plan.possession }),
      h: await keys.h.sign({ hash: plan.digest }),
      c: await keys.c.sign({ hash: plan.digest }),
    },
    policy,
  )
  const promoted = seal(authorized.transaction, authorized.signature)
  chain.rpc('eth_sendRawTransaction', [promoted], 'service')
  chain.mine(promoted, {
    kind: 'promote',
    b: grant.b,
    config: AccountConfig.getCommitment(plan.nextConfig),
  })
  await verifyPromotionReceipt(client, clock, intent, {
    bytes: promoted,
    hash: keccak256(promoted),
    sponsor,
  })
  assert.equal(chain.appAllowance(), 1n)
  assert.equal(chain.state.sends.length, 4)
})
