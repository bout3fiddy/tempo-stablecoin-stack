// Real private HTTP service and isolated PostgreSQL. Only external session, mail, delivery
// evidence and chain ports are local fixtures; no production endpoint, credential or chain.
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { AccountConfig } from 'ox/tempo'
import { Secp256k1, Signature } from 'ox'
import { Account } from 'viem/tempo'
import { getAddress, keccak256, toHex, zeroHash, type Hex } from 'viem'
import type { Route } from '@playwright/test'
import { sponsorPolicy } from '../../server/main/config'
import { deployment } from '../../sim/sponsored/world'
import { enrollment } from '../../chain/recovery/plan'
import { httpIntake } from '../../server/main/listener'
import { signingClaims } from '../../server/recovery-runtime/claim'
import { recoveryService } from '../../server/recovery-service/index'
import type { Ports } from '../../server/recovery-service/model'
import { sessionBridgeDomain } from '../../shared/protocol/recovery-service'
import { system } from '../../shared/runtime'
import { fixtureUrl } from '../recovery-store/world'
import type { Identity } from '../../web/wallet/passkey'
import { origin, token } from './site'

type Mined = { action: 'upgrade' | 'replace'; number: bigint; blockHash: Hex }

export async function service(daily: Identity) {
  const generation = BigInt('0x' + system.entropy.uuid().replaceAll('-', '').slice(0, 15)) + 1n
  const pair = generateKeyPairSync('ed25519')
  const sponsorKey = toHex(777n, { size: 32 })
  const cosignerKey = toHex(888n, { size: 32 })
  const settings = {
    origin,
    token,
    generation,
    connectionString: fixtureUrl(),
    sessionPublicKey: pair.publicKey,
    capUnits: 100_000_000n,
    recoveryPeriodSeconds: 20,
    sponsor: Account.fromSecp256k1(sponsorKey).address,
    cosigner: Account.fromSecp256k1(cosignerKey).address,
  } as const
  let now = Date.now()
  const state = {
    mail: null as Parameters<Ports['mail']>[0] | null,
    sends: 0,

    // Private provider evidence keyed by operation id. No browser or inbox action writes it.
    delivered: new Map<string, string>(),
    evidenceReads: 0,
    head: 6n,
    mined: new Map<Hex, Mined>(),
    approvals: 0,
    claims: 0,
    activated: [] as { wallet: string; credential: string; blockNumber: bigint }[],
    corrupt: null as 'digest' | 'window' | 'signer' | 'intent' | null,
  }
  let config = zeroHash as Hex
  const policy = sponsorPolicy({ ...deployment, token }, origin, {
    gasLimit: 3_000_000n,
    priorityLimit: 1n,
    feePerGasLimit: 2n,
    perWalletDay: deployment.maxFeeUnits,
  })
  let holder: Hex | null = null
  const upgradeFinal = () =>
    [...state.mined.values()].some((m) => m.action === 'upgrade' && m.number <= state.head)
  const verifyEnrollment: Ports['verifyEnrollment'] = async (wallet, expectedGeneration) => {
    assert.ok(upgradeFinal() && holder && expectedGeneration === generation)
    assert.equal(getAddress(wallet), daily.address)
    return {
      wallet,
      holder,
      cosigner: settings.cosigner.toLowerCase() as Hex,
      config,
      inbox: 'recipient@example.invalid',
    }
  }

  // The signer's independent journal read: a claim it cannot load is never signed.
  const claims = signingClaims(settings, { ...system.clock, now: () => now }, verifyEnrollment)
  const ports: Ports = {
    currentGeneration: () => generation,
    reviewPolicy: async () => ({ policy, policyVersion: 'browser-v1' }),
    verifyEnrollment,
    currentConfig: async () => config,
    fees: async () => ({
      gas: 3_000_000n,
      maxFeePerGas: 2n,
      maxPriorityFeePerGas: 1n,
      feeToken: token,
      nonce: BigInt(state.mined.size),
    }),
    preflight: async (review) => {
      const { wallet, backup, cosigner } = review
      assert.equal(getAddress(wallet), getAddress(daily.address))
      const owners = { a: getAddress(wallet), h: getAddress(backup), c: getAddress(cosigner) }

      if (review.action === 'upgrade') {
        holder = owners.h.toLowerCase() as Hex
        config = AccountConfig.getCommitment(enrollment(owners).config)
      }
    },
    sponsorPacket: async ({ feePayload }) =>
      Secp256k1.sign({ privateKey: sponsorKey, payload: feePayload }),
    broadcast: async (bytes, signal) => {
      const hash = keccak256(bytes)
      const known = state.mined.get(hash)

      if (known) return hash

      const action = upgradeFinal() ? 'replace' : 'upgrade'
      const number = action === 'upgrade' ? 7n : 9n
      assert.ok(!signal.aborted)
      state.mined.set(hash, { action, number, blockHash: keccak256(toHex(`block ${number}`)) })
      return hash
    },
    receipt: async (hash) => {
      const m = state.mined.get(hash)
      return m
        ? { status: 'success', number: m.number, transactionHash: hash, blockHash: m.blockHash }
        : null
    },
    finalizedHeight: async () => ({ chainId: 42431, number: state.head }),

    // These journeys always land or end in their window: nothing here may lapse.
    lapse: async () => null,
    blockHash: async (height) => keccak256(toHex(`block ${height}`)),
    verifyFinal: async (review, hash, block) => {
      const m = state.mined.get(hash)
      assert.ok(m && m.number <= state.head && block === m.blockHash)
      assert.equal(review.action, m.action)
      return m.number
    },
    mail: async (mail) => {
      state.mail = mail
      state.sends++
    },
    delivered: async ({ id, inbox }) => {
      state.evidenceReads++
      assert.equal(inbox, 'recipient@example.invalid')
      const deliveryId = state.delivered.get(id)
      return deliveryId ? { deliveryId } : null
    },
    activateLimited: async (input) => {
      const m = state.mined.get(input.transactionHash)
      assert.ok(m?.action === 'replace' && m.number === input.blockNumber)
      state.activated.push({
        wallet: input.wallet,
        credential: input.credential.address,
        blockNumber: input.blockNumber,
      })
    },
    signClaim: async ({ id, claimId, review, generation: g }, signal) => {
      const committed = await claims.load(id, claimId, signal)
      assert.equal(committed.digest, review.digest)
      assert.equal(g, generation)
      state.claims++
      return Signature.toDerBytes(
        Secp256k1.sign({ payload: review.digest, privateKey: cosignerKey }),
      )
    },
  }
  const runtime = {
    ...system,
    env: { ...system.env, RECOVERY_VETO_SECONDS: '20' },
    clock: { ...system.clock, now: () => now },
    scheduler: { ...system.scheduler, every: () => ({ cancel() {} }) },
  }
  const api = await recoveryService(settings, ports, runtime).catch(async (error: unknown) => {
    await claims.close()
    throw error
  })
  let port = 0
  const intake = httpIntake({ hostname: '127.0.0.1', port: 0 }, api.fetch, (bound) => {
    port = bound
  })

  try {
    await intake.open()
    intake.listening!()
    assert.ok(port > 0)
  } catch (error) {
    await Promise.all([api.close(), claims.close()])
    throw error
  }

  // Isolated issuer port. Keep signing material in Node; only an admitted fixture POST calls it.
  function issueBridge() {
    const bridgeClaims = {
      audience: origin + '/api/recovery/enroll',
      generation: String(generation),
      id: system.entropy.uuid(),
      issuedMs: now,
      expiresMs: now + 60_000,
      wallet: daily.address.toLowerCase(),
      credentialId: daily.id,
      publicKey: daily.publicKey,
      counter: 0,
    }
    const encoded = Buffer.from(JSON.stringify(bridgeClaims)).toString('base64url')
    const signature = sign(null, Buffer.from(sessionBridgeDomain + encoded), pair.privateKey)
    return encoded + '.' + signature.toString('base64url')
  }

  async function proxy(route: Route) {
    const req = route.request()
    const path = new URL(req.url()).pathname
    assert.equal(req.method(), 'POST')
    assert.equal(req.headers().origin, origin)
    assert.ok(!(await req.allHeaders()).cookie, 'Wallet cookie crossed the recovery boundary.')
    const response = await route.fetch({
      url: `http://127.0.0.1:${port}${path}`,
      headers: { host: 'localhost', origin, 'content-type': req.headers()['content-type']! },
      maxRedirects: 0,
    })

    if (path.endsWith('/approve') && response.ok()) state.approvals++

    if (state.corrupt && path.endsWith('/prepare') && response.ok()) {
      const json = await response.json()
      const alteration =
        state.corrupt === 'digest'
          ? { digest: zeroHash }
          : state.corrupt === 'intent'
            ? { intent: zeroHash }
            : state.corrupt === 'window'
              ? { validBefore: json.validAfter + 121 }
              : { publicKey: '0x' + '00'.repeat(64) }
      return route.fulfill({ json: { ...json, ...alteration } })
    }

    return route.fulfill({ response })
  }

  return {
    state,
    issueBridge,
    async close() {
      try {
        await intake.close()
      } finally {
        await Promise.all([api.close(), claims.close()])
      }
    },
    proxy,
    now: () => now,
    advance: (elapsedMs = 30_001) => {
      assert.ok(Number.isSafeInteger(elapsedMs) && elapsedMs > 0)
      now += elapsedMs
      return api.advance()
    },
    at: (ms: number) => {
      assert.ok(Number.isSafeInteger(ms) && ms >= now)
      now = ms
      return api.advance()
    },
  }
}
