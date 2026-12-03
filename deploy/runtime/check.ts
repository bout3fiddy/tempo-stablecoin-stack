import pg from 'pg'
import { fenceUpgrade } from '../../server/main/fence.ts'
import { settledFirstRun } from '../../server/main/first-run.ts'
import { lock, postgres, type Database } from '../../db/index.ts'
import { connect, requireThat } from '../../chain/deploy/network.ts'
import { system } from '../../shared/runtime/index.ts'
import { checkChain } from './chain.ts'
import { databaseConfig, loadRelease, publicPolicy, serviceCredentials, site } from './config.ts'
import { inspectLedger, inspectServiceRole, pendingMigrations, upgradeLedger } from './ledger.ts'
import { at, checkAdmission, checkedStartup, Refusal } from './startup.ts'
import { liveSheetChain, verifySheet } from './sheet.ts'

// Entry point: the real runtime, and the chain clients constructed here.
const runtime = system

async function withDatabase(role: 'service' | 'migrator', work: (db: Database) => Promise<void>) {
  const pool = await at('database credential', () =>
    new pg.Pool(databaseConfig(role, runtime.files)),
  )

  pool.on('error', () => runtime.halt(1, 'Database pool failed'))

  try {
    await work(postgres(pool))
  } finally {
    await pool.end()
  }
}

try {
  const mode = process.argv[2] === '--preflight' ? 'preflight' : 'start'
  requireThat(process.argv.length === (mode === 'preflight' ? 3 : 2), 'unexpected arguments')
  const { rp } = await at('site', () => site(runtime.env.RP_ID, runtime.env.ORIGIN))
  const release = await at('release', () => loadRelease(runtime.files))
  await checkAdmission(
    mode,
    withDatabase,
    async (tx) => {
      if (mode === 'preflight') await tx.exec('SET TRANSACTION READ ONLY')

      if (mode === 'start') await fenceUpgrade(tx)

      await lock(tx, 'demousd:migrations')
      await at('ledger', async () => {
        const { rows } = await tx.query("SELECT to_regclass('ledger.schema_migrations') AS history")
        requireThat(rows[0]?.history, 'empty ledger unsupported')
      })
      const grants = runtime.files.read('deploy/runtime/grants.sql', 8192).toString()
      await checkedStartup(mode, {
        history: () => pendingMigrations(tx, runtime.files),
        ledger: async () => {
          await settledFirstRun(tx, rp, release)
          await inspectLedger(tx, rp, release)
        },
        policy: () => {
          publicPolicy(runtime.env)
        },
        secrets: async () => {
          const service = new pg.Pool(serviceCredentials(runtime.files, release).db)

          service.on('error', () => runtime.halt(1, 'Database pool failed'))

          try {
            await postgres(service).transaction(inspectServiceRole)
          } finally {
            await service.end()
          }
        },
        chain: () => checkChain(runtime, connect(), release),
        migrate: () => upgradeLedger(tx, runtime.files),
        grants: () => tx.exec(grants),
      })
    },
    (db) => verifySheet(db, release, liveSheetChain(connect(), runtime.clock)),
  )

  if (mode === 'preflight') console.log('Preflight passed (read-only); app not started.')
} catch (error) {
  console.error(`Startup refused: ${error instanceof Refusal ? error.message : 'startup'}`)
  process.exitCode = 1
}
