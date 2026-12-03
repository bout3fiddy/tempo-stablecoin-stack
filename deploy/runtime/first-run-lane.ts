import type { Hex } from 'viem'
import { privateKeyToAddress } from 'viem/accounts'
import { requireThat, type Client } from '../../chain/deploy/network.ts'
import type { Database } from '../../db/index.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import {
  completeFirstRun,
  handoffCheckpoint,
  issueFirstRun,
  issuerProcess,
  matchDeployment,
  nativeServer,
  prepareFirstRun,
  preSeed,
  seeded,
  seedLane,
  standardPace,
  type Claim,
  type Fence,
  type Handoff,
  type IssuerView,
  type LanePorts,
  type Pace,
} from '../../server/main/first-run.ts'
import type { Deployment } from '../../server/main/ports.ts'
import type { ChainState } from './chain.ts'
import { site } from './config.ts'
import type { SheetChain } from './sheet.ts'
import { at, Refusal } from './startup.ts'

// Wiring for the operator-invoked first-run entry. Every nondeterministic dependency is a port
// supplied by deploy/runtime/first-run.ts (live) or a test; there is no environment switch.
export const firstRunModes = ['prepare', 'issue', 'complete'] as const
type Mode = (typeof firstRunModes)[number]

export interface Ledger {
  db: Database
  fence: Fence
}

export interface FirstRunPorts {
  runtime: Runtime
  database: string
  uid(): number | undefined
  access(path: string): void
  inputs(): { preflight: Buffer; handoff: Handoff }
  chain(handoff: Handoff, accept: (state: ChainState) => boolean): Promise<ChainState>
  deployment(handoff: Handoff, preflight: Buffer): Promise<{ client: Client; p: Deployment }>
  view(handoff: Handoff): IssuerView
  issuerKey(): Hex
  ledger<T>(role: 'migrator' | 'service', work: (ledger: Ledger) => Promise<T>): Promise<T>
  sheet(): SheetChain
  lane?: Omit<LanePorts, 'view'>
  pace?: Pace
}

export interface FirstRunResult {
  code: 0 | 1 | 2
  line: string
}

// The chain check verifies the handoff anchor block before its issuer nonce is read and bound.
async function bind(rp: string, handoff: Handoff, ports: FirstRunPorts): Promise<Claim> {
  const nonce = await at('checkpoint', () => handoffCheckpoint(ports.view(handoff), handoff))
  return { rp, handoff, nonce }
}

async function verifiedDeployment(handoff: Handoff, preflight: Buffer, ports: FirstRunPorts) {
  return at('deployment', async () => {
    const live = await ports.deployment(handoff, preflight)
    matchDeployment(live.p, handoff)
    return live
  })
}

async function database(ledger: Ledger, ports: FirstRunPorts) {
  await at('database', () => ledger.db.transaction((tx) => nativeServer(tx, ports.database)))
}

async function prepare(rp: string, handoff: Handoff, ports: FirstRunPorts) {
  const state = await at('chain', () => ports.chain(handoff, (s) => preSeed(s) || seeded(s)))
  const claim = await bind(rp, handoff, ports)
  return ports.ledger('migrator', async (owner) => {
    await database(owner, ports)
    return at('prepare', () => prepareFirstRun(owner.db, claim, state.supply, ports.runtime.files))
  })
}

async function issue(rp: string, handoff: Handoff, preflight: Buffer, ports: FirstRunPorts) {
  await at('chain', () => ports.chain(handoff, (s) => preSeed(s) || seeded(s)))
  const claim = await bind(rp, handoff, ports)
  const { client, p } = await verifiedDeployment(handoff, preflight, ports)
  const key = await at('issuer credential', () => {
    const value = ports.issuerKey()
    requireThat(privateKeyToAddress(value) === handoff.issuer, 'issuer key mismatch')
    return value
  })
  return ports.ledger('service', async (service) => {
    await database(service, ports)
    const view = ports.view(handoff)
    const { runtime } = ports
    const lane = seedLane(service.db, claim, p, client, key, runtime, { ...ports.lane, view })
    const pace = ports.pace ?? standardPace(runtime.scheduler)
    return at('issue', () =>
      issueFirstRun(service.db, claim, lane, service.fence, pace, runtime.files),
    )
  })
}

async function complete(rp: string, handoff: Handoff, preflight: Buffer, ports: FirstRunPorts) {
  await at('chain', () => ports.chain(handoff, seeded))
  const claim = await bind(rp, handoff, ports)
  await verifiedDeployment(handoff, preflight, ports)
  return ports.ledger('service', (service) =>
    ports.ledger('migrator', async (owner) => {
      await database(service, ports)
      await database(owner, ports)
      return at('complete', () =>
        completeFirstRun(
          service.db,
          owner.db,
          claim,
          service.fence,
          ports.sheet(),
          ports.runtime.files,
        ),
      )
    }),
  )
}

// Exit 0: done for this phase. Exit 2: issue pending, committed work durable, rerun unchanged.
// Exit 1: refused; only a constant stage or refusal name is printed, never an underlying error.
export async function runFirstRun(
  argv: readonly string[],
  env: { RP_ID?: string; ORIGIN?: string },
  ports: FirstRunPorts,
): Promise<FirstRunResult> {
  try {
    const mode = argv[0] as Mode
    await at('arguments', () => {
      requireThat(argv.length === 1 && firstRunModes.includes(mode), 'unexpected arguments')
    })
    await at('process', () => {
      if (mode === 'issue') issuerProcess(ports.uid(), ports.access)
      else requireThat(ports.uid() === 0, 'owner process required')
    })
    const { rp } = await at('site', () => site(env.RP_ID, env.ORIGIN))
    const { preflight, handoff } = await at('handoff', ports.inputs)

    if (mode === 'prepare') {
      const state = await prepare(rp, handoff, ports)
      return { code: 0, line: `First run prepared: ${state}; no signer or listener started.` }
    }

    if (mode === 'issue') {
      const result = await issue(rp, handoff, preflight, ports)

      if (result.state === 'pending') {
        return {
          code: 2,
          line: `First run pending: operation ${result.id}; rerun deploy/first-run.`,
        }
      }

      return { code: 0, line: `First run issued: operation ${result.id} finalized.` }
    }

    // Public evidence only, in the chain bootstrap runbook's seedProof shape.
    return { code: 0, line: JSON.stringify(await complete(rp, handoff, preflight, ports)) }
  } catch (error) {
    return {
      code: 1,
      line: `First run refused: ${error instanceof Refusal ? error.message : 'first run'}`,
    }
  }
}
