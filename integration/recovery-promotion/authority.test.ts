// Replay the signed submission boundary of the disposable probe without sending network traffic.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import { AccountConfig, SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import {
  decodeFunctionData,
  encodeEventTopics,
  isAddressEqual,
  keccak256,
  toFunctionSelector,
  toHex,
  type Hex,
} from 'viem'
import { Abis, Addresses } from 'viem/tempo'
import { token } from '../recovery-protocol/network.ts'
import { proveAuthority } from './authority.ts'
import { wallet } from './fixture.ts'

const word = (n: number) => toHex(n, { size: 32 })
const keys = wallet([word(1), word(2), word(3), word(4), word(5)])
const account = keys.a.address
const config = AccountConfig.from({
  threshold: 2,
  owners: [
    { owner: keys.h.address, weight: 1 },
    { owner: keys.c.address, weight: 1 },
    { owner: keys.b.address, weight: 2 },
  ],
})
const revoked = toFunctionSelector('KeyAlreadyRevoked()')
const debug = 'KeyAlreadyRevoked(KeyAlreadyRevoked)'
const timestamp = 1_800_000_000

type Path = 'webAuthn' | 'keychain' | 'configurable'
type Denial = { code: number; message: string; data?: string }

function ownerWeight(payload: Hex, signature: SignatureEnvelope.Configurable) {
  assert.equal(AccountConfig.getCommitment(signature.config), AccountConfig.getCommitment(config))
  assert.ok(isAddressEqual(signature.account, account))
  const digest = AccountConfig.getSignPayload({ account, config, payload })
  return config.owners.reduce((weight, { owner, weight: points }) => {
    const found = signature.signatures.some((s) =>
      SignatureEnvelope.verify(s, { address: owner, payload: digest }),
    )
    return weight + (found ? points : 0)
  }, 0)
}

function spendReceipt(bytes: Hex) {
  const topics = encodeEventTopics({
    abi: Abis.tip20,
    eventName: 'Transfer',
    args: { from: account, to: keys.h.address },
  })
  return {
    status: '0x1',
    from: account,
    transactionHash: keccak256(bytes),
    blockNumber: '0x2',
    blockHash: word(2),
    feePayer: keys.sponsor.address,
    feeToken: token,
    gasUsed: '0x1234',
    effectiveGasPrice: '0x1',
    logs: [{ address: token, topics, data: word(1) }],
  }
}

function transport(faults: Record<Path, Denial | undefined>) {
  const submissions: Path[] = []
  let included = false
  let firstPayload: Hex | undefined

  function submit(bytes: TxEnvelopeTempo.Serialized) {
    const tx = TxEnvelopeTempo.deserialize(bytes)
    const signature = tx.signature
    const payload = TxEnvelopeTempo.getSignPayload(tx)
    firstPayload ??= payload
    assert.equal(payload, firstPayload)
    assert.ok(signature)
    const path = signature.type
    assert.ok(path === 'keychain' || path === 'webAuthn' || path === 'configurable')
    submissions.push(path)

    if (path === 'configurable') {
      assert.equal(signature.signatures.length, 1)
      assert.equal(ownerWeight(payload, signature), 2)
    } else if (path === 'keychain') {
      const wrapped = TxEnvelopeTempo.getSignPayload(tx, { from: account })
      assert.ok(
        SignatureEnvelope.verify(signature.inner, { payload: wrapped, address: keys.b.address }),
      )
    } else assert.ok(SignatureEnvelope.verify(signature, { payload, address: account }))

    const error = faults[path]

    if (error) return { error }

    included = true
    return { result: spendReceipt(bytes) }
  }

  const fetchFn: typeof fetch = async (_, init) => {
    const { id, method, params } = JSON.parse(String(init?.body))
    let result

    if (method === 'eth_sendRawTransactionSync') {
      return Response.json({ id, jsonrpc: '2.0', ...submit(params[0]) })
    } else if (method === 'eth_chainId') result = '0xa5bf'
    else if (method === 'eth_getTransactionCount') result = '0x4'
    else if (method === 'eth_maxPriorityFeePerGas') result = '0x1'
    else if (method === 'eth_getBlockByNumber') {
      const height = included ? 2 : 1
      result = {
        number: toHex(height),
        hash: word(height),
        timestamp: toHex(timestamp),
        baseFeePerGas: '0x2',
      }
    } else {
      assert.equal(method, 'eth_call')
      const [call, block] = params

      if (isAddressEqual(call.to, Addresses.signatureVerifier)) {
        const decoded = decodeFunctionData({ abi: Abis.signatureVerifier, data: call.data })
        assert.ok(decoded.functionName === 'verifyConfigurableAccount')
        const [sender, payload, raw] = decoded.args
        assert.ok(isAddressEqual(sender, account))
        const signature = SignatureEnvelope.from(raw)
        assert.ok(signature.type === 'configurable')
        result = word(ownerWeight(payload, signature) >= 2 ? 1 : 0)
      } else {
        assert.ok(isAddressEqual(call.to, token))
        const decoded = decodeFunctionData({ abi: Abis.tip20, data: call.data })
        assert.ok(decoded.functionName === 'balanceOf')
        const sender = isAddressEqual(decoded.args[0], account)
        const change = block === '0x2' && included ? 1 : 0
        result = word(sender ? 10 - change : change)
      }
    }

    return Response.json({ jsonrpc: '2.0', id, result })
  }
  return { fetchFn, submissions }
}

test('block 46305935: revoked wrapped B is not a rejection of the new B owner', async (t) => {
  t.mock.method(Date, 'now', () => timestamp * 1000)
  const retired = { code: -32000, message: 'primitive root key retired' }
  const selector = { code: -32000, message: 'execution reverted', data: revoked }
  const denials = {
    included: undefined,
    retired,
    selector,
    debug: { code: -32000, message: debug },
    wrongSigner: { ...selector, message: 'invalid sender' },
    wrongCode: { ...selector, code: -32603 },
    wrongData: { ...selector, data: '0xdeadbeef', message: debug },
  }

  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom('retired', 'wrongSigner', 'included'),
      fc.constantFrom('selector', 'debug', 'wrongCode', 'wrongData', 'retired', 'included'),
      fc.constantFrom('included', 'selector'),
      async (primitive, wrapped, owner) => {
        const replay = transport({
          webAuthn: denials[primitive],
          keychain: denials[wrapped],
          configurable: denials[owner],
        })
        const fetch = t.mock.method(globalThis, 'fetch', replay.fetchFn)
        let stage = 'verify owners'
        const run = () => proveAuthority(keys, config, (control) => (stage = control))
        const failure =
          primitive !== 'retired'
            ? 'retired primitive A'
            : wrapped !== 'selector' && wrapped !== 'debug'
              ? 'revoked wrapped B'
              : owner !== 'included'
                ? 'daily B owner'
                : undefined

        try {
          if (failure) {
            await assert.rejects(run, /RPC|reached inclusion/)
            assert.ok(stage.startsWith(failure), stage)
          } else await run()

          const paths = ['webAuthn', 'keychain', 'configurable']
          const attempted =
            failure === 'retired primitive A' ? 1 : failure === 'revoked wrapped B' ? 2 : 3
          assert.deepEqual(replay.submissions, paths.slice(0, attempted))
        } finally {
          fetch.mock.restore()
        }
      },
    ),
    {
      seed: Number(process.env.PROMOTION_SEED ?? 46305935),
      numRuns: 16,
      endOnFailure: true,
      examples: [
        ['retired', 'selector', 'included'],
        ['retired', 'debug', 'included'],
        ['retired', 'selector', 'selector'],
        ['wrongSigner', 'selector', 'included'],
        ['retired', 'wrongCode', 'included'],
        ['retired', 'wrongData', 'included'],
        ['retired', 'retired', 'included'],
        ['retired', 'included', 'included'],
      ],
    },
  )
})
