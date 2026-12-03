import { fileURLToPath } from 'node:url'
import type { PoolClient } from 'pg'
import { bytesToHex, isAddress, zeroAddress } from 'viem'
import { firstWeekMaxUnits, reviewedVetoSeconds } from '../../shared/protocol/recovery-service.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import { migrateRecovery } from '../recovery-store/index.ts'
import { commitment } from '../recovery-store/contract.ts'
import { recoveryDatabase, requireRecovery as check } from '../recovery-store/database.ts'
import type { Operation, Ports, Settings } from './model.ts'

export async function context(input: Settings, ports: Ports, runtime: Runtime) {
  const raw = runtime.env.RECOVERY_VETO_SECONDS
  check(raw === undefined || /^[1-9][0-9]{0,4}$/.test(raw))
  const vetoSeconds = reviewedVetoSeconds(raw === undefined ? undefined : Number(raw))
  const settings = Object.freeze({ ...input, vetoSeconds })
  const { origin, generation } = settings
  const database = settings.database ?? settings.connectionString
  const url = new URL(origin)
  check(url.origin === origin)
  check(url.protocol === 'https:')
  check(origin === 'https://demousd.example' || url.hostname === 'localhost')
  check(generation > 0n)
  check(generation <= 9223372036854775807n)
  await fence()
  check(settings.capUnits > 0n)
  check(settings.capUnits <= firstWeekMaxUnits)
  check(
    [settings.cosigner, settings.sponsor, settings.token].every(
      (v) => isAddress(v) && v.toLowerCase() !== zeroAddress,
    ),
  )
  check(settings.sponsor.toLowerCase() !== settings.cosigner.toLowerCase())
  check(settings.sessionPublicKey.type === 'public')
  check(settings.sessionPublicKey.asymmetricKeyType === 'ed25519')
  await migrateRecovery(database, runtime.files)
  const db = recoveryDatabase(database)

  async function fence(signal = runtime.scheduler.timeout(3000)) {
    signal.throwIfAborted()
    check((await ports.currentGeneration(signal)) === generation)
    signal.throwIfAborted()
  }

  function tx<T>(work: (client: PoolClient) => Promise<T>) {
    return db.transaction(async (client) => {
      await fence()
      const result = await work(client)
      await fence()
      return result
    })
  }

  try {
    const sql = runtime.files
      .read(fileURLToPath(new URL('./operations.sql', import.meta.url)), 16384)
      .toString('utf8')
    await tx(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('recovery-migration',0))")
      const { rows } = await client.query("SELECT to_regclass('recovery.operation') AS installed")

      if (!rows[0]?.installed) await client.query(sql)

      // Only the loopback store migrates itself. The operator migrates IAM production, which
      // therefore never reads the lapse step (operation-lapse.sql) here.
      const step = (name: string) => () =>
        runtime.files.read(fileURLToPath(new URL(name, import.meta.url)), 16384).toString('utf8')
      await upgrade(
        client,
        sql,
        { lapse: step('./operation-lapse.sql'), outflow: step('./outflow-lane.sql') },
        settings.database === undefined,
      )

      // Delivery evidence starts the wait, so the service must record and read it. Under IAM
      // the receipts are write-once: no rewrite or deletion privilege may reach this role.
      const grants = await client.query<Record<'read' | 'record' | 'rewrite', boolean>>(
        `SELECT has_table_privilege('recovery.notice_delivery','SELECT') AS read,
          has_table_privilege('recovery.notice_delivery','INSERT') AS record,
          has_table_privilege('recovery.notice_delivery','UPDATE')
            OR has_table_privilege('recovery.notice_delivery','DELETE')
            OR has_table_privilege('recovery.notice_delivery','TRUNCATE') AS rewrite`,
      )
      const grant = grants.rows[0]
      check(grant?.read === true)
      check(grant.record === true)
      check(settings.database === undefined || grant.rewrite === false)
    })
  } catch (error) {
    await db.close()
    throw error
  }

  const now = () => runtime.clock.now()
  const token = () => bytesToHex(runtime.entropy.bytes(32))

  function tokenHash(purpose: string, secret: string) {
    check(/^0x[0-9a-f]{64}$/.test(secret))
    return commitment(`demoUSD/recovery/${generation}/${purpose}/${secret}`)
  }

  function read(bearer: string) {
    return tx(async (client) => {
      const result = await client.query<Operation>(
        'SELECT * FROM recovery.operation WHERE bearer=$1 AND generation=$2',
        [tokenHash('operation', bearer), generation],
      )
      const op = result.rows[0]
      check(op)
      return op
    })
  }

  async function external<T>(call: (signal: AbortSignal) => Promise<T>) {
    const signal = runtime.scheduler.timeout(3000)
    await fence(signal)
    const result = await call(signal)
    await fence(signal)
    return result
  }

  return {
    settings,
    ports,
    runtime,
    tx,
    token,
    tokenHash,
    now,
    read,
    external,
    fence,
    close: db.close,
  }
}

export type Context = Awaited<ReturnType<typeof context>>

const migrationMarker = '\n-- Migration: '

// One canonical operations.sql step: its marker line up to the next marker or the end of file.
function migrationStep(sql: string, name: 'reviewed possession' | 'veto-only notice') {
  const marker = `${migrationMarker}${name}\n`
  const start = sql.indexOf(marker)
  check(start > 0)
  check(start === sql.lastIndexOf(marker))
  const next = sql.indexOf(migrationMarker, start + marker.length - 1)
  const step = sql.slice(start + 1, next < 0 ? sql.length : next + 1)
  check(step.length > marker.length)
  check(step.startsWith(marker.slice(1)))
  return step
}

type SchemaState = Record<
  'possession' | 'possessionGuard' | 'vetoOnly' | 'noticeDelivery' | 'lapse' | 'outflow',
  boolean
>

async function schemaState(client: PoolClient): Promise<SchemaState> {
  const { rows } = await client.query<SchemaState>(`SELECT
    EXISTS (SELECT FROM pg_attribute WHERE attrelid='recovery.operation'::regclass
      AND attname='possession' AND NOT attisdropped) AS "possession",
    EXISTS (SELECT FROM pg_trigger WHERE tgname='guard_possession'
      AND tgrelid='recovery.operation'::regclass) AS "possessionGuard",
    EXISTS (SELECT FROM pg_constraint WHERE conname='veto_only_notice'
      AND conrelid='recovery.operation'::regclass) AS "vetoOnly",
    to_regclass('recovery.notice_delivery') IS NOT NULL AS "noticeDelivery",
    to_regclass('recovery.operation_due') IS NOT NULL AS "lapse",
    to_regclass('recovery.outflow_lane') IS NOT NULL AS "outflow"`)
  check(rows.length === 1)
  check(rows[0])
  return rows[0]
}

// Each step has its own installed-state guard, like the operator's init.sql, so an installed
// step never replays its row changes. A half-applied step is refused, never repaired.
async function upgrade(
  client: PoolClient,
  sql: string,
  files: Record<'lapse' | 'outflow', () => string>,
  migrate: boolean,
) {
  const before = await schemaState(client)
  check(before.possession === before.possessionGuard)
  check(before.vetoOnly === before.noticeDelivery)
  const steps = [
    ['reviewed possession', before.possession],
    ['veto-only notice', before.vetoOnly],
  ] as const

  for (const [name, installed] of steps) {
    if (installed) continue

    check(migrate)
    await client.query(migrationStep(sql, name))
  }

  // Lapse (operation-lapse.sql) is schema only, guarded like init.sql guards it.
  if (!before.lapse) {
    check(migrate)
    await client.query(files.lapse())
  }

  // The outflow lane (outflow-lane.sql) is schema only, guarded like init.sql guards it.
  if (!before.outflow) {
    check(migrate)
    await client.query(files.outflow())
  }

  // No acknowledgement-era notice can advance: the veto-only step expired them all.
  const after = await schemaState(client)
  check(after.possession)
  check(after.possessionGuard)
  check(after.vetoOnly)
  check(after.noticeDelivery)
  check(after.lapse)
  check(after.outflow)
}

export function changed(result: { rowCount: number | null }) {
  check(result.rowCount === 1)
}

export async function transition(ctx: Context, op: Operation, phase: Operation['phase']) {
  await ctx.tx(async (tx) =>
    changed(
      await tx.query(
        `UPDATE recovery.operation SET phase=$4,
         next_ms=CASE WHEN $4='activate' THEN 0 ELSE next_ms END
    WHERE id=$1 AND phase=$2 AND generation=$3`,
        [op.id, op.phase, ctx.settings.generation, phase],
      ),
    ),
  )
}
