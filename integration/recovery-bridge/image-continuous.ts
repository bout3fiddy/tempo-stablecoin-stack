// Phases of the continuous private-image journey. The wallet edge mirrors the production
// composition in server/main/protected.ts: identity with the recovery payment authority, the
// recovery routes and the purpose journal's replacement window. Every credential is Chromium's.
import assert from 'node:assert/strict'
import { Hono } from 'hono'
import { PublicKey } from 'ox'
import { AccountConfig, TxEnvelopeTempo } from 'ox/tempo'
import { isAddressEqual, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { Account, Transaction } from 'viem/tempo'
import type { Client } from '../../chain/deploy/network.ts'
import type { Database } from '../../db/index.ts'
import type { RecoveryRequest } from '../../shared/protocol/recovery-credential.ts'
import type { RecoveryReview } from '../../shared/protocol/recovery-service.ts'
import { system } from '../../shared/runtime/index.ts'
import { tokenUnits } from '../../shared/units.ts'
import { createIdentity, type AuthEnv } from '../../server/identity/index.ts'
import { walletPaymentAuthority } from '../../server/main/payment-authority.ts'
import { walletRecoveryRoutes } from '../../server/main/recovery-routes.ts'
import type { purposeJournal } from '../../server/recovery-bridge/journal.ts'
import type { publicBindings } from '../../server/recovery-bridge/pins.ts'
import { account, rpId, site } from '../../server/recovery-bridge/protocol.ts'
import { review as paymentReview, type Policy } from '../../server/relay/prepare.ts'
import { coSign, verifyHandoff } from '../../server/relay/policy.ts'
import type { bridgeBrowser, Passkey } from './image-browser.ts'
import { imageStage } from './image-stage.ts'

type Keys = Awaited<ReturnType<typeof bridgeBrowser>>
type Bindings = ReturnType<typeof publicBindings>
const inbox = 'holder@example.invalid'

export function walletEdge(
  db: Database,
  client: Client,
  journal: ReturnType<typeof purposeJournal>,
  { deployment, pins }: Bindings,
) {
  const authority = walletPaymentAuthority(
    db,
    client,
    system.clock,
    { ...pins, cosigner: deployment.cosigner },
    async (tx, id, hash) => {
      const packet = await journal.attempt(tx, id)
      assert.ok(packet && packet.saved.hash === hash && packet.saved.update.id === id)
      assert.equal(packet.saved.update.purpose.kind, 'replace')
      return packet.saved.update.window
    },
  )
  const identity = createIdentity({
    db,
    runtime: system,
    rpId,
    origin: site,
    paymentAuthority: authority,
    recovery: { client, token: deployment.token, capUnits: pins.capUnits },
  })
  const app = new Hono<AuthEnv>()
  app.route('/', identity.routes)
  app.route('/', walletRecoveryRoutes(db, system, deployment, identity.requireWallet))
  let cookie = ''
  let sessionStatus = 0

  // Wallet identity routes in this process; the browser cookie is held here.
  async function send(name: string, wallet: Address, body?: object) {
    const res = await app.request(site + '/api/identity/' + name, {
      method: body ? 'POST' : 'GET',
      headers: {
        Host: rpId,
        Cookie: cookie,
        'X-Expected-Wallet': wallet,
        ...(body && { Origin: site, 'Content-Type': 'application/json' }),
      },
      ...(body && { body: JSON.stringify(body) }),
    })
    const set = res.headers.get('set-cookie')?.split(';')[0]

    if (res.status === 200 && set) cookie = set

    return { status: res.status, body: await res.json().catch(() => null) }
  }

  // A fresh native login: identity challenge, Chromium assertion, session.
  async function login(keys: Keys, key: Passkey, wallet: Address) {
    cookie = ''
    const challenge = await send('challenge', wallet, {})
    assert.equal(challenge.status, 200)
    const assertion = await keys.login(challenge.body.challenge, key.id)
    const session = await send('session', wallet, {
      challenge: challenge.body.challenge,
      publicKey: key.publicKey,
      assertion,
    })
    sessionStatus = session.status
    return session
  }

  // HTTP status of the latest session attempt, for the secret-free failure diagnostic.
  return { authority, send, login, sessionStatus: () => sessionStatus }
}

export type WalletEdge = ReturnType<typeof walletEdge>

// One purpose-bound native ceremony with whatever authenticator is attached.
async function step(keys: Keys, operation: string) {
  const request = await keys.post<RecoveryRequest & { review?: RecoveryReview }>('begin', {
    operation,
  })
  const proofJSON = await keys.perform(request)
  await keys.post('finish', { operation, proofJSON })
  return { request, proofJSON }
}

// `beforeApproval` runs after the reviewed upgrade exists and before A's owner approval; the
// driver uses it to make the reviewed window observable on the finalized chain.
export async function enrollInBrowser(
  edge: WalletEdge,
  keys: Keys,
  a: Passkey,
  mail: () => string,
  beforeApproval: (operation: string, review: RecoveryReview) => Promise<void>,
) {
  imageStage('browser-login')
  const original = await edge.login(keys, a, a.address)
  assert.equal(original.status, 200)
  assert.equal(account(original.body.wallet), account(a.address))
  assert.equal(original.body.signing.phase, 'primitive')
  const eligible = await edge.send('recovery-bridge', a.address)
  assert.deepEqual(eligible.body, { available: true })
  const issued = await edge.send('recovery-bridge', a.address, { inbox })
  assert.equal(issued.status, 200)

  imageStage('browser-enroll')
  const enrolled = await keys.post('enroll', { bridge: issued.body.bridge, inbox })
  const match = /#verify-inbox:([a-f0-9-]{36}):(0x[a-f0-9]{64})/.exec(mail())
  assert.ok(match, 'verification mail')
  const [, id, token] = match
  assert.equal((await edge.send('recovery-inbox', a.address, { id, token })).status, 200)
  await keys.post('verify-inbox', { id, token })
  const operation: string = enrolled.operation
  await keys.attach('usb')
  const h = keys.registered((await step(keys, operation)).proofJSON)
  await keys.post('begin', { operation }, 400)
  const review = await keys.post<RecoveryReview>('prepare', { operation })
  assert.equal(review.action, 'upgrade')
  assert.equal(account(review.wallet), account(a.address))
  assert.equal(account(review.backup), account(h.address))
  assert.equal(review.credentialId, a.id)
  const holder = await step(keys, operation)
  assert.equal(holder.request.role, 'H')
  assert.deepEqual(holder.request.review, review)
  await keys.attach('internal', a.id)
  const signature = await keys.sign(a, review.digest)
  await beforeApproval(operation, review)
  await keys.post('approve', { operation, signature })
  return { operation, locator: enrolled.locator as string, h, review }
}

// Signed out, with only the locator, H's security key and a brand-new platform B.
export async function replacementAttempt(keys: Keys, locator: string, h: Passkey, cap: bigint) {
  const { operation } = await keys.post<{ operation: string }>('start', { locator })
  await keys.attach('usb', h.id)
  assert.equal((await step(keys, operation)).request.role, 'H')
  await keys.attach('internal')
  const b = keys.registered((await step(keys, operation)).proofJSON)
  const review = await keys.post<RecoveryReview>('prepare', { operation })
  assert.equal(review.action, 'replace')
  assert.equal(account(review.replacement!), account(b.address))
  assert.equal(review.capUnits, String(cap))
  assert.equal(review.credentialId, h.id)
  const possession = await step(keys, operation)
  assert.equal(possession.request.role, 'B')
  assert.deepEqual(possession.request.review, review)
  await keys.attach('usb', h.id)
  await keys.post('approve', { operation, signature: await keys.sign(h, review.digest) })
  return { operation, review, b }
}

// The single veto-only notice for this request. It carries one link and nothing to confirm.
// `arrival` is the driver's lease-aware wait: the worker mails one lease after opening.
export async function noticeFor(
  notices: () => { intentId: string; text: string }[],
  id: string,
  arrival: (ready: () => Promise<boolean>, label: string) => Promise<void>,
) {
  await arrival(async () => notices().some((n) => n.intentId === id), 'notice not sent')
  const sent = notices().filter((n) => n.intentId === id)
  assert.equal(sent.length, 1)
  const links = [...sent[0]!.text.matchAll(/#([a-z-]+):([a-f0-9-]{36}):(0x[a-f0-9]{64})/g)]
  assert.equal(links.length, 1, 'notice must carry exactly one action')
  const [, action, linked, token] = links[0]!
  assert.equal(action, 'veto')
  assert.equal(linked, id)
  return { id, token: token as Hex }
}

type Head = { number: bigint; hash: Hex }

// One reviewed sponsored transfer of `units` from the wallet, quoted at the published head.
function transferReview(policy: Policy, wallet: Address, head: Head, units: bigint) {
  assert.ok(units > 0n)
  const recipient = account('0x' + '55'.repeat(20))
  const now = Math.floor(system.clock.now() / 1000)
  const operation = {
    id: system.entropy.uuid(),
    generation: 1,
    owner: wallet,
    units: tokenUnits(units),
    kind: 'transfer' as const,
    recipient,
  }
  const routing = {
    blockNumber: head.number,
    blockHash: head.hash,
    receiver: recipient,
    authorized: true,
    blockedReason: 0,
  }
  const quote = { routing, observedAt: now, nonce: 0, gas: 3_000_000n, maxFeePerGas: 2n }
  return paymentReview(policy, operation, { ...quote, maxPriorityFeePerGas: 1n }, now)
}

// B as a WebAuthn signer whose every signature Chromium produces.
function chromiumSigner(keys: Pick<Keys, 'sign'>, b: Passkey) {
  const { x, y, prefix } = PublicKey.fromHex(b.publicKey)
  return {
    keyType: 'webAuthn' as const,
    publicKey: { x: BigInt(x), y: BigInt(y), prefix },
    sign: ({ hash }: { hash: Hex }) => keys.sign(b, hash),
  }
}

// The relay's handoff verification against the payment authority, then the sponsor
// co-signature. Returns the final bytes with the sender signature of the expected type.
async function sponsored(
  edge: Pick<WalletEdge, 'authority'>,
  handoff: Hex,
  r: ReturnType<typeof transferReview>,
  policy: Policy,
  sponsorKey: Hex,
  type: 'keychain' | 'configurable',
) {
  const verified = await verifyHandoff(handoff, r, policy, edge.authority)
  const sponsor = privateKeyToAccount(sponsorKey)
  const final = await coSign(sponsor, r, verified, policy)
  const envelope = TxEnvelopeTempo.deserialize(final as TxEnvelopeTempo.Serialized)
  assert.ok(envelope.signature?.type === type && envelope.feePayerSignature)
  return final
}

// B's sponsored keychain transfer on the production handoff path: the wallet's access-key
// account (web/wallet/sign-payment.ts) with Chromium as its signer. Returns final bytes.
export async function limitedTransfer(
  edge: Pick<WalletEdge, 'authority'>,
  keys: Pick<Keys, 'sign'>,
  b: Passkey,
  wallet: Address,
  policy: Policy,
  head: Head,
  units: bigint,
  sponsorKey: Hex,
) {
  const r = transferReview(policy, wallet, head, units)
  const access = Account.from({ access: wallet, ...chromiumSigner(keys, b) })
  const handoff = await access.signTransaction(r.transaction)
  return sponsored(edge, handoff, r, policy, sponsorKey, 'keychain')
}

// Promoted B's sponsored transfer as the wallet's daily configured owner: the configurable
// account web/wallet/sign-payment.ts rebuilds from the promoted login's signing config, with
// Chromium signing as B (weight 2 of threshold 2). Returns final bytes.
export async function ownerTransfer(
  edge: Pick<WalletEdge, 'authority'>,
  keys: Pick<Keys, 'sign'>,
  b: Passkey,
  wallet: Address,
  policy: Policy,
  head: Head,
  config: AccountConfig.Rpc,
  units: bigint,
  sponsorKey: Hex,
) {
  const r = transferReview(policy, wallet, head, units)
  const current = AccountConfig.fromRpc(config)
  const owner = Account.from(chromiumSigner(keys, b))
  assert.equal(account(owner.address), account(b.address))
  const owners = current.owners.map(({ owner: address, weight }) =>
    isAddressEqual(address, b.address) ? { owner, weight } : { owner: address, weight },
  )
  assert.equal(owners.filter((o) => typeof o.owner !== 'string').length, 1, 'B is not an owner')
  const configured = Account.fromConfig({ ...current, address: wallet, owners })
  const handoff = await configured.signTransaction(r.transaction, {
    serializer: Transaction.serialize,
  })
  return sponsored(edge, handoff, r, policy, sponsorKey, 'configurable')
}
