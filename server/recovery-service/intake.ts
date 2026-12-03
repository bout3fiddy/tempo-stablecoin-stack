import { verify } from 'node:crypto'
import { zeroHash } from 'viem'
import {
  sessionBridgeDomain,
  type SessionBridgeClaims,
} from '../../shared/protocol/recovery-service.ts'
import { backupStartDomain } from '../../shared/protocol/recovery-credential.ts'
import { recoveryKey } from '../recovery-credential/index.ts'
import { requireRecovery as check } from '../recovery-store/database.ts'
import { changed, type Context } from './context.ts'

const setupMs = 15 * 60 * 1000
const startHistoryMax = 1024

type StartWatermark = { order: number; clientAttempt: number }
type StartState = { seq: number; byLocator: Map<string, StartWatermark> }
const startWatermarks = new WeakMap<Context, StartState>()

function locatorState(ctx: Context) {
  let state = startWatermarks.get(ctx)

  if (!state) {
    state = { seq: 0, byLocator: new Map() }
    startWatermarks.set(ctx, state)
  }

  return state
}

function recordWatermark(
  map: Map<string, StartWatermark>,
  key: string,
  order: number,
  clientAttempt: number,
) {
  map.delete(key)

  if (map.size >= startHistoryMax) {
    const oldest = map.keys().next().value

    if (oldest !== undefined) map.delete(oldest)
  }

  map.set(key, { order, clientAttempt })
}

export const isId = (id: string) =>
  /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/.test(id)

function originalSession(ctx: Context, bridge: string) {
  check(bridge.length <= 4096)
  check(/^[\w-]+\.[\w-]{86}$/.test(bridge))
  const [encoded, signature] = bridge.split('.')
  check(encoded)
  check(signature)
  check(
    verify(
      null,
      Buffer.from(sessionBridgeDomain + encoded),
      ctx.settings.sessionPublicKey,
      Buffer.from(signature, 'base64url'),
    ),
  )
  const claims: SessionBridgeClaims = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
  check(claims.audience === `${ctx.settings.origin}/api/recovery/enroll`)
  check(isId(claims.id))
  check(claims.generation === String(ctx.settings.generation))
  check(Number.isSafeInteger(claims.issuedMs))
  check(Number.isSafeInteger(claims.expiresMs))
  check(claims.issuedMs <= ctx.now())
  check(ctx.now() < claims.expiresMs)
  check(claims.expiresMs - claims.issuedMs <= 60000)
  const key = recoveryKey(
    claims.credentialId,
    claims.publicKey,
    new URL(ctx.settings.origin).hostname,
    claims.counter,
  )
  check(key.address === claims.wallet)
  return { claims, key }
}

export async function enroll(ctx: Context, bridge: string, inbox: string) {
  const { claims, key } = originalSession(ctx, bridge)
  check(inbox.length <= 254)
  check(/^[a-zA-Z0-9._%+-]{1,64}@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,63}$/.test(inbox))
  const operation = ctx.token()
  const locator = ctx.token()
  const token = ctx.token()
  const id = ctx.runtime.entropy.uuid()
  const generation = ctx.settings.generation
  await ctx.tx(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1))', [key.address])
    const now = ctx.now()
    check(now < claims.expiresMs)
    await tx.query(
      `UPDATE recovery.operation SET phase='expired',inbox_hash=NULL
      WHERE wallet=$1 AND source IS NULL AND generation=$2 AND expires_ms <= $3 AND phase IN
      ('verify-inbox','possess-A','register-H','possess-H','prepare','approve')`,
      [key.address, generation, now],
    )
    changed(
      await tx.query(
        `INSERT INTO recovery.operation
      (id,bearer,locator,bridge_id,wallet,generation,epoch,config,inbox,inbox_hash,
       keys,phase,expires_ms)
      SELECT $1,$2,$3,$4,$5,$6,0,$7,$8,$9,$10,'verify-inbox',$11
      WHERE NOT EXISTS (SELECT 1 FROM recovery.enrollment WHERE wallet=$5)`,
        [
          id,
          ctx.tokenHash('operation', operation),
          ctx.tokenHash('locator', locator),
          claims.id,
          key.address,
          generation,
          zeroHash,
          inbox,
          ctx.tokenHash('inbox:' + id, token),
          { A: key, H: null, B: null },
          now + setupMs,
        ],
      ),
    )
  })

  // An uncertain send does not attest delivery and a bridge is never reused.
  await ctx.external((signal) =>
    ctx.ports.mail({ purpose: 'verify-inbox', id, inbox, token }, signal),
  )
  return { operation, locator }
}

// `locator` is the private start code issued at enrollment, or the public-derived start handle of
// the enrolled backup key (backupStartDomain). Neither is authority: H must still prove possession.
// Bounded: at most one enrollment matches, since a credential ID is registered once (new_key).
const enrollmentOf = (hash: string, handle: string, domain: string) =>
  `(o.locator=${hash} OR '0x'||encode(sha256(convert_to(${domain}||(o.keys->'H'->>'id'),'UTF8')),` +
  `'hex')=${handle})`

export async function start(ctx: Context, locator: string, attempt?: number) {
  if (attempt !== undefined) {
    check(Number.isSafeInteger(attempt))
    check(attempt > 0)
  }

  const operation = ctx.token()
  const id = ctx.runtime.entropy.uuid()
  const state = locatorState(ctx)
  const order = ++state.seq
  const receivedMs = ctx.now()
  const locatorHash = ctx.tokenHash('locator', locator)

  // Unknown locators get an indistinguishable unbacked bearer, with no row or email generated.
  await ctx.tx(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,2))', [locatorHash])
    const previous = state.byLocator.get(locatorHash)

    // Deduplicate stale/late in-flight starts so an older concurrent attempt cannot supersede
    // and expire a freshly displayed continue code (TLA-04 / StartRetryHead).
    if (previous) {
      if (attempt !== undefined && attempt <= previous.clientAttempt) return

      if (attempt === undefined && order < previous.order) return
    }

    const now = ctx.now()

    // Supersede earlier unproven starts only if they are no newer than this request's arrival.
    await tx.query(
      `UPDATE recovery.operation p SET phase='expired' FROM recovery.operation o
      WHERE ${enrollmentOf('$1', '$3', '$4')} AND o.phase='enrolled' AND o.generation=$2
      AND p.source=o.id AND p.generation=o.generation
      AND p.phase='possess-H' AND p.review IS NULL AND p.expires_ms<=$5`,
      [locatorHash, ctx.settings.generation, locator, backupStartDomain, receivedMs + setupMs],
    )
    const inserted = await tx.query(
      `INSERT INTO recovery.operation
      (id,bearer,source,wallet,generation,epoch,config,inbox,keys,phase,inbox_verified,expires_ms)
      SELECT $1,$2,o.id,o.wallet,o.generation,e.epoch,e.config,o.inbox,o.keys,'possess-H',true,$3
      FROM recovery.operation o JOIN recovery.enrollment e USING (wallet,generation,epoch)
      WHERE ${enrollmentOf('$4', '$8', '$9')} AND o.generation=$5 AND o.phase='enrolled'
      AND o.inbox_verified
      AND e.verified AND e.config=o.config AND e.chain_id=42431 AND e.inbox=o.inbox
      AND e.holder=o.keys->'H'->>'address' AND e.cosigner=$6
      AND NOT EXISTS (SELECT 1 FROM recovery.operation p WHERE p.source=o.id AND
        ((p.expires_ms>$7 AND p.phase NOT IN ('refused','expired'))
        OR p.phase IN ('activate','sealed')))
      AND (SELECT count(*) FROM recovery.operation p WHERE p.source=o.id)<256`,
      [
        id,
        ctx.tokenHash('operation', operation),
        now + setupMs,
        locatorHash,
        ctx.settings.generation,
        ctx.settings.cosigner.toLowerCase(),
        now,
        locator,
        backupStartDomain,
      ],
    )

    if (inserted.rowCount === 1) {
      const nextAttempt = attempt ?? previous?.clientAttempt ?? 0
      recordWatermark(state.byLocator, locatorHash, order, nextAttempt)
    }
  })
  return { operation }
}

// The live original-A session that issued the bridge and A's signature on the upgrade itself
// prove the daily passkey. Setup asks for no separate A possession in between; a setup that was
// already waiting in possess-A when this shipped still finishes that step (steps.ts).
export async function verifyInbox(ctx: Context, id: string, token: string) {
  check(isId(id))
  await ctx.tx(async (tx) =>
    changed(
      await tx.query(
        `UPDATE recovery.operation
    SET phase='register-H',inbox_verified=true,inbox_hash=NULL WHERE id=$1 AND generation=$2
    AND phase='verify-inbox' AND inbox_hash=$3 AND expires_ms>$4`,
        [id, ctx.settings.generation, ctx.tokenHash('inbox:' + id, token), ctx.now()],
      ),
    ),
  )
}
