// Random transaction workloads against the simulated chain, for the properties in chain.test.ts
// and the mutation checks in mutants.test.ts. Every key, address and choice is derived from the
// command list and the seed, so a run replays exactly.
import fc from 'fast-check'
import { Secp256k1 } from 'ox'
import { SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import {
  encodeFunctionData,
  keccak256,
  stringToHex,
  type Address,
  type Hex,
} from 'viem'
import { privateKeyToAddress } from 'viem/accounts'
import { Abis, Addresses } from 'viem/tempo'
import { controllerAbi, operationRef } from '../../chain/protocol.ts'
import { simulatedChain, type Faults, type Mutant, type Timing } from './chain.ts'
import { advance, manualClock, seeded } from './harness.ts'
import type { Network, Pool } from './model.ts'
import { Oracle, type Property } from './oracle.ts'

export const start = 1_800_000_000_000
export const genesis = 44_920_385n
const privateKey = (label: string) => keccak256(stringToHex(`sim/chain ${label}`))
export const keys = {
  issuer: privateKey('issuer'),
  sponsor: privateKey('sponsor'),
  holders: [0, 1, 2].map((i) => privateKey(`holder ${i}`)),
}
const lower = (a: string) => a.toLowerCase() as Address
export const accounts = {
  issuer: lower(privateKeyToAddress(keys.issuer)),
  sponsor: lower(privateKeyToAddress(keys.sponsor)),
  holders: keys.holders.map((k) => lower(privateKeyToAddress(k))),
  admin: lower('0x2dc25c41568b8E96d3C8fF9C36D135786058F2Fe'),
}
export const demousd = lower('0x20C00000000000000000000052022F946A971C46')
export const pathUsd = lower(Addresses.pathUsd)
export const controller = lower('0x3B77CFEaEb8A35269FB60B4f2aB9e8b0E3027b9B')
export const validators = [
  lower('0x47486acd9dc2f4dd34bd6ce5cae681a189c9a673'),
  lower('0x739b70954256e9160f389040594ee97a22e7b089'),
]
export const issuerLane = 2n
export const userLane = 1n

export const network: Network = {
  chainId: 42431,
  tokens: [
    {
      address: demousd,
      name: 'demousd',
      symbol: 'demousd',
      currency: 'USD',
      decimals: 6,
      quoteToken: pathUsd,
      supplyCap: 2n ** 128n - 1n,

      // Stockholm's compound policy: senders checked against the recovery blocklist only.
      transferPolicyId: 3n,
    },
    {
      address: pathUsd,
      name: 'pathUSD',
      symbol: 'pathUSD',
      currency: 'USD',
      decimals: 6,
      quoteToken: '0x0000000000000000000000000000000000000000',
      supplyCap: 2n ** 128n - 1n,
      transferPolicyId: 1n,
    },
  ],
  controller: { address: controller, token: demousd, admin: accounts.admin, issuer: accounts.issuer },
  validators: validators.map((address) => ({ address, token: pathUsd })),
}

export const alloc = [
  { token: pathUsd, owner: accounts.issuer, units: 1_000_000_000n },
  { token: pathUsd, owner: lower(Addresses.feeManager), units: 25_000_000n },
  { token: demousd, owner: accounts.sponsor, units: 50_000_000n },
  ...accounts.holders.map((owner) => ({ token: demousd, owner, units: 20_000_000n })),
]
export const pools: Pool[] = [
  {
    user: demousd,
    validator: pathUsd,
    reserveUser: 0n,
    reserveValidator: 25_000_000n,
    lpSupply: 12_500_000n,
  },
]

export type Command =
  | { kind: 'tick'; ms: number }
  | {
      kind: 'mint'
      holder: number
      cents: number
      ref: number
      sync: boolean
      fresh: boolean
      ttl: number
    }
  | {
      kind: 'transfer'
      from: number
      to: number
      units: number
      sponsored: boolean
      sync: boolean
      fresh: boolean
      ttl: number
    }
  | {
      kind: 'redeem'
      holder: number
      cents: number
      ref: number
      sponsored: boolean
      sync: boolean
      fresh: boolean
      ttl: number
    }
  | { kind: 'resend'; pick: number; sync: boolean }

const holder = fc.integer({ min: 0, max: 2 })
const shared = { sync: fc.boolean(), fresh: fc.boolean(), ttl: fc.integer({ min: 2, max: 60 }) }

export const command: fc.Arbitrary<Command> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant('tick' as const),
      ms: fc.integer({ min: 0, max: 3_000 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('mint' as const),
      holder,
      cents: fc.integer({ min: 0, max: 300 }),
      ref: fc.integer({ min: 0, max: 5 }),
      ...shared,
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('transfer' as const),
      from: holder,
      to: holder,
      units: fc.integer({ min: 1, max: 30_000_000 }),
      sponsored: fc.boolean(),
      ...shared,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('redeem' as const),
      holder,
      cents: fc.integer({ min: 0, max: 300 }),
      ref: fc.integer({ min: 0, max: 3 }),
      sponsored: fc.boolean(),
      ...shared,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('resend' as const),
      pick: fc.nat(),
      sync: fc.boolean(),
    }),
  },
)

const rate = fc.constantFrom(0, 0, 0.05, 0.2, 0.5)
export const faults: fc.Arbitrary<Partial<Faults>> = fc.record({
  rpcError: rate,
  slow: rate,
  slowMs: fc.integer({ min: 0, max: 5_000 }),
  drop: rate,
  duplicate: rate,
  reorder: rate,
  ambiguousSync: rate,
  redeliver: rate,
  finalityStall: rate,
  syncUnsupported: fc.constantFrom(false, false, false, true),
})
export const timing: fc.Arbitrary<Partial<Timing>> = fc.record({
  finalityLag: fc.integer({ min: 0, max: 4 }),
  inclusionDelayMs: fc.integer({ min: 0, max: 2_000 }),
  blockJitterMs: fc.integer({ min: 0, max: 400 }),
  latencyMs: fc.integer({ min: 0, max: 300 }).map((hi) => [0, hi] as const),
})

export interface Scenario {
  seed: number
  faults: Partial<Faults>
  timing: Partial<Timing>
  commands: Command[]
}

export const scenario: fc.Arbitrary<Scenario> = fc.record({
  seed: fc.integer(),
  faults,
  timing,
  commands: fc.array(command, { minLength: 4, maxLength: 60 }),
})

// Mint-heavy runs where the network and the client both repeat submissions.
export const duplicates: fc.Arbitrary<Scenario> = fc.record({
  seed: fc.integer(),
  faults: fc.record({
    duplicate: fc.constantFrom(0.5, 1),
    redeliver: fc.constantFrom(0.5, 1),
    ambiguousSync: fc.constantFrom(0, 0.5),
    drop: fc.constantFrom(0, 0.2),
  }),
  timing: fc.record({ inclusionDelayMs: fc.integer({ min: 0, max: 1_500 }) }),
  commands: fc.array(
    fc.oneof(
      command.filter((c) => c.kind === 'mint' || c.kind === 'tick'),
      fc.record({ kind: fc.constant('resend' as const), pick: fc.nat(), sync: fc.boolean() }),
    ),
    { minLength: 4, maxLength: 40 },
  ),
})

const gas = 1_000_000n
const maxFeePerGas = 1_200_000_001n

/** Signs one Tempo envelope; a sponsored one also carries the sponsor's fee payer signature. */
export function sign(
  key: Hex,
  calls: { to: Address; data: Hex }[],
  lane: { nonceKey: bigint; nonce: bigint },
  feeToken: Address,
  validBefore: number,
  sponsor?: Hex,
): Hex {
  const env = TxEnvelopeTempo.from({
    chainId: network.chainId,
    calls,
    nonceKey: lane.nonceKey,
    nonce: lane.nonce,
    gas,
    maxFeePerGas,
    maxPriorityFeePerGas: 1n,
    feeToken,
    validBefore,
    ...(sponsor ? { feePayerSignature: null } : {}),
  })
  const signature = SignatureEnvelope.from(
    Secp256k1.sign({ privateKey: key, payload: TxEnvelopeTempo.getSignPayload(env) }),
  )

  if (!sponsor) return TxEnvelopeTempo.serialize(env, { signature })

  const sender = privateKeyToAddress(key)
  const feePayerSignature = Secp256k1.sign({
    privateKey: sponsor,
    payload: TxEnvelopeTempo.getFeePayerSignPayload(env, { sender }),
  })
  return TxEnvelopeTempo.serialize({ ...env, feePayerSignature }, { signature })
}

export const refOf = (kind: 'deposit' | 'redemption', n: number) =>
  operationRef(controller, kind, `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`)

const tip20 = (functionName: string, args: readonly unknown[]) =>
  encodeFunctionData({ abi: Abis.tip20, functionName, args } as never)

export interface Run {
  chain: ReturnType<typeof simulatedChain>
  oracle: Oracle
  sent: Hex[]
}

/** Runs one scenario, observing after every command, then heals and drains for liveness. */
export async function run(
  s: Scenario,
  checks: ReadonlySet<Property>,
  mutant?: Mutant,
): Promise<Run> {
  const clock = manualClock(start)
  const chain = simulatedChain({
    network,
    clock,
    random: seeded(s.seed),
    genesis,
    alloc,
    pools,
    nonces: [{ account: accounts.issuer, nonceKey: issuerLane, nonce: 5n }],
    timing: s.timing,
    faults: s.faults,
    mutant,
  })
  const lanes = [
    { account: accounts.issuer, nonceKey: issuerLane },
    ...accounts.holders.map((account) => ({ account, nonceKey: userLane })),
  ]
  const oracle = new Oracle(chain, checks, lanes, alloc)
  const next = new Map<string, bigint>()
  const sent: Hex[] = []
  const answers: Promise<unknown>[] = []

  const nonce = (account: Address, nonceKey: bigint, fresh: boolean) => {
    const k = `${account}:${nonceKey}`
    const n = fresh || !next.has(k) ? chain.inspect.world().nonce(account, nonceKey) : next.get(k)!
    next.set(k, n + 1n)
    return { nonceKey, nonce: n }
  }
  const expiry = (ttl: number) =>
    Math.floor(chain.inspect.block(chain.inspect.latest())!.timestampMs / 1000) + ttl
  const submit = (raw: Hex, sync: boolean) => {
    sent.push(raw)
    answers.push(
      chain.provider
        .request({
          method: sync ? 'eth_sendRawTransactionSync' : 'eth_sendRawTransaction',
          params: sync ? [raw, 2_000] : [raw],
        })
        .catch(() => null),
    )
  }

  for (const c of s.commands) {
    switch (c.kind) {
      case 'tick':
        await advance(chain, clock, c.ms)
        break
      case 'mint': {
        const units = BigInt(c.cents) * 10_000n
        const data = encodeFunctionData({
          abi: controllerAbi,
          functionName: 'mint',
          args: [refOf('deposit', c.ref), accounts.holders[c.holder]!, units],
        })
        submit(
          sign(
            keys.issuer,
            [{ to: controller, data }],
            nonce(accounts.issuer, issuerLane, c.fresh),
            pathUsd,
            expiry(c.ttl),
          ),
          c.sync,
        )
        break
      }
      case 'transfer': {
        const key = keys.holders[c.from]!
        const data = tip20('transfer', [accounts.holders[c.to]!, BigInt(c.units)])
        submit(
          sign(
            key,
            [{ to: demousd, data }],
            nonce(accounts.holders[c.from]!, userLane, c.fresh),
            demousd,
            expiry(c.ttl),
            c.sponsored ? keys.sponsor : undefined,
          ),
          c.sync,
        )
        break
      }
      case 'redeem': {
        const units = BigInt(c.cents) * 10_000n
        const ref = refOf('redemption', c.ref)
        const calls = [
          { to: demousd, data: tip20('approve', [controller, units]) },
          {
            to: controller,
            data: encodeFunctionData({
              abi: controllerAbi,
              functionName: 'redeem',
              args: [ref, units],
            }),
          },
        ]
        submit(
          sign(
            keys.holders[c.holder]!,
            calls,
            nonce(accounts.holders[c.holder]!, userLane, c.fresh),
            demousd,
            expiry(c.ttl),
            c.sponsored ? keys.sponsor : undefined,
          ),
          c.sync,
        )
        break
      }
      case 'resend':
        if (sent.length) submit(sent[c.pick % sent.length]!, c.sync)
    }

    oracle.observe(sent)
  }

  // Liveness after healing: every request is answered and the mempool drains or expires.
  chain.heal()

  for (let i = 0; i < 70 && (chain.inFlight() || chain.inspect.mempool().length); i++) {
    await advance(chain, clock, 1_000)
    oracle.observe(sent)
  }

  if (chain.inFlight() || chain.inspect.mempool().length)
    throw new Error('liveness: requests or transactions outstanding after healing')

  await advance(chain, clock, 5 * 550)
  oracle.observe(sent)
  await Promise.all(answers)
  oracle.final(sent)
  return { chain, oracle, sent }
}
