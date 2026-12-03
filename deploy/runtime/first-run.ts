import { accessSync, constants } from 'node:fs'
import pg from 'pg'
import type { Hex } from 'viem'
import { connect, requireThat } from '../../chain/deploy/network.ts'
import { postgres } from '../../db/index.ts'
import { system } from '../../shared/runtime/index.ts'
import { readDeployment } from '../../server/main/config.ts'
import { withFence } from '../../server/main/fence.ts'
import { liveIssuerView, readHandoff } from '../../server/main/first-run.ts'
import { checkChain, type ChainState } from './chain.ts'
import { databaseConfig, secret } from './config.ts'
import { runFirstRun, type FirstRunPorts, type Ledger } from './first-run-lane.ts'
import { liveSheetChain } from './sheet.ts'
import { at } from './startup.ts'

// Operator-invoked one-shot lane. Three modes run as separate processes:
// `prepare` and `complete` as root with the migrator credential, `issue` as UID 1000 with only
// the service credential and issuer key. No listener, sponsor key, admin credential or marker.
// Live ports only; the orchestration and its refusals live in first-run-lane.ts.
const handoffDirectory = '/run/first-run'
const runtime = system

async function ledger<T>(role: 'migrator' | 'service', work: (ledger: Ledger) => Promise<T>) {
  const pool = await at('database credential', () =>
    new pg.Pool(databaseConfig(role, runtime.files)),
  )
  pool.on('error', () => runtime.halt(1, 'Database pool failed'))

  try {
    return await work({
      db: postgres(pool),
      fence: (fenced) => withFence(pool, fenced, runtime),
    })
  } finally {
    await pool.end()
  }
}

function inputs() {
  const { env, files } = runtime
  const preflight = files.read(`${handoffDirectory}/preflight.json`, 524288)
  const config = files.read(`${handoffDirectory}/preseed-config.json`, 8192)
  const handoff = readHandoff(config, preflight, {
    config: env.FIRST_RUN_CONFIG_SHA256 ?? '',
    preflight: env.FIRST_RUN_PREFLIGHT_SHA256 ?? '',
  })

  // The sponsor address is confirmed independently of the handoff files (runbook SEED_SPONSOR).
  requireThat(env.SEED_SPONSOR?.toLowerCase() === handoff.sponsor.toLowerCase(), 'sponsor')
  return { preflight, handoff }
}

const live: FirstRunPorts = {
  runtime,
  database: 'demousd',
  uid: () => process.getuid?.(),
  access: (path) => accessSync(path, constants.R_OK),
  inputs,
  async chain(handoff, accept) {
    let observed: ChainState | undefined
    await checkChain(runtime, connect(), handoff, (state) => {
      observed = state
      return accept(state)
    })
    requireThat(observed, 'missing chain state')
    return observed
  },
  async deployment(_, preflight) {
    const client = connect()
    const { p } = await readDeployment(runtime, client, true, preflight)
    return { client, p }
  },
  view: (handoff) => liveIssuerView(connect(), handoff),
  issuerKey: () => secret(runtime.files, 'issuer') as Hex,
  ledger,
  sheet: () => liveSheetChain(connect(), runtime.clock),
}

const result = await runFirstRun(process.argv.slice(2), runtime.env, live)

if (result.code === 0) console.log(result.line)
else console.error(result.line)

process.exitCode = result.code
