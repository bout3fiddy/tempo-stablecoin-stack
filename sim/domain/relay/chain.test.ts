// Properties of the relay's chain formatting (server/relay/chain.ts) and of the sponsored send
// (server/submission/broadcast.ts), migrated from the example tests deleted earlier
// (S8). Production viem actions and formatters run unmodified over a scripted
// transport whose every answer is generated: the head block, fees, nonce lane, receive policy,
// batch output and gas estimate, one injected fault, and each answer of a sync send.
import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import {
  createClient,
  custom,
  decodeFunctionData,
  getAddress,
  numberToHex,
  toHex,
  type Address,
  type Hex,
} from 'viem'
import { tempoTestnet } from 'viem/chains'
import { Abis, Addresses } from 'viem/tempo'
import { outgoingPaused } from '../../../shared/protocol/fee-payment.ts'
import {
  fixture,
  handoff,
  owner,
  policy,
  unsigned,
} from '../../../server/relay/fixture.test-support.ts'
import { chainChecks, type Treasury } from '../../../server/relay/chain.ts'
import { actionCalls, BlockedSender, type Operation } from '../../../server/relay/prepare.ts'
import { operationRef } from '../../../shared/protocol/reference.ts'
import {
  broadcastOne,
  rawNetwork,
  settlement,
  type FinalizedEvidence,
  type Outcome,
} from '../../../server/submission/broadcast.ts'
import type { Attempt } from '../../../server/submission/outbox.ts'
import { runs } from '../../budget.ts'
import { feeUnits, tokenUnits } from '../../../shared/units.ts'

const addressArb = fc
  .uint8Array({ minLength: 20, maxLength: 20 })
  .map((b) => toHex(b) as Address)
  .filter((a) => BigInt(a) !== 0n)
const hashArb = fc.uint8Array({ minLength: 32, maxLength: 32 }).map((b) => toHex(b))
const word = (n: bigint | number) => numberToHex(n, { size: 32 })

const treasury: Treasury = {
  batchSimulationVerified: true,
  validatorToken: '0x0000000000000000000000000000000000000777',
  validators: ['0x0000000000000000000000000000000000000778'],
  issuer: '0x0000000000000000000000000000000000000779',
  issuerMinimumUnits: feeUnits(1n),
}

// --------------------------------------------------------------------------- configuration

test('chain checks start only against a verified testnet RPC and sane treasury settings', () => {
  fc.assert(
    fc.property(
      fc.boolean(),
      fc.integer({ min: 0, max: 40 }),
      fc.bigInt({ min: -2n, max: 3n }),
      fc.boolean(),
      (verified, validators, minimum, testnet) => {
        const client = createClient({
          chain: { ...tempoTestnet, testnet },
          transport: custom({ request: async () => assert.fail('no RPC at construction') }),
        })
        const settings: Treasury = {
          ...treasury,
          batchSimulationVerified: verified,
          validators: Array.from({ length: validators }, () => treasury.validators[0]!),
          issuerMinimumUnits: feeUnits(minimum),
        }
        const valid = verified && validators >= 1 && validators <= 32 && minimum > 0n && testnet
        const build = () => chainChecks(client as never, policy, settings)

        if (valid) assert.doesNotThrow(build)
        else assert.throws(build)
      },
    ),
    { seed: 0x7e1b01, numRuns: runs(40, 1000) },
  )
})

// --------------------------------------------------------------------------- quotes

const faults = [
  'none',
  'chain mismatch',
  'held route',
  'paused sender',
  'reverted call',
  'reverted estimate',
  'uncertain output',
  'invalid estimate',
  'over the gas cap',
  'reorg',
] as const
type Fault = (typeof faults)[number]

const chainArb = fc.record({
  kind: fc.constantFrom<'transfer' | 'redemption'>('transfer', 'redemption'),
  id: fc.uuid({ version: 4 }),
  cents: fc.integer({ min: 1, max: 10_000 }),
  recipient: addressArb,
  payer: addressArb,
  block: fc.bigInt({ min: 1n, max: 2n ** 40n }),
  hash: hashArb,
  timestamp: fc.integer({ min: 1, max: 2 ** 32 - 1 - policy.quoteSeconds }),
  baseFee: fc.bigInt({ min: 0n, max: 10n ** 12n }),
  tip: fc.bigInt({ min: 0n, max: 10n ** 9n }),
  nonce: fc.bigInt({ min: 0n, max: 2n ** 40n }),
  // demoUSD's transfer policy: 1 allows all, anything else is Stockholm's compound policy.
  transferPolicy: fc.bigInt({ min: 1n, max: 2n ** 64n - 1n }),
  // The node's estimate: below the cap after the relay's allowance and headroom.
  estimate: fc.bigInt({ min: 1n, max: (policy.gasLimit * 100n) / 110n - 5_000n }),
  fault: fc.constantFrom<Fault>(...faults),
  // What a fault answers with.
  otherChain: fc.integer({ min: 1, max: 2 ** 31 }).filter((n) => n !== policy.chainId),
  held: fc.oneof(
    fc.record({ authorized: fc.constant(false), reason: fc.integer({ min: 0, max: 255 }) }),
    fc.record({ authorized: fc.boolean(), reason: fc.integer({ min: 1, max: 255 }) }),
  ),
  output: fc.oneof(fc.constant('0x' as Hex), hashArb, fc.constant('0xff' as Hex)),
  badEstimate: fc.constantFrom('0x0', '0x', 'nope', '0xzz'),
  overCap: fc.bigInt({ min: (policy.gasLimit * 100n) / 110n, max: 2n ** 40n }),
  reorged: hashArb,
})

test('a sponsored quote models exactly one batch at the route block, or names its fault', async () => {
  await fc.assert(
    fc.asyncProperty(chainArb, async (c) => {
      const op: Operation =
        c.kind === 'transfer'
          ? {
              id: c.id,
              generation: 1,
              kind: 'transfer',
              owner,
              recipient: c.recipient,
              units: tokenUnits(BigInt(c.cents)),
            }
          : {
              id: c.id,
              generation: 1,
              kind: 'redemption',
              owner,
              ref: operationRef(policy.chainId, policy.controller, 'redemption', c.id),
              units: tokenUnits(BigInt(c.cents) * 10_000n),
            }
      const calls = actionCalls(policy, op)
      const expectedOutput = calls.length === 1 ? word(1) : '0x'
      const output =
        c.fault === 'uncertain output' && c.output !== expectedOutput ? c.output : expectedOutput
      const fault: Fault =
        c.fault === 'uncertain output' && c.output === expectedOutput ? 'none' : c.fault
      const estimate =
        fault === 'over the gas cap' ? c.overCap : fault === 'invalid estimate' ? 0n : c.estimate
      let reads = 0
      const batches: { method: string; tx: Record<string, unknown> }[] = []
      const client = createClient({
        chain: tempoTestnet,
        transport: custom(
          {
            async request({ method, params }) {
              if (method === 'eth_chainId')
                return numberToHex(fault === 'chain mismatch' ? c.otherChain : policy.chainId)

              if (method === 'eth_getBlockByNumber') {
                reads++
                const pinned = params[0] !== 'latest'

                if (pinned) assert.equal(params[0], numberToHex(c.block))

                return {
                  number: numberToHex(c.block),
                  hash: pinned && fault === 'reorg' ? c.reorged : c.hash,
                  timestamp: numberToHex(c.timestamp),
                  baseFeePerGas: numberToHex(c.baseFee),
                  transactions: [],
                }
              }

              if (method === 'eth_maxPriorityFeePerGas') return numberToHex(c.tip)

              // Every state read is at the route block.
              assert.equal(params[1], numberToHex(c.block), method)
              const tx = params[0]

              if (method === 'eth_call' && !tx.calls) {
                const data = (tx.data ?? tx.input) as Hex

                if (tx.to.toLowerCase() === Addresses.tip403Registry.toLowerCase()) {
                  const read = decodeFunctionData({ abi: Abis.tip403Registry, data })

                  // The sender read: the policy demoUSD is bound to, for this owner.
                  if (read.functionName === 'isAuthorizedSender') {
                    assert.deepEqual(read.args, [c.transferPolicy, getAddress(owner)])
                    return word(fault === 'paused sender' ? 0 : 1)
                  }

                  assert.equal(read.functionName, 'validateReceivePolicy')
                  const { authorized, reason } =
                    fault === 'held route' ? c.held : { authorized: true, reason: 0 }
                  return word(authorized ? 1 : 0) + word(reason).slice(2)
                }

                if (tx.to.toLowerCase() === policy.token.toLowerCase()) {
                  const read = decodeFunctionData({ abi: Abis.tip20, data })

                  if (read.functionName === 'balanceOf') return word(1_000_000_000n)

                  assert.equal(read.functionName, 'transferPolicyId')
                  return word(c.transferPolicy)
                }

                return word(c.nonce)
              }

              batches.push({ method, tx })

              if (method === 'eth_call') {
                if (fault === 'reverted call') throw new Error('Execution reverted')

                return output
              }

              assert.equal(method, 'eth_estimateGas')

              if (fault === 'reverted estimate') throw new Error('Execution reverted')

              if (fault === 'invalid estimate') return c.badEstimate

              return numberToHex(estimate)
            },
          },
          { retryCount: 0 },
        ),
      })
      const quote = chainChecks(client as never, policy, treasury).quote(op, calls, c.payer)
      const expected: Partial<Record<Fault, RegExp>> = {
        'chain mismatch': /chain mismatch/,
        'held route': /held/,
        'paused sender': new RegExp(outgoingPaused),
        'reverted call': /reverted/i,
        'reverted estimate': /reverted/i,
        'uncertain output': /Uncertain/,
        'invalid estimate': /Invalid gas estimate/,
        'over the gas cap': /gas cap/,
        reorg: /reorg/,
      }

      if (fault === 'paused sender') {
        await assert.rejects(quote, (e) => e instanceof BlockedSender, fault)
        assert.equal(batches.length, 0, 'a paused sender is refused before any simulation')
      }

      if (fault !== 'none') {
        await assert.rejects(quote, expected[fault]!, fault)
        return
      }

      const q = await quote
      const gas = ((estimate + 5_000n) * 110n + 99n) / 100n
      const maxFeePerGas = c.baseFee * 2n + c.tip
      assert.equal(q.gas, gas)
      assert.ok(q.gas <= policy.gasLimit)
      assert.equal(q.nonce, Number(c.nonce))
      assert.equal(q.maxFeePerGas, maxFeePerGas)
      assert.equal(q.maxPriorityFeePerGas, c.tip)
      assert.equal(q.observedAt, c.timestamp)
      assert.deepEqual(q.routing, {
        receiver: c.kind === 'transfer' ? c.recipient : policy.controller,
        authorized: true,
        blockedReason: 0,
        blockNumber: c.block,
        blockHash: c.hash,
      })
      assert.equal(reads, 2, 'the head, then the pinned block again')

      // Both RPCs see the same one formatted sponsored envelope.
      assert.deepEqual(batches.map((b) => b.method).sort(), ['eth_call', 'eth_estimateGas'])

      for (const { method, tx } of batches)
        assert.deepEqual(
          {
            type: tx.type,
            from: (tx.from as string).toLowerCase(),
            feePayer: (tx.feePayer as string).toLowerCase(),
            feeToken: tx.feeToken,
            nonceKey: tx.nonceKey,
            nonce: tx.nonce,
            validAfter: tx.validAfter,
            validBefore: tx.validBefore,
            gas: tx.gas,
            maxFeePerGas: tx.maxFeePerGas,
            maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
            keyType: tx.keyType,
            keyData: tx.keyData,
            calls: tx.calls,
          },
          {
            type: '0x76',
            from: owner.toLowerCase(),
            feePayer: c.payer.toLowerCase(),
            feeToken: policy.token,
            nonceKey: numberToHex(policy.nonceKey),
            nonce: numberToHex(c.nonce),
            validAfter: numberToHex(c.timestamp),
            validBefore: numberToHex(c.timestamp + policy.quoteSeconds),
            gas: numberToHex(policy.gasLimit),
            maxFeePerGas: numberToHex(maxFeePerGas),
            maxPriorityFeePerGas: numberToHex(c.tip),
            keyType: 'webAuthn',
            keyData: '0x0578',
            calls: calls.map((call) => ({ ...call, value: '0x' })),
          },
          method,
        )
    }),
    { seed: 0x7e1b02, numRuns: runs(24, 600) },
  )
})

// --------------------------------------------------------------------------- sync sends

let signed: Promise<Attempt> | undefined

/** One real co-signed attempt from the relay (made once: only the transport is generated). */
function attempt() {
  signed ??= (async () => {
    const f = fixture()
    const r = await f.prepare(owner, 'send')
    await f.signature(owner, 'send', handoff(unsigned(r)))
    return f.store.attempts.get('send')!
  })()
  return signed
}

const modes = ['success', 'reverted', 'pending', 'unfinalized', 'timeout', 'unsupported'] as const
type Mode = (typeof modes)[number]

/** One pass's answers for `mode`: the lease, the plain send's echo, the fee and the block. */
const passArb = (mode: Mode) =>
  fc.record({
    mode: fc.constant(mode),
    failures: fc.integer({ min: 1, max: 10 }),
    // The lease's answers: before the first send, and before the fallback.
    maySend: fc.oneof(
      { weight: 3, arbitrary: fc.constant<[boolean, boolean]>([true, true]) },
      { weight: 1, arbitrary: fc.tuple(fc.boolean(), fc.boolean()) },
    ),
    // What the plain send returns: the attempt's hash (in any case) or another.
    echo: fc.oneof(
      { weight: 2, arbitrary: fc.constant<'same' | 'upper'>('same') },
      { weight: 1, arbitrary: fc.constant<'same' | 'upper'>('upper') },
      { weight: 2, arbitrary: hashArb },
    ),
    units: fc.bigInt({ min: 1n, max: 3n }),
    block: fc.bigInt({ min: 0n, max: 2n ** 40n }),
    blockHash: hashArb,
  })
type Pass = typeof passArb extends (m: Mode) => fc.Arbitrary<infer T> ? T : never

test('a sponsored sync send maps every node answer to one outcome', async () => {
  const a = await attempt()
  await fc.assert(
    // Every mode in every run, each with its own generated answers.
    fc.asyncProperty(fc.tuple(...modes.map(passArb)), async (passes) => {
      for (const s of passes) await judge(a, s)
    }),
    { seed: 0x7e1b03, numRuns: runs(16, 400) },
  )
})

/** One pass of broadcastOne over an absent attempt, judged against the model. */
async function judge(a: Attempt, s: Pass) {
  const sends: string[] = []
  let checks = 0
  const client = createClient({
    chain: tempoTestnet,
    transport: custom(
      {
        async request({ method, params }) {
          if (method === 'eth_chainId') return numberToHex(policy.chainId)

          if (method === 'eth_getTransactionByHash') {
            assert.equal(params[0], a.hash)
            return null
          }

          assert.equal(params[0], a.bytes, method)
          sends.push(method)

          if (method === 'eth_sendRawTransaction')
            return s.echo === 'same'
              ? a.hash
              : s.echo === 'upper'
                ? `0x${a.hash.slice(2).toUpperCase()}`
                : s.echo

          assert.equal(method, 'eth_sendRawTransactionSync')

          if (s.mode === 'unsupported')
            throw Object.assign(new Error('Unavailable'), { code: -32601 })

          if (s.mode === 'timeout') throw new Error('Lost response')

          return {
            status: s.mode === 'pending' ? 'pending' : s.mode === 'reverted' ? '0x0' : '0x1',
            type: '0x76',
            transactionHash: a.hash,
            blockHash: s.blockHash,
            blockNumber: numberToHex(s.block),
            logs: [],
          }
        },
      },
      { retryCount: 0 },
    ),
  })
  const seen: Outcome[] = []
  let hints = 0
  await broadcastOne(
    {
      store: {
        async claim() {
          return { token: 'one', attempt: a, failures: s.failures }
        },
        async due() {
          return ['send']
        },
        async maySend() {
          return s.maySend[checks++] ?? false
        },
        async finish(_, outcome) {
          seen.push(outcome)
        },
      },
      network: rawNetwork(client, policy.chainId),
      async finalized(key, hint) {
        if (!hint) return null

        hints++
        assert.equal(key.hash, hint.transactionHash)

        if (s.mode === 'unfinalized' || hint.status === 'pending') return null

        return {
          chainId: key.chainId,
          hash: key.hash,
          blockNumber: s.block,
          blockHash: s.blockHash,
          result: hint.status,
          debit: {
            token: a.feeToken,
            from: a.payer,
            to: Addresses.feeManager,
            units: feeUnits(s.units),
            logIndex: 0,
          },
        }
      },
    },
    'send',
  )

  // The model of one pass over an absent attempt.
  assert.equal(seen.length, 1)
  const outcome = seen[0]!
  const retry = (n: number) => ({ state: 'unknown', retryDelaySeconds: n })
  const failed =
    s.failures === 10
      ? { state: 'stalled', reason: 'Reconciliation required' }
      : retry(Math.min(2 ** s.failures, 60))

  if (!s.maySend[0]) {
    assert.deepEqual(sends, [])
    assert.deepEqual(outcome, retry(1))
    return
  }

  assert.equal(sends[0], 'eth_sendRawTransactionSync')
  assert.equal(hints, ['success', 'reverted', 'pending', 'unfinalized'].includes(s.mode) ? 1 : 0)

  if (s.mode === 'unsupported') {
    if (!s.maySend[1]) {
      assert.deepEqual(sends, ['eth_sendRawTransactionSync'])
      assert.deepEqual(outcome, retry(1))
      return
    }

    assert.deepEqual(sends, ['eth_sendRawTransactionSync', 'eth_sendRawTransaction'])
    assert.deepEqual(
      outcome,
      typeof s.echo === 'string' && s.echo.startsWith('0x')
        ? { state: 'stalled', reason: 'Broadcast hash mismatch' }
        : { state: 'submitted', retryDelaySeconds: 2 },
    )
    return
  }

  assert.deepEqual(sends, ['eth_sendRawTransactionSync'])

  if (s.mode === 'timeout') assert.deepEqual(outcome, failed)
  else if (s.mode === 'success' || s.mode === 'reverted') {
    assert.equal(outcome.state, 'terminal')
    assert.equal(outcome.evidence.result, s.mode)
    assert.equal(outcome.releaseUnits, a.ceiling - s.units)
  } else assert.deepEqual(outcome, { state: 'submitted', retryDelaySeconds: 2 })
}

test('a history lookup answers known or absent only from the pinned chain', async () => {
  const a = await attempt()
  await fc.assert(
    fc.asyncProperty(
      // The pinned chain as often as any other.
      fc.oneof(fc.constant(policy.chainId), fc.integer({ min: 1, max: 2 ** 31 })),
      fc.oneof(
        fc.constant<'absent' | 'same' | 'upper'>('absent'),
        fc.constant<'absent' | 'same' | 'upper'>('same'),
        fc.constant<'absent' | 'same' | 'upper'>('upper'),
        hashArb,
      ),
      async (chainId, found) => {
        const network = rawNetwork(
          createClient({
            chain: tempoTestnet,
            transport: custom(
              {
                async request({ method, params }) {
                  if (method === 'eth_chainId') return numberToHex(chainId)

                  assert.equal(method, 'eth_getTransactionByHash')
                  assert.equal(params[0], a.hash)

                  if (found === 'absent') return null

                  const hash =
                    found === 'same'
                      ? a.hash
                      : found === 'upper'
                        ? `0x${a.hash.slice(2).toUpperCase()}`
                        : found
                  return { hash }
                },
              },
              { retryCount: 0 },
            ),
          }),
          policy.chainId,
        )
        const lookup = network.lookup(a.hash)

        if (chainId !== policy.chainId) await assert.rejects(lookup, /chain mismatch/)
        else if (found === 'absent') assert.equal(await lookup, 'absent')
        else if (found === 'same' || found === 'upper') assert.equal(await lookup, 'known')
        else if (found.toLowerCase() === a.hash.toLowerCase()) assert.equal(await lookup, 'known')
        else await assert.rejects(lookup, /hash mismatch/)
      },
    ),
    { seed: 0x7e1b04, numRuns: runs(16, 400) },
  )
})

// --------------------------------------------------------------------------- settlement

const evidenceFaults = [
  'hash',
  'chain',
  'block number',
  'block hash',
  'log index',
  'payer',
  'fee manager',
  'fee token',
  'units zero',
  'units over the ceiling',
  'result',
] as const

test('finalized evidence settles an attempt only when every field is its own', async () => {
  const a = await attempt()
  await fc.assert(
    // The honest evidence and every single-field fault in each run, with generated values.
    fc.asyncProperty(
      fc.bigInt({ min: 1n, max: a.ceiling }),
      fc.bigInt({ min: 0n, max: 2n ** 40n }),
      hashArb.filter((h) => h.toLowerCase() !== a.hash.toLowerCase()),
      addressArb.filter(
        (o) =>
          ![a.payer, a.feeToken, Addresses.feeManager].some(
            (x) => x.toLowerCase() === o.toLowerCase(),
          ),
      ),
      fc.constantFrom<'success' | 'reverted'>('success', 'reverted'),
      fc.bigInt({ min: 1n, max: 2n ** 64n }),
      async (units, block, blockHash, other, result, over) => {
        for (const fault of [undefined, ...evidenceFaults]) {
          const e: FinalizedEvidence = {
            chainId: fault === 'chain' ? a.chainId + 1 : a.chainId,
            hash: fault === 'hash' ? blockHash : a.hash,
            blockNumber: fault === 'block number' ? -over : block,
            blockHash: fault === 'block hash' ? (`0x${'z'.repeat(64)}` as Hex) : blockHash,
            result: fault === 'result' ? ('pending' as never) : result,
            debit: {
              token: fault === 'fee token' ? other : a.feeToken,
              from: fault === 'payer' ? other : a.payer,
              to: fault === 'fee manager' ? other : Addresses.feeManager,
              units: feeUnits(
                fault === 'units zero'
                  ? 0n
                  : fault === 'units over the ceiling'
                    ? a.ceiling + over
                    : units,
              ),
              logIndex: fault === 'log index' ? -1 : 0,
            },
          }
          const outcome = settlement(a, e)

          if (fault)
            assert.deepEqual(
              outcome,
              { state: 'stalled', reason: 'Finalized evidence mismatch' },
              fault,
            )
          else
            assert.deepEqual(outcome, {
              state: 'terminal',
              evidence: e,
              releaseUnits: a.ceiling - units,
            })
        }
      },
    ),
    { seed: 0x7e1b05, numRuns: runs(16, 400) },
  )
})
