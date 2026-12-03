import assert from 'node:assert/strict'
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PublicKey, Secp256k1, Signature } from 'ox'
import { Authenticator as Attestation } from 'ox/webauthn'
import { AccountConfig } from 'ox/tempo'
import { Account } from 'viem/tempo'
import { bytesToHex, keccak256, toHex, type Address, type Hex } from 'viem'
import { sponsorPolicy } from '../../server/main/config.ts'
import { deployment } from '../../sim/sponsored/world.ts'
import { enrollment } from '../../chain/recovery/plan.ts'
import type { LapseProof, LapseTerms } from '../../chain/recovery/lapse.ts'
import { openRecoverySocket, recoveryHttp } from '../../server/recovery-runtime/socket.ts'
import { signingClaims } from '../../server/recovery-runtime/claim.ts'
import { noticeDeliveries } from '../../server/recovery-runtime/mail.ts'
import type { PoolClient } from 'pg'
import { recoveryDatabase, RecoveryRefusal } from '../../server/recovery-store/database.ts'
import type { Operation, Ports, Settings } from '../../server/recovery-service/model.ts'
import { sessionBridgeDomain } from '../../shared/protocol/recovery-service.ts'
import { system } from '../../shared/runtime/index.ts'
import { authenticator } from '../../sim/domain/authenticator.ts'
import { Random } from '../../sim/random.ts'
import { serviceSponsor } from './sponsor.ts'
import { outflowChain } from './outflow-chain.ts'
import { outflowPorts } from '../../server/recovery-runtime/outflow.ts'
import { fixtureUrl } from '../recovery-store/world.ts'

const origin = 'https://localhost'

// Namespace each schedule's enrollment and worker generation within the disposable database.

function credential(seed: bigint) {
  const random = new Random(seed)
  const key = authenticator(random)
  const privateKey = bytesToHex(new Random(seed).bytes(32))
  const account = Account.fromHeadlessWebAuthn(privateKey, { origin, rpId: 'localhost' })
  assert.equal(account.address.toLowerCase(), key.wallet)

  function register(challenge: string) {
    const authData = Attestation.getAuthenticatorData({
      rpId: 'localhost',
      flag: 0x45,
      credential: {
        id: Buffer.from(key.id, 'base64url'),
        publicKey: PublicKey.fromHex(key.publicKey),
      },
    })
    const object = Attestation.getAttestationObject({ authData })
    return {
      id: key.id,
      rawId: key.id,
      type: 'public-key',
      authenticatorAttachment: 'cross-platform',
      clientExtensionResults: {},
      response: {
        clientDataJSON: Buffer.from(
          JSON.stringify({
            type: 'webauthn.create',
            origin,
            challenge,
          }),
        ).toString('base64url'),
        attestationObject: Buffer.from(object.slice(2), 'hex').toString('base64url'),
      },
    }
  }

  let counter = 0

  function possess(challenge: string) {
    return {
      ...key.assert(challenge, { origin, counter: ++counter }),
      authenticatorAttachment: 'cross-platform',
    }
  }

  function browserCredential() {
    const encode = (hex: string) => Buffer.from(hex, 'hex').toString('base64url')
    const jwk = {
      kty: 'EC',
      crv: 'P-256',
      d: encode(privateKey.slice(2)),
      x: encode(key.publicKey.slice(2, 66)),
      y: encode(key.publicKey.slice(66)),
    }
    const pkcs8 = createPrivateKey({ format: 'jwk', key: jwk }).export({
      format: 'der',
      type: 'pkcs8',
    })
    return {
      credentialId: Buffer.from(key.id, 'base64url').toString('base64'),
      privateKey: pkcs8.toString('base64'),
      rpId: 'localhost',
      signCount: counter,
      isResidentCredential: false,
    }
  }

  return { key, account, register, possess, browserCredential }
}

async function stage<T>(name: string, work: () => Promise<T>) {
  try {
    return await work()
  } catch (error) {

    // Emit before teardown: neither SQL parameters nor driver messages belong in test output.
    const kind = error instanceof Error ? error.constructor.name : 'Unknown'
    const code = error instanceof Error && 'code' in error ? String(error.code) : ''
    const reason = /^[A-Z0-9_]{1,32}$/.test(code) ? `${kind} (${code})` : kind
    const message = `Recovery fixture ${name}: ${reason}`
    process.stderr.write(message + '\n')
    throw new Error(message)
  }
}

export async function world(seed: bigint, socketRoot = tmpdir()) {
  const resources = new AsyncDisposableStack()

  try {
    return await openWorld(seed, socketRoot, resources)
  } catch (error) {
    await resources.disposeAsync()
    throw error
  }
}

async function openWorld(seed: bigint, socketRoot: string, resources: AsyncDisposableStack) {

  // Namespace fixture identity only; the failure schedule and operation order are seed-independent.
  const identity = BigInt(keccak256(toHex(system.entropy.uuid())).slice(0, 16))
  const a = credential(identity),
    h = credential(identity + 1n),
    b = credential(identity + 2n)
  seed = identity + seed
  const c = toHex(717n, { size: 32 }),
    sponsor = toHex(881n, { size: 32 })
  const pair = generateKeyPairSync('ed25519')
  const settings: Settings = {
    origin,
    connectionString: fixtureUrl(),
    generation: seed,
    token: '0x20c0000000000000000000000000000000000001',
    capUnits: 99_000_000n,
    cosigner: Account.fromSecp256k1(c).address,
    sponsor: Account.fromSecp256k1(sponsor).address,
    sessionPublicKey: pair.publicKey,
  }
  const policy = sponsorPolicy({ ...deployment, token: settings.token }, origin, {
    gasLimit: 3_000_000n,
    priorityLimit: 1n,
    feePerGasLimit: 2n,
    perWalletDay: deployment.maxFeeUnits,
  })
  let now = 1_800_000_000_000
  const env = { ...system.env }
  delete env.RECOVERY_VETO_SECONDS
  const runtime = {
    ...system,
    env,
    clock: { ...system.clock, now: () => now },
    scheduler: { ...system.scheduler, every: () => ({ cancel() {} }) },
  }
  const state = {
    generation: seed,
    mail: null as Parameters<Ports['mail']>[0] | null,
    sends: 0,
    events: [] as string[],
    broadcast: [] as Hex[],
    known: new Set<Hex>(),
    final: false,
    revert: false,
    activated: 0,
    claims: 0,
    loseReply: false,
    chainAvailable: true,
    loseClaim: false,
    rotateAtRelease: false,
    wrongHeight: false,

    // A refused sponsor signature, a sent packet the chain never includes, and what the chain
    // proves about a packet's absence (null while not final or not past its window).
    refuseSponsor: false,
    neverIncluded: false,
    lapse: null as LapseProof | null,
    lapseReads: [] as LapseTerms[],
  }
  const config = AccountConfig.getCommitment(
    enrollment({ a: a.key.wallet as Address, h: h.key.wallet as Address, c: settings.cosigner })
      .config,
  )
  const canonical = keccak256(toHex('canonical'))
  const observer = recoveryDatabase(settings.connectionString)
  resources.defer(observer.close)
  const verifyEnrollment: Ports['verifyEnrollment'] = async (wallet, generation) => {
    assert.equal(wallet, a.key.wallet)
    assert.equal(generation, state.generation)
    return {
      wallet,
      config,
      inbox: 'recipient@example.invalid',
      holder: h.key.wallet as Address,
      cosigner: settings.cosigner.toLowerCase() as Address,
    }
  }
  const claims = signingClaims(settings, runtime.clock, verifyEnrollment)
  resources.defer(claims.close)
  const queueUrl = 'https://sqs.eu-north-1.amazonaws.com/123456789012/recovery-notice-events'

  // A private SES event queue: ReceiveMessage drains it; DeleteMessage must name a delivery.
  async function queue(url: string, init: RequestInit) {
    assert.equal(url, 'https://sqs.eu-north-1.amazonaws.com/')
    const target = new Headers(init.headers).get('x-amz-target')
    const body = JSON.parse(String(init.body))
    assert.equal(body.QueueUrl, queueUrl)

    if (target === 'AmazonSQS.ReceiveMessage') {
      const batch = state.events.slice(0, body.MaxNumberOfMessages)
      return Response.json({ Messages: batch.map((Body) => ({ Body, ReceiptHandle: Body })) })
    }

    assert.equal(target, 'AmazonSQS.DeleteMessage')
    const index = state.events.indexOf(body.ReceiptHandle)
    assert.ok(index >= 0)
    state.events.splice(index, 1)
    return Response.json({})
  }

  // Publish one SES event for operation `id`; `change` forges any field of it. SES message IDs
  // are globally unique and `recovery.notice_delivery.message_id` is UNIQUE across the shared
  // fixture database, so namespace them by this world. Regression (seed 70241): a per-world
  // counter reused `provider-4`, the journal dropped the duplicate and no wait ever started.
  let published = 0

  function deliver(id: string, change: (event: Record<string, any>) => void = () => {}) {
    const event: Record<string, any> = {
      eventType: 'Delivery',
      mail: {
        source: 'recovery@demousd.example',
        messageId: `provider-${seed}-${++published}`,
        destination: ['recipient@example.invalid'],
        tags: { 'ses:configuration-set': ['recovery-notice'], 'recovery-intent': [id] },
      },
      delivery: {
        timestamp: new Date(now).toISOString(),
        recipients: ['recipient@example.invalid'],
      },
    }
    change(event)
    state.events.push(JSON.stringify(event))
  }

  const owners = { a: a.key.wallet as Address, h: h.key.wallet as Address, c: settings.cosigner }
  const peer = await stage('sponsor journal', () =>
    serviceSponsor(resources, settings, policy, sponsor, owners, observer, () => ({
      nonce: state.known.size,
      seconds: Math.floor(now / 1000),
    })),
  )
  const issuePolicy = { ...policy }
  const ports: Ports = {
    reviewPolicy: async () => ({
      policy: issuePolicy,
      policyVersion: 'service-v1',
    }),
    currentGeneration: async () => state.generation,
    verifyEnrollment,
    currentConfig: async () => config,
    fees: async () => ({
      gas: 3_000_000n,
      maxFeePerGas: 2n,
      maxPriorityFeePerGas: 1n,
      feeToken: settings.token,
      nonce: BigInt(state.known.size),
    }),
    preflight: async (_, phase) => {
      assert.ok(state.chainAvailable)

      if (phase === 'release' && state.rotateAtRelease) state.generation++
    },
    verifyFinal: async (_, hash, block) => {
      assert.ok(state.chainAvailable && state.final && state.known.has(hash))
      assert.equal(block, canonical)
      return state.wrongHeight ? 8n : 7n
    },
    mail: async (mail) => {
      state.mail = mail
      state.sends++
    },

    // The production evidence reader and its PostgreSQL journal. Only SQS is scripted.
    delivered: noticeDeliveries(
      { fetch: queue, clock: runtime.clock, scheduler: system.scheduler },
      async () => ({
        accessKeyId: 'AKIAFIXTUREFIXTURE00',
        secretAccessKey: 'f'.repeat(40),
        sessionToken: 'fixture',
        expiresAt: null,
      }),
      { queueUrl, sender: 'recovery@demousd.example', configurationSet: 'recovery-notice' },
      claims.deliveries,
    ),
    signClaim: async ({ id, claimId, review, generation }, signal) => {
      const committed = await claims.load(id, claimId, signal)
      assert.equal(committed.digest, review.digest)
      assert.equal(committed.generation, generation)
      state.claims++
      assert.equal(generation, state.generation)

      if (state.loseClaim) throw new Error('uncertain')

      return Signature.toDerBytes(Secp256k1.sign({ payload: review.digest, privateKey: c }))
    },
    sponsorPacket: async (input, signal) => {
      if (state.refuseSponsor) throw new Error('sponsor refused')

      const { id, claimId, generation, review } = input
      assert.equal(generation, state.generation)
      assert.equal(id, state.mail?.id)

      if (review.action === 'replace') {
        assert.ok(claimId)
        assert.equal((await claims.load(id, claimId, signal)).digest, review.digest)
      } else assert.equal(claimId, null)

      return peer.sponsorPacket(input, signal)
    },
    broadcast: async (bytes) => {
      const hash = keccak256(bytes)
      const id = state.mail?.id
      assert.ok(id && bytes === bytes.toLowerCase())
      const saved = await observer.transaction((tx) =>
        tx.query(
          `SELECT id FROM recovery.operation WHERE id=$1 AND final_bytes=$2 AND tx_hash=$3
           UNION ALL
           SELECT id FROM recovery.intent WHERE id=$1 AND final_bytes=$2 AND tx_hash=$3`,
          [id, bytes, hash],
        ),
      )
      assert.equal(saved.rowCount, 1, 'dispatch must match one committed packet and its hash')
      state.known.add(hash)
      state.broadcast.push(hash)

      if (state.loseReply) {
        state.loseReply = false
        throw new Error('lost reply')
      }

      return hash
    },
    receipt: async (hash) =>
      state.known.has(hash) && !state.neverIncluded
        ? {
            transactionHash: hash,
            status: state.revert ? 'reverted' : 'success',
            number: 7n,
            blockHash: canonical,
          }
        : null,
    finalizedHeight: async () => ({ chainId: 42431, number: state.final ? 7n : 6n }),
    lapse: async (terms) => {
      state.lapseReads.push(terms)
      return state.lapse
    },
    blockHash: async () => canonical,
    activateLimited: async (e) => {
      assert.ok(state.known.has(e.transactionHash) && state.final)
      assert.equal(e.credential.address, b.key.wallet)
      assert.equal(e.blockNumber, 7n)
      state.activated++
    },
  }
  const dir = await stage('socket directory', () => mkdtemp(join(socketRoot, 'rec-')))
  resources.defer(() => rm(dir, { recursive: true }))
  const socketPath = join(dir, 'h')
  type Service = Awaited<ReturnType<typeof recoveryHttp>>

  function stop(service: Service) {
    const closed = service.close()
    service.server.closeAllConnections()
    return closed
  }

  // C's outflow lane (server/recovery-service/outflow.ts) against a simulated blocklist chain,
  // off until startOutflow(): each lane step is one scheduler advance, and the step-exact journeys
  // assume only the workflow advances. Lanes are global across generations, so a world's service
  // also re-confirms lanes earlier worlds left in the shared fixture database.
  let outflow = false

  // The production outflow ports, pinned to the generation this process starts with, as a
  // fenced production process is. C signs with its fixture key where KMS would.
  const feeToken: Address = '0x20c0000000000000000000000000000000000002'
  const chain = outflowChain(
    { token: settings.token, cosigner: settings.cosigner, feeToken },
    () => now,
  )

  function mountOutflow() {
    if (!outflow) return

    ports.outflow = outflowPorts(
      { fetch: chain.fetch, clock: runtime.clock, scheduler: system.scheduler },
      {
        token: settings.token,
        cosigner: settings.cosigner,
        feeToken,
        generation: settings.generation,
      },
      async (digest) => Signature.toHex(Secp256k1.sign({ payload: digest, privateKey: c })),
      claims.activeIntent,
      async () => state.generation,
    )
  }

  async function listen() {
    mountOutflow()
    const service = await stage('service initialization', () =>
      recoveryHttp(settings, ports, runtime),
    )

    try {
      await stage('socket bind', () => openRecoverySocket(socketPath, service.server))
      assert.equal(service.server.address(), socketPath)
      return service
    } catch (error) {
      await stop(service)
      throw error
    }
  }

  let service: Service | null = await listen()

  async function shutdown() {
    const previous = service
    service = null

    if (previous) await stop(previous)
  }

  resources.defer(shutdown)

  async function restart() {
    await shutdown()
    service = await listen()
  }

  function bridge() {
    const encoded = Buffer.from(
      JSON.stringify({
        audience: origin + '/api/recovery/enroll',
        generation: String(seed),
        id: system.entropy.uuid(),
        issuedMs: now,
        expiresMs: now + 60_000,
        wallet: a.key.wallet,
        credentialId: a.key.id,
        publicKey: a.key.publicKey,
        counter: 0,
      }),
    ).toString('base64url')
    return (
      encoded +
      '.' +
      sign(null, Buffer.from(sessionBridgeDomain + encoded), pair.privateKey).toString('base64url')
    )
  }

  async function http(
    name: string,
    data: object,
    method = 'POST',
    headerOrigin = origin,
    extraHeaders: Record<string, string> = {},
  ) {
    const body = JSON.stringify(data)
    return new Promise<{ code: number; body: Record<string, any> }>((resolve, reject) => {
      const req = request(
        {
          socketPath,
          agent: false,
          signal: system.scheduler.timeout(12000),
          path: '/api/recovery/' + name,
          method,
          headers: {
            host: 'localhost',
            origin: headerOrigin,
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
            ...extraHeaders,
          },
        },
        (res) => {
          let text = ''
          res.setEncoding('utf8')
          res.on('data', (chunk) => {
            text += chunk
          })
          res.on('error', reject)
          res.on('end', () => {
            try {
              resolve({ code: res.statusCode!, body: JSON.parse(text) })
            } catch {
              reject(new Error('Invalid fixture HTTP response'))
            }
          })
        },
      )
      req.on('error', reject)
      req.end(body)
    })
  }

  async function post(name: string, data: object) {
    const response = await http(name, data)
    assert.equal(response.code, 200, name)
    return response.body
  }

  async function advance(elapsedMs = 30001) {
    assert.ok(service)
    assert.ok(Number.isSafeInteger(elapsedMs) && elapsedMs >= 0)
    now += elapsedMs
    return service.advance()
  }

  return {
    a,
    h,
    b,
    policy,
    issuePolicy,
    boundPacket: peer.boundPacket,
    settings,
    env,
    owners,
    async outflowLane(wallet: string) {
      return observer.transaction(async (tx) => {
        type Lane = { phase: string; blocked: boolean; confirmed: string | null }
        const result = await tx.query<Lane>(
          'SELECT phase,blocked,confirmed::text FROM recovery.outflow_lane WHERE wallet=$1',
          [wallet.toLowerCase()],
        )
        return result.rows[0] ?? null
      })
    },
    // Run `work` as a role holding exactly the lane grants deploy/recovery/init.sql gives the
    // operator, then roll everything back. The tests otherwise connect as the schema's owner, who
    // may write any column.
    async underLaneGrants(work: (tx: PoolClient) => Promise<void>) {
      const init = await readFile(new URL('../../deploy/recovery/init.sql', import.meta.url), 'utf8')
      const grant = /GRANT [^;]* ON recovery\.outflow_lane TO recovery_service;/.exec(init)
      assert.ok(grant, 'init.sql grants the outflow lane')
      const undone = new RecoveryRefusal('Undo the lane operator')
      let failed: unknown
      await assert.rejects(
        observer.transaction(async (tx) => {
          await tx.query('CREATE ROLE lane_operator')
          await tx.query('GRANT USAGE ON SCHEMA recovery TO lane_operator')
          await tx.query(grant[0].replace('recovery_service', 'lane_operator'))
          await tx.query('SET LOCAL ROLE lane_operator')

          // The transaction reports any failure by a fixed name; keep what the statement said.
          try {
            await work(tx)
          } catch (error) {
            failed = error
          }

          throw undone
        }),
        (error) => error === undone,
      )

      if (failed) throw failed
    },
    async stored(id: string) {
      return observer.transaction(async (tx) => {
        const result = await tx.query<Operation>('SELECT * FROM recovery.operation WHERE id=$1', [
          id,
        ])
        assert.equal(result.rowCount, 1)
        return result.rows[0]!
      })
    },
    bridge,
    state,
    chain,
    // Each world is its own deployment: its lane journal starts empty. The restore journey
    // keeps its rows across the generation change, as a restored journal does.
    async startOutflow() {
      await observer.transaction((tx) =>
        tx.query('TRUNCATE recovery.outflow_lane, recovery.outflow_generation'),
      )
      outflow = true
      await restart()
    },
    deliver,
    http,
    post,
    advance,
    restart,
    async restore() {
      settings.generation = state.generation
      await restart()
    },
    now: () => now,
    set: (ms: number) => {
      now = ms
    },
    close: () => resources.disposeAsync(),
  }
}
