import { createHash } from 'node:crypto'
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { getAddress, isAddress, type Address, type Hex } from 'viem'
import { Abis } from 'viem/tempo'
import { chainId } from '../protocol.ts'
import { requireThat, type Client } from './network.ts'
import { hash } from './plans.ts'

const range = 2_000n
const page = 8n * range
const maxCandidates = 32

type Checkpoint = {
  chainId: number
  token: Address
  startBlock: string
  throughBlock: string
  blockHash: Hex
  candidates: Address[]
}

export type PinnedPage = { bytes: Buffer; trustedDigest: string }

export function checkpointInput(file: string, trustedDigest: string): PinnedPage {
  const fd = openSync(file, 'r')

  try {
    const stat = fstatSync(fd)
    requireThat(stat.isFile() && stat.size > 0 && stat.size <= 8192, 'invalid checkpoint file')
    const bytes = Buffer.alloc(stat.size)
    requireThat(readSync(fd, bytes) === stat.size, 'incomplete checkpoint file')
    return { bytes, trustedDigest }
  } finally {
    closeSync(fd)
  }
}

// Trust the independently provisioned digest, not an address list or digest from the config.
function openCheckpoint({ bytes, trustedDigest }: PinnedPage): Checkpoint {
  requireThat(bytes.length <= 8_192, 'oversized role checkpoint')
  const actual = createHash('sha256').update(bytes).digest('hex')
  requireThat(actual === trustedDigest, 'untrusted role checkpoint')
  const cp = JSON.parse(bytes.toString('utf8')).checkpoint
  requireThat(cp && cp.chainId === chainId && isAddress(cp.token), 'wrong checkpoint identity')
  requireThat(
    [cp.startBlock, cp.throughBlock].every(
      (n) => typeof n === 'string' && /^(0|[1-9]\d{0,19})$/.test(n),
    ),
    'invalid checkpoint heights',
  )
  hash(cp.blockHash, 'checkpoint blockHash')
  requireThat(
    Array.isArray(cp.candidates) &&
      cp.candidates.length <= maxCandidates &&
      cp.candidates.every((a: unknown) => typeof a === 'string' && isAddress(a)),
    'invalid checkpoint candidates',
  )
  return cp
}

// Start at the canonical factory receipt, or continue immediately after a trusted finalized page.
// Never return a partial candidate set to a readiness caller.
export async function scanRolePage(
  client: Client,
  token: Address,
  startBlock: bigint,
  head: bigint,
  pinned?: PinnedPage,
  allowPartial = false,
): Promise<Checkpoint> {
  requireThat(startBlock >= 0n && startBlock <= head, 'invalid role history interval')
  let from = startBlock
  const candidates = new Set<Address>()

  const previous = pinned === undefined ? undefined : openCheckpoint(pinned)

  if (previous) {
    const last = BigInt(previous.throughBlock)
    requireThat(
      previous.chainId === chainId &&
        getAddress(previous.token) === getAddress(token) &&
        previous.startBlock === String(startBlock) &&
        startBlock <= last &&
        last <= head,
      'wrong checkpoint deployment or height',
    )

    for (const account of previous.candidates) candidates.add(getAddress(account))

    from = last + 1n
  }

  const pageEnd = from + page - 1n
  const end = pageEnd < head ? pageEnd : head
  requireThat(allowPartial || end === head, 'role scan behind: run checkpoint command')
  const anchor = await client.getBlock({ blockNumber: end })

  if (previous) {
    const canonical = await client.getBlock({ blockNumber: from - 1n })
    requireThat(canonical.hash === previous.blockHash, 'noncanonical role checkpoint')
  }

  for (let first = from; first <= end; first += range) {
    const last = first + range - 1n
    const logs = await client.getContractEvents({
      address: token,
      abi: Abis.tip20,
      eventName: 'RoleMembershipUpdated',
      fromBlock: first,
      toBlock: last < end ? last : end,
    })
    requireThat(logs.length <= 256, 'too many role updates; reconcile')

    for (const log of logs) {
      requireThat(log.args.account && !log.removed, 'incomplete role event')
      candidates.add(getAddress(log.args.account))
    }

    requireThat(candidates.size <= maxCandidates, 'too many role participants; reconcile')
  }

  requireThat((await client.getBlock({ blockNumber: end })).hash === anchor.hash, 'page changed')
  return {
    chainId,
    token,
    startBlock: String(startBlock),
    throughBlock: String(end),
    blockHash: anchor.hash,
    candidates: [...candidates],
  }
}
