import pg from 'pg'
import { connect, requireThat } from '../../chain/deploy/network.ts'
import { postgres } from '../../db/index.ts'
import { system } from '../../shared/runtime/index.ts'
import { readDeployment } from '../../server/main/config.ts'
import { liveSource } from '../../server/chain/live.ts'
import { outbox } from '../../server/storage/outbox.ts'
import { scanner } from '../../server/workers/reconcile.ts'
import { checkChain } from './chain.ts'
import { loadRelease, site } from './config.ts'
import { inspectLedger, inspectServiceRole, pendingMigrations } from './ledger.ts'
import { liveSheetChain, verifySheet } from './sheet.ts'
import { at, Refusal } from './startup.ts'

// Clone-only Unix socket, mapped unprivileged peer. No TCP DB or secret/env override. Exactly
// one bounded scanner page (or a read-only report); no timer, listener, signer, payout or send.
const runtime = system

try {
  const action = process.argv[2]
  requireThat(process.argv.length === 3 && (action === 'page' || action === 'sheet'), 'action')
  const { rp } = await at('site', () => site(runtime.env.RP_ID, runtime.env.ORIGIN))
  const r = await at('release', () => loadRelease(runtime.files))
  const readOnly = action === 'sheet' ? 'on' : 'off'
  const pool = new pg.Pool({
    host: '/recovery',
    user: 'service',
    database: 'demousd',
    port: 5432,
    connectionTimeoutMillis: 5000,
    max: 1,
    statement_timeout: 30_000,
    options: `-c search_path=ledger -c default_transaction_read_only=${readOnly}`,
  })
  const db = postgres(pool)

  try {
    await at('clone ledger', () =>
      db.transaction(async (tx) => {
        await inspectServiceRole(tx)
        const { rows } = await tx.query('SELECT inet_server_addr() IS NULL AS ok')
        requireThat(
          rows[0]?.ok === true && !(await pendingMigrations(tx, runtime.files)),
          'unsupported clone',
        )
        await inspectLedger(tx, rp, r)
      }),
    )
    await at('chain', () => checkChain(runtime, connect(), r))

    if (action === 'page') {
      await at('replay page', async () => {
        const client = connect()
        requireThat(runtime.env.MANIFEST_PATH === '/run/deployment/moderato.json', 'manifest path')
        const { p } = await readDeployment(runtime, client, false)
        const source = liveSource(client, p)
        const { reconcile } = outbox(db, p, source, {}, () => runtime.entropy.uuid())
        await scanner(db, p, source, reconcile)()
      })
    } else {
      await at('backing report', () =>
        verifySheet(db, r, liveSheetChain(connect(), runtime.clock)),
      )
    }
  } finally {
    await pool.end()
  }
} catch (error) {
  console.error(`Recovery refused: ${error instanceof Refusal ? error.message : 'recovery'}`)
  process.exitCode = 1
}
