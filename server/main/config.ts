import { isAddressEqual, type Address, type Hex } from 'viem'
import { Abis } from 'viem/tempo'
import {
  address,
  chainId,
  controllerAbi,
  operationRef as controllerRef,
} from '../../chain/protocol.ts'
import { chainSnapshot, requireThat, type Client } from '../../chain/deploy/network.ts'
import { operationRef as ledgerRef, PaymentError } from '../payments/terms.ts'
import { reference as browserRef } from '../../web/payments/review.ts'
import { deployment } from '../../web/deployment.ts'
import { publicPin } from './pin.ts'
import type { Deployment } from './ports.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import { feeUnits } from '../../shared/units.ts'
import { feeCeiling } from '../submission/fees.ts'

type Env = Runtime['env']

export function required(env: Env, name: string) {
  const val = env[name]

  if (!val?.trim()) throw new Error(`Missing ${name}`)

  return val
}

export function positive(env: Env, name: string) {
  const raw = required(env, name)
  requireThat(/^[1-9]\d{0,20}$/.test(raw), `Invalid ${name}`)
  return BigInt(raw)
}

export const sponsorLimits = (env: Env) => ({
  gasLimit: positive(env, 'SPONSOR_GAS_LIMIT'),
  feePerGasLimit: positive(env, 'SPONSOR_FEE_PER_GAS_LIMIT'),
  priorityLimit: positive(env, 'SPONSOR_PRIORITY_LIMIT'),
  perWalletDay: feeUnits(positive(env, 'SPONSOR_WALLET_DAY_UNITS')),
})

export function sponsorPolicy(
  p: Deployment,
  origin: string,
  limits: ReturnType<typeof sponsorLimits>,
) {
  // Independent limits that must still compose: a sponsored quote at the per-gas cap and the gas
  // limit fits the absolute demoUSD ceiling, so the cap alone decides a sponsor price refusal.
  requireThat(
    limits.priorityLimit <= limits.feePerGasLimit,
    'Sponsor fee limits exceed the per-operation demoUSD ceiling',
  )
  requireThat(
    feeCeiling(limits.gasLimit, limits.feePerGasLimit) <= p.maxFeeUnits,
    'Sponsor fee limits exceed the per-operation demoUSD ceiling',
  )
  return {
    chainId: p.chainId,
    token: p.token,
    controller: p.controller,
    nonceKey: 1n,
    origin,
    rpId: new URL(origin).hostname,
    minSigningSeconds: 10,
    quoteSeconds: 120,
    ...limits,
    perOperation: p.maxFeeUnits,
  }
}

export function referenceGate(p: Deployment, kind: 'corporate_deposit' | 'deposit', id: string) {
  const ref = ledgerRef(p.chainId, p.controller, kind, id)

  if (
    ref !== controllerRef(p.controller, 'deposit', id) ||
    (kind === 'deposit' && ref !== browserRef(deployment(publicPin(p)), id, 'deposit'))
  ) {
    throw new PaymentError(503, 'Issuance paused: immutable reference formats disagree')
  }
}

function validateManifestSchema(manifest: Record<string, any>, seed: boolean) {
  requireThat(manifest.chainId === chainId, 'Invalid deployment manifest')
  requireThat(manifest.state?.decimals === 6, 'Invalid deployment manifest')
  requireThat(/^(0|[1-9]\d{0,18})$/.test(manifest.startBlock), 'Invalid deployment manifest')

  if (seed) {
    requireThat(
      Array.isArray(manifest.reasons),
      'Seed requires completed roles, LP and issuer float',
    )
    requireThat(
      manifest.reasons.every((r: unknown) => r === 'insufficient demousd sponsor float'),
      'Seed requires completed roles, LP and issuer float',
    )
    return
  }

  requireThat(manifest.ready === true, 'Not a published Moderato manifest')
  requireThat(manifest.schemaVersion === 1, 'Not a published Moderato manifest')
  requireThat(manifest.decimals === 6, 'Not a published Moderato manifest')
  requireThat(manifest.pins?.viem === '2.58.0', 'Not a published Moderato manifest')
  requireThat(manifest.pins?.vyper === '0.4.3', 'Not a published Moderato manifest')
  requireThat(
    manifest.explorerBase === 'https://explore.testnet.tempo.xyz',
    'Not a published Moderato manifest',
  )
}

async function readLiveBindings(
  client: Client,
  blockNumber: bigint,
  addresses: { token: Address; controller: Address; issuer: Address; feeToken: Address },
) {
  const { token, controller, issuer, feeToken } = addresses
  const options = { address: controller, abi: controllerAbi, blockNumber } as const
  const [liveToken, liveIssuer, feeSymbol, feeDecimals] = await Promise.all([
    client.readContract({ ...options, functionName: 'token' }),
    client.readContract({ ...options, functionName: 'issuer' }),
    client.readContract({
      address: feeToken,
      abi: Abis.tip20,
      functionName: 'symbol',
      blockNumber,
    }),
    client.readContract({
      address: feeToken,
      abi: Abis.tip20,
      functionName: 'decimals',
      blockNumber,
    }),
  ])
  requireThat(isAddressEqual(liveToken, token), 'Unexpected live binding')
  requireThat(isAddressEqual(liveIssuer, issuer), 'Unexpected live binding')
  requireThat(feeDecimals === 6, 'Unexpected live binding')
  requireThat(feeSymbol.length > 0, 'Unexpected live binding')
  requireThat(feeSymbol.length <= 24, 'Unexpected live binding')
  return feeSymbol
}

// Bounded like every other manifest read (512 KiB, runtime.files); `pinnedBytes` skips the read.
export async function readDeployment(
  runtime: Pick<Runtime, 'clock' | 'env' | 'files'>,
  client: Client,
  seed: boolean,
  pinnedBytes?: Buffer,
) {
  const { env } = runtime
  const path = () => required(env, seed ? 'PREFLIGHT_PATH' : 'MANIFEST_PATH')
  const manifest = JSON.parse(
    pinnedBytes?.toString() ?? runtime.files.read(path(), 524288).toString('utf8'),
  )
  validateManifestSchema(manifest, seed)

  const token = address(manifest.token, 'token')
  const controller = address(manifest.controller, 'controller')
  const issuer = address(manifest.state.issuer, 'issuer')
  const feeToken = address(manifest.feeRoute.validatorToken, 'issuer fee token')
  const sponsor = address(seed ? required(env, 'SEED_SPONSOR') : manifest.sponsor, 'sponsor')
  requireThat(
    new Set([token, controller, issuer, feeToken, sponsor]).size === 5,
    'Overlapping identities',
  )
  const head = await chainSnapshot(client, runtime.clock)
  const blockNumber = BigInt(manifest.blockNumber)
  requireThat(BigInt(manifest.startBlock) <= blockNumber, 'Noncanonical deployment')
  requireThat(blockNumber <= head.number, 'Noncanonical deployment')
  const pinned = await client.getBlock({ blockNumber })
  requireThat(pinned.hash === manifest.blockHash, 'Noncanonical deployment')
  const feeSymbol = await readLiveBindings(client, head.number, {
    token,
    controller,
    issuer,
    feeToken,
  })
  const p: Deployment = {
    chainId,
    token,
    controller,
    issuer,
    sponsor,
    feeToken,
    feeSymbol,
    nonceKey: 2n,
    maxFeeUnits: feeUnits(100_000n),
    startBlock: BigInt(manifest.startBlock),
  }
  const seedProof = seed
    ? null
    : (manifest.sponsorSeed as { depositId: string; ref: Hex; units: string; mintHash: Hex })
  requireThat(seed || seedProof, 'Missing sponsor seed evidence')
  const operator = seed
    ? null
    : {
        treasury: address(manifest.treasury, 'treasury'),
        explorerBase: String(manifest.explorerBase),
      }
  return { p, seedProof, operator, validator: address(manifest.feeRoute.validator, 'validator') }
}
