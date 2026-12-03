import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { AccountConfig } from 'ox/tempo'
import type { Address } from 'viem'
import type { Database } from '../../db/index.ts'
import {
  createIdentity,
  enrollmentBridge,
  reserveRecoverySigner,
} from '../../server/identity/index.ts'
import { recoveryKey, type RecoveryOperation } from '../../server/recovery-credential/index.ts'
import { authenticator, origin, rpId, type Authenticator } from '../../sim/domain/authenticator.ts'
import { streams } from '../../sim/random.ts'
import { system } from '../../shared/runtime/index.ts'
import { service } from '../recovery-credential/site.ts'
import { rpc, txHash } from './chain.ts'

// The production migrator must install 004. Never repair a missing migration in the fixture.
export async function assertRecoveryMigration(db: Database) {
  const name = '004-wallet-recovery.sql'
  const path = fileURLToPath(new URL(`../../db/migrations/${name}`, import.meta.url))
  const bytes = system.files.read(path, 524288)
  const hash = createHash('sha256').update(bytes).digest('hex')
  await db.transaction(async (tx) => {
    const { rows } = await tx.query('SELECT sha256 FROM schema_migrations WHERE name=$1', [name])

    assert.equal(rows[0]?.sha256, hash, 'Production migrator did not apply the expected 004')
  })
}

export function gate() {
  let open!: () => void
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { open, promise }
}

export function world(db: Database, seed: bigint, recoveryPeriodSeconds?: number) {
  const random = streams(seed)
  const [a, h, b] = [
    authenticator(random.workload),
    authenticator(random.workload),
    authenticator(random.workload),
  ] as const
  const owners = {
    a: a.wallet as Address,
    h: h.wallet as Address,
    c: '0x1111111111111111111111111111111111111111',
  } as const
  const grant = {
    b: b.wallet as Address,
    token: '0x20c0000000000000000000000000000000000001',
    capUnits: 50n,
  } as const
  const window = {
    validAfter: 100_000,
    validBefore: 100_100,
    ...(recoveryPeriodSeconds !== undefined && { recoveryPeriodSeconds }),
  }
  const chain = rpc(owners, grant, window)
  let at = window.validAfter * 1000
  let pause: (() => Promise<void>) | undefined
  const runtime = {
    ...system,
    clock: { ...system.clock, now: () => at },
    entropy: { ...system.entropy, bytes: (n: number) => random.entropy.bytes(n) },
    scheduler: {
      ...system.scheduler,
      async external<T>(_label: string, work: () => Promise<T>) {
        const result = await work()
        await pause?.()
        return result
      },
    },
  }
  const api = createIdentity({
    db,
    origin,
    rpId,
    runtime,
    recovery: { client: chain.client, ...grant },
  })
  const bridge = enrollmentBridge(db, origin, runtime)
  api.routes.post('/ticket', async (c) => c.json(await bridge.issue(c, 'enroll')))
  const headers = { 'Content-Type': 'application/json', Origin: origin, Host: rpId }
  const post = (path: string, body: unknown, cookie = '') =>
    api.routes.request(path, {
      method: 'POST',
      headers: { ...headers, Cookie: cookie },
      body: JSON.stringify(body),
    })

  async function challenge(): Promise<string> {
    const response = await post('/api/identity/challenge', {})
    assert.equal(response.status, 200)
    return (await response.json()).challenge
  }

  async function login(key: Authenticator, nonce?: string, alias?: string) {
    const challengeText = nonce ?? (await challenge())
    return post('/api/identity/session', {
      challenge: challengeText,
      publicKey: key.publicKey,
      assertion: key.assert(challengeText, alias ? { id: alias } : {}),
    })
  }

  return {
    a,
    h,
    b,
    owners,
    grant,
    chain,
    window,
    runtime,
    random,
    bridge,
    post,
    challenge,
    login,
    async read(cookie: string) {
      return api.routes.request('/api/identity/session', { headers: { Cookie: cookie } })
    },
    pauseVerify(fn?: () => Promise<void>) {
      pause = fn
    },
    expire() {
      chain.expire()
      at = Number(chain.plan.expiry) * 1000
    },
  }
}

export async function enroll(db: Database, w: ReturnType<typeof world>, cookie: string) {
  const response = await w.post('/ticket', {}, cookie)
  assert.equal(response.status, 200)
  const ticket = await response.json()
  await assert.rejects(w.bridge.exchange('enroll', { ...ticket, audience: 'wallet-login' }))
  await assert.rejects(w.bridge.exchange('unrelated', ticket))
  const A = await w.bridge.exchange('enroll', ticket)
  assert.equal(A.address, w.a.wallet)
  await assert.rejects(w.bridge.exchange('enroll', ticket))
  const headers = new Headers({ Host: rpId, Origin: origin })
  const verify = service(origin, w.runtime.entropy)
  const toKey = (key: Authenticator) => recoveryKey(key.id, key.publicKey, rpId, 0)
  const keys = { A, H: toKey(w.h), B: null as ReturnType<typeof toKey> | null }
  const configCommitment = AccountConfig.getCommitment(w.chain.plan.currentConfig)

  for (const role of ['H', 'B'] as const) {
    if (role === 'B') keys.B = toKey(w.b)

    const op: RecoveryOperation = {
      operationId: role === 'B' ? 'replace' : 'enroll',
      replayContext: role === 'B' ? '2' : '1',
      intent: 'proof',
      configCommitment,
      wallet: A.address,
      kind: 'possess',
      role,
      keys,
    }
    const request = await verify.begin(headers, op)
    const assertion = (role === 'B' ? w.b : w.h).assert(request.options.challenge)
    const proof = await verify.finish(
      headers,
      op,
      JSON.stringify({ ...assertion, authenticatorAttachment: 'cross-platform' }),
    )
    await assert.rejects(
      db.transaction((tx) =>
        reserveRecoverySigner(tx, origin, { ...op, replayContext: 'superseded' }, proof),
      ),
    )
    await db.transaction((tx) => reserveRecoverySigner(tx, origin, op, proof))
  }
}

export async function createReceipt(db: Database, w: ReturnType<typeof world>) {
  const id = '00000000-0000-4000-a000-000000000001'
  const route = {
    requestedAddress: w.a.wallet,
    resolvedReceiver: w.a.wallet,
    blockHash: txHash,
    expectedDisposition: 'delivered',
  }
  await db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO operations(id,owner,kind,request_key,chain_id,controller,token,
      reference,units,cents,alias,recipient,state,created_at,reviewed_route)
      VALUES($1,$2,'deposit','initial',42431,$3,$4,$5,10000,1,'fake:checking',$2,'settled',$6,$7)`,
      [id, w.a.wallet, w.owners.c, w.grant.token, txHash, new Date(0), route],
    )
    const event = await tx.query(
      `INSERT INTO finalized_events(chain_id,emitter,tx_hash,log_index,
      block_number,block_hash,event_type,fields,operation_id)
      VALUES(42431,$1,$2,0,2,$2,'mint','{}',$3) RETURNING id`,
      [w.grant.token, txHash, id],
    )
    await tx.query(
      `INSERT INTO finalized_deliveries(operation_id,event_id,disposition,
      requested_address,resolved_receiver,actual_credited_address,units)
      VALUES($1,$2,'delivered',$3,$3,$3,10000)`,
      [id, event.rows[0]!.id, w.a.wallet],
    )
  })
}
