import { decodeEventLog, encodeEventTopics, isAddressEqual, type Address, type Hex } from 'viem'
import { Abis, Addresses } from 'viem/tempo'
import type { Sql } from '../../db/index.ts'
import type { Client } from '../../chain/deploy/network.ts'
import type { Receipt } from '../main/ports.ts'

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

export type LinkOutcome =
  | 'filled'
  | 'duplicate'
  | 'underpaid'
  | 'overpaid'
  | 'late'
  | 'held'
  | 'unmatched'

/** Finalized block time for a canonical block; implementations must check the block hash. */
export type BlockTime = (blockNumber: bigint, blockHash: Hex) => Promise<Date>

/** Read the block header the receipt names. A different hash means the scan must retry. */
export function clientBlockTime(client: Pick<Client, 'getBlock'>): BlockTime {
  return async (blockNumber, blockHash) => {
    check(blockNumber >= 0n, 'Invalid payment link block number')
    check(/^0x[\da-f]{64}$/i.test(blockHash), 'Invalid payment link block hash')
    const block = await client.getBlock({ blockNumber })
    check(block.hash?.toLowerCase() === blockHash.toLowerCase(), 'Payment link block changed')
    return new Date(Number(block.timestamp) * 1000)
  }
}

export const memoTopic = encodeEventTopics({ abi: Abis.tip20, eventName: 'TransferWithMemo' })[0]!
const [transferTopic] = encodeEventTopics({ abi: Abis.tip20, eventName: 'Transfer' })
const memoBatchSize = 256

type Log = Receipt['logs'][number]
type Link = {
  id: string
  chain_id: string
  token: Address
  recipient: Address
  units: string
  memo: Hex
  expires_at: Date
}
type Transfer = { from: Address; to: Address; amount: bigint }

function transferOf(l: Log): Transfer {
  check(l.topics.length > 0, 'Missing transfer topics')
  const event = decodeEventLog({ abi: Abis.tip20, data: l.data, topics: l.topics, strict: true })
  const isTransfer = event.eventName === 'Transfer' || event.eventName === 'TransferWithMemo'
  check(isTransfer, 'Expected a transfer event')
  return event.args
}

/** For each log, the index of the nearest earlier log of `token` (or -1): one pass. */
function earlierTokenLogs(logs: readonly Log[], token: Address) {
  check(token.length === 42, 'Invalid token address')
  const earlier: number[] = []
  let last = -1

  for (const [i, l] of logs.entries()) {
    earlier.push(last)

    if (isAddressEqual(l.address, token)) last = i
  }

  check(earlier.length === logs.length, 'Earlier log index mismatch')
  return earlier
}

/**
 * The TIP-20 Transfer a TransferWithMemo describes: the nearest earlier log of the same token,
 * skipping only other emitters (a receive-policy guard may log between them). It must be a
 * Transfer from the same sender for the same amount, credited to the memo's recipient or held by
 * the guard. Anything else is ambiguous and never completes a link. Constant time per memo, so a
 * receipt of any size is matched in one linear pass and never stalls the scan.
 */
function pairedTransfer(logs: readonly Log[], at: number, earlier: readonly number[]) {
  check(at >= 0, 'Invalid memo log position')
  check(at < logs.length, 'Invalid memo log position')
  const memo = transferOf(logs[at]!)
  const l = logs[earlier[at]!]

  if (!l || l.topics[0] !== transferTopic) return null

  const t = transferOf(l)
  const credited =
    isAddressEqual(t.to, memo.to) || isAddressEqual(t.to, Addresses.receivePolicyGuard)
  return isAddressEqual(t.from, memo.from) && t.amount === memo.amount && credited
    ? { log: l, transfer: t }
    : null
}

/**
 * The outcome of a memo log addressed to the link's recipient. 'unmatched' exactly when no
 * Transfer pairs with it, as the schema requires. Checks `late` and `underpaid` before `held`
 * so a dust or late transfer blocked by receive policy cannot poison `paidOutcomes` (F3).
 */
function outcomeOf(
  link: Link,
  paired: ReturnType<typeof pairedTransfer>,
  at: Date,
  filled: boolean,
): LinkOutcome {
  check(Number.isFinite(+at), 'Invalid block timestamp')
  check(BigInt(link.units) > 0n, 'Invalid payment link units')

  if (!paired) return 'unmatched'

  const { to, amount } = paired.transfer
  const held = isAddressEqual(to, Addresses.receivePolicyGuard)

  // pairedTransfer credits only the memo's recipient or the guard; record() admits only links
  // whose recipient is the memo's recipient.
  if (!held) check(isAddressEqual(to, link.recipient), 'Paired transfer credits another wallet')

  if (+at > +link.expires_at) return 'late'

  if (amount < BigInt(link.units)) return 'underpaid'

  if (held) return 'held'

  if (amount > BigInt(link.units)) return 'overpaid'

  return filled ? 'duplicate' : 'filled'
}

async function loadMatchingLinks(
  tx: Sql,
  chainId: number,
  token: Address,
  uniqueMemos: readonly Hex[],
) {
  check(chainId > 0, 'Invalid payment link chain')
  check(uniqueMemos.length > 0, 'Empty memo batch')
  const links = new Map<Hex, Link>()

  for (let offset = 0; offset < uniqueMemos.length; offset += memoBatchSize) {
    const batch = uniqueMemos.slice(offset, offset + memoBatchSize)
    const { rows } = await tx.query<Link>(
      `SELECT id,chain_id::text,token,recipient,units::text,memo,expires_at FROM payment_links
      WHERE memo = ANY($1::text[]) AND chain_id=$2 AND token=$3 ORDER BY id`,
      [batch, chainId, token],
    )

    for (const row of rows) {
      check(Number(row.chain_id) === chainId, 'Payment link from another deployment')
      check(row.token === token, 'Payment link from another deployment')
      links.set(row.memo, row)
    }
  }

  return links
}

/**
 * Record finalized payment-link deliveries from one canonical receipt, inside the scanner's page
 * transaction, so a fill commits atomically with the cursor and the token activity it reads.
 * Deduplicates by (chain, tx, log index): a replayed receipt must reproduce the recorded facts.
 * A link is filled only by a successful receipt whose memo log pairs unambiguously with a TIP-20
 * Transfer of the exact amount to the link's recipient before expiry. Never refunds or deletes.
 */
export function linkMatcher(deployment: { chainId: number; token: Address }, time: BlockTime) {
  check(Number.isSafeInteger(deployment.chainId), 'Invalid link matcher chain')
  check(deployment.chainId > 0, 'Invalid link matcher chain')
  const token = deployment.token.toLowerCase() as Address

  return async function matchLinks(tx: Sql, r: Receipt) {
    if (r.status !== 'success') return

    const logs = [...r.logs].sort((a, b) => a.logIndex - b.logIndex)
    const memos = logs.flatMap((l, at) =>
      isAddressEqual(l.address, token) && l.topics[0] === memoTopic && l.topics[3]
        ? [{ at, memo: l.topics[3].toLowerCase() as Hex }]
        : [],
    )

    // No bound on memo logs: a valid receipt of any size must settle, or the scan would stop on
    // it. Only memos of this deployment's links cost a lookup, chunked in fixed batches.
    if (!memos.length) return

    const uniqueMemos = [...new Set(memos.map((m) => m.memo))]
    const links = await loadMatchingLinks(tx, deployment.chainId, token, uniqueMemos)

    if (!links.size) return

    const at = await time(r.blockNumber, r.blockHash)
    const earlier = earlierTokenLogs(logs, token)

    for (const { at: index, memo } of memos) {
      const link = links.get(memo)

      if (link) await record(tx, deployment, r, logs, earlier, index, link, at)
    }
  }
}

async function record(
  tx: Sql,
  deployment: { chainId: number; token: Address },
  r: Receipt,
  logs: readonly Log[],
  earlier: readonly number[],
  index: number,
  link: Link,
  at: Date,
) {
  check(index >= 0, 'Invalid memo log index')
  check(index < logs.length, 'Invalid memo log index')
  const memoLog = logs[index]!
  const memo = transferOf(memoLog)

  // A link's memo is public. Carried by a transfer to any other wallet, it is not a delivery to
  // this link: it neither fills the link nor puts it under review, and the scan continues.
  if (!isAddressEqual(memo.to, link.recipient)) return

  // The recipient moving its own balance gains nothing: a self-transfer is never a payment.
  if (isAddressEqual(memo.from, link.recipient)) return

  const paired = pairedTransfer(logs, index, earlier)
  const {
    rows: [prior],
  } = await tx.query(
    `SELECT EXISTS (SELECT FROM link_deliveries WHERE link_id=$1 AND outcome='filled') AS filled`,
    [link.id],
  )
  check(prior, 'Missing link fill query result')
  const outcome = outcomeOf(link, paired, at, prior.filled)
  const fact = [
    deployment.chainId,
    r.transactionHash,
    memoLog.logIndex,
    paired ? paired.log.logIndex : null,
    String(r.blockNumber),
    r.blockHash,
    at,
    deployment.token.toLowerCase(),
    memo.from.toLowerCase(),
    (paired?.transfer.to ?? memo.to).toLowerCase(),
    String(paired?.transfer.amount ?? memo.amount),
    link.id,
  ]
  const inserted = await tx.query(
    `INSERT INTO link_deliveries(chain_id,tx_hash,log_index,transfer_log_index,block_number,
    block_hash,block_time,token,sender,credited,units,link_id,outcome)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
    ON CONFLICT (chain_id,tx_hash,log_index) DO NOTHING RETURNING outcome`,
    [...fact, outcome],
  )

  if (inserted.rows.length) return

  // A replay of the same finalized receipt. Its recorded facts must be identical; the outcome
  // recorded first stands (a later duplicate check would otherwise see its own fill).
  const same = await tx.query(
    `SELECT FROM link_deliveries WHERE chain_id=$1 AND tx_hash=$2 AND log_index=$3
    AND transfer_log_index IS NOT DISTINCT FROM $4 AND block_number=$5 AND block_hash=$6
    AND block_time=$7 AND token=$8 AND sender=$9 AND credited=$10 AND units=$11 AND link_id=$12`,
    fact,
  )
  check(same.rows.length === 1, 'Conflicting payment link delivery')
}
