// One-time Stockholm setup for the recovery outflow lane (chain/recovery/outflow.ts), run by
// ./deploy.sh before the authority starts:
//   1. createPolicy(C, BLACKLIST)                the blocklist, administered by C alone
//   2. createCompoundPolicy(blocklist, 1, 1)     senders checked; recipients and mints never
//   3. demoUSD.changeTransferPolicyId(compound)  by the token admin
// then keeps C's fee float above its floor from the Moderato faucet.
//
//   verify MANIFEST C_SEC1
//     Checks the bound structure and tops up C's float. Exits 3, signing nothing, while demoUSD
//     still allows every sender. Needs no credentials.
//   bind MANIFEST C_SEC1 ADMIN_KEY_ARN JOURNAL_DIR
//     The three setup transactions, signed in AWS KMS by the token admin key with the short-lived
//     credentials of its signing role (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY,
//     AWS_SESSION_TOKEN). Each is written to the private journal directory and only then sent;
//     a rerun settles a journaled transaction by its own receipt before building anything new.
//
// Usage: node --import tsx chain/deploy/outflow.ts verify|bind ...
// verify prints one JSON line: the blocklist, compound policy, C and its float in base units.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Signature } from 'ox'
import { TxEnvelopeTempo } from 'ox/tempo'
import {
  encodeFunctionData,
  isAddressEqual,
  keccak256,
  parseEventLogs,
  TransactionReceiptNotFoundError,
  type Address,
  type Hex,
} from 'viem'
import { Abis, Actions, Addresses } from 'viem/tempo'
import { lapseProof } from '../recovery/lapse.ts'
import { alwaysAllow, outflowPolicy, policyType } from '../recovery/outflow.ts'
import { pinnedSigner } from '../../server/recovery-bridge/cosigner.ts'
import { createRecoveryKmsSigner } from '../../server/recovery-kms/index.ts'
import { system } from '../../shared/runtime/index.ts'
import { address, chainId } from '../protocol.ts'
import { chainSnapshot, connect, requireThat, type Client } from './network.ts'

// $1 of fee token: hundreds of blocklist changes at Moderato's fees.
const floatFloorUnits = 1_000_000n
const adminGas = 2_000_000n
const windowSeconds = 120

type Setup = Readonly<{ token: Address; feeToken: Address; admin: Address; cosigner: Address }>
type Signer = { address: Address; sign(payload: Hex): Promise<Signature.Signature> }
type Call = { to: Address; data: Hex }

function readSetup(manifestPath: string, sec1: string): Setup {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  requireThat(manifest.chainId === chainId && manifest.ready === true, 'unexpected manifest')
  requireThat(manifest.roles?.admins?.length === 1, 'manifest must name exactly one admin')
  return Object.freeze({
    token: address(manifest.token, 'token'),
    feeToken: address(manifest.feeRoute?.validatorToken, 'validator token'),
    admin: address(manifest.roles.admins[0], 'admin'),
    cosigner: pinnedSigner(sec1),
  })
}

// The token admin's KMS key, checked against the manifest's one admin before any signature.
async function adminSigner(s: Setup, keyArn: string): Promise<Signer> {
  const env = process.env
  const credentials = {
    accessKeyId: env.AWS_ACCESS_KEY_ID ?? '',
    secretAccessKey: env.AWS_SECRET_ACCESS_KEY ?? '',
    sessionToken: env.AWS_SESSION_TOKEN ?? '',
    expiresAt: null,
  }
  requireThat(
    credentials.accessKeyId && credentials.secretAccessKey && credentials.sessionToken,
    'bind needs the admin signing role credentials',
  )
  const kms = await createRecoveryKmsSigner(
    { region: 'eu-north-1', keyArn, expectedSigner: s.admin },
    {
      credentials: async () => credentials,
      fetch: (url, init) => fetch(url, init),
      clock: system.clock,
      scheduler: system.scheduler,
    },
  )
  const sign = async (payload: Hex) => Signature.fromHex(await kms.signDigest(payload))
  return { address: s.admin, sign }
}

// The bound structure, or null while demoUSD still allows everyone. Any other policy is refused.
async function boundPolicy(client: Client, s: Setup) {
  const head = await chainSnapshot(client, system.clock)
  const current = await client.readContract({
    address: s.token,
    abi: Abis.tip20,
    functionName: 'transferPolicyId',
    blockNumber: head.number,
  })

  if (current === alwaysAllow) return null

  return outflowPolicy(client, s.token, s.cosigner, head.number)
}

async function finalReceipt(client: Client, hash: Hex) {
  for (let attempt = 0; attempt < 90; attempt++) {
    const receipt = await client.getTransactionReceipt({ hash }).catch((error: unknown) => {
      if (error instanceof TransactionReceiptNotFoundError) return null

      throw error
    })

    if (receipt) {
      const head = await chainSnapshot(client, system.clock)

      if (receipt.blockNumber <= head.number) {
        const block = await client.getBlock({ blockNumber: receipt.blockNumber })
        requireThat(block.hash === receipt.blockHash, 'receipt block is not canonical')
        requireThat(receipt.status === 'success', `transaction ${hash} reverted`)
        return receipt
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 2000))
  }

  return null
}

async function signed(client: Client, signer: Signer, s: Setup, call: Call) {
  const head = await chainSnapshot(client, system.clock)
  const [nonce, tip] = await Promise.all([
    client.getTransactionCount({ address: signer.address, blockNumber: head.number }),
    client.request({ method: 'eth_maxPriorityFeePerGas' }),
  ])
  requireThat(head.baseFeePerGas !== null && head.baseFeePerGas > 0n, 'missing base fee')
  const maxPriorityFeePerGas = BigInt(tip)
  const tx = TxEnvelopeTempo.from({
    chainId,
    nonceKey: 0n,
    nonce: BigInt(nonce),
    validBefore: Math.floor(system.clock.now() / 1000) + windowSeconds,
    gas: adminGas,
    maxFeePerGas: 2n * head.baseFeePerGas + maxPriorityFeePerGas,
    maxPriorityFeePerGas,
    feeToken: s.feeToken,
    calls: [call],
  })
  const signature = await signer.sign(TxEnvelopeTempo.getSignPayload(tx))
  return TxEnvelopeTempo.serialize(tx, { signature: { type: 'secp256k1', signature } })
}

// Settle the journaled bytes for `name` by their own receipt; build, persist and send them only
// when none are journaled or the journaled ones provably never landed.
async function step(
  client: Client,
  signer: Signer,
  s: Setup,
  dir: string,
  name: string,
  call: Call,
) {
  const file = join(dir, name + '.json')

  if (existsSync(file)) {
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { bytes: Hex; hash: Hex }
    requireThat(keccak256(saved.bytes) === saved.hash, `corrupt journal ${file}`)
    await client.sendRawTransaction({ serializedTransaction: saved.bytes }).catch(() => null)
    const receipt = await finalReceipt(client, saved.hash)

    if (receipt) return receipt

    const tx = TxEnvelopeTempo.deserialize(saved.bytes as TxEnvelopeTempo.Serialized)
    const lapsed = await lapseProof(client, system.clock, {
      sender: signer.address,
      nonceKey: 0n,
      nonce: tx.nonce ?? 0n,
      validBefore: tx.validBefore!,
      hash: saved.hash,
    })
    requireThat(lapsed, `${name} ${saved.hash} is neither final nor provably lapsed; rerun later`)
  }

  const bytes = await signed(client, signer, s, call)
  const hash = keccak256(bytes)
  writeFileSync(file + '.next', JSON.stringify({ bytes, hash }), { mode: 0o600 })
  renameSync(file + '.next', file)
  requireThat((await client.sendRawTransaction({ serializedTransaction: bytes })) === hash, 'hash')
  const receipt = await finalReceipt(client, hash)
  requireThat(receipt, `${name} ${hash} not final yet; rerun to settle it`)
  return receipt
}

function registryCall(data: Hex): Call {
  return { to: Addresses.tip403Registry, data }
}

async function bind(client: Client, signer: Signer, s: Setup, dir: string) {
  const created = await step(client, signer, s, dir, 'blocklist', registryCall(
    encodeFunctionData({
      abi: Abis.tip403Registry,
      functionName: 'createPolicy',
      args: [s.cosigner, policyType.blacklist],
    }),
  ))
  const [made] = parseEventLogs({
    abi: Abis.tip403Registry,
    eventName: 'PolicyCreated',
    logs: created.logs,
  })
  requireThat(made && isAddressEqual(made.args.updater, signer.address), 'no PolicyCreated')
  const blocklist = made.args.policyId
  const composed = await step(client, signer, s, dir, 'compound', registryCall(
    encodeFunctionData({
      abi: Abis.tip403Registry,
      functionName: 'createCompoundPolicy',
      args: [blocklist, alwaysAllow, alwaysAllow],
    }),
  ))
  const [compound] = parseEventLogs({
    abi: Abis.tip403Registry,
    eventName: 'CompoundPolicyCreated',
    logs: composed.logs,
  })
  requireThat(compound && compound.args.senderPolicyId === blocklist, 'no CompoundPolicyCreated')
  await step(client, signer, s, dir, 'bind', {
    to: s.token,
    data: encodeFunctionData({
      abi: Abis.tip20,
      functionName: 'changeTransferPolicyId',
      args: [compound.args.policyId],
    }),
  })
}

async function float(client: Client, s: Setup) {
  const balance = () =>
    client.readContract({
      address: s.feeToken,
      abi: Abis.tip20,
      functionName: 'balanceOf',
      args: [s.cosigner],
      blockTag: 'finalized',
    })

  if ((await balance()) >= floatFloorUnits) return balance()

  // Hashes only. Never retry a faucet request inside a receipt loop.
  const hashes = await Actions.faucet.fund(client, { account: s.cosigner })
  requireThat(hashes.length > 0 && hashes.length <= 16, 'unexpected faucet response')

  for (const hash of hashes) requireThat(await finalReceipt(client, hash), 'faucet grant not final')

  const funded = await balance()
  requireThat(funded >= floatFloorUnits, 'faucet did not fund C with the fee token')
  return funded
}

const unbound = 3

async function main([mode, ...args]: string[]) {
  const client = connect()

  if (mode === 'bind') {
    requireThat(args.length === 4, 'Usage: outflow.ts bind MANIFEST C_SEC1 KEY_ARN JOURNAL_DIR')
    const setup = readSetup(args[0]!, args[1]!)
    requireThat(existsSync(args[3]!), 'missing journal directory')

    if ((await boundPolicy(client, setup)) === null) {
      await bind(client, await adminSigner(setup, args[2]!), setup, args[3]!)
    }

    requireThat(await boundPolicy(client, setup), 'demoUSD is still unbound after the setup')
    return
  }

  requireThat(mode === 'verify' && args.length === 2, 'Usage: outflow.ts verify MANIFEST C_SEC1')
  const setup = readSetup(args[0]!, args[1]!)
  const policy = await boundPolicy(client, setup)

  if (policy === null) {
    console.log('unbound')
    process.exit(unbound)
  }

  const units = await float(client, setup)
  console.log(
    JSON.stringify({
      transferPolicy: String(policy.transferPolicy),
      blocklist: String(policy.blocklist),
      cosigner: setup.cosigner,
      feeToken: setup.feeToken,
      floatUnits: String(units),
    }),
  )
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'outflow setup failed')
  process.exit(1)
})
