// The pool funding broker over real components: its policy, journal and state machine, the
// production wire contract, capability client and host relay, and a PostgreSQL (or PGlite)
// record store with the same all-or-nothing conditional writes the DynamoDB store makes. Only
// the chain, KMS and the testnet faucet are controlled. The controlled chain decodes the signed
// Tempo bytes it is sent, checks their signer, nonce and expiry, includes them with real event
// logs, and finalizes blocks as its clock advances; the KMS stand-in signs digests with the
// float key nondeterministically and returns either half of s, as KMS does.
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Secp256k1, Signature } from 'ox'
import { TxEnvelopeTempo } from 'ox/tempo'
import {
  encodeAbiParameters,
  encodeEventTopics,
  isAddressEqual,
  keccak256,
  toHex,
  type Address,
  type Hex,
} from 'viem'
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts'
import { Abis } from 'viem/tempo'
import type { Database } from '../../db/index.ts'
import { hostPoolFunding, readRelayAnswer, relayInvoke } from '../../deploy/pool-broker/client.ts'
import { serveRelay, writeRelayPin } from '../../deploy/pool-broker/relay.ts'
import {
  poolFundingCapability,
  type PoolFundingPort,
} from '../../server/pool-funding/capability.ts'
import { BrokerRefusedInvoke, type BrokerInvoke } from '../../server/pool-funding/contract.ts'
import { testDatabase } from '../../db/test-database.ts'
import { poolBroker, type BrokerChain } from '../../server/pool-funding/broker.ts'
import { brokerJournal, type RecordStore } from '../../server/pool-funding/journal.ts'
import {
  bindFloat,
  manifestPins,
  mintUnits,
  type BrokerPins,
  type MintReceipt,
  type ReceiptLog,
} from '../../server/pool-funding/terms.ts'

export const manifestBytes = readFileSync(
  new URL('../../chain/manifests/moderato.json', import.meta.url),
)
export const manifestDigest = createHash('sha256').update(manifestBytes).digest('hex')

const genesis = 1_800_000_000
const curveOrder = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n

export type Faults = {
  kms: 'ok' | 'fail' | 'lose-reply' | 'wrong-key'
  send: 'ok' | 'fail-before' | 'fail-after'
  faucet: 'ok' | 'fail' | 'lose-reply'
  inclusion: 'mint' | 'revert' | 'wrong-recipient'
}

type State = { block: bigint; nonce: number; balance: bigint; shares: bigint; supply: bigint }

/**
 * The controlled outside world of one property run. `seconds` is the wall clock every broker
 * instance reads and the chain's head time (one block per second). Counters record what reached
 * KMS, the network and the faucet, so a run can prove nothing happened twice: `sendCalls` holds
 * every send invocation, whatever its fault, and `sent` the bytes the node actually received.
 */
export function controlledWorld(options: { floatBalance?: bigint; finalityLag?: number } = {}) {
  const floatKey = generatePrivateKey()
  const pins = bindFloat(manifestPins(manifestBytes, manifestDigest), privateKeyToAddress(floatKey))
  const world = {
    pins,
    floatKey,
    seconds: genesis + 1_000,
    finalityLag: options.finalityLag ?? 0,
    chainId: 42431,
    codeHash: pins.codeHash as Hex,
    poolId: pins.poolId as Hex,
    baseFee: 10_000_000_000n,
    tip: 1_000_000_000n,
    gasEstimate: 200_000n,
    liquidity: 49_990n,
    feeUnits: 4_000n,
    faucetGrant: 1_000_000n,
    faults: { kms: 'ok', send: 'ok', faucet: 'ok', inclusion: 'mint' } as Faults,
    history: [
      {
        block: 0n,
        nonce: 0,
        balance: options.floatBalance ?? 10_000_000n,
        shares: 12_499_000n,
        supply: 12_500_000n,
      },
    ] as State[],
    mempool: new Map<Hex, Hex>(),
    included: new Map<Hex, MintReceipt>(),
    signatures: 0,
    sent: [] as Hex[],
    sendCalls: [] as { bytes: Hex; fault: Faults['send']; at: number }[],
    faucetCalls: [] as { account: Address; at: number }[],
  }

  const latest = () => BigInt(world.seconds - genesis)
  const finalized = () => latest() - BigInt(world.finalityLag)
  const hashOf = (block: bigint) => keccak256(toHex(block, { size: 32 }))
  const at = (block: bigint) => world.history.filter((s) => s.block <= block).at(-1)!

  function change(update: (s: State) => Partial<State>) {
    const block = latest()
    const last = world.history.at(-1)!
    const next = { ...last, ...update(last), block }

    if (last.block === block) world.history[world.history.length - 1] = next
    else world.history.push(next)
  }

  const chain: BrokerChain = {
    chainId: async () => world.chainId,
    finalized: async () => ({
      number: finalized(),
      hash: hashOf(finalized()),
      timestamp: genesis + Number(finalized()),
    }),
    blockHash: async (n) => (n <= latest() ? hashOf(n) : null),
    pool: async (block) => ({
      codeHash: world.codeHash,
      poolId: world.poolId,
      treasuryShares: at(block).shares,
      totalShares: at(block).supply,
    }),
    float: async (block) => ({
      nonce: at(block).nonce,
      pendingNonce: at(latest()).nonce + world.mempool.size,
      balance: at(block).balance,
    }),
    fees: async () => ({ baseFeePerGas: world.baseFee, priorityFeePerGas: world.tip }),
    simulate: async () => ({ gas: world.gasEstimate, liquidity: world.liquidity }),
    async send(bytes) {
      world.sendCalls.push({ bytes, fault: world.faults.send, at: world.seconds })

      if (world.faults.send === 'fail-before') throw new Error('connection refused')

      const tx = TxEnvelopeTempo.deserialize(bytes as `0x76${string}`)
      const signer = Secp256k1.recoverAddress({
        payload: TxEnvelopeTempo.getSignPayload(tx),
        signature: (tx.signature as { signature: Signature.Signature<true> }).signature,
      })

      if (!isAddressEqual(signer, pins.float)) throw new Error('invalid signer')

      if (Number(tx.nonce) !== at(latest()).nonce) throw new Error('nonce too low')

      if (Number(tx.validBefore) <= world.seconds) throw new Error('transaction expired')

      world.sent.push(bytes)
      world.mempool.set(keccak256(bytes), bytes)

      if (world.faults.send === 'fail-after') throw new Error('connection reset after write')
    },
    receipt: async (hash) => world.included.get(hash) ?? null,
    evidence: async (block) => ({
      lpBefore: at(block - 1n).shares,
      lpAfter: at(block).shares,
      floatNonceAfter: at(block).nonce,
    }),
  }

  /** Includes every pending, unexpired float transaction in the current block. */
  function mine() {
    const block = latest()

    for (const [hash, bytes] of world.mempool) {
      world.mempool.delete(hash)
      const tx = TxEnvelopeTempo.deserialize(bytes as `0x76${string}`)

      if (Number(tx.validBefore) <= world.seconds) continue

      const reverted = world.faults.inclusion === 'revert'
      const recipient = world.faults.inclusion === 'wrong-recipient' ? pins.float : pins.treasury
      const logs = [
        transfer(pins, hash, block, world.feeUnits),
        ...(reverted
          ? []
          : [
              transfer(pins, hash, block, mintUnits),
              mintLog(pins, hash, block, recipient, world.liquidity),
            ]),
      ]
      world.included.set(hash, {
        transactionHash: hash,
        blockNumber: block,
        blockHash: hashOf(block),
        status: reverted ? 'reverted' : 'success',
        from: pins.float,
        feeToken: pins.validatorToken,
        logs: logs.map((l, logIndex) => ({ ...l, logIndex })),
      })
      const credited = !reverted && recipient === pins.treasury ? world.liquidity : 0n
      change((s) => ({
        nonce: s.nonce + 1,
        balance: s.balance - world.feeUnits - (reverted ? 0n : mintUnits),
        shares: s.shares + credited,
        supply: s.supply + (reverted ? 0n : world.liquidity),
      }))
    }
  }

  /** Signs digests with the float key (or another key), counting every signature made. */
  async function kms(digest: Uint8Array) {
    if (world.faults.kms === 'fail') throw new Error('KMS unavailable')

    const privateKey = world.faults.kms === 'wrong-key' ? generatePrivateKey() : floatKey
    const signed = Secp256k1.sign({ privateKey, payload: digest, extraEntropy: true })
    world.signatures++
    const s =
      world.signatures % 2 === 1 ? toHex(curveOrder - BigInt(signed.s), { size: 32 }) : signed.s
    const der = Signature.toDerBytes({ r: signed.r, s })

    if (world.faults.kms === 'lose-reply') throw new Error('KMS reply lost')

    return der
  }

  async function faucet(account: Address) {
    world.faucetCalls.push({ account, at: world.seconds })

    if (world.faults.faucet === 'fail') throw new Error('faucet timeout')

    change((s) => ({ balance: s.balance + world.faucetGrant }))

    if (world.faults.faucet === 'lose-reply') throw new Error('faucet reply lost after granting')

    return [keccak256(toHex(`faucet ${world.faucetCalls.length}`))]
  }

  return {
    world,
    pins,
    chain,
    mine,
    kms,
    faucet,
    advance: (seconds: number) => void (world.seconds += seconds),
    floatState: () => at(latest()),

    /** The float's nonce moves without any transaction the broker stored. */
    moveNonce: () => change((s) => ({ nonce: s.nonce + 1 })),
  }
}

export type World = ReturnType<typeof controlledWorld>

function transfer(pins: BrokerPins, hash: Hex, block: bigint, amount: bigint) {
  return log(pins.validatorToken, hash, block, {
    topics: encodeEventTopics({
      abi: Abis.tip20,
      eventName: 'Transfer',
      args: { from: pins.float, to: pins.feeManager },
    }),
    data: encodeAbiParameters([{ type: 'uint256' }], [amount]),
  })
}

function mintLog(pins: BrokerPins, hash: Hex, block: bigint, to: Address, liquidity: bigint) {
  return log(pins.feeManager, hash, block, {
    topics: encodeEventTopics({
      abi: Abis.feeAmm,
      eventName: 'Mint',
      args: { to, userToken: pins.token, validatorToken: pins.validatorToken },
    }),
    data: encodeAbiParameters(
      [{ type: 'address' }, { type: 'uint256' }, { type: 'uint256' }],
      [pins.float, mintUnits, liquidity],
    ),
  })
}

function log(
  address: Address,
  hash: Hex,
  block: bigint,
  body: { topics: readonly (Hex | Hex[] | null)[]; data: Hex },
): Omit<ReceiptLog, 'logIndex'> {
  return {
    address,
    topics: body.topics as Hex[],
    data: body.data,
    transactionHash: hash,
    blockHash: keccak256(toHex(block, { size: 32 })),
    removed: false,
  }
}

// ---------------------------------------------------------------- the record store

let shared: Promise<{ db: Database; close: () => Promise<void> }> | null = null

/** One migrated test database for the file; each property run uses its own key namespace. */
export async function database() {
  shared ??= testDatabase().then(async (opened) => {
    await opened.db.transaction((tx) =>
      tx.exec(`CREATE TABLE IF NOT EXISTS pool_broker_records (
        key text PRIMARY KEY,
        version integer NOT NULL CHECK (version > 0),
        body text NOT NULL)`),
    )
    return opened
  })
  return (await shared).db
}

export async function closeDatabase() {
  if (shared) await (await shared).close()
}

class Conflict extends Error {}

/**
 * The journal's records in PostgreSQL: every write in one transaction, each conditional on the
 * stored version, rolled back entirely when any condition fails. Concurrent writers serialize
 * on the row locks exactly as conditional DynamoDB transactions refuse each other.
 */
export function postgresRecords(db: Database, namespace: string): RecordStore {
  const scoped = (key: string) => `${namespace}/${key}`
  return {
    async read(keys) {
      const rows = await db.transaction(async (tx) => {
        const result = await tx.query<{ key: string; version: number; body: string }>(
          'SELECT key, version, body FROM pool_broker_records WHERE key = ANY($1)',
          [keys.map(scoped)],
        )
        return result.rows
      })
      return new Map(
        rows.map((r) => [r.key.slice(namespace.length + 1), { version: r.version, body: r.body }]),
      )
    },

    async write(entries) {
      try {
        await db.transaction(async (tx) => {
          for (const entry of entries) {
            const { rows } =
              entry.expected === 0
                ? await tx.query(
                    `INSERT INTO pool_broker_records VALUES ($1, 1, $2)
                    ON CONFLICT (key) DO NOTHING RETURNING key`,
                    [scoped(entry.key), entry.body],
                  )
                : await tx.query(
                    `UPDATE pool_broker_records SET version = version + 1, body = $3
                    WHERE key = $1 AND version = $2 RETURNING key`,
                    [scoped(entry.key), entry.expected, entry.body],
                  )

            if (rows.length !== 1) throw new Conflict()
          }
        })
        return true
      } catch (error) {
        if (error instanceof Conflict) return false

        throw error
      }
    },
  }
}

/**
 * A store whose numbered writes lose their acknowledgement: the write commits, then the caller
 * sees an error, as after a timeout. `crashBefore` writes fail without committing.
 */
export function faultyStore(
  store: RecordStore,
  faults: { lostAcks?: ReadonlySet<number>; crashBefore?: ReadonlySet<number> },
) {
  let writes = 0
  const wrapped: RecordStore = {
    read: (keys) => store.read(keys),
    async write(entries) {
      const n = writes++

      if (faults.crashBefore?.has(n)) throw new Error('crashed before the write')

      const ok = await store.write(entries)

      if (faults.lostAcks?.has(n)) throw new Error('acknowledgement lost')

      return ok
    },
  }
  return wrapped
}

/** A fresh broker instance, as a new Lambda execution environment would build it. */
export function brokerFor(w: World, store: RecordStore) {
  return poolBroker({
    pins: w.pins,
    journal: brokerJournal(store),
    chain: w.chain,
    sign: w.kms,
    faucet: w.faucet,
    now: () => w.world.seconds,
  })
}

/**
 * A socket path in a new private directory, removed by `cleanup`. Unix socket paths are limited
 * to about 100 bytes. Use a short, atomic mode-0700 directory even when TMPDIR is nested.
 */
export function socketPath() {
  const dir = mkdtempSync('/tmp/demousd-pool-')

  return {
    path: join(dir, 'relay.sock'),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

/** Only a sandbox that forbids Unix sockets sets this; acceptance runs use the real socket. */
export const inProcess = process.env.POOL_BROKER_TEST_TRANSPORT === 'in-process'

/**
 * The host relay as deploy.sh runs it, on a private Unix socket, and the app's BrokerInvoke for
 * it. In-process, the same relay handler and answer reading run without the socket; a closed
 * relay refuses like a stopped one.
 */
export async function hostRelay(handler: (line: string) => Promise<string>) {
  if (inProcess) {
    let open = true
    const invoke: BrokerInvoke = async (payload) => {
      if (!open) throw new BrokerRefusedInvoke('The pool broker relay is not running')

      return readRelayAnswer(await handler(payload))
    }
    return { invoke, close: async () => void (open = false) }
  }

  const socket = socketPath()
  const server = serveRelay(socket.path, handler)
  await once(server, 'listening')
  return {
    invoke: relayInvoke(socket.path),
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      socket.cleanup()
    },
  }
}

/**
 * The relay as the hosted app meets it: the production relay on a private socket with its pinned
 * relay.json beside it, and the production `hostPoolFunding` port reading that directory, with
 * `now` (milliseconds) for its availability cache. `pin` rewrites relay.json (another manifest
 * makes the pool unavailable); `stop` closes the relay and removes its files as the unit does.
 * In-process, the same handler and capability run without the socket, and availability is
 * whether the relay is up with this manifest pinned.
 */
export async function hostedPool(
  handler: (line: string) => Promise<string>,
  now: () => number,
): Promise<{
  port: PoolFundingPort
  pin: (manifestSha256: string) => void
  stop: () => Promise<void>
}> {
  const pinned = (manifestSha256: string) => ({
    function: 'demousd-test-pool-broker',
    version: '1',
    region: 'eu-north-1',
    manifestSha256,
  })

  if (inProcess) {
    let pinnedDigest: string | null = manifestDigest
    const relay = await hostRelay(handler)
    const capability = poolFundingCapability(relay.invoke)
    return {
      port: { ...capability, available: async () => pinnedDigest === manifestDigest },
      pin: (digest) => void (pinnedDigest = digest),
      stop: async () => {
        pinnedDigest = null
        await relay.close()
      },
    }
  }

  const socket = socketPath()
  const server = serveRelay(socket.path, handler)
  await once(server, 'listening')
  writeRelayPin(socket.path, pinned(manifestDigest))
  let open = true
  return {
    port: hostPoolFunding(manifestBytes, { directory: dirname(socket.path), now }),
    pin: (digest) => void writeRelayPin(socket.path, pinned(digest)),
    stop: async () => {
      if (!open) return

      open = false
      await new Promise<void>((resolve) => server.close(() => resolve()))
      socket.cleanup()
    },
  }
}

/** The lane as journaled; null before the first request. */
export async function laneOf(store: RecordStore) {
  const found = await brokerJournal(store).read('00000000-0000-4000-8000-000000000000')
  return found.lane?.value ?? null
}
