import type { Browser } from '@playwright/test'
import { AccountConfig, TxEnvelopeTempo } from 'ox/tempo'
import { isAddressEqual, parseEventLogs, zeroHash, type Address, type Hex } from 'viem'
import { Abis, Addresses } from 'viem/tempo'
import { connect } from '../../../chain/deploy/network.ts'
import { inclusionBlock } from '../../../chain/recovery/inclusion.ts'
import { enrollment, replacement, type Owners } from '../../../chain/recovery/plan.ts'
import {
  verifyConfig,
  verifyLimitedKey,
  verifyRetiredKey,
  verifyRevokedKey,
} from '../../../chain/recovery/state.ts'
import { dashboardRole, inspect, openDashboard } from '../../local-journey/admin.ts'
import { screen } from '../../local-journey/browser.ts'
import {
  amounts,
  balances,
  finalized,
  verify,
  type Client,
  type Wallets,
} from '../../local-journey/chain.ts'
import { check, type Journal, type Pins } from '../../local-journey/safety.ts'
import { submit } from '../../local-journey/wallet.ts'
import { origin } from '../config.ts'
import { receipt } from '../views.ts'
import type { Actor } from './browser.ts'
import type { Terms } from './ui.ts'

export async function contractsAt(number: bigint, hash: Hex) {
  const contracts = connect()
  const block = await contracts.getBlock({ blockNumber: number })
  check((await contracts.getChainId()) === 42431 && block.hash === hash, 'Finalized block mismatch')
  return contracts
}

// True once the finalized configuration is the reviewed one, false while the wallet is still
// primitive there; any other configuration refuses. Reads only, at most 24 times 5 s apart.
export async function enrollmentFinal(
  client: Client,
  wallet: Address,
  config: AccountConfig.Config,
) {
  for (let poll = 0; poll < 24; poll++) {
    const head = await finalized(client)
    const contracts = await contractsAt(head.number, head.hash)
    const commitment = await contracts.readContract({
      address: Addresses.configurableAccount,
      abi: Abis.configurableAccount,
      functionName: 'getConfigCommitment',
      args: [wallet],
      blockNumber: head.number,
    })

    if (commitment !== zeroHash) {
      await verifyConfig(contracts, wallet, head.number, config)
      return true
    }

    await new Promise((resolve) => setTimeout(resolve, 5_000))
  }

  return false
}

// Start at the finalized journal hash, not at a wallet birth height or an event range.

async function locateUpdate(client: Client, p: Pins, wallet: Address, hash: Hex) {
  const head = await finalized(client)
  const contracts = await contractsAt(head.number, head.hash)
  const r = await client.getTransactionReceipt({ hash })
  check(
    r.transactionHash === hash &&
      r.status === 'success' &&
      r.feePayer &&
      isAddressEqual(r.feePayer, p.sponsor) &&
      r.feeToken &&
      isAddressEqual(r.feeToken, p.token) &&
      isAddressEqual(r.from, wallet),
    'Update receipt mismatch',
  )
  const block = await inclusionBlock(contracts, head.number, hash, r)
  return { contracts, r, block, head }
}

type UpdateContracts = Awaited<ReturnType<typeof locateUpdate>>['contracts']

function assertEnvelopeTerms(
  tx: Awaited<ReturnType<UpdateContracts['getTransaction']>>,
  p: Pins,
  terms: Terms,
  hash: Hex,
  r: { blockHash: Hex },
  block: { hash: Hex; timestamp: bigint },
) {
  check(tx.type === 'tempo', 'Unexpected tx type')
  check(tx.hash === hash, 'Changed tx hash')
  check(tx.blockHash === r.blockHash, 'Changed tx blockHash')
  check(tx.chainId === 42431, 'Unexpected chainId')
  check((tx.nonceKey ?? 0n) === 0n, 'Unexpected nonceKey')
  check(!tx.keyAuthorization, 'Unexpected keyAuthorization')
  check(!tx.authorizationList?.length, 'Unexpected authorizationList')
  check(!tx.accessList.length, 'Unexpected accessList')
  check(Boolean(tx.feeToken && isAddressEqual(tx.feeToken, p.token)), 'Unexpected feeToken')
  check(Number(tx.validAfter) === terms.validAfter, 'Changed validAfter')
  check(Number(tx.validBefore) === terms.validBefore, 'Changed validBefore')
  check(block.hash === r.blockHash, 'Block hash mismatch')
  check(block.timestamp >= BigInt(terms.validAfter), 'Included before validAfter')
  check(block.timestamp < BigInt(terms.validBefore), 'Included at or after validBefore')
  return tx
}

async function verifyUpdateReceiptLogs(
  contracts: Awaited<ReturnType<typeof locateUpdate>>['contracts'],
  owners: Owners,
  r: Awaited<ReturnType<typeof locateUpdate>>['r'],
  block: { timestamp: bigint },
  head: { number: bigint },
  initial: ReturnType<typeof enrollment>,
  plan: ReturnType<typeof replacement> | undefined,
  key: { b: Address; token: Address; capUnits: bigint } | undefined,
  grant: { b: Address; notBefore: number; expires: number } | undefined,
) {
  if (plan && key && grant) {
    check(block.timestamp >= BigInt(Math.floor(grant.notBefore / 1000)), 'Recovery before wait')
    check(block.timestamp * 1000n < BigInt(grant.expires), 'Recovery after service expiry')
    const issued = parseEventLogs({
      abi: Abis.accountKeychain,
      eventName: 'KeyAuthorized',
      logs: r.logs.filter((log) => isAddressEqual(log.address, Addresses.accountKeychain)),
    })
    check(issued.length === 1 && Boolean(issued[0]), 'Missing KeyAuthorized event')
    check(isAddressEqual(issued[0]!.args.account, owners.a), 'KeyAuthorized account mismatch')
    check(isAddressEqual(issued[0]!.args.publicKey, key.b), 'KeyAuthorized key mismatch')
    await verifyLimitedKey(contracts, owners.a, key, plan.expiry, key.capUnits, head.number)
    return
  }

  const upgrades = parseEventLogs({
    abi: Abis.configurableAccount,
    eventName: 'AccountUpgraded',
    logs: r.logs.filter((log) => isAddressEqual(log.address, Addresses.configurableAccount)),
  })
  check(upgrades.length === 1 && Boolean(upgrades[0]), 'Missing AccountUpgraded event')
  check(isAddressEqual(upgrades[0]!.args.account, owners.a), 'AccountUpgraded account mismatch')
  check(
    upgrades[0]!.args.commitment === AccountConfig.getCommitment(initial.config),
    'Receipt did not install reviewed config',
  )
}

export async function updateEvidence(
  client: Client,
  p: Pins,
  owners: Owners,
  terms: Terms,
  hash: Hex,
  grant?: { b: Address; notBefore: number; expires: number },
) {
  const { contracts, r, block, head } = await locateUpdate(client, p, owners.a, hash)
  const rawTx = await contracts.getTransaction({ hash })
  const tx = assertEnvelopeTerms(rawTx, p, terms, hash, r, block)
  const initial = enrollment(owners)
  const key = grant && { b: grant.b, token: p.token, capUnits: BigInt(terms.cap) }
  const plan = key && replacement(owners, key, terms)
  const calls = plan?.calls ?? [initial.call]
  check(tx.calls.length === calls.length, 'Finalized call count differs from review')
  check(
    calls.every((c, i) => {
      const actual = tx.calls[i]
      return (
        Boolean(actual?.to) &&
        isAddressEqual(actual!.to!, c.to) &&
        actual!.data === c.data &&
        (actual!.value ?? 0n) === 0n
      )
    }),
    'Finalized calls differ from review',
  )
  const exact = TxEnvelopeTempo.from({
    chainId: tx.chainId,
    nonceKey: 0n,
    nonce: tx.nonce,
    gas: tx.gas,
    maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
    maxFeePerGas: tx.maxFeePerGas,
    feeToken: tx.feeToken,
    feePayerSignature: null,
    validAfter: terms.validAfter,
    validBefore: terms.validBefore,
    calls,
  })
  const payload = TxEnvelopeTempo.getSignPayload(exact)
  const digest = plan
    ? AccountConfig.getSignPayload({ account: owners.a, config: plan.currentConfig, payload })
    : payload
  check(digest === terms.digest, 'Included transaction differs from the displayed signing digest')
  await verifyConfig(contracts, owners.a, head.number, plan?.nextConfig ?? initial.config)
  await verifyUpdateReceiptLogs(contracts, owners, r, block, head, initial, plan, key, grant)
  await finalized(client, head.number, head.hash)
  return { hash, block: String(r.blockNumber), blockHash: r.blockHash }
}

// Promoted state: reviewed configuration, retired primitive root and revoked wrapped B. A payment
// that settles under this state at its own block was authorized by configured owners, not by A or
// the limited key.
export async function verifyPromoted(
  account: Address,
  b: Address,
  next: Hex,
  number: bigint,
  hash: Hex,
) {
  const contracts = await contractsAt(number, hash)
  const keychain = {
    address: Addresses.accountKeychain,
    abi: Abis.accountKeychain,
    blockNumber: number,
  } as const
  const [commitment, root] = await Promise.all([
    contracts.readContract({
      address: Addresses.configurableAccount,
      abi: Abis.configurableAccount,
      functionName: 'getConfigCommitment',
      args: [account],
      blockNumber: number,
    }),
    contracts.readContract({ ...keychain, functionName: 'isAdminKey', args: [account, account] }),
    verifyRevokedKey(contracts, account, b, number),
    verifyRetiredKey(contracts, account, number),
  ])
  check(commitment === next && !root, 'Promoted owner authority differs')
  check((await contracts.getBlock({ blockNumber: number })).hash === hash, 'Promoted head changed')
}

// The wallet's standing as a sender under demoUSD's own transfer policy, read at a finalized,
// canonical block: paused exactly while one of its recovery requests is open (the authority's
// outflow lane). The lane acts within a few blocks; give it 90 seconds, then refuse.
export async function senderStatus(client: Client, p: Pins, wallet: Address, paused: boolean) {
  for (let attempt = 0; attempt < 45; attempt++) {
    const head = await finalized(client)
    const policy = await client.readContract({
      address: p.token,
      abi: Abis.tip20,
      functionName: 'transferPolicyId',
      blockNumber: head.number,
    })
    check(policy > 1n, 'demoUSD has no sender policy')
    const authorized = await client.readContract({
      address: Addresses.tip403Registry,
      abi: Abis.tip403Registry,
      functionName: 'isAuthorizedSender',
      args: [policy, wallet],
      blockNumber: head.number,
    })

    if (authorized !== paused) {
      return { paused, policy: String(policy), block: String(head.number), blockHash: head.hash }
    }

    await new Promise((resolve) => setTimeout(resolve, 2_000))
  }

  throw new Error(`The wallet was not ${paused ? 'paused' : 'released'} within 90 seconds`)
}

export async function payment(
  browser: Browser,
  actor: Actor,
  client: Client,
  p: Pins,
  w: Wallets,
  kind: 'deposit' | 'transfer',
  journal: Journal,
) {
  const before = await balances(client, p, w)
  check(
    before.sender === (kind === 'deposit' ? 0n : amounts.deposit) &&
      before.recipient === 0n &&
      before.sponsor > 0n &&
      actor.isPinned(),
    'Unexpected pre-payment state',
  )
  const viewer = await screen(browser, origin, p, journal, dashboardRole())
  await openDashboard(viewer.page, origin)
  const baseline = await inspect(viewer.page, client, p, w, before, before.number, [])
  const id = await submit(actor, p, w, kind, journal)
  const c = await receipt(actor.page.locator('.operation .receipt'), w, kind, id)
  check(kind === 'deposit' || c.feeUnits <= 100_000n, 'Unexpected sponsored fee')
  const { after } = await verify(client, p, w, c, before)
  const cut = await inspect(
    viewer.page,
    client,
    p,
    w,
    after,
    c.block,
    kind === 'deposit' ? [c] : [],
  )
  check(
    cut.cashCents === baseline.cashCents + (kind === 'deposit' ? 1000n : 0n) &&
      cut.sourceCount === baseline.sourceCount + (kind === 'deposit' ? 1 : 0),
    'Ledger delta differs',
  )
  return {
    id,
    hash: c.hash,
    block: String(c.block),
    blockHash: after.hash,
    ledgerBlock: String(cut.number),
    ledgerHash: cut.hash,
    sender: String(after.sender),
    recipient: String(after.recipient),
  }
}
