import { createHash } from 'node:crypto'
import { privateKeyToAddress } from 'viem/accounts'
import type { Hex } from 'viem'
import { deployment } from '../../web/deployment.ts'
import { positive } from '../../server/main/config.ts'
import { address, callCap, operationRef } from '../../chain/protocol.ts'
import { requireThat } from '../../chain/deploy/network.ts'
import { hash, readConfig } from '../../chain/deploy/plans.ts'
import { system, type Files, type Runtime } from '../../shared/runtime/index.ts'
import { feeUnits, tokenUnits, wholeCents } from '../../shared/units.ts'
import { site } from './input.ts'

export { site }

export function release(
  bytes: Buffer,
  digest: string,
  pin: unknown,
  setup: Record<string, unknown>,
) {
  requireThat(createHash('sha256').update(bytes).digest('hex') === digest, 'unreviewed manifest')
  const m = JSON.parse(bytes.toString())
  const web = deployment(pin)
  const c = readConfig(setup)

  // The current service pins its per-operation ceiling in readDeployment.
  requireThat(web.maxFeeUnits === 100_000n, 'browser/service fee ceiling mismatch')
  requireThat(m.schemaVersion === 1 && m.ready === true, 'unpublished deployment')
  requireThat(m.chainId === web.chainId && m.decimals === 6, 'wrong chain or decimals')
  requireThat(m.explorerBase === web.explorer, 'wrong explorer')
  requireThat(m.pins.viem === '2.58.0' && m.pins.vyper === '0.4.3', 'wrong toolchain')
  requireThat(address(m.token, 'token') === web.token, 'wrong token')
  requireThat(address(m.controller, 'controller') === web.controller, 'wrong controller')
  requireThat(address(m.sponsor, 'sponsor') === web.sponsor && web.sponsor === c.sponsor, 'sponsor')
  requireThat(address(m.state.issuer, 'issuer') === c.issuer, 'wrong issuer')
  requireThat(address(m.state.admin, 'admin') === c.admin, 'wrong admin')
  requireThat(address(m.deployer, 'deployer') === c.deployer, 'wrong deployer')
  requireThat(address(m.treasury, 'treasury') === c.treasury, 'wrong treasury')
  requireThat(address(m.feeRoute.validatorToken, 'route') === c.validatorToken, 'wrong route')
  const seedId = m.sponsorSeed.depositId
  const seedUnits = tokenUnits(BigInt(m.sponsorSeed.units))
  const seedRef = hash(m.sponsorSeed.ref, 'seed reference')
  requireThat(typeof seedId === 'string', 'missing seed operation ID')
  requireThat(seedRef === operationRef(web.controller, 'deposit', seedId), 'wrong seed reference')
  requireThat(
    seedUnits > 0n && seedUnits <= callCap && wholeCents(seedUnits),
    'seed units',
  )
  return {
    manifestBytes: bytes,
    web,
    c,
    block: BigInt(m.blockNumber),
    blockHash: hash(m.blockHash, 'block'),
    start: BigInt(m.startBlock),
    factory: hash(m.factoryHash, 'factory'),
    liquidityHash: hash(m.liquidityHash, 'LP receipt'),
    liquidityBlockHash: hash(m.liquidityAtReceipt.blockHash, 'LP block'),
    liquidityBlock: BigInt(m.liquidityAtReceipt.blockNumber),
    controllerTx: hash(m.controllerHash, 'controller'),
    seedId,
    seedHash: hash(m.sponsorSeed.mintHash, 'seed'),
    seedUnits,
    seedRef,
  }
}

export function loadRelease(files: Pick<Files, 'read'>) {
  const { manifestSha256, pin } = JSON.parse(files.read('release.json', 4096).toString())
  return release(
    files.read('/run/deployment/moderato.json', 524288),
    manifestSha256,
    pin,
    JSON.parse(files.read('/run/deployment/setup.json', 8192).toString()),
  )
}

export function secret(
  files: Pick<Files, 'read'>,
  name: 'migrator' | 'service' | 'issuer' | 'sponsor' | 'admin',
) {
  const value = files.read(`/run/secrets/${name}`, 256).toString().replace(/\n$/, '')
  requireThat(/^[!-~]{32,128}$/.test(value), 'invalid secret')
  return value
}

// The reviewed deploy/compose reader imports this module and calls databaseConfig(role) as its
// own entry, so only here `files` defaults to the real filesystem. Service code passes it.
export function databaseConfig(
  role: 'migrator' | 'service',
  files: Pick<Files, 'read'> = system.files,
) {
  return {
    host: 'db',
    port: 5432,
    database: 'demousd',
    user: role,
    password: secret(files, role),
    max: role === 'migrator' ? 1 : 8,
    keepAlive: true,
    keepAliveInitialDelayMillis: 5000,
    connectionTimeoutMillis: 5000,
    statement_timeout: 30_000,
    options: '-c search_path=ledger',
  }
}

export function publicPolicy(env: Runtime['env']) {
  const policy = {
    gasLimit: positive(env, 'SPONSOR_GAS_LIMIT'),
    feePerGasLimit: positive(env, 'SPONSOR_FEE_PER_GAS_LIMIT'),
    priorityLimit: positive(env, 'SPONSOR_PRIORITY_LIMIT'),
    perWalletDay: feeUnits(positive(env, 'SPONSOR_WALLET_DAY_UNITS')),
    issuerMinimumUnits: feeUnits(positive(env, 'ISSUER_MINIMUM_UNITS')),
  }
  requireThat(policy.priorityLimit <= policy.feePerGasLimit, 'fee policy mismatch')
  return policy
}

export function serviceCredentials(
  files: Pick<Files, 'read'>,
  r: ReturnType<typeof loadRelease>,
) {
  const issuer = secret(files, 'issuer') as Hex,
    sponsor = secret(files, 'sponsor') as Hex
  const admin = secret(files, 'admin'),
    db = databaseConfig('service', files)
  requireThat(new Set([issuer, sponsor, admin, db.password]).size === 4, 'shared secrets')
  requireThat(privateKeyToAddress(issuer) === r.c.issuer, 'issuer key mismatch')
  requireThat(privateKeyToAddress(sponsor) === r.c.sponsor, 'sponsor key mismatch')
  return { db, issuer, sponsor, admin }
}

// Service owner consumes this only from the guarded entry point, never in a browser or test route.
export function serviceConfig(
  runtime: Pick<Runtime, 'env' | 'files'>,
  r = loadRelease(runtime.files),
) {
  return {
    ...site(runtime.env.RP_ID, runtime.env.ORIGIN),
    ...serviceCredentials(runtime.files, r),
    policy: publicPolicy(runtime.env),
    release: r,
  }
}
