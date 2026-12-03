import { readFileSync } from 'node:fs'
import { isAddressEqual, keccak256, type Address } from 'viem'
import { tempoModerato } from 'viem/chains'
import { Abis, Addresses } from 'viem/tempo'
import { verifiedController } from './artifact.ts'
import { evidence, liquidityEvidence } from './evidence.ts'
import {
  lpPlannerId,
  probeLiquidity,
  liquidityPlan,
  requireUnplannedLiquidity,
} from './liquidity.ts'
import { address, chainId } from '../protocol.ts'
import { simulateMint } from './simulateMint.ts'
import { system } from '../../shared/runtime/index.ts'
import { checkpointInput, scanRolePage } from './roleHistory.ts'
import {
  bindings,
  chainSnapshot,
  connect,
  creation,
  deployment,
  discoverRoute,
  requireThat,
  route,
  type Client,
  type Snapshot,
} from './network.ts'
import {
  controllerPlan,
  factoryPlan,
  hash,
  issuerRole,
  readConfig,
  rolesPlan,
  units,
  type Config,
} from './plans.ts'
import { authorities, readiness, readRoles } from './preflight.ts'
import { feeUnits, tokenUnits } from '../../shared/units.ts'

async function funded(client: Client, blockNumber: bigint, c: Config, payer: Address) {
  const balance = await client.readContract({
    address: c.validatorToken,
    abi: Abis.tip20,
    functionName: 'balanceOf',
    args: [payer],
    blockNumber,
  })
  requireThat(balance >= c.minGas, 'faucet validator-side inventory/gas required')
  return balance
}

async function prepare(
  command: string,
  raw: Record<string, unknown>,
  c: Config,
  client: Client,
  block: Snapshot,
) {
  const n = block.number

  if (command === 'factory') {
    const feeRoute = await route(client, block, c)
    await funded(client, n, c, c.deployer)
    const f = { address: Addresses.tip20Factory, abi: Abis.tip20Factory, blockNumber: n } as const
    const predicted = await client.readContract({
      ...f,
      functionName: 'getTokenAddress',
      args: [c.deployer, c.salt],
    })
    const simulation = await client.simulateContract({
      ...f,
      account: c.deployer,
      functionName: 'createToken',
      args: ['demousd', 'demousd', 'USD', c.validatorToken, c.admin, c.salt],
    })
    requireThat(isAddressEqual(simulation.result, predicted), 'unexpected factory result')
    return { predicted, feeRoute, plan: factoryPlan(c) }
  }

  const factoryHash = hash(raw.factoryHash, 'factoryHash')
  const { token, startBlock } = await creation(client, n, c, factoryHash)
  const checkpointFile = process.env.DEMOUSD_ROLE_CHECKPOINT
  const digest = process.env.DEMOUSD_ROLE_CHECKPOINT_SHA256
  requireThat(
    Boolean(checkpointFile) === Boolean(digest),
    'pin checkpoint file and digest together',
  )
  const previous = checkpointFile && digest ? checkpointInput(checkpointFile, digest) : undefined

  if (command === 'checkpoint') {
    return { checkpoint: await scanRolePage(client, token, startBlock, n, previous, true) }
  }

  const feeRoute = await route(client, block, c)

  if (command === 'lp-probe') {
    return { feeRoute, ...(await probeLiquidity(client, block, c, token)) }
  }

  const { bytecode, abi } = verifiedController()
  const init = controllerPlan(c, token, bytecode)

  if (command === 'controller') {
    requireThat(!raw.controllerHash, 'controller receipt already supplied')
    await funded(client, n, c, c.deployer)
    return { token, feeRoute, plan: init }
  }

  const controllerHash = hash(raw.controllerHash, 'controllerHash')
  const controller = await deployment(client, n, c, controllerHash, init.calls[0]!.data)
  const state = await bindings(client, n, c, token, controller)
  const mintCallers = { controllerMint: state.issuer, nativeMintWithMemo: controller }

  if (command === 'simulate-mint') {
    requireThat(typeof raw.depositId === 'string', 'expected funded deposit UUID')
    const recipient = address(raw.recipient, 'recipient')
    const amount = tokenUnits(units(raw.mintUnits, 'mintUnits'))
    const ref = await simulateMint(
      client,
      n,
      controller,
      state.issuer,
      raw.depositId,
      recipient,
      amount,
    )
    return { mintCallers, recipient, units: amount, ref }
  }

  const roles = await readRoles(client, c, token, controller, startBlock, n, previous)

  if (command === 'roles') {
    requireThat(state.supply === 0n && !state.paused, 'bootstrap requires fresh unpaused token')
    requireThat(roles.admins.length === 1 && roles.admins[0] === c.admin, 'unexpected role admin')
    await funded(client, n, c, c.admin)
    return {
      roles,
      plan: rolesPlan(
        c,
        token,
        controller,
        roles.issuers.filter((a) => !isAddressEqual(a, controller)),
      ),
    }
  }

  if (command === 'liquidity') {
    requireUnplannedLiquidity(raw.liquidityHash)
    requireThat(authorities(c, controller, roles), 'complete role setup first')
    const amount = feeUnits(units(raw.liquidityUnits, 'liquidityUnits'))
    return { feeRoute, ...(await liquidityPlan(client, block, c, token, amount)) }
  }

  const { position, observed: lpCapability } = await probeLiquidity(client, block, c, token)
  const lpProof =
    raw.liquidityHash === undefined
      ? undefined
      : await liquidityEvidence(
          client,
          n,
          c,
          token,
          position.poolId,
          hash(raw.liquidityHash, 'liquidityHash'),
          feeUnits(units(raw.liquidityUnits, 'liquidityUnits')),
        )

  const { ready, reasons } = readiness(c, controller, roles, state, position, lpProof !== undefined)

  const readback = {
    lpPlannerId,
    lpCapability,
    ...lpProof,
    ready,
    reasons,
    token,
    controller,
    startBlock,
    chainId,
    factoryHash,
    controllerHash,
    roles,
    issuerRole,
    mintCallers,
    creationBytecodeKeccak256: keccak256(bytecode),
    feeRoute,
    state,
    position,
  }

  if (command !== 'manifest') return readback

  requireThat(ready, `not ready: ${reasons.join('; ')}`)
  const proof = await evidence(client, n, c, token, controller, raw)
  return {
    ...readback,
    schemaVersion: 1,
    explorerBase: tempoModerato.blockExplorers.default.url,
    decimals: state.decimals,
    pins: { vyper: '0.4.3', viem: '2.58.0' },
    deployer: c.deployer,
    sponsor: c.sponsor,
    treasury: c.treasury,
    abi: { controller: abi, token: Abis.tip20 },
    ...proof,
  }
}

async function main() {
  const [command, file] = process.argv.slice(2)

  if (command === 'route' && process.argv.length === 3) {
    const client = connect()
    const head = await chainSnapshot(client, system.clock)
    console.log(JSON.stringify({ blockHash: head.hash, ...(await discoverRoute(client, head)) }))
    return
  }

  requireThat(
    file &&
      command &&
      process.argv.length === 4 &&
      [
        'factory',
        'controller',
        'checkpoint',
        'roles',
        'lp-probe',
        'liquidity',
        'preflight',
        'simulate-mint',
        'manifest',
      ].includes(command),
    'expected route, or a documented setup command and config.json',
  )
  const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  const c = readConfig(raw)
  const client = connect()
  const block = await chainSnapshot(client, system.clock)
  const result = await prepare(command, raw, c, client, block)
  requireThat(
    (await client.getBlock({ blockNumber: block.number })).hash === block.hash,
    'finalized snapshot changed',
  )
  requireThat(
    command === 'checkpoint' || BigInt(Math.floor(Date.now() / 1000)) - block.timestamp <= 120n,
    'preflight expired: advance the role checkpoint and rerun',
  )

  console.log(
    JSON.stringify(
      { blockNumber: block.number, blockHash: block.hash, ...result },
      (_, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
      2,
    ),
  )

  if ('ready' in result && !result.ready) process.exitCode = 2
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message.split('\n')[0] : 'setup failed')
  process.exitCode = 1
})
