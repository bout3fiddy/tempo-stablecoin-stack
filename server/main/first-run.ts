import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Address, Hex } from 'viem'
import { tempoModerato } from 'viem/chains'
import { Abis, Actions } from 'viem/tempo'
import { requireThat, type Client } from '../../chain/deploy/network.ts'
import { hash, readConfig } from '../../chain/deploy/plans.ts'
import { address, chainId as moderato } from '../../chain/protocol.ts'
import { lock, type Database, type Sql } from '../../db/index.ts'
import type { Anchor, ChainState } from '../../deploy/runtime/chain.ts'
import type { Files, Runtime, Scheduler } from '../../shared/runtime/index.ts'
import {
  inspectServiceRole,
  pendingMigrations,
  upgradeLedger,
} from '../../deploy/runtime/ledger.ts'
import { freshPin, verifySheet, type SheetChain } from '../../deploy/runtime/sheet.ts'
import { Refusal } from '../../deploy/runtime/startup.ts'
import { liveSource, mintPricing, mintReview } from '../chain/live.ts'
import { createOperations } from '../payments/operations.ts'
import { outbox } from '../storage/outbox.ts'
import { broadcastOne, rawNetwork } from '../submission/broadcast.ts'
import { issuance, type MintPricing } from '../workers/issuance.ts'
import { replayPages } from '../workers/maintenance.ts'
import { referenceGate } from './config.ts'
import { fenceUpgrade, type Fence } from './fence.ts'
import type { Deployment } from './ports.ts'

// One corporate contribution per deployment, exactly as the chain bootstrap runbook specifies.
// These are not operator choices: a different key or amount is a different (refused) ledger.
export const seedKey = 'corporate-seed-001'
export const seedAmount = '20.00'
export const seedCents = 2000
export const seedUnits = 20_000_000n

// The issuer's 2D nonce lane used by issuance (readDeployment pins the same key).
export const issuerNonceKey = 2n
const preSeedReasons = ['insufficient demousd sponsor float']
const plannerId = 'moderato:42431:tip-1035:fee-manager-mint-only:v1'
const digestPattern = /^[0-9a-f]{64}$/
const heightPattern = /^(0|[1-9]\d{0,18})$/

export interface Handoff extends Anchor {
  digest: string
  chainId: number
  sponsor: Address
  issuer: Address
}

// The run-specific identity bound into the durable claim. `rp` is the public relying party.
// `nonce` is the issuer lane nonce read from the chain at the verified handoff anchor block.
export interface Claim {
  rp: string
  handoff: Handoff
  nonce: bigint
}

export type { Fence }

// Token supply and the issuer's next nonce on the seed lane.
export interface IssuerState {
  supply: bigint
  nonce: bigint
}

export interface IssuerView {
  read(block: bigint | 'latest'): Promise<IssuerState>
}

function height(value: unknown, field: string) {
  requireThat(typeof value === 'string' && heightPattern.test(value), `invalid ${field}`)
  return BigInt(value)
}

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

// Both files arrive over the issuer handoff channel; their digests arrive separately over the
// trusted channel. Only an unready, zero-supply planner readback with the sole missing sponsor
// float is a pre-seed deployment. Anything else (including an already seeded one) is refused.
export function readHandoff(
  config: Buffer,
  preflight: Buffer,
  digests: { config: string; preflight: string },
): Handoff {
  requireThat(
    digestPattern.test(digests.config) && digestPattern.test(digests.preflight),
    'handoff digests required',
  )
  requireThat(
    sha256(config) === digests.config && sha256(preflight) === digests.preflight,
    'unauthenticated handoff',
  )
  const c = readConfig(JSON.parse(config.toString()))
  const m = JSON.parse(preflight.toString())
  requireThat(
    m.chainId === moderato &&
      m.ready === false &&
      m.state?.supply === '0' &&
      isDeepStrictEqual(m.reasons, preSeedReasons) &&
      m.lpPlannerId === plannerId,
    'not a pre-seed preflight',
  )
  requireThat(address(m.state.issuer, 'issuer') === c.issuer, 'wrong issuer')
  requireThat(address(m.feeRoute?.validatorToken, 'route') === c.validatorToken, 'wrong route')
  const handoff = {
    digest: sha256(Buffer.from(`${digests.config}:${digests.preflight}`)),
    chainId: moderato,
    sponsor: c.sponsor,
    issuer: c.issuer,
    web: { token: address(m.token, 'token'), controller: address(m.controller, 'controller') },
    c,
    block: height(m.blockNumber, 'block'),
    blockHash: hash(m.blockHash, 'block'),
    start: height(m.startBlock, 'start'),
    factory: hash(m.factoryHash, 'factory'),
    controllerTx: hash(m.controllerHash, 'controller'),
    liquidityHash: hash(m.liquidityHash, 'LP receipt'),
    liquidityBlockHash: hash(m.liquidityAtReceipt?.blockHash, 'LP block'),
    liquidityBlock: height(m.liquidityAtReceipt?.blockNumber, 'LP block'),
  }
  requireThat(handoff.start <= handoff.liquidityBlock, 'LP before deployment')
  requireThat(handoff.liquidityBlock <= handoff.block, 'LP after handoff block')
  requireThat(handoff.web.token !== handoff.web.controller, 'overlapping identities')
  return handoff
}

// Chain acceptance for each phase. A fresh claim needs the exact pre-seed state; a resumed or
// completing run may observe only that state or the one finalized contribution, never more.
// Seeded acceptance alone never authorizes anything: issue also requires this ledger's own
// stored attempt to explain the supply (see `attemptConsistent`).
export function preSeed(state: ChainState) {
  return state.supply === 0n && isDeepStrictEqual(state.reasons, preSeedReasons)
}

export function seeded(state: ChainState) {
  return (
    state.supply === seedUnits && (state.ready || isDeepStrictEqual(state.reasons, preSeedReasons))
  )
}

// The verified live deployment must be the one the handoff names; no other identity is accepted.
export function matchDeployment(p: Deployment, h: Handoff) {
  requireThat(
    p.chainId === h.chainId &&
      p.token === h.web.token &&
      p.controller === h.web.controller &&
      p.issuer === h.issuer &&
      p.sponsor === h.sponsor &&
      p.feeToken === h.c.validatorToken &&
      p.startBlock === h.start &&
      p.nonceKey === issuerNonceKey,
    'deployment differs from handoff',
  )
}

// Native PostgreSQL 18.7 on the named database only, with crash-safe storage settings. The
// session default (reset value) of synchronous_commit must be on; db/index.ts also sets it
// locally per write. PGlite or another server is refused.
export async function nativeServer(tx: Sql, database: string) {
  const { rows } = await tx.query(`SELECT current_setting('server_version_num') AS version,
    current_database() AS name`)
  requireThat(rows[0]?.version === '180007', 'native PostgreSQL 18.7 required')
  requireThat(rows[0]?.name === database, 'wrong database')
  const durability = await tx.query(`SELECT current_setting('fsync') AS fsync,
    current_setting('full_page_writes') AS pages,
    (SELECT reset_val FROM pg_settings WHERE name='synchronous_commit') AS commit`)
  const settings = durability.rows[0]
  requireThat(settings?.fsync === 'on' && settings.pages === 'on', 'durable storage required')
  requireThat(settings.commit === 'on', 'synchronous commit required')
}

// Live chain reads for the issuer guard, both pinned to one block so supply and nonce describe
// the same state. Tests replace this view in code, never by environment.
export function liveIssuerView(client: Client, h: Pick<Handoff, 'issuer' | 'web'>): IssuerView {
  return {
    async read(block) {
      const blockNumber = block === 'latest' ? await client.getBlockNumber() : block
      const [supply, nonce] = await Promise.all([
        client.readContract({
          address: h.web.token,
          abi: Abis.tip20,
          functionName: 'totalSupply',
          blockNumber,
        }),
        Actions.nonce.getNonce(client, {
          account: h.issuer,
          nonceKey: issuerNonceKey,
          blockNumber,
        }),
      ])
      requireThat(supply >= 0n && nonce >= 0n, 'invalid issuer state')
      return { supply, nonce: BigInt(nonce) }
    },
  }
}

// The handoff anchor block was verified by the chain check. Its zero supply confirms the
// authenticated readback; its issuer lane nonce becomes the checkpoint bound into the claim.
export async function handoffCheckpoint(view: IssuerView, h: Handoff) {
  const at = await view.read(h.block)

  if (at.supply !== 0n) throw new Refusal('handoff checkpoint changed')

  requireThat(at.nonce >= 0n, 'invalid issuer nonce')
  return at.nonce
}

// The only state in which this lane may create its first signature: zero supply and the
// issuer lane nonce still exactly at the bound checkpoint, for a transaction using that nonce.
// Two ledgers prepared from one handoff can then sign only the same nonce, so at most one of
// those transactions can execute; the loser can never mint and must be reconciled.
export function untouched(state: IssuerState, claim: Claim, nonce = claim.nonce) {
  if (state.supply !== 0n || state.nonce !== claim.nonce || nonce !== claim.nonce) {
    throw new Refusal('issuer changed since handoff')
  }
}

// The signing process may hold only the service credential and issuer key. `access` throws
// like accessSync(R_OK); EACCES and ENOENT mean hidden. Distinct from the online guard.
export function issuerProcess(uid: number | undefined, access: (path: string) => void) {
  requireThat(uid === 1000, 'wrong signing UID')

  for (const name of ['migrator', 'bootstrap', 'sponsor', 'admin']) {
    try {
      access(`/run/secrets/${name}`)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code

      if (code === 'EACCES' || code === 'ENOENT') continue

      throw new Refusal('cannot inspect secret permissions')
    }

    throw new Refusal('signing process can read other credentials')
  }
}

const claimSchema = `CREATE SCHEMA first_run;
REVOKE ALL ON SCHEMA first_run FROM PUBLIC;
CREATE FUNCTION first_run.immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'first-run record is append-only'; END $$;
CREATE TABLE first_run.claim (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  evidence_sha256 text NOT NULL CHECK (evidence_sha256 ~ '^[0-9a-f]{64}$'),
  rp_id text NOT NULL, chain_id bigint NOT NULL, token text NOT NULL, controller text NOT NULL,
  sponsor text NOT NULL, issuer text NOT NULL,
  issuer_nonce numeric(20,0) NOT NULL CHECK (issuer_nonce >= 0),
  claimed_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE first_run.completion (
  singleton boolean PRIMARY KEY DEFAULT true REFERENCES first_run.claim,
  deposit_id text NOT NULL, reference text NOT NULL, mint_hash text NOT NULL,
  bank_receipt_id text NOT NULL, completed_at timestamptz NOT NULL DEFAULT now());
CREATE TRIGGER immutable_claim BEFORE UPDATE OR DELETE OR TRUNCATE ON first_run.claim
  FOR EACH STATEMENT EXECUTE FUNCTION first_run.immutable();
CREATE TRIGGER immutable_completion BEFORE UPDATE OR DELETE OR TRUNCATE ON first_run.completion
  FOR EACH STATEMENT EXECUTE FUNCTION first_run.immutable();
GRANT USAGE ON SCHEMA first_run TO service;
GRANT SELECT ON first_run.claim TO service;`

function claimRow(claim: Claim) {
  const h = claim.handoff
  return {
    evidence_sha256: h.digest,
    rp_id: claim.rp,
    chain_id: String(h.chainId),
    token: h.web.token.toLowerCase(),
    controller: h.web.controller.toLowerCase(),
    sponsor: h.sponsor.toLowerCase(),
    issuer: h.issuer.toLowerCase(),
    issuer_nonce: String(claim.nonce),
  }
}

// Readable by both the migrator and the service login (SELECT only; no service writes).
async function matchClaim(tx: Sql, claim: Claim) {
  const { rows } = await tx.query(`SELECT evidence_sha256,rp_id,chain_id::text AS chain_id,token,
    controller,sponsor,issuer,issuer_nonce::text AS issuer_nonce FROM first_run.claim LIMIT 2`)
  requireThat(rows.length === 1, 'missing first-run claim')

  if (!isDeepStrictEqual({ ...rows[0] }, claimRow(claim))) {
    throw new Refusal('different first-run claim')
  }
}

// A fresh ledger is the init.sql result: an empty `ledger` schema owned by this login, no other
// application schema, extension or object. A claimed ledger was created by this lane. Every
// other database, including one migrated or seeded by any other path, is refused unchanged.
async function classify(tx: Sql) {
  const { rows } = await tx.query(`SELECT
    (SELECT nspowner=(SELECT oid FROM pg_roles WHERE rolname=current_user)
      FROM pg_namespace WHERE nspname='ledger') AS owner,
    to_regnamespace('first_run') IS NOT NULL AS claimed,
    NOT EXISTS (SELECT FROM pg_namespace WHERE nspname NOT IN
      ('ledger','public','first_run','information_schema') AND nspname !~ '^pg_') AND
    NOT EXISTS (SELECT FROM pg_extension WHERE extname<>'plpgsql') AS known,
    NOT EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname IN ('ledger','public')) AND
    NOT EXISTS (SELECT FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
      WHERE n.nspname IN ('ledger','public')) AND
    NOT EXISTS (SELECT FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
      WHERE n.nspname IN ('ledger','public')) AS empty`)
  const state = rows[0]

  if (state?.owner !== true) throw new Refusal('ledger owner')

  if (state.known !== true) throw new Refusal('ambiguous database')

  if (state.claimed === true) return 'claimed' as const

  if (state.empty !== true) throw new Refusal('used database')

  return 'fresh' as const
}

// Phase 1, migrator only, one transaction under the upgrade fence and migration lock. A fresh
// database receives the claim, every service migration and the runtime grants atomically, so a
// crash leaves either the untouched init.sql state or a complete claimed schema. A resumed claim
// is read-only here. `chainSupply` is the token supply observed by the live chain check.
export async function prepareFirstRun(
  owner: Database,
  claim: Claim,
  chainSupply: bigint,
  files: Files,
) {
  return owner.transaction(async (tx) => {
    await fenceUpgrade(tx)
    await lock(tx, 'demousd:migrations')

    if ((await classify(tx)) === 'claimed') {
      await matchClaim(tx, claim)
      requireThat(!(await pendingMigrations(tx, files)), 'claimed ledger needs migration')
      return 'resumed' as const
    }

    // A fresh ledger may only bind a deployment that has never minted.
    if (chainSupply !== 0n) throw new Refusal('deployment already minted')

    const row = claimRow(claim)
    await tx.exec(claimSchema)
    await tx.query(
      `INSERT INTO first_run.claim(evidence_sha256,rp_id,chain_id,token,controller,sponsor,issuer,
      issuer_nonce) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      Object.values(row),
    )
    await upgradeLedger(tx, files)
    await tx.exec(files.read('deploy/runtime/grants.sql', 8192).toString())
    return 'initialized' as const
  })
}

// Service view: nothing but this deployment's one corporate contribution may exist. Any
// credential, session, customer operation or sponsored work means the ledger is in use.
async function seedOnly(tx: Sql, claim: Claim) {
  const row = claimRow(claim)
  const { rows } = await tx.query(
    `SELECT NOT EXISTS (SELECT FROM credentials) AND NOT EXISTS (SELECT FROM wallet_sessions)
      AND NOT EXISTS (SELECT FROM admin_sessions) AND NOT EXISTS (SELECT FROM login_challenges)
      AND (SELECT count(*) FROM operations)<=1 AND (SELECT count(*) FROM bank_movements)<=1
      AND NOT EXISTS (SELECT FROM operations WHERE NOT (kind='corporate_deposit'
        AND request_key=$1 AND owner=$2 AND recipient=$2 AND chain_id=$3 AND token=$4
        AND controller=$5 AND cents=$6))
      AND NOT EXISTS (SELECT FROM bank_movements b WHERE NOT EXISTS
        (SELECT FROM operations o WHERE o.id=b.operation_id))
      AND NOT EXISTS (SELECT FROM signed_attempts a WHERE a.sender<>$7 OR NOT EXISTS
        (SELECT FROM operations o WHERE o.id=a.operation_id))
      AND NOT EXISTS (SELECT FROM sponsored_reviews) AND NOT EXISTS (SELECT FROM sponsored_attempts)
      AND NOT EXISTS (SELECT FROM burn_payables) AND NOT EXISTS (SELECT FROM payout_retries)
      AND NOT EXISTS (SELECT FROM incompatible_funding) AS ok`,
    [seedKey, row.sponsor, row.chain_id, row.token, row.controller, seedCents, row.issuer],
  )

  if (rows[0]?.ok !== true) throw new Refusal('used database')
}

async function serviceLedger(db: Database, claim: Claim, files: Files) {
  await db.transaction(async (tx) => {
    await inspectServiceRole(tx)
    requireThat(!(await pendingMigrations(tx, files)), 'migration required')
    await matchClaim(tx, claim)
    await seedOnly(tx, claim)
  })
}

export interface SeedLane {
  deposit(): Promise<{ id: string }>
  delivered(id: string): Promise<boolean>
  issue(id: string): Promise<unknown>
  send(id: string): Promise<unknown>
  poll(id: string): Promise<unknown>
  settle(): Promise<'caught-up' | 'budget-exhausted'>

  // Latest issuer state, whether a transaction hash has a successful receipt, and the lane
  // clock (seconds).
  observe(): Promise<IssuerState>
  mined(hash: string): Promise<boolean>
  now(): number
}

export interface LanePorts {
  source?: ReturnType<typeof liveSource>
  network?: ReturnType<typeof rawNetwork>
  view?: IssuerView
  now?: () => number
}

// Wrap the issuer quote so the guard runs immediately before the first signature. A refusal
// is kept so the lane reports it instead of the issuance worker's ordinary retry backoff.
function guardedPricing(price: MintPricing, view: IssuerView, claim: Claim) {
  let refusal: Refusal | null = null
  const guarded: MintPricing = async (terms) => {
    const quote = await price(terms)
    return {
      nonce: quote.nonce,
      async sign(work) {
        try {
          untouched(await view.read('latest'), claim, BigInt(work.nonce))
        } catch (error) {
          refusal = error instanceof Refusal ? error : new Refusal('issuer state unavailable')
          throw refusal
        }

        return quote.sign(work)
      },
    }
  }
  return { guarded, refusal: () => refusal }
}

// The issuer half of `payments` in composition.ts, built from the same modules in the same way:
// funding admission and bank trigger, reference gate, mint review, issuance, outbox, broadcast
// and finality scanner. Only the issuer key is held; no sponsor or admin credential exists here.
// Kept separate so the frozen composition.ts replay-review scope stays byte-identical.
export function seedLane(
  db: Database,
  claim: Claim,
  p: Deployment,
  client: Client,
  issuerKey: Hex,
  runtime: Runtime,
  ports: LanePorts = {},
): SeedLane {
  matchDeployment(p, claim.handoff)
  const view = ports.view ?? liveIssuerView(client, claim.handoff)
  const price = mintPricing(client, p, issuerKey, runtime.clock)
  const review = mintReview(p, price)
  const id = () => runtime.entropy.uuid()
  const ops = createOperations({
    db,
    runtime,
    chainId: p.chainId,
    controller: p.controller,
    token: p.token,
    sponsorWallet: p.sponsor,
    reviewRoute: (terms, signal) => {
      requireThat(terms.kind === 'corporate_deposit', 'Expected corporate contribution')
      referenceGate(p, terms.kind, terms.operationId)
      return review(terms, signal)
    },
    relay: {
      prepare: async () => {
        throw new Error('Expected signing terms')
      },
    },
  })
  const now = ports.now ?? (() => Math.floor(runtime.clock.now() / 1000))
  const signing = guardedPricing(price, view, claim)
  const issue = issuance(db, p, signing.guarded, now, {}, id)
  const source = ports.source ?? liveSource(client, p)
  const writer = outbox(db, p, source, {}, id, { retryIssuer: false })
  const broadcast = {
    store: writer.store,
    finalized: writer.finalized,
    network: ports.network ?? rawNetwork(client, p.chainId),
  }
  return {
    deposit: () => ops.corporateDeposit(seedKey, seedAmount),
    delivered: async (id) => (await ops.status(p.sponsor, id)).finalizedDelivery !== null,
    async issue(id) {
      await issue(id)
      const refusal = signing.refusal()

      if (refusal) throw refusal
    },
    async send(id) {
      const { rows } = await db.transaction((tx) =>
        tx.query(
          `SELECT a.id FROM signed_attempts a JOIN issuance_attempts i ON i.attempt_id=a.id
          WHERE i.operation_id=$1 AND a.closed_at IS NULL LIMIT 2`,
          [id],
        ),
      )
      requireThat(rows.length <= 1, 'ambiguous issuer attempt')

      if (rows[0]) await broadcastOne(broadcast, rows[0].id)
    },
    poll: (id) => writer.pollStalled(id),
    settle: () => replayPages(db, p, source, runtime.entropy),
    observe: () => view.read('latest'),

    // A reverted receipt consumed the nonce but minted nothing: never this ledger's mint.
    mined: async (hash) => (await source.receipt(hash as Hex))?.status === 'success',
    now,
  }
}

interface StoredAttempt {
  hash: string
  nonce: bigint
  validBefore: number
}

// This ledger's only issuer signature, if any. More than one, or one not belonging to the seed
// contribution's issuance, is ambiguous and never resolved by signing again.
async function storedAttempt(db: Database): Promise<StoredAttempt | null> {
  const { rows } = await db.transaction((tx) =>
    tx.query(
      `SELECT a.network_hash::text AS hash,a.nonce::text AS nonce,
        extract(epoch FROM a.expires_at)::bigint::text AS "validBefore",
        i.attempt_id IS NOT NULL AND o.kind='corporate_deposit' AND o.request_key=$1 AS seed
      FROM signed_attempts a JOIN operations o ON o.id=a.operation_id
      LEFT JOIN issuance_attempts i ON i.attempt_id=a.id ORDER BY a.id LIMIT 2`,
      [seedKey],
    ),
  )

  if (rows.length > 1 || (rows[0] && rows[0].seed !== true)) {
    throw new Refusal('ambiguous issuer attempt')
  }

  if (!rows[0]) return null

  const validBefore = Number(rows[0].validBefore)
  requireThat(Number.isSafeInteger(validBefore), 'invalid attempt expiry')
  return { hash: rows[0].hash, nonce: BigInt(rows[0].nonce), validBefore }
}

// A stored signature may only be waiting (chain untouched, attempt unexpired) or our own mined
// transaction (exactly the seed supply, the checkpoint nonce consumed once, a receipt for this
// hash). Expiry, a foreign nonce consumer or extra supply needs reconciliation, never a rerun.
async function attemptConsistent(lane: SeedLane, claim: Claim, attempt: StoredAttempt) {
  if (attempt.nonce !== claim.nonce) throw new Refusal('issuer reconciliation required')

  const state = await lane.observe()

  if (state.supply === 0n && state.nonce === attempt.nonce && lane.now() < attempt.validBefore) {
    return
  }

  if (
    state.supply === seedUnits &&
    state.nonce === attempt.nonce + 1n &&
    (await lane.mined(attempt.hash))
  ) {
    return
  }

  throw new Refusal('issuer reconciliation required')
}

// Pending is only a retry outcome while ordinary workers can still progress. The outbox marks
// a lost acknowledgement or RPC error 'unknown' and retries the stored bytes; that is pending.
// A stalled job or attempt, a settlement gap, an expired attempt or an unexplained chain change
// needs operator reconciliation, never a blind rerun. So does a seed mint that has failed ten
// times: the serving app's workers keep retrying such a job, but the deploy-time lane hands it
// to the operator rather than asking for endless reruns.
async function retryable(db: Database, lane: SeedLane, claim: Claim, id: string) {
  const { rows } = await db.transaction((tx) =>
    tx.query(
      `SELECT j.state<>'stalled' AND NOT EXISTS (SELECT FROM signed_attempts a
        WHERE a.operation_id=o.id AND a.closed_at IS NULL AND a.state='stalled')
        AND NOT EXISTS (SELECT FROM settlement_gaps) AND j.failures<10
        AS ok FROM operations o JOIN mint_jobs j ON j.operation_id=o.id WHERE o.id=$1`,
      [id],
    ),
  )

  if (rows.length !== 1 || rows[0]?.ok !== true) {
    throw new Refusal('issuer reconciliation required')
  }

  const attempt = await storedAttempt(db)

  if (attempt) await attemptConsistent(lane, claim, attempt)
}

// The finalized delivery must come from this ledger's stored issuer attempt, never from a
// transaction this ledger did not sign and record.
async function ownDelivery(db: Database, id: string) {
  const { rows } = await db.transaction((tx) =>
    tx.query(
      `SELECT count(*)=1 AND bool_and(EXISTS (SELECT FROM signed_attempts a
        JOIN issuance_attempts i ON i.attempt_id=a.id
        WHERE a.operation_id=d.operation_id AND a.network_hash=d.tx_hash)) AS ok
      FROM delivery_receipts d WHERE d.operation_id=$1 AND d.disposition='delivered'`,
      [id],
    ),
  )

  if (rows[0]?.ok !== true) throw new Refusal('delivery not from stored attempt')
}

export interface Pace {
  rounds: number
  pause(ms: number): Promise<unknown>
}

export const standardPace = (scheduler: Pick<Scheduler, 'sleep'>): Pace => ({
  rounds: 30,
  pause: (ms) => scheduler.sleep(ms),
})

// Phase 2, service login under the lifetime fence. Before any write, either this ledger holds
// a consistent stored attempt, or the issuer is untouched since the handoff checkpoint. The
// deposit is idempotent by its fixed key; issuance refuses a second attempt and the outbox
// queries a stored hash before any resend of the same bytes. At most `rounds` passes; an
// unfinished run returns 'pending' and keeps every reservation.
export async function issueFirstRun(
  db: Database,
  claim: Claim,
  lane: SeedLane,
  fence: Fence,
  pace: Pace,
  files: Files,
) {
  requireThat(Number.isSafeInteger(pace.rounds) && pace.rounds > 0, 'invalid pace')
  return fence(async () => {
    await serviceLedger(db, claim, files)
    const prior = await storedAttempt(db)

    if (prior) await attemptConsistent(lane, claim, prior)
    else untouched(await lane.observe(), claim)

    const { id } = await lane.deposit()
    let delivered = await lane.delivered(id)

    for (let round = 0; !delivered && round < pace.rounds; round++) {
      await lane.issue(id)
      await lane.send(id)
      await lane.poll(id)
      await lane.settle()
      delivered = await lane.delivered(id)

      if (!delivered) await pace.pause(2000)
    }

    if (!delivered) {
      await retryable(db, lane, claim, id)
      return { state: 'pending' as const, id }
    }

    await ownDelivery(db, id)

    // Bring the certified settlement cut to the target so the final report can be pinned.
    for (let page = 0; page < 8; page++) {
      if ((await lane.settle()) === 'caught-up') return { state: 'finalized' as const, id }
    }

    return { state: 'pending' as const, id }
  })
}

export interface SeedProof {
  depositId: string
  ref: string
  seedUnits: string
  sponsorMintHash: string
  bankReceiptId: string
  sponsor: string
}

// The chain bootstrap runbook's seedProof, against the current finality linkage: the funded
// obligation and delivery receipt name the token's `mint` log (server/storage/receipts.ts); the
// controller's `Minted` log for the same reference must be in that same finalized transaction,
// which must be this ledger's only stored issuer attempt. Exactly one finalized, delivered
// contribution with its single bank credit and cash leg.
async function seedProof(tx: Sql, claim: Claim): Promise<SeedProof> {
  const row = claimRow(claim)
  const { rows } = await tx.query(
    `SELECT o.id::text AS "depositId",o.reference::text AS ref,o.units::text AS "seedUnits",
      e.tx_hash::text AS "sponsorMintHash",b.id::text AS "bankReceiptId",
      o.recipient::text AS sponsor
    FROM operations o JOIN funded_obligations f ON f.operation_id=o.id
    JOIN bank_movements b ON b.id=f.credit_id AND b.operation_id=o.id
    JOIN cash_movements c ON c.bank_id=b.id JOIN finalized_events e ON e.id=f.minted_event_id
    JOIN finalized_events k ON k.tx_hash=e.tx_hash AND k.block_hash=e.block_hash
      AND k.chain_id=e.chain_id AND k.operation_id=o.id AND k.event_type='Minted'
    JOIN delivery_receipts d ON d.operation_id=o.id AND d.event_id=e.id AND d.tx_hash=e.tx_hash
    JOIN signed_attempts a ON a.operation_id=o.id AND a.network_hash=e.tx_hash
    JOIN issuance_attempts i ON i.attempt_id=a.id
    WHERE o.kind='corporate_deposit' AND o.state='finalized' AND o.chain_id=$1
      AND o.request_key=$2 AND o.owner=$3 AND o.recipient=o.owner AND o.token=$4
      AND o.controller=$5 AND b.alias='fake:treasury' AND b.kind=o.kind AND b.cents=$6
      AND c.delta_cents=b.cents AND o.units=$7 AND e.operation_id=o.id AND e.chain_id=o.chain_id
      AND e.event_type='mint' AND e.emitter=o.token AND e.fields->>'to'=o.owner
      AND e.fields->>'amount'=o.units::text AND k.emitter=o.controller
      AND k.fields->>'ref'=o.reference AND k.fields->>'recipient'=o.owner
      AND k.fields->>'units'=o.units::text AND d.emitter=o.token AND d.block_hash=e.block_hash
      AND d.disposition='delivered' AND d.actual_credited_address=o.owner AND d.units=o.units
      AND a.sender=$8 AND a.nonce=$9
      AND (SELECT count(*) FROM operations)=1 AND (SELECT count(*) FROM bank_movements)=1
      AND (SELECT count(*) FROM signed_attempts)=1
      AND (SELECT sum(delta_cents) FROM cash_movements)=$6 LIMIT 2`,
    [
      row.chain_id,
      seedKey,
      row.sponsor,
      row.token,
      row.controller,
      seedCents,
      String(seedUnits),
      row.issuer,
      row.issuer_nonce,
    ],
  )

  if (rows.length !== 1) throw new Refusal('unbacked first run')

  return { ...(rows[0] as SeedProof) }
}

// Everything the verified report depends on. Equal digests before and after a fence handover
// mean no writer changed the reconciled cut in between.
async function ledgerCut(tx: Sql) {
  const { rows } = await tx.query(`SELECT md5(concat_ws('|',
    (SELECT string_agg(concat_ws(':',chain_id,emitter,stream,block_number,block_hash),','
      ORDER BY chain_id,emitter,stream) FROM scan_cursors),
    (SELECT concat_ws(':',count(*),max(id)) FROM finalized_events),
    (SELECT string_agg(concat_ws(':',id,state),',' ORDER BY id) FROM operations),
    (SELECT string_agg(concat_ws(':',id,state,extract(epoch FROM closed_at)),',' ORDER BY id)
      FROM signed_attempts),
    (SELECT concat_ws(':',count(*),sum(delta_cents)) FROM cash_movements),
    (SELECT count(*) FROM bank_movements), (SELECT count(*) FROM delivery_receipts),
    (SELECT count(*) FROM settlement_gaps), (SELECT count(*) FROM scan_partial))) AS cut`)
  requireThat(typeof rows[0]?.cut === 'string', 'missing ledger cut')
  return rows[0].cut as string
}

export interface SheetRelease {
  web: { chainId: number; sponsor: Address; controller: Address; token: Address; explorer: string }
  c: { treasury: Address; validatorToken: Address }
  start: bigint
}

export function sheetRelease(h: Handoff): SheetRelease {
  return {
    web: {
      chainId: h.chainId,
      sponsor: h.sponsor,
      controller: h.web.controller,
      token: h.web.token,
      explorer: tempoModerato.blockExplorers.default.url,
    },
    c: { treasury: h.c.treasury, validatorToken: h.c.validatorToken },
    start: h.start,
  }
}

// Phase 3. As service under the lifetime fence, reconcile the block-pinned operator report
// against the live chain inventory and the runbook evidence, and record the ledger cut. Then,
// as migrator under the upgrade fence, require the same evidence and cut and a still-fresh
// settlement pin before appending the completion record once. Repeats are no-ops.
export async function completeFirstRun(
  db: Database,
  owner: Database,
  claim: Claim,
  fence: Fence,
  chain: SheetChain,
  files: Files,
) {
  const verified = await fence(async () => {
    await serviceLedger(db, claim, files)
    await verifySheet(db, sheetRelease(claim.handoff), chain)
    return db.transaction(async (tx) => ({
      proof: await seedProof(tx, claim),
      cut: await ledgerCut(tx),
    }))
  })
  return owner.transaction(async (tx) => {
    await fenceUpgrade(tx)
    await matchClaim(tx, claim)
    const proof = await seedProof(tx, claim)
    requireThat(isDeepStrictEqual(proof, verified.proof), 'evidence changed')

    if ((await ledgerCut(tx)) !== verified.cut) throw new Refusal('ledger changed after report')

    const { rows: pins } = await tx.query(
      `SELECT block_number::text AS number,block_hash::text AS hash FROM scan_cursors
      WHERE chain_id=$1 AND emitter=$2 AND stream='settlement'`,
      [claim.handoff.chainId, claim.handoff.web.controller.toLowerCase()],
    )
    requireThat(pins.length === 1, 'missing settlement pin')
    await freshPin(chain, claim.handoff.start, BigInt(pins[0]!.number), pins[0]!.hash)
    const { rows } = await tx.query(`SELECT deposit_id,reference,mint_hash,bank_receipt_id
      FROM first_run.completion`)
    const record = {
      deposit_id: proof.depositId,
      reference: proof.ref,
      mint_hash: proof.sponsorMintHash,
      bank_receipt_id: proof.bankReceiptId,
    }

    if (rows.length) {
      requireThat(isDeepStrictEqual({ ...rows[0] }, record), 'different completion')
      return proof
    }

    await tx.query(
      `INSERT INTO first_run.completion(deposit_id,reference,mint_hash,bank_receipt_id)
      VALUES ($1,$2,$3,$4)`,
      Object.values(record),
    )
    return proof
  })
}

export interface SettledRelease {
  web: { chainId: number; token: Address; controller: Address; sponsor: Address }
  c: { issuer: Address }
  seedId: string
  seedHash: Hex
  seedRef: Hex
}

// Ordinary startup gate (migrator, inside the admission transaction). A ledger without a
// first-run claim keeps its existing checks. A claimed ledger must be completed for exactly
// this RP, deployment, issuer and published seed; an incomplete claim stays fenced from the app.
export async function settledFirstRun(tx: Sql, rp: string, r: SettledRelease) {
  const { rows } = await tx.query(`SELECT to_regclass('first_run.claim') IS NOT NULL AS claimed`)

  if (rows[0]?.claimed !== true) return 'unclaimed' as const

  const settled = await tx.query(
    `SELECT c.rp_id=$1 AND c.chain_id=$2 AND c.token=$3 AND c.controller=$4 AND c.sponsor=$5
      AND c.issuer=$6 AND d.deposit_id=$7 AND d.mint_hash=$8 AND d.reference=$9 AS ok
    FROM first_run.claim c LEFT JOIN first_run.completion d ON d.singleton`,
    [
      rp,
      r.web.chainId,
      r.web.token.toLowerCase(),
      r.web.controller.toLowerCase(),
      r.web.sponsor.toLowerCase(),
      r.c.issuer.toLowerCase(),
      r.seedId,
      r.seedHash.toLowerCase(),
      r.seedRef.toLowerCase(),
    ],
  )
  requireThat(settled.rows.length === 1 && settled.rows[0]?.ok === true, 'first run unsettled')
  return 'completed' as const
}
