import { Pool } from 'pg'
import type { Hex } from 'viem'
import { connect, requireThat, type Client } from '../../chain/deploy/network.ts'
import { postgres, type Database } from '../../db/index.ts'
import { system, type Runtime } from '../../shared/runtime/index.ts'
import { Journal } from '../admin/amm-journal.ts'
import { runtimeOperations, type Operations as FeeOperations } from '../admin/amm-service.ts'
import { liveChecks } from '../chain/sponsorship.ts'
import { quarantineFunding } from '../storage/quarantine.ts'
import { migrateService } from '../storage/migration.ts'
import { required, readDeployment, positive, sponsorLimits, sponsorPolicy } from './config.ts'
import { handlers, payments } from './composition.ts'
import { sessionFence } from './fence.ts'
import { service as supervise, type Service } from './lifecycle.ts'
import { httpIntake } from './listener.ts'
import type { Deployment } from './ports.ts'
import { Diagnostics } from '../observability/diagnostics.ts'
import { configuredSink } from '../observability/sinks.ts'
import { feeUnits } from '../../shared/units.ts'

// Standalone localhost/seed only. Protected packaging never invokes this migration path.
export interface StandaloneContext {
  db: ReturnType<typeof postgres>
  client: ReturnType<typeof connect>
  p: Awaited<ReturnType<typeof readDeployment>>['p']
  operator: NonNullable<Awaited<ReturnType<typeof readDeployment>>['operator']>
  service: ReturnType<typeof payments>
  origin: string
}

type Read = Awaited<ReturnType<typeof readDeployment>>

// Under the fence, before seeding or serving: the ledger belongs to this deployment and holds the
// published seed, live payment checks are admitted (lazily in seed mode), incompatible funding is
// classified and the signers are composed. The entry and the simulator both start here; only the
// simulator passes `ports` (the bank and the workers' crash hooks, sim/faults.ts).
export async function composeStandalone(
  runtime: Runtime,
  db: Database,
  client: Client,
  { p, seedProof, validator }: Pick<Read, 'p' | 'seedProof' | 'validator'>,
  seed: boolean,
  ports: Pick<Parameters<typeof payments>[6], 'bank' | 'hooks'> = {},
) {
  const { env } = runtime
  await db.transaction(async (tx) => {
    const { rows } = await tx.query(
      `SELECT 1 FROM operations WHERE chain_id<>$1 OR token<>$2 OR
          controller<>$3 OR (kind='corporate_deposit' AND owner<>$4) LIMIT 1`,
      [p.chainId, p.token.toLowerCase(), p.controller.toLowerCase(), p.sponsor.toLowerCase()],
    )
    requireThat(!rows.length, 'Database belongs to a different deployment')

    if (seedProof) {
      const backed = await tx.query(
        `SELECT 1 FROM operations o JOIN funded_obligations f
            ON f.operation_id=o.id JOIN finalized_events e ON e.id=f.minted_event_id
            JOIN bank_movements b ON b.id=f.credit_id WHERE o.id=$1 AND o.reference=$2
            AND o.units=$3 AND o.kind='corporate_deposit' AND e.tx_hash=$4 AND o.state='finalized'`,
        [seedProof.depositId, seedProof.ref, seedProof.units, seedProof.mintHash],
      )
      requireThat(backed.rows.length === 1, 'Manifest seed missing from durable ledger')
    }
  })
  const origin = required(env, 'APP_ORIGIN')
  const policy = sponsorPolicy(p, origin, sponsorLimits(env))
  const admit = () =>
    liveChecks(
      client,
      p,
      policy,
      {
        validators: [validator],
        issuerMinimumUnits: feeUnits(positive(env, 'ISSUER_MINIMUM_UNITS')),
      },
      runtime.clock,
    )
  const checks: Awaited<ReturnType<typeof admit>> = seed
    ? {
        quote: async (...args) => (await admit()).quote(...args),
        preflight: async (...args) => (await admit()).preflight(...args),
      }
    : await admit()
  await quarantineFunding(db, p)
  const service = payments(
    db,
    p,
    client,
    {
      issuer: required(env, 'ISSUER_PRIVATE_KEY') as Hex,
      sponsor: required(env, 'SPONSOR_PRIVATE_KEY') as Hex,
    },
    policy,
    checks,
    { runtime, ...ports },
  )
  return { service, origin }
}

export interface SeedReceipt {
  depositId: string
  ref: Hex
  units: string
  mintHash: Hex
}

// Seed mode: one corporate deposit to the sponsor, driven through issuance, broadcast, a scan page
// and the stalled poll until it finalizes. The receipt is the manifest's sponsor seed evidence.
// The scan advances the settlement cut, which is what proves an expired seed attempt absent so
// that the stalled poll can retire it and issuance can sign again for the same reference.
export async function seedCorporate(
  runtime: Pick<Runtime, 'scheduler'>,
  db: Database,
  p: Deployment,
  service: ReturnType<typeof payments>,
  key: string,
  amount: string,
  signal: AbortSignal,
  print: (...line: unknown[]) => void = console.log,
): Promise<SeedReceipt> {
  const o = await service.ops.corporateDeposit(key, amount)
  print('Corporate deposit', o.id, 'credit', o.bankReceiptId)

  for (let i = 0; i < 20; i++) {
    signal.throwIfAborted()
    const result = await service.ops.status(p.sponsor, o.id)

    if (result.finalizedDelivery) {
      print('Finalized', result.reference, result.finalizedDelivery.txHash)
      return {
        depositId: o.id,
        ref: result.reference,
        units: String(result.units),
        mintHash: result.finalizedDelivery.txHash,
      }
    }

    await service.issue(o.id)
    const queued = await db.transaction((tx) =>
      tx.query(
        `SELECT a.id FROM signed_attempts a JOIN issuance_attempts i ON i.attempt_id=a.id
            WHERE i.operation_id=$1 AND a.closed_at IS NULL`,
        [o.id],
      ),
    )

    if (queued.rows[0]) await service.send(queued.rows[0].id)

    // A failed page only delays the proof; the next round scans again.
    await service.scanOnce().catch(() => false)
    await service.pollStalled(o.id)
    await runtime.scheduler.sleep(2000, signal)
  }

  throw new Error('Pending corporate seed; retain its idempotency key')
}

// Serve mode under the fence: handlers over the composed payments, supervised with the six
// worker tasks and the readiness probe. Nothing is served until the service's `run`; the entry
// gives it the node:http intake, the simulator calls its `fetch`.
export async function standaloneService(
  runtime: Runtime,
  db: Database,
  client: Client,
  p: Deployment,
  { service, origin }: Awaited<ReturnType<typeof composeStandalone>>,
  operator: StandaloneContext['operator'],
  signal: AbortSignal,
  ports: { diagnostics: Diagnostics; fee: () => FeeOperations | null },
): Promise<Service> {
  const app = await handlers(
    db,
    p,
    client,
    service,
    operator,
    {
      origin,
      rpId: new URL(origin).hostname,
      credential: required(runtime.env, 'ADMIN_CREDENTIAL'),
      runtime,
    },
    ports.diagnostics,
    ports.fee,
  )
  return supervise(
    app.fetch,
    service.workers,
    () =>
      db.transaction(async (tx) => {
        await tx.query('SELECT 1')
      }),
    signal,
    { runtime, diagnostics: ports.diagnostics, stages: service.workerStages },
  )
}

// Production passes no runtime and gets `system`; clients and adapters are constructed here.
export async function standalone(
  signal: AbortSignal,
  drive?: (context: StandaloneContext) => Promise<void>,
  runtime: Runtime = system,
) {
  const { env } = runtime
  const seed = process.argv[2] === 'seed'
  requireThat(seed ? process.argv.length === 5 : process.argv.length === 2, 'Unexpected arguments')
  requireThat(!drive || !seed, 'Cannot drive seed mode')
  const client = connect()
  const deployment = await readDeployment(runtime, client, seed)
  const { p, operator } = deployment
  const pool = new Pool({
    connectionString: required(env, 'DATABASE_URL'),
    max: 8,
    idleTimeoutMillis: 30_000,
    statement_timeout: 30_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 5000,
    connectionTimeoutMillis: 5000,
  })
  pool.on('error', () => runtime.halt(1, 'Database pool failed'))
  const db = postgres(pool)

  try {
    await sessionFence(
      pool,
      runtime,
    )(async () => {

      // A private driver uses the existing migrated ledger; never initialize or upgrade it.
      if (!drive) await migrateService(db, runtime.files)

      const composed = await composeStandalone(runtime, db, client, deployment, seed)

      if (seed) {
        await seedCorporate(
          runtime,
          db,
          p,
          composed.service,
          process.argv[3]!,
          process.argv[4]!,
          signal,
        )
        return
      }

      requireThat(operator, 'Missing published treasury configuration')

      if (drive) return drive({ db, client, p, operator, ...composed })

      const diagnostics = new Diagnostics(configuredSink(env), runtime)
      const supervised = await standaloneService(
        runtime,
        db,
        client,
        p,
        composed,
        operator,
        signal,
        {
          diagnostics,
          fee: () => runtimeOperations(runtime, connect(), (dir) => new Journal(dir)),
        },
      )
      const port = Number(env.PORT ?? '3000')
      requireThat(Number.isSafeInteger(port) && port >= 1 && port <= 65535, 'Invalid port')
      await supervised.run(httpIntake({ hostname: required(env, 'HOST'), port }, supervised.fetch))
    })
  } finally {
    await pool.end()
  }
}

if (import.meta.main) {
  const stop = new AbortController()
  process.once('SIGTERM', () => stop.abort())
  process.once('SIGINT', () => stop.abort())
  standalone(stop.signal).catch(() => {
    console.error('Startup or worker stopped; check deployment, ledger and configuration')
    process.exitCode = 1
  })
}
