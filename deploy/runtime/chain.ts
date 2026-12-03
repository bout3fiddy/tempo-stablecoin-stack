import { isAddressEqual, type Address, type Hex } from 'viem'
import {
  bindings,
  chainSnapshot,
  creation,
  finalReceipt,
  requireThat,
  route,
  type Client,
} from '../../chain/deploy/network.ts'
import type { Config } from '../../chain/deploy/plans.ts'
import { inventory, readiness, readRoles } from '../../chain/deploy/preflight.ts'
import type { Runtime } from '../../shared/runtime/index.ts'

// The reviewed deployment identity common to a published manifest and a pre-seed handoff.
export interface Anchor {
  web: { token: Address; controller: Address }
  c: Config
  block: bigint
  blockHash: Hex
  start: bigint
  factory: Hex
  controllerTx: Hex
  liquidityHash: Hex
  liquidityBlockHash: Hex
  liquidityBlock: bigint
}

export interface ChainState {
  ready: boolean
  reasons: string[]
  supply: bigint
}

const published = (state: ChainState) => state.ready

// Moderato rotates the finalized block's proposer, and only some proposers route fees in the
// pinned validator token. Refusing on whichever proposer is current failed about 29 of 30 checks
// in the Stockholm run, and startup makes two such checks. Wait, bounded, for a finalized head
// whose proposer matches; the route itself is still checked exactly.
const rotating = new Set([
  'missing finalized fee recipient',
  'validator has no explicit fee route',
  'unexpected validator fee route',
])

const routedHeadAttemptsMax = 360

async function routedHead(
  runtime: Pick<Runtime, 'clock' | 'scheduler'>,
  client: Client,
  c: Config,
) {
  const deadline = runtime.clock.monotonic() + 90_000
  let lastError: unknown

  for (let attempt = 0; attempt < routedHeadAttemptsMax; attempt++) {
    const head = await chainSnapshot(client, runtime.clock)

    try {
      await route(client, head, c)
      return head
    } catch (error) {
      lastError = error
      const expired = runtime.clock.monotonic() > deadline

      if (!rotating.has((error as Error).message) || expired) throw error
    }

    await runtime.scheduler.sleep(250)
  }

  throw lastError instanceof Error ? lastError : new Error('Timed out waiting for routed head')
}

// Trust the independently reviewed manifest digest for the original compiler/deployment proof.
// On restart recheck canonical identity and current privileges/inventory, not historical readiness.
// Only the first-run lane passes a stricter pre-seed predicate; the default still requires ready.
// `client` is constructed by the entry point; `runtime` supplies the clock, scheduler, files and
// environment.
export async function checkChain(
  runtime: Pick<Runtime, 'clock' | 'env' | 'files' | 'scheduler'>,
  client: Client,
  r: Anchor,
  accept: (state: ChainState) => boolean = published,
) {
  const head = await routedHead(runtime, client, r.c)
  const n = head.number
  const { token, controller } = r.web
  requireThat(n >= r.block && r.block >= r.start, 'wrong deployment height')
  const anchor = await client.getBlock({ blockNumber: r.block })
  requireThat(anchor.hash === r.blockHash, 'manifest block changed')
  const birth = await creation(client, n, r.c, r.factory)
  requireThat(birth.token === token && birth.startBlock === r.start, 'wrong native token')
  const receipt = await finalReceipt(client, n, r.controllerTx)
  requireThat(
    receipt.contractAddress &&
      isAddressEqual(receipt.contractAddress, controller) &&
      isAddressEqual(receipt.from, r.c.deployer),
    'wrong controller creation',
  )
  const state = await bindings(client, n, r.c, token, controller)
  const digest = runtime.env.DEMOUSD_ROLE_CHECKPOINT_SHA256
  const page = digest
    ? { bytes: runtime.files.read('/run/deployment/page.json', 8192), trustedDigest: digest }
    : undefined
  const roles = await readRoles(client, r.c, token, controller, r.start, n, page)
  const position = await inventory(client, n, r.c, token)

  // The pinned manifest producer already verified the exact LP call, logs and position at
  // this receipt. Recheck its canonical identity; current balances alone are not LP proof.
  const lp = await finalReceipt(client, r.block, r.liquidityHash)
  const canonicalLp =
    lp.blockHash === r.liquidityBlockHash &&
    lp.blockNumber === r.liquidityBlock &&
    isAddressEqual(lp.from, r.c.treasury)
  const { ready, reasons } = readiness(r.c, controller, roles, state, position, canonicalLp)
  requireThat(accept({ ready, reasons, supply: state.supply }), 'not ready')
  requireThat((await client.getBlock({ blockNumber: n })).hash === head.hash, 'changed head')
  requireThat(
    BigInt(Math.floor(runtime.clock.now() / 1000)) - head.timestamp <= 120n,
    'expired preflight',
  )
}
