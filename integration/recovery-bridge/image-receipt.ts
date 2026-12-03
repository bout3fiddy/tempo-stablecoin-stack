import { encodeEventTopics, keccak256, toHex, type Address, type Hex } from 'viem'
import { Abis, Addresses } from 'viem/tempo'
import { system } from '../../shared/runtime/index.ts'

export const fixtureGenesis = toHex(0xab, { size: 32 })

// A finalized external observation of the bytes actually dispatched by the native worker.
export function finalBlock(
  bytes: Hex,
  genesis: Hex,
  wallet: Address,
  token: Address,
  payer: Address,
  height = 1n,
  event?: { address: Address; topics: readonly (Hex | Hex[] | null)[]; data: Hex },
  time = Math.floor(system.clock.now() / 1000),
) {
  const hash = keccak256(bytes)
  const blockHash = keccak256(hash)
  const topics = encodeEventTopics({
    abi: Abis.tip20,
    eventName: 'Transfer',
    args: { from: payer, to: Addresses.feeManager },
  })
  const bits = Buffer.alloc(256)

  for (const value of [token, ...topics, ...(event ? [event.address, ...event.topics] : [])]) {
    const digest = Buffer.from(keccak256(value as Hex).slice(2), 'hex')

    for (const offset of [0, 2, 4]) {
      const bit = digest.readUInt16BE(offset) % 2048
      bits[255 - (bit >> 3)]! |= 1 << (bit % 8)
    }
  }

  const logsBloom = toHex(bits)
  const receipt = {
    transactionHash: hash,
    blockHash,
    blockNumber: toHex(height),
    transactionIndex: '0x0',
    feePayer: payer,
    feeToken: token,
    from: wallet,
    type: '0x76',
    gasUsed: '0x1',
    effectiveGasPrice: '0x1',
    status: '0x1',
    logsBloom,
    logs: [
      {
        address: token,
        topics,
        data: toHex(1, { size: 32 }),
        blockHash,
        blockNumber: toHex(height),
        transactionIndex: '0x0',
        transactionHash: hash,
        logIndex: '0x0',
        removed: false,
      },
    ],
  }

  if (event)
    receipt.logs.push({
      ...receipt.logs[0]!,
      ...event,
      topics: [...event.topics] as typeof topics,
      logIndex: '0x1',
    })

  return {
    receipt,
    block: {
      hash: blockHash,
      number: toHex(height),
      parentHash: genesis,
      logsBloom,
      timestamp: toHex(time),
      transactions: [hash],
      baseFeePerGas: '0x1',
    },
  }
}
