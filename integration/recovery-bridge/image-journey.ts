import assert from 'node:assert/strict'
import { request } from 'node:http'
import { Hono } from 'hono'
import { PublicKey } from 'ox'
import { Authenticator as Attestation } from 'ox/webauthn'
import { bytesToHex, type Hex } from 'viem'
import { Account } from 'viem/tempo'
import { Random } from '../../sim/random.ts'
import { imageStage } from './image-stage.ts'
import { authenticator } from '../../sim/domain/authenticator.ts'
import { system } from '../../shared/runtime/index.ts'
import type { Database } from '../../db/index.ts'
import { createIdentity, type AuthEnv } from '../../server/identity/index.ts'
import { walletRecoveryRoutes } from '../../server/main/recovery-routes.ts'
import type { ReviewPolicy } from '../../server/recovery-bridge/policy.ts'
import { account, rpId, site, type PublicPins } from '../../server/recovery-bridge/protocol.ts'

export function onSocket(name: string, value?: object) {
  const body = value ? JSON.stringify(value) : null
  return new Promise<{ status: number; body: Record<string, any> }>((resolve, reject) => {
    const req = request(
      {
        socketPath: '/run/recovery/http.sock',
        agent: false,
        signal: system.scheduler.timeout(5000),
        path: body ? '/api/recovery/' + name : '/readyz',
        method: body ? 'POST' : 'GET',
        headers: {
          host: rpId,
          ...(body && {
            origin: site,
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
          }),
        },
      },
      async (res) => {
        try {
          let text = ''

          for await (const chunk of res) {
            text += chunk.toString()
            assert.ok(text.length <= 65536)
          }

          resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : {} })
        } catch (error) {
          reject(error)
        }
      },
    )
    req.once('error', reject)
    req.end(body)
  })
}

export async function waitFor(predicate: () => Promise<boolean>, attempts: number, label: string) {
  for (let i = 0; i < attempts; i++) {
    if (await predicate()) return

    await system.scheduler.sleep(250)
  }

  assert.fail(label)
}

// Read the actual balances, not just the packet's settlement marker. A refused receipt must
// leave both reservations intact; a duplicate finalized delivery must not charge a second fee.
export async function feeBudget(db: Database, pins: PublicPins, wallet: string, day: number) {
  const { rows } = await db.transaction((tx) =>
    tx.query(
      `SELECT s.reserved AS sponsor, w.reserved AS wallet, w.spent FROM sponsor_budget s,
       wallet_budget w WHERE s.payer=$1 AND s.token=$2 AND w.owner=$3 AND w.day=$4`,
      [pins.sponsor, pins.token, wallet, day],
    ),
  )
  assert.equal(rows.length, 1, 'missing fee budget for packet day')
  const row = rows[0]!
  return { sponsor: BigInt(row.sponsor), wallet: BigInt(row.wallet), spent: BigInt(row.spent) }
}

// An already unhealthy authority also returns 503. Observe a healthy socket and a usable
// operation first, then prove restoring an older cursor closes both paths.
export async function checkRestore(
  advanceRevision: () => void,
  status: 'status' | 'promotion-status',
  operation: string,
) {
  imageStage('fence')
  await waitFor(async () => (await onSocket('readyz')).status === 204, 20, 'unhealthy before skew')
  assert.equal((await onSocket(status, { operation })).status, 200)
  advanceRevision()
  assert.equal((await onSocket('readyz')).status, 503)
  // Once the revision fence detects skew, the authority drains and exits cleanly so Docker
  // restarts into reconcile(); accept either 400 (mid-drain) or a closed socket.
  const after = await onSocket(status, { operation }).catch(() => null)
  assert.ok(after === null || after.status === 400)
}

export async function setupOriginal(
  db: Database,
  pins: PublicPins,
  mail: () => string,
  checkPolicy: (wallet: ReturnType<typeof account>) => Promise<ReviewPolicy>,
) {
  imageStage('issuer-key')
  const identity = createIdentity({ db, runtime: system, rpId, origin: site })
  const app = new Hono<AuthEnv>()
  app.route('/', identity.routes)
  app.route('/', walletRecoveryRoutes(db, system, pins, identity.requireWallet))
  const a = authenticator(new Random(253n))
  const h = authenticator(new Random(254n))
  let cookie = ''

  async function publicPost(name: string, value: object) {
    const res = await app.request(site + '/api/identity/' + name, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Host: rpId,
        Origin: site,
        Cookie: cookie,
        'X-Expected-Wallet': a.wallet,
      },
      body: JSON.stringify(value),
    })
    assert.equal(res.status, 200, name)
    cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie
    return res.json()
  }

  imageStage('original-challenge')
  const { challenge } = await publicPost('challenge', {})
  imageStage('original-session')
  await publicPost('session', {
    challenge,
    publicKey: a.publicKey,
    assertion: a.assert(challenge, { origin: site, rpId }),
  })
  assert.ok(cookie)
  imageStage('original-eligibility')
  const eligibility = await app.request(site + '/api/identity/recovery-bridge', {
    headers: { Host: rpId, Cookie: cookie, 'X-Expected-Wallet': a.wallet },
  })
  assert.equal(eligibility.status, 200)
  assert.deepEqual(await eligibility.json(), { available: true })
  imageStage('inbox-binding')
  const inbox = 'holder@example.invalid'
  const { bridge } = await publicPost('recovery-bridge', { inbox })

  async function post(name: string, value: object) {
    const response = await onSocket(name, value)
    assert.equal(response.status, 200, name)
    return response.body
  }

  imageStage('mail')
  const { operation } = await post('enroll', { bridge, inbox })
  assert.equal((await onSocket('enroll', { bridge, inbox })).status, 400)
  const match = /#verify-inbox:([a-f0-9-]{36}):(0x[a-f0-9]{64})/.exec(mail())
  assert.ok(match)
  const [, id, token] = match
  await publicPost('recovery-inbox', { id, token })
  await post('verify-inbox', { id, token })
  imageStage('credentials')
  const start = async () => (await post('begin', { operation })).options.challenge as string
  const finish = async (proof: object) =>
    post('finish', { operation, proofJSON: JSON.stringify(proof) })
  const register = await start()
  const authData = Attestation.getAuthenticatorData({
    rpId,
    flag: 0x45,
    credential: {
      id: Buffer.from(h.id, 'base64url'),
      publicKey: PublicKey.fromHex(h.publicKey),
    },
  })
  const object = Attestation.getAttestationObject({ authData })
  await finish({
    id: h.id,
    rawId: h.id,
    type: 'public-key',
    authenticatorAttachment: 'cross-platform',
    clientExtensionResults: {},
    response: {
      clientDataJSON: Buffer.from(
        JSON.stringify({
          type: 'webauthn.create',
          origin: site,
          challenge: register,
        }),
      ).toString('base64url'),
      attestationObject: Buffer.from(object.slice(2), 'hex').toString('base64url'),
    },
  })
  const terms = await checkPolicy(account(a.wallet))
  imageStage('review-prepare')
  const review = await post('prepare', { operation })
  imageStage('review-pins')
  assert.equal(review.wallet, a.wallet)
  assert.equal(review.backup, h.wallet)
  assert.equal(account(review.cosigner), pins.cosigner)
  assert.equal(review.sponsor, pins.sponsor)
  assert.equal(review.token, pins.token)
  assert.equal(review.generation, pins.generation)
  assert.equal(review.policyVersion, terms.policyVersion)
  assert.equal(review.historyFrom, undefined)
  assert.equal(review.validBefore - review.validAfter, terms.policy.quoteSeconds)
  imageStage('owner-signature')
  const key = bytesToHex(new Random(253n).bytes(32))
  const owner = Account.fromHeadlessWebAuthn(key, { origin: site, rpId })
  const signature = await owner.sign({ hash: review.digest as Hex })
  imageStage('premature-approval')
  assert.equal((await onSocket('approve', { operation, signature })).status, 400)
  imageStage('holder-challenge')
  const holder = await post('begin', { operation })
  assert.equal(holder.role, 'H')
  assert.deepEqual(holder.review, review)
  imageStage('holder-proof')
  await finish({
    ...h.assert(holder.options.challenge, { origin: site, rpId, counter: 1 }),
    authenticatorAttachment: 'cross-platform',
  })
  imageStage('owner-approval')
  await post('approve', { operation, signature })
  return { id: review.operationId, signature, operation }
}
