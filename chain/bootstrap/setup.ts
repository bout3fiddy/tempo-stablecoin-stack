// Public addresses only. Faucet funding is an external testnet service, not issuer inventory.
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { Actions } from 'viem/tempo'
import { chainSnapshot, connect, discoverRoute, finalReceipt, route } from '../deploy/network.ts'
import { system } from '../../shared/runtime/index.ts'
import { address } from '../protocol.ts'
import { base, check, compatiblePlanner } from './policy.ts'
import { canonical } from './readback.ts'
import { failure, json, privateDir, readPrivate, writePrivate } from './files.ts'

async function main() {
  const [cmd, ...args] = process.argv.slice(2)
  const home = process.env.BOOTSTRAP_HOME
  check(home, 'Set BOOTSTRAP_HOME')
  const dir = privateDir(home)
  const path = join(dir, 'base.json')

  if (cmd === 'faucet') compatiblePlanner()

  const client = connect()
  const head = await chainSnapshot(client, system.clock)

  if (cmd === 'configure' && args.length === 5) {
    const actors: Record<string, string> = {}

    for (const role of ['deployer', 'admin', 'issuer', 'treasury', 'sponsor']) {
      actors[role] = address(readPrivate(join(dir, `${role}.addr`), 64).trim(), role)
    }

    const [minGas, minReserve, minSponsor, liquidityUnits, maxFeeUnits] = args
    const { validatorToken } = await discoverRoute(client, head)
    const raw = {
      chainId: 42431,
      ...actors,
      validatorToken,
      salt: `0x${randomBytes(32).toString('hex')}`,
      minGas,
      minReserve,
      minSponsor,
      liquidityUnits,
      maxFeeUnits,
    }
    await route(client, head, base(raw))
    await canonical(client, head)
    writePrivate(path, json(raw))
    return
  }

  const role = args[0]
  check(
    cmd === 'faucet' &&
      args.length === 1 &&
      (role === 'admin' || role === 'deployer' || role === 'treasury' || role === 'issuer'),
    'Expected configure FLOORS... or faucet SETUP_ROLE',
  )
  const c = base(JSON.parse(readPrivate(path)))
  await route(client, head, c)
  const hashes = await Actions.faucet.fund(client, { account: c[role] })
  check(hashes.length > 0 && hashes.length <= 16, 'Unexpected faucet response')

  // Hashes only. Never retry a faucet request inside a receipt loop.
  console.log(json(hashes))

  for (const hash of hashes) {
    const r = await client.waitForTransactionReceipt({
      hash,
      timeout: 60_000,
      checkReplacement: false,
    })
    let finalized = (await chainSnapshot(client, system.clock)).number

    for (let poll = 0; finalized < r.blockNumber && poll < 12; poll++) {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      finalized = (await chainSnapshot(client, system.clock)).number
    }

    check(finalized >= r.blockNumber, 'Faucet receipt pending finality: verify hash; do not refund')
    await finalReceipt(client, finalized, hash)
  }
}

process.umask(0o077)
main().catch(failure)
