import assert from 'node:assert/strict'
import { generateKeyPairSync, verify } from 'node:crypto'
import test from 'node:test'
import { Hono } from 'hono'
import { zeroHash, type Hex } from 'viem'
import { authenticator } from '../../sim/domain/authenticator.ts'
import { streams } from '../../sim/random.ts'
import { system } from '../../shared/runtime/index.ts'
import { sessionBridgeDomain } from '../../shared/protocol/recovery-service.ts'
import { createIdentity, type AuthEnv } from '../../server/identity/index.ts'
import { walletRecoveryRoutes } from '../../server/main/recovery-routes.ts'
import { connectLedger } from '../../server/recovery-bridge/client.ts'
import { InvalidRecoveryProof } from '../../server/recovery-credential/operation.ts'
import {
  LedgerPinMismatch,
  LedgerUnavailable,
  type LedgerPhase,
} from '../../server/recovery-bridge/tls.ts'
import { inboxWitness } from '../../server/recovery-bridge/inbox.ts'
import { ledgerListener } from '../../server/recovery-bridge/listener.ts'
import { account, inboxDigest, rpId, site } from '../../server/recovery-bridge/protocol.ts'
import { visitMail } from './mail-browser.ts'
import { openLedger, tlsPeers } from './private-world.ts'

// Exercise observation authorities without pretending j27 has produced a verified signing claim.
test('session and inbox commitment over pinned private TLS', async () => {
  const key = generateKeyPairSync('ed25519')
  const runtime = {
    ...system,
    files: {
      ...system.files,
      read: (path: string, max: number) =>
        path === '/run/secrets/recovery-session.key'
          ? Buffer.from(key.privateKey.export({ type: 'pkcs8', format: 'pem' }))
          : system.files.read(path, max),
    },
  }
  const pins = {
    sessionSpki: key.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    sponsor: account('0x' + '11'.repeat(20)),
    token: account('0x' + '22'.repeat(20)),
    cosigner: account('0x' + '33'.repeat(20)),
    generation: '1',
    capUnits: '100',
  }
  const wallet = authenticator(streams(51056n).workload)
  const signal = system.scheduler.timeout(20000)
  const inbox = 'holder@example.org'
  const id = '031707ca-804a-402f-85df-17ab3cc92460'
  const tls = tlsPeers()
  const { db, close } = await openLedger()
  const witness = inboxWitness(db, runtime, pins)

  // The operator's own read of the staged witness, the exact SQL ./deploy.sh recovery-input sends
  // to the wallet host's psql (deploy/recovery/witness.sql), with its psql variables bound here.
  const witnessSql = system.files
    .read('deploy/recovery/witness.sql', 4096)
    .toString()
    .replace(/:'(wallet|generation|inbox)'/g, (_, name: string) =>
      name === 'wallet' ? '$1' : name === 'generation' ? '$2' : '$3',
    )
  const witnessed = (owner: string, generation: string, mailbox: string) =>
    db
      .transaction((tx) => tx.query(witnessSql, [owner, generation, mailbox]))
      .then((r) => r.rows.map((row) => [row.wallet, row.operation_id]))
  const server = ledgerListener(
    tls.server,
    1n,
    {
      stageInbox: witness.stage,
      enrollment: witness.enrollment,
    },
    null,
    runtime.scheduler,
  )

  try {
    await new Promise<void>((ok, fail) => {
      server.once('error', fail)
      server.listen(0, '127.0.0.1', ok)
    })
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const dest = { host: '127.0.0.1', port: address.port }
    const call = connectLedger(runtime, '1', dest, tls.client)
    const request = { wallet: wallet.wallet }
    assert.equal(await call('enrollment', request, signal), null)

    // The authority's startup exit code names the phase (server/recovery-runtime/stage.ts).
    const stopped = (phase: LedgerPhase) => (error: unknown) =>
      error instanceof LedgerUnavailable && error.phase === phase
    const untrustedClient = connectLedger(runtime, '1', dest, tls.other)
    await assert.rejects(untrustedClient('enrollment', request, signal), stopped('refused'))
    const wrongLeaf = connectLedger(runtime, '1', dest, { ...tls.client, peer: '00'.repeat(32) })
    await assert.rejects(wrongLeaf('enrollment', request, signal), LedgerPinMismatch)
    const foreignRoot = connectLedger(runtime, '1', dest, {
      ...tls.client,
      ca: tlsPeers().client.ca,
    })
    await assert.rejects(foreignRoot('enrollment', request, signal), stopped('tls'))

    const wrongGeneration = connectLedger(runtime, '2', dest, tls.client)
    await assert.rejects(wrongGeneration('enrollment', request, signal), stopped('refused'))
    await assert.rejects(
      call('deployment', {}, signal),
      stopped('refused'),
      'no readiness with observation ports alone',
    )
    const identity = createIdentity({ db, runtime, rpId, origin: site })
    const app = new Hono<AuthEnv>()

    // Distinguish a thrown storage/issuer failure from an intentional HTTP refusal.
    // Never print a driver message, SQL parameter, cookie, signed ticket or proof.
    let failure = 'route response'
    app.onError((error, c) => {
      if (error instanceof InvalidRecoveryProof) failure = 'original session proof'
      else if ('code' in error && error.code === '42501') failure = 'database permissions'
      else if ('code' in error && ['42P08', '42804'].includes(String(error.code))) {
        failure = 'database parameter type'
      } else if ('code' in error) failure = 'database or driver error'
      else failure = 'issuer or inbox invariant'

      return c.json({}, 403)
    })
    app.route('/', identity.routes)
    app.route('/', walletRecoveryRoutes(db, runtime, pins, identity.requireWallet))
    const post = (path: string, input: object, cookie = '') =>
      app.request(site + '/api/identity/' + path, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Host: rpId,
          Origin: site,
          'X-Expected-Wallet': wallet.wallet,
          Cookie: cookie,
        },
        body: JSON.stringify(input),
      })
    assert.equal((await post('recovery-bridge', { inbox })).status, 401)
    const { challenge } = await (await post('challenge', {})).json()
    const login = await post('session', {
      challenge,
      publicKey: wallet.publicKey,
      assertion: wallet.assert(challenge, { rpId, origin: site }),
    })
    assert.equal(login.status, 200, 'original session: ' + failure)
    const cookie = login.headers.get('set-cookie')?.split(';')[0]
    assert.ok(cookie)
    const eligible = (host: string) =>
      app.request(site + '/api/identity/recovery-bridge', {
        headers: { Host: host, Cookie: cookie, 'X-Expected-Wallet': wallet.wallet },
      })
    const denied = await eligible('unrelated.example')
    assert.equal(denied.status, 403)
    assert.deepEqual(await denied.json(), { available: false })
    const eligibility = await eligible(rpId)
    assert.equal(eligibility.status, 200, 'original eligibility: ' + failure)
    assert.deepEqual(await eligibility.json(), { available: true })
    const issued = await post('recovery-bridge', { inbox }, cookie)
    assert.equal(issued.status, 200, 'original inbox binding: ' + failure)
    const [encoded, sig] = (await issued.json()).bridge.split('.')
    assert.ok(
      verify(
        null,
        Buffer.from(sessionBridgeDomain + encoded),
        key.publicKey,
        Buffer.from(sig, 'base64url'),
      ),
    )
    const claims = JSON.parse(Buffer.from(encoded, 'base64url').toString())
    assert.equal(claims.wallet, wallet.wallet)
    assert.equal(claims.audience, site + '/api/recovery/enroll')
    const token: Hex = `0x${'01'.repeat(32)}`
    const notice = {
      id,
      bridgeId: claims.id,
      wallet: wallet.wallet,
      inbox,
      digest: inboxDigest(id, '1', token),
    }
    await assert.rejects(call('stage-inbox', { ...notice, inbox: 'unrelated@example.org' }, signal))
    assert.deepEqual(await witnessed(wallet.wallet, '1', inbox), [], 'issued is not staged')
    assert.equal(await call('stage-inbox', notice, signal), null)
    assert.deepEqual(await witnessed(wallet.wallet, '1', inbox), [[wallet.wallet, id]])

    for (const [owner, generation, mailbox] of [
      ['0x' + '44'.repeat(20), '1', inbox],
      [wallet.wallet, '2', inbox],
      [wallet.wallet, '1', 'unrelated@example.org'],
    ] as const) {
      assert.deepEqual(await witnessed(owner, generation, mailbox), [], 'another witness')
    }

    assert.notEqual((await post('recovery-inbox', { id, token: zeroHash })).status, 200)
    const accepted = () =>
      db
        .transaction((tx) =>
          tx.query(
            `SELECT accepted_hash FROM recovery_bridge.inbox
      WHERE operation_id=$1`,
            [id],
          ),
        )
        .then((r) => r.rows[0]?.accepted_hash)
    assert.equal(await accepted(), null, 'neither stage, GET nor wrong proof verifies the inbox')
    await visitMail(id, token, (req) => app.fetch(req), accepted)
    assert.equal(await accepted(), notice.digest)
    assert.deepEqual(await witnessed(wallet.wallet, '1', inbox), [], 'an accepted witness is done')
    assert.equal(
      await call('enrollment', { wallet: wallet.wallet }, signal),
      null,
      'mail alone is not H',
    )

    // Once the listener closes, the same address refuses before any TLS.
    await server.drain()
    await assert.rejects(call('enrollment', request, signal), stopped('connect'))
  } finally {
    await server.drain()
    await close()
  }
})
