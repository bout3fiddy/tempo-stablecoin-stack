import {
  createPublicClient,
  custom,
  isAddressEqual,
  parseEventLogs,
  zeroAddress,
  type Address,
  type Hex,
  type Log,
} from 'viem'
import { tempoModerato } from 'viem/chains'
import { Abis, Addresses } from 'viem/tempo'
import { controllerAbi } from '../../chain/protocol.ts'
import { operationRef } from '../../shared/protocol/reference.ts'
import { hex, record } from '../../web/values.ts'
import { boundedJson, check, type Pins } from './safety.ts'

export const rpc = 'https://rpc.moderato.tempo.xyz'
export type Kind = 'deposit' | 'transfer' | 'redemption'
export const amounts = { deposit: 10_000_000n, transfer: 1_000_000n, redemption: 3_000_000n }
export interface Wallets {
  sender: Address
  recipient: Address
}
export interface Claim {
  kind: Kind
  id: string
  hash: Hex
  block: bigint
  ref: Hex
  feeToken: Address
  payer: Address
  feeUnits: bigint
  bankId: string | null
}

export function reader() {
  let id = 0
  const transport = custom(
    {
      async request({ method, params }) {
        check(
          ['eth_chainId', 'eth_getBlockByNumber', 'eth_getTransactionReceipt', 'eth_call'].includes(
            method,
          ) && ++id <= 400,
          'Outside read budget',
        )
        const requestId = id
        const response = await fetch(rpc, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(12_000),
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }),
        })
        const message = record(await boundedJson(response, 1_048_576))
        check(
          message.id === requestId &&
            message.jsonrpc === '2.0' &&
            !message.error &&
            message.result != null,
          'RPC read unavailable',
        )
        return message.result
      },
    },
    { retryCount: 0 },
  )
  return createPublicClient({ chain: tempoModerato, transport, cacheTime: 0, ccipRead: false })
}

export type Client = ReturnType<typeof reader>

export async function finalized(client: Client, number?: bigint, expected?: Hex) {
  check((await client.getChainId()) === 42431, 'Unexpected public chain')
  const head = await client.getBlock({ blockTag: 'finalized' })
  check(head.number !== null && (number === undefined || number <= head.number), 'Not finalized')
  const block = number === undefined ? head : await client.getBlock({ blockNumber: number })
  const hash = hex(block.hash, 32)
  check(number === undefined || block.number === number, 'Wrong block height')
  check(expected === undefined || hash === expected, 'Noncanonical block')
  return { number: block.number, hash }
}

export async function balances(client: Client, p: Pins, w: Wallets, number?: bigint, hash?: Hex) {
  const pin = await finalized(client, number, hash)
  const token = { abi: Abis.tip20, address: p.token, blockNumber: pin.number } as const
  const balance = (a: Address) =>
    client.readContract({ ...token, functionName: 'balanceOf', args: [a] })
  const [sender, recipient, sponsor, supply] = await Promise.all([
    balance(w.sender),
    balance(w.recipient),
    balance(p.sponsor),
    client.readContract({ ...token, functionName: 'totalSupply' }),
  ])
  await finalized(client, pin.number, pin.hash)
  return { ...pin, sender, recipient, sponsor, supply }
}

export type Snapshot = Awaited<ReturnType<typeof balances>>

export function compareBalances(kind: Kind, before: Snapshot, after: Snapshot, fee: bigint) {
  const [start, end] = { deposit: [0n, 10n], transfer: [10n, 9n], redemption: [9n, 6n] }[kind]
  const change = kind === 'transfer' ? 0n : (end! - start!) * 1_000_000n
  check(after.number > before.number && fee > 0n, 'Ambiguous observation interval')
  check(
    before.sender === start! * 1_000_000n && after.sender === end! * 1_000_000n,
    'Sender balance differs',
  )
  check(
    after.recipient - before.recipient === (kind === 'transfer' ? amounts.transfer : 0n),
    'Recipient balance differs',
  )
  check(after.supply - before.supply === change, 'Supply delta differs')
  check(before.sponsor - after.sponsor === (kind === 'deposit' ? 0n : fee), 'Sponsor delta differs')
}

// Decode only actual receipt logs from the expected contract. Require one unambiguous witness.
export function witnesses(p: Pins, w: Wallets, c: Claim, logs: Log[]) {
  const units = amounts[c.kind]
  const ref = operationRef(42431, p.controller, c.kind, c.id)
  check(c.ref === ref && logs.length > 0 && logs.length <= 256, 'Unexpected operation evidence')
  const at = (emitter: Address) => logs.filter((l) => isAddressEqual(l.address, emitter))
  const transfers = (asset: Address) =>
    parseEventLogs({ abi: Abis.tip20, eventName: 'Transfer', logs: at(asset) })
  const one = <T extends { logIndex: number | null }>(matches: T[]) => {
    check(matches.length === 1 && matches[0]!.logIndex !== null, 'Missing or ambiguous event')
    return matches[0]!.logIndex!
  }
  const deposit = c.kind === 'deposit'
  const feeToken = deposit ? p.feeToken : p.token
  const payer = deposit ? p.issuer : p.sponsor
  check(c.feeUnits > 0n && c.feeToken === feeToken && c.payer === payer, 'Wrong displayed fee')
  const debits = transfers(feeToken).filter((l) => isAddressEqual(l.args.to, Addresses.feeManager))
  const fee = one(debits)
  check(
    isAddressEqual(debits[0]!.args.from, payer) && debits[0]!.args.amount === c.feeUnits,
    'Wrong public fee debit',
  )
  const ctl = parseEventLogs({
    abi: controllerAbi,
    logs: at(p.controller),
    eventName: deposit ? 'Minted' : 'Redeemed',
  })
  const controller = () =>
    one(
      ctl.filter(
        (l) =>
          l.args.ref === ref && l.args.units === units && isAddressEqual(l.args.account, w.sender),
      ),
    )

  if (deposit) {
    const mints = parseEventLogs({ abi: Abis.tip20, eventName: 'Mint', logs: at(p.token) })
    const memos = parseEventLogs({
      abi: Abis.tip20,
      eventName: 'TransferWithMemo',
      logs: at(p.token),
    })
    return {
      fee,
      minted: controller(),
      mint: one(
        mints.filter((l) => l.args.amount === units && isAddressEqual(l.args.to, w.sender)),
      ),
      memo: one(
        memos.filter(
          (l) =>
            l.args.memo === ref &&
            l.args.from === zeroAddress &&
            isAddressEqual(l.args.to, w.sender) &&
            l.args.amount === units,
        ),
      ),
    }
  }

  const target = c.kind === 'transfer' ? w.recipient : p.controller
  const transfer = one(
    transfers(p.token).filter(
      (l) =>
        isAddressEqual(l.args.from, w.sender) &&
        isAddressEqual(l.args.to, target) &&
        l.args.amount === units,
    ),
  )

  if (c.kind === 'transfer') return { fee, transfer }

  const burns = parseEventLogs({ abi: Abis.tip20, eventName: 'Burn', logs: at(p.token) })
  return {
    fee,
    transfer,
    redeemed: controller(),
    burn: one(
      burns.filter((l) => isAddressEqual(l.args.from, p.controller) && l.args.amount === units),
    ),
  }
}

export async function verify(client: Client, p: Pins, w: Wallets, c: Claim, before: Snapshot) {
  const receipt = await client.getTransactionReceipt({ hash: c.hash })
  check(
    receipt.transactionHash === c.hash &&
      receipt.status === 'success' &&
      receipt.blockNumber === c.block &&
      receipt.logs.length <= 256 &&
      isAddressEqual(receipt.from, c.kind === 'deposit' ? p.issuer : w.sender),
    'Wrong receipt',
  )

  if (c.kind !== 'deposit') {
    check(receipt.feePayer && receipt.feeToken, 'Sponsored receipt omits fee routing')
  }

  check(
    (!receipt.feePayer || isAddressEqual(receipt.feePayer, c.payer)) &&
      (!receipt.feeToken || isAddressEqual(receipt.feeToken, c.feeToken)),
    'Conflicting receipt fee',
  )
  const indices = new Set<number>()

  for (const l of receipt.logs) {
    check(
      !l.removed &&
        Number.isSafeInteger(l.logIndex) &&
        l.logIndex >= 0 &&
        !indices.has(l.logIndex) &&
        l.blockHash === receipt.blockHash &&
        l.transactionHash === c.hash &&
        l.blockNumber === c.block,
      'Conflicting receipt log',
    )
    indices.add(l.logIndex)
  }

  const events = witnesses(p, w, c, receipt.logs)
  const after = await balances(client, p, w, c.block, receipt.blockHash)
  compareBalances(c.kind, before, after, c.feeUnits)
  return { after, events }
}
