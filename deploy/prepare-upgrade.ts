import pg from 'pg'
import { connect, requireThat } from '../chain/deploy/network.ts'
import { lock, postgres, type Sql } from '../db/index.ts'
import { fenceUpgrade } from '../server/main/fence.ts'
import { settledFirstRun } from '../server/main/first-run.ts'
import { system } from '../shared/runtime/index.ts'
import { checkChain } from './runtime/chain.ts'
import {
  databaseConfig,
  loadRelease,
  publicPolicy,
  serviceCredentials,
  site,
} from './runtime/config.ts'
import {
  inspectLedger,
  inspectServiceRole,
  pendingMigrations,
  upgradeLedger,
} from './runtime/ledger.ts'
import { at, checkedStartup, Refusal } from './runtime/startup.ts'

async function transaction<T>(config: pg.PoolConfig, work: (tx: Sql) => Promise<T>) {
  const pool = new pg.Pool(config)
  pool.on('error', () => system.halt(1, 'Database pool failed'))

  try {
    return await postgres(pool).transaction(work)
  } finally {
    await pool.end()
  }
}

// Only this read-only probe runs as the service login in the maintenance container. A missing,
// corrupt or newer ledger is an error, never an indication that a snapshot can be skipped.
export async function upgradeStatus(tx: Sql) {
  await tx.exec('SET TRANSACTION READ ONLY')
  await inspectServiceRole(tx)
  return (await pendingMigrations(tx, system.files)) ? 'pending' : 'current'
}

type ReleaseChecks = Pick<
  Parameters<typeof checkedStartup>[1],
  'ledger' | 'policy' | 'secrets' | 'chain'
>

// Same gates and transaction boundary as startup, without its post-commit report. The sheet
// can only pass after maintenance has replayed; neither this command nor the probe admits traffic.
export async function checkedUpgrade(tx: Sql, checks: ReleaseChecks) {
  await at('fence', () => fenceUpgrade(tx))
  await lock(tx, 'demousd:migrations')
  await checkedStartup('start', {
    ...checks,
    history: () => pendingMigrations(tx, system.files),
    migrate: () => upgradeLedger(tx, system.files),
    grants: () => tx.exec(system.files.read('deploy/runtime/grants.sql', 8192).toString()),
  })
}

async function prepareUpgrade() {
  const { env, files } = system
  const { rp } = await at('site', () => site(env.RP_ID, env.ORIGIN))
  const release = await at('release', () => loadRelease(files))
  await transaction(databaseConfig('migrator', files), (tx) =>
    checkedUpgrade(tx, {
      ledger: async () => {
        await settledFirstRun(tx, rp, release)
        await inspectLedger(tx, rp, release)
      },
      policy: () => {
        publicPolicy(env)
      },
      secrets: () => transaction(serviceCredentials(files, release).db, inspectServiceRole),
      chain: () => checkChain(system, connect(), release),
    }),
  )
}

if (import.meta.main) {
  try {
    const command = process.argv[2]
    requireThat(process.argv.length === 3, 'unexpected arguments')

    if (command === 'status') {
      requireThat(process.getuid?.() === 1000, 'service process required')
      console.log(await transaction(databaseConfig('service'), upgradeStatus))
    } else {
      requireThat(command === 'apply' && process.getuid?.() === 0, 'owner process required')
      await prepareUpgrade()
      console.log('Checked upgrade committed; signers remain stopped.')
    }
  } catch (error) {
    console.error(`Upgrade refused: ${error instanceof Refusal ? error.message : 'upgrade'}`)
    process.exitCode = 1
  }
}
