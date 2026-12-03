import { publicBindings } from '../recovery-bridge/pins.ts'
import { appLedger } from '../recovery-bridge/ledger.ts'
import { purposeJournal, type PurposeJournal } from '../recovery-bridge/journal.ts'
import { packetLapses } from '../recovery-bridge/lapse.ts'
import { ledgerListener } from '../recovery-bridge/listener.ts'
import { bridgePort, requireBridge } from '../recovery-bridge/protocol.ts'
import { tlsIdentity, privateIp } from '../recovery-bridge/tls.ts'
import { walletPaymentAuthority } from './payment-authority.ts'
import { accessSync, constants } from 'node:fs'
import { Pool } from 'pg'
import { connect, requireThat, type Client } from '../../chain/deploy/network.ts'
import { postgres, type Database } from '../../db/index.ts'
import { checkChain } from '../../deploy/runtime/chain.ts'
import { databaseConfig, loadRelease, serviceConfig, site } from '../../deploy/runtime/config.ts'
import {
  inspectLedger,
  inspectServiceRole,
  pendingMigrations,
} from '../../deploy/runtime/ledger.ts'
import {
  verifySheet,
  liveSheetChain,
  freshPin,
  type SheetChain,
} from '../../deploy/runtime/sheet.ts'
import { hostPoolFunding, relayDirectory } from '../../deploy/pool-broker/client.ts'
import { system, type Runtime } from '../../shared/runtime/index.ts'
import { Journal } from '../admin/amm-journal.ts'
import { demoDashboard } from '../admin/demo-wiring.ts'
import { runtimeOperations, type Operations as FeeOperations } from '../admin/amm-service.ts'
import { liveChecks } from '../chain/sponsorship.ts'
import { liveSource } from '../chain/live.ts'
import { readDeployment, sponsorPolicy } from './config.ts'
import { payments, handlers } from './composition.ts'
import { withFence } from './fence.ts'
import { service, type Service } from './lifecycle.ts'
import { httpIntake } from './listener.ts'
import { Diagnostics, observe, type StartupStage } from '../observability/diagnostics.ts'
import { configuredSink } from '../observability/sinks.ts'
import { quarantineFunding } from '../storage/quarantine.ts'
import { openMintJobs } from '../workers/issuance.ts'
import { replayPages } from '../workers/maintenance.ts'
import type { LogSource } from '../workers/reconcile.ts'
import type { Deployment } from './ports.ts'

type Release = ReturnType<typeof loadRelease>

function guardedProcess() {
  requireThat(process.getuid?.() === 1000, 'wrong service UID')

  for (const name of ['migrator', 'bootstrap']) {
    try {
      accessSync(`/run/secrets/${name}`, constants.R_OK)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code

      if (code === 'EACCES' || code === 'ENOENT') continue

      throw new Error('cannot inspect secret permissions')
    }

    throw new Error('owner credentials exposed')
  }
}

export async function checkServiceLedger(
  db: Database,
  rp: string,
  r: Release,
  files: Runtime['files'],
) {
  await db.transaction(async (tx) => {
    await inspectServiceRole(tx)
    requireThat(!(await pendingMigrations(tx, files)), 'migration required')
    await inspectLedger(tx, rp, r)
  })
}

// `startup_ledger` covers connection, lifetime fence, service role, migrations, ledger and chain.
// Maintenance passes no diagnostics and emits nothing.
async function withLedger<T>(
  runtime: Runtime,
  config: ReturnType<typeof databaseConfig>,
  rp: string,
  r: Release,
  work: (db: Database) => Promise<T>,
  diagnostics?: Diagnostics,
) {
  const pool = new Pool(config)
  pool.on('error', () => runtime.halt(1, 'Database pool failed'))
  const db = postgres(pool)
  const start = runtime.clock.monotonic()
  let checked = false
  const gate = (outcome: 'ok' | 'failed') =>
    diagnostics?.emit({
      event: 'service',
      stage: 'startup_ledger',
      outcome,
      durationMs: runtime.clock.monotonic() - start,
    })

  try {
    return await withFence(
      pool,
      async () => {
        await checkServiceLedger(db, rp, r, runtime.files)
        await checkChain(runtime, connect(), r)
        checked = true
        gate('ok')
        return work(db)
      },
      runtime,
    )
  } catch (error) {
    if (!checked) gate('failed')

    throw error
  } finally {
    await pool.end()
  }
}

// Observe durable failures even when a worker internally records/backoffs instead of throwing.
// Consult the actual settlement block, not the wall-clock time of the most recent empty poll.
export async function checkWorkers(
  db: Database,
  p: Deployment,
  chain: Pick<SheetChain, 'head' | 'block'>,
  mode: 'admission' | 'readiness',
) {

  // A retryable issuer claim needs workers to run before it can become ready. Bound sponsored
  // attempts fence their wallet instead: only the admitted outbox can prove absence after expiry.
  // One customer's waiting obligation never refuses the service that resolves it: a payout set
  // aside for reconciliation, a mint still retrying (readiness waits on issuer_health), or a
  // quarantined deposit is isolated. Only states no worker can leave refuse: a stalled job
  // outside quarantine, or a retry its operation no longer qualifies for.
  const readiness = mode === 'readiness'
  const { rows } = await db.transaction((tx) =>
    tx.query(
      `SELECT block_number,block_hash
    FROM scan_cursors WHERE chain_id=$1 AND emitter=$2 AND stream='settlement'
    AND (NOT $4::boolean OR (SELECT healthy FROM issuer_health))
    AND NOT EXISTS (SELECT FROM mint_jobs job WHERE NOT EXISTS
      (SELECT FROM incompatible_funding q WHERE q.operation_id=job.operation_id) AND
      (state='stalled' OR (state='ready' AND failures>0 AND NOT EXISTS
        (SELECT ${openMintJobs} AND j.operation_id=job.operation_id))))
    AND NOT EXISTS (SELECT FROM signed_attempts a
      LEFT JOIN issuance_attempts i ON i.attempt_id=a.id
      LEFT JOIN sponsored_attempts s ON s.attempt_id=a.id AND a.chain_id=$1
      WHERE a.closed_at IS NULL AND (
        EXISTS (SELECT FROM incompatible_funding q WHERE q.operation_id=a.operation_id) OR
        ((s.attempt_id IS NULL OR i.attempt_id IS NOT NULL) AND (
          a.state='stalled' OR a.failures>=10 OR a.expires_at<=clock_timestamp() OR
          (a.state='unknown' AND ($4 OR a.chain_id<>$1 OR i.attempt_id IS NULL))))))
    AND NOT EXISTS (SELECT FROM settlement_gaps)
    AND NOT EXISTS (SELECT FROM unverified_legacy_events)`,
      [p.chainId, p.controller.toLowerCase(), p.token.toLowerCase(), readiness],
    ),
  )
  requireThat(rows.length === 1, 'worker unhealthy')
  await freshPin(chain, p.startBlock, BigInt(rows[0]!.block_number), rows[0]!.block_hash)
}

// How the checked service is served. The entry point supplies the diagnostics emitter (with its
// sink) and `fee`, which builds the Fee AMM pool reader with its own client when handlers mount.
export interface Serving {
  recoveryJournal?: PurposeJournal
  address?: { hostname: string; port: number }
  listening?: ((port: number) => void) | undefined
  diagnostics: Diagnostics
  fee: () => FeeOperations | null
}

// Called under the lifetime fence with verified identity. RPC is replaceable in the fixture,
// not by environment or HTTP. Neither the report nor the worker check is replaceable. Every
// clock, timer, ID and file read comes from `runtime`. Returns the supervised service; nothing
// is served until its `run`.
export async function checkedService(
  runtime: Runtime,
  db: Database,
  c: Omit<ReturnType<typeof serviceConfig>, 'db'>,
  p: Deployment,
  client: Client,
  chain: SheetChain,
  checkPayments: () => Promise<Parameters<typeof payments>[5]>,
  signal: AbortSignal,
  { diagnostics, fee, recoveryJournal }: Pick<Serving, 'diagnostics' | 'fee' | 'recoveryJournal'>,
): Promise<Service> {
  signal.throwIfAborted()

  // Each gate reports once, then rethrows its original error unchanged. Order is unchanged.
  const gate = <T>(stage: StartupStage, work: () => Promise<T>) =>
    observe(diagnostics, 'service', stage, work)
  const probe = () => checkWorkers(db, p, chain, 'readiness')
  const checks = await gate('startup_payment_checks', checkPayments)
  await gate('startup_sheet', () => verifySheet(db, c.release, chain))
  signal.throwIfAborted()
  await gate('startup_quarantine', () => quarantineFunding(db, p))
  await gate('startup_admission', () => checkWorkers(db, p, chain, 'admission'))
  signal.throwIfAborted()
  const recovery =
    runtime.env.RECOVERY_GENERATION === undefined ? null : publicBindings(runtime.env)

  const authority =
    recovery &&
    walletPaymentAuthority(
      db,
      client,
      runtime.clock,
      { ...recovery.pins, cosigner: recovery.deployment.cosigner },
      async (tx, id, hash) => {
        requireBridge(recoveryJournal)
        const packet = await recoveryJournal.attempt(tx, id)
        requireBridge(
          packet &&
            packet.saved.hash === hash &&
            packet.saved.update.id === id &&
            packet.saved.update.purpose.kind === 'replace',
        )
        return packet.saved.update.window
      },
    )

  if (authority) {
    requireBridge(recoveryJournal)
    checks.authority = authority
  }

  const composed = await gate('startup_signers', async () =>
    payments(db, p, client, c, sponsorPolicy(p, c.origin, c.policy), checks, { runtime }),
  )
  const app = await gate('startup_handlers', () =>
    handlers(
      db,
      p,
      client,
      composed,
      { treasury: c.release.c.treasury, explorerBase: c.release.web.explorer },
      {
        origin: c.origin,
        rpId: c.rp,
        credential: c.admin,
        runtime,
        ...(authority && { paymentAuthority: authority }),
        ...(recovery && { recovery: { client, token: p.token, capUnits: recovery.pins.capUnits } }),
      },
      diagnostics,
      fee,

      // Null unless this is the hosted demo origin on Moderato (server/admin/demo.ts).
      demoDashboard({
        origin: c.origin,
        chainId: p.chainId,
        db,
        client,
        runtime,
        manifestBytes: c.release.manifestBytes,
        explorerBase: c.release.web.explorer,

        // The payment operations' own sponsor wallet: the corporate deposit mints to it.
        sponsor: p.sponsor,
        issuer: c.release.c.issuer,
        treasury: c.release.c.treasury,
        feeSymbol: p.feeSymbol,
        ops: composed.ops,

        // The host relay's read-only directory (compose.yaml); offered only while its pinned
        // broker names this release's manifest. It holds no key and signs nothing.
        pool: hostPoolFunding(c.release.manifestBytes, {
          directory: relayDirectory,
          now: () => runtime.clock.now(),
        }),
      }),
    ),
  )
  signal.throwIfAborted()
  return service(app.fetch, composed.workers, probe, signal, {
    runtime,
    diagnostics,
    stages: composed.workerStages,
  })
}

async function runRecoveryBridge(
  runtime: Runtime,
  db: Database,
  c: Omit<ReturnType<typeof serviceConfig>, 'db'>,
  p: Deployment,
  client: Client,
  signal: AbortSignal,
  serving: Serving,
  runSupervised: () => Promise<void>,
) {
  requireBridge(serving.recoveryJournal)
  const { deployment } = publicBindings(runtime.env)
  const ledger = appLedger(
    db,
    client,
    runtime,
    deployment,
    sponsorPolicy(p, c.origin, c.policy),
    serving.recoveryJournal,
  )
  await ledger.deployment(AbortSignal.any([signal, runtime.scheduler.timeout(3000)]))
  const host = privateIp(runtime.env.RECOVERY_BRIDGE_BIND_IP)
  const server = ledgerListener(
    tlsIdentity(runtime, 'ledger'),
    BigInt(deployment.generation),
    ledger,
    ledger,
    runtime.scheduler,
  )

  // One bounded lapse check per tick, never overlapping. A failed check changes nothing; the next
  // pass retries it. Only the chain's finalized absence of a packet resolves it.
  const lapseNext = packetLapses(
    db,
    client,
    runtime,
    deployment,
    serving.recoveryJournal.attempt,
  )
  let lapsing: Promise<unknown> | null = null
  const lapses = runtime.scheduler.every(15000, () => {
    if (lapsing) return

    lapsing = lapseNext(runtime.scheduler.timeout(30000))
      .catch(() => false)
      .finally(() => {
        lapsing = null
      })
  })

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(bridgePort, host, 16, () => {
        server.off('error', reject)
        resolve()
      })
    })
    await runSupervised()
  } finally {
    lapses.cancel()
    const deadline = runtime.scheduler.after(15000, () =>
      runtime.halt(1, 'Private ledger drain failed'),
    )

    try {
      await Promise.all([server.drain(), lapsing])
    } finally {
      deadline.cancel()
    }
  }
}

// The checked service behind the node:http listener, from the gates until drained.
export async function runCheckedService(
  runtime: Runtime,
  db: Database,
  c: Omit<ReturnType<typeof serviceConfig>, 'db'>,
  p: Deployment,
  client: Client,
  chain: SheetChain,
  checkPayments: () => Promise<Parameters<typeof payments>[5]>,
  signal: AbortSignal,
  serving: Serving,
) {
  const { address = { hostname: '0.0.0.0', port: 3000 }, listening } = serving
  const supervised = await checkedService(
    runtime,
    db,
    c,
    p,
    client,
    chain,
    checkPayments,
    signal,
    serving,
  )
  const intake = httpIntake(address, supervised.fetch, listening)

  if (runtime.env.RECOVERY_GENERATION === undefined) return supervised.run(intake)

  return runRecoveryBridge(runtime, db, c, p, client, signal, serving, () =>
    supervised.run(intake),
  )
}

// Builds the Fee AMM pool reader as the admin routes mount, with its own client and the on-disk
// journal adapter. Returns null (no pool shown) when the pinned manifest is unavailable.
const feeReader = (runtime: Runtime) => () =>
  runtimeOperations(runtime, connect(), (dir) => new Journal(dir))

// `diagnostics` is a test seam for the emitter only; the entry passes nothing and gets the
// configured sink. It never changes the gates, their order or the public refusal. Production
// passes no runtime and gets `system`.
export async function runProtected(
  signal: AbortSignal,
  listening?: () => void,
  diagnostics?: Diagnostics,
  runtime: Runtime = system,
) {
  diagnostics ??= new Diagnostics(configuredSink(runtime.env), runtime)
  const emitter = diagnostics

  try {
    const { c, client } = await observe(emitter, 'service', 'startup_process', async () => {
      guardedProcess()
      return { c: serviceConfig(runtime), client: connect() }
    })
    const ledger = async (db: Database) => {
      const { p, validator } = await observe(emitter, 'service', 'startup_deployment', () =>
        readDeployment(runtime, client, false, c.release.manifestBytes),
      )
      const journal =
        runtime.env.RECOVERY_GENERATION === undefined
          ? {}
          : {
              recoveryJournal: purposeJournal(
                db,
                client,
                runtime,
                publicBindings(runtime.env).deployment,
                sponsorPolicy(p, c.origin, c.policy),
                c.sponsor,
              ),
            }
      await runCheckedService(
        runtime,
        db,
        c,
        p,
        client,
        liveSheetChain(connect(), runtime.clock),
        () =>
          liveChecks(
            client,
            p,
            sponsorPolicy(p, c.origin, c.policy),
            {
              validators: [validator],
              issuerMinimumUnits: c.policy.issuerMinimumUnits,
            },
            runtime.clock,
          ),
        signal,
        { ...journal, listening, diagnostics: emitter, fee: feeReader(runtime) },
      )
    }
    await withLedger(runtime, c.db, c.rp, c.release, ledger, emitter)
  } catch {
    throw new Error('Protected service refused')
  }
}

export async function runCheckedReplay(
  db: Database,
  p: Deployment,
  source: LogSource,
  release: Release,
  chain: SheetChain,
  entropy: Runtime['entropy'],
) {
  if ((await replayPages(db, p, source, entropy)) === 'budget-exhausted')
    return 'budget-exhausted' as const

  await verifySheet(db, release, chain)
  return 'verified' as const
}

// Separate entry, only public configuration and the service DB password are mounted. No
// signer composition, serving, queue polling, seed operation or bank payment in this lane.
export async function catchUpProtected(runtime: Runtime = system) {
  try {
    guardedProcess()
    const { rp } = site(runtime.env.RP_ID, runtime.env.ORIGIN)
    const r = loadRelease(runtime.files)
    const config = databaseConfig('service', runtime.files)
    return await withLedger(runtime, config, rp, r, async (db) => {
      const client = connect()
      const { p } = await readDeployment(runtime, client, false, r.manifestBytes)
      const chain = liveSheetChain(connect(), runtime.clock)
      return runCheckedReplay(db, p, liveSource(client, p), r, chain, runtime.entropy)
    })
  } catch {
    throw new Error('Protected maintenance refused')
  }
}
