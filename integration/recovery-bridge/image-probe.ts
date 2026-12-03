// Failure-only probes for the continuous image driver's diagnostic line (image-stage.ts
// imageDiagnostic). They place an authority stall without its logs:
//   - journal: the authority's own operation or promotion row, read once through the fixture RDS
//     as the service role (SELECT only; the fixture pg_hba trusts that role over verified TLS);
//   - association: the ledger's independent A/H/inbox enrollment witness;
//   - final-replay: the authority's finality proof (server/recovery-service/moderato.ts
//     verifyFinal) replayed against the same finalized chain, with the
//     authority's own pins (its cosigner is the checksummed pinnedSigner address);
//   - act-replay: for a replacement, the ledger's read-only activation proof
//     (server/identity/finalized.ts finalizedReplacement) using the ledger's recorded receipt.
// Values are enums, fixed refusal labels, error class names or integers. Identifiers, hashes,
// bearers and exception text never leave this module.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import pg from 'pg'
import type { Address, Hex } from 'viem'
import type { Client } from '../../chain/deploy/network.ts'
import type { RecoveryReview } from '../../shared/protocol/recovery-service.ts'
import { system } from '../../shared/runtime/index.ts'
import { finalizedReplacement } from '../../server/identity/finalized.ts'
import type { LedgerBridge } from '../../server/recovery-bridge/protocol.ts'
import { moderato } from '../../server/recovery-service/moderato.ts'
import { failureLabel, type DiagnosticValue } from './image-stage.ts'

// Each probe is bounded like one authority external call; the replay gets three.
const probeMs = 3000
const caPath = '/run/secrets/recovery-bridge/peer-ca.pem'
const journals = { status: 'operation', 'promotion-status': 'promotion' } as const

export type ProbeTarget = {
  id: string
  status: keyof typeof journals
  review: RecoveryReview | null
}

export type ProbePins = { cosigner: Address; sponsor: Address; token: Address; capUnits: bigint }

type JournalRow = {
  phase: string
  next_ms: string
  enrollment: string | null
  intent: string | null
}

// A fixed product refusal label, else a letters-only error class name, else "other".
export function probeLabel(error: unknown) {
  const label = failureLabel(error)

  if (label !== 'other' || !(error instanceof Error)) return label

  return /^[A-Za-z]{1,40}$/.test(error.name) ? error.name.toLowerCase() : 'other'
}

async function journalRow(target: ProbeTarget, wallet: Address) {
  const host = system.env.RECOVERY_FIXTURE_RDS
  assert.ok(host && /^[a-z0-9.-]{1,253}$/.test(host), 'fixture RDS host')
  const db = new pg.Client({
    host,
    port: 5432,
    user: 'recovery_service',
    database: 'demousd_recovery',
    ssl: { ca: readFileSync(caPath, 'utf8'), servername: host },
    connectionTimeoutMillis: probeMs,
    statement_timeout: probeMs,
    query_timeout: probeMs,
  })

  try {
    await db.connect()
    const { rows } = await db.query<JournalRow>(
      `SELECT j.phase,j.next_ms::text AS next_ms,
      (SELECT CASE WHEN e.verified THEN 'verified' ELSE 'unverified' END
        FROM recovery.enrollment e WHERE e.wallet=$2) AS enrollment,
      (SELECT i.state FROM recovery.intent i WHERE i.id::text=$1) AS intent
      FROM recovery.${journals[target.status]} j WHERE j.id::text=$1`,
      [target.id, wallet.toLowerCase()],
    )
    assert.ok(rows.length <= 1)
    return rows[0] ?? null
  } finally {
    await db.end().catch(() => undefined)
  }
}

async function association(ledger: Pick<LedgerBridge, 'enrollment'>, wallet: Address) {
  const record = await ledger.enrollment(wallet, 1n, system.scheduler.timeout(probeMs))
  return record === null ? 'none' : 'ok'
}

async function finalReplay(
  target: ProbeTarget,
  packetHash: Hex | null,
  client: Client,
  pins: ProbePins,
) {
  if (!target.review) return { label: 'skipped', ms: null }

  if (!packetHash) return { label: 'no-packet', ms: null }

  const receipt = await client.getTransactionReceipt({ hash: packetHash }).catch(() => null)

  if (!receipt) return { label: 'unmined', ms: null }

  const chain = moderato(pins, () => client, system.clock)
  const started = performance.now()
  let label = 'ok'

  try {
    const signal = system.scheduler.timeout(probeMs * 3)
    const height = await chain.verifyFinal(target.review, packetHash, receipt.blockHash, signal)
    assert.equal(height, receipt.blockNumber)
  } catch (error) {
    label = probeLabel(error)
  }

  return { label, ms: Math.round(performance.now() - started) }
}

// The ledger's activation check (rotation.ts activate) without its commit: the reviewed
// owners, grant and enrolled commitment, the signed window and the history lower bound.
async function activationReplay(
  target: ProbeTarget,
  wallet: Address,
  packetHash: Hex | null,
  client: Client,
  pins: ProbePins,
) {
  const r = target.review

  if (!r || r.action !== 'replace' || !r.replacement) return 'skipped'

  if (!packetHash) return 'no-packet'

  const submission = {
    wallet,
    operationId: r.operationId,
    transactionHash: packetHash,
    window: { validAfter: r.validAfter, validBefore: r.validBefore },
  }
  const owners = { a: wallet, h: r.backup as Address, c: pins.cosigner }
  const grant = { b: r.replacement as Address, token: pins.token, capUnits: pins.capUnits }

  try {
    await finalizedReplacement(client, system.clock, submission, owners, grant, r.currentConfig)
    return 'ok'
  } catch (error) {
    return probeLabel(error)
  }
}

async function settled<T>(work: () => Promise<T>) {
  try {
    return { value: await work(), label: 'ok' }
  } catch (error) {
    return { value: null, label: probeLabel(error) }
  }
}

// Nine facts: journal, op-phase, op-due-s, enrollment, intent, association, final-replay,
// final-ms and act-replay; six without `replays`. "unknown" means the probe itself failed; its
// label is in journal or association. Skip the replays once the watched replacement is a
// promotion source: after its limited week both proofs refuse by design (verifyFinal requires a
// head before grant expiry, the activation proof the full cap at the head), so a refusal then
// says nothing about the failing step.
export async function probeFacts(
  target: ProbeTarget,
  wallet: Address,
  packetHash: Hex | null,
  client: Client,
  ledger: Pick<LedgerBridge, 'enrollment'>,
  pins: ProbePins,
  replays: boolean,
): Promise<Record<string, DiagnosticValue>> {
  assert.ok(target.id.length > 0 && target.id.length <= 64)
  assert.ok(pins.capUnits > 0n)
  const skipped = async () => null
  const [journal, witness, replay, activation] = await Promise.all([
    settled(() => journalRow(target, wallet)),
    settled(() => association(ledger, wallet)),
    settled(() => (replays ? finalReplay(target, packetHash, client, pins) : skipped())),
    settled(() =>
      replays ? activationReplay(target, wallet, packetHash, client, pins) : skipped(),
    ),
  ])
  const row = journal.value
  const read = journal.label === 'ok'
  const lower = (value: string | null | undefined) => (value ? value.toLowerCase() : 'none')
  const facts: Record<string, DiagnosticValue> = {
    journal: journal.label,
    'op-phase': read ? (row ? lower(row.phase) : 'none') : null,
    'op-due-s': row ? Math.round((Number(row.next_ms) - system.clock.now()) / 1000) : null,
    enrollment: read ? lower(row?.enrollment) : null,
    intent: read ? lower(row?.intent) : null,
    association: witness.label === 'ok' ? witness.value : witness.label,
  }

  if (!replays) return facts

  return {
    ...facts,
    'final-replay': replay.value?.label ?? replay.label,
    'final-ms': replay.value?.ms ?? null,
    'act-replay': activation.value ?? activation.label,
  }
}
