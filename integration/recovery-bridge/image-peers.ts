import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { Secp256k1, Signature } from 'ox'
import { encodeAbiParameters, keccak256, toFunctionSelector, toHex, zeroHash, type Hex } from 'viem'
import { tempoModerato } from 'viem/chains'
import { system } from '../../shared/runtime/index.ts'
import type { finalBlock } from './image-receipt.ts'

type Notice = { messageId: string; intentId: string; inbox: string; text: string }

// The authority's pinned SES sender, tracking-free notice configuration set and private delivery
// queue. Both containers read the same release environment; nothing here is a route input.
function mailPins() {
  const sender = system.env.RECOVERY_SES_FROM!
  const configurationSet = system.env.RECOVERY_SES_CONFIGURATION_SET!
  const queueUrl = system.env.RECOVERY_DELIVERY_QUEUE_URL!
  assert.ok(sender && /^[A-Za-z0-9_-]{1,64}$/.test(configurationSet ?? ''))
  assert.ok(queueUrl?.startsWith('https://sqs.eu-north-1.amazonaws.com/'))
  return { sender, configurationSet, queueUrl }
}

// Fixed diagnostic labels; nothing from a request body or header value is echoed.
const peerKinds = new Map([
  [new URL(tempoModerato.rpcUrls.default.http[0]).hostname, 'rpc'],
  ['169.254.169.254', 'imds'],
  ['kms.eu-north-1.amazonaws.com', 'kms'],
  ['dynamodb.eu-north-1.amazonaws.com', 'dynamodb'],
  ['sqs.eu-north-1.amazonaws.com', 'sqs'],
  ['email.eu-north-1.amazonaws.com', 'ses'],
])
const rpcMethods = new Set([
  'eth_chainId',
  'eth_blockNumber',
  'eth_getBlockByNumber',
  'eth_getBlockByHash',
  'eth_getBlockTransactionCountByHash',
  'eth_getTransactionCount',
  'eth_maxPriorityFeePerGas',
  'eth_getLogs',
  'eth_getTransactionByHash',
  'eth_getTransactionReceipt',
  'eth_call',
  'eth_sendRawTransaction',
])

// External peers only. The authority has no ledger credentials and no route to a real cloud/RPC.
export function imagePeers(
  point: string,
  genesis: Hex,
  chain?: {
    rpc(method: string, args: unknown[], view: 'service'): unknown
    expectedDigest(): Hex | undefined
  },
) {
  const pins = mailPins()
  const state = {
    refusals: 0,
    refused: 'none',
    revision: 0n,
    writer: undefined as string | undefined,
    signatures: 0,
    signRequests: 0,
    signed: [] as Hex[],
    mail: '',
    outbound: 0,
    notices: [] as Notice[],
    queue: [] as { MessageId: string; ReceiptHandle: string; Body: string }[],
    deleted: 0,
    sends: [] as Hex[],
    wrongFinal: false,
    final: null as ReturnType<typeof finalBlock> | null,
    config: zeroHash as Hex,
  }

  // Publish one SES Delivery event for a notice the authority actually submitted. This is the
  // only way delivery evidence enters the queue; no browser or inbox action writes it.
  function deliver(intentId: string) {
    const notice = state.notices.find((n) => n.intentId === intentId)
    assert.ok(notice, 'no submitted notice for this intent')
    assert.ok(state.queue.length < 8, 'delivery queue bound')
    const deliveredMs = system.clock.now()
    const timestamp = new Date(deliveredMs).toISOString()
    const event = {
      eventType: 'Delivery',
      mail: {
        timestamp,
        source: pins.sender,
        messageId: notice.messageId,
        destination: [notice.inbox],
        tags: {
          'ses:configuration-set': [pins.configurationSet],
          'recovery-intent': [intentId],
        },
      },
      delivery: {
        timestamp,
        recipients: [notice.inbox],
        processingTimeMillis: 1000,
        smtpResponse: '250 2.0.0 OK',
      },
    }
    const handle = keccak256(toHex(notice.messageId + ':' + deliveredMs))
    state.queue.push({
      MessageId: handle.slice(2, 38),
      ReceiptHandle: handle,
      Body: JSON.stringify(event),
    })
    return deliveredMs
  }

  const block = () => ({
    number: '0x0',
    hash: genesis,
    parentHash: zeroHash,
    timestamp: toHex(Math.floor(system.clock.now() / 1000)),
    baseFeePerGas: '0x1',
    transactions: [],
    logsBloom: '0x' + '00'.repeat(256),
  })
  const calls = new Map(
    [
      ['isTIP20(address)', toHex(1, { size: 32 })],
      ['decimals()', toHex(6, { size: 32 })],
      ['currency()', encodeAbiParameters([{ type: 'string' }], ['USD'])],
      ['paused()', zeroHash],
      ['isAdminKey(address,address)', toHex(1, { size: 32 })],
      ['balanceOf(address)', toHex(1000000, { size: 32 })],
      ['getConfigCommitment(address)', zeroHash],
    ].map(([sig, result]) => [toFunctionSelector(sig!), result]),
  )

  function rpc(method: string, args: unknown[]) {
    switch (method) {
      case 'eth_chainId':
        return '0xa5bf'
      case 'eth_getBlockByNumber':
        return state.final && args[0] !== '0x0' ? state.final.block : block()
      case 'eth_getBlockTransactionCountByHash':
        return state.final?.block.hash === args[0] ? '0x1' : '0x0'
      case 'eth_getTransactionCount':
        return '0x0'
      case 'eth_maxPriorityFeePerGas':
        return '0x1'
      case 'eth_getLogs':
        return []
      case 'eth_getTransactionByHash':
        return null
      case 'eth_getTransactionReceipt':
        if (state.final) {
          assert.equal(args[0], state.final.receipt.transactionHash)
          return state.final.receipt
        }

        return state.wrongFinal
          ? {
              blockHash: zeroHash,
              blockNumber: '0x0',
              transactionHash: args[0],
              from: '0x' + '11'.repeat(20),
              status: '0x1',
              logs: [],
              gasUsed: '0x1',
              effectiveGasPrice: '0x1',
              type: '0x76',
            }
          : null
      case 'eth_call': {
        const sig = (args[0] as { data: Hex }).data.slice(0, 10) as Hex

        if (state.final && args[1] === '0x1') {
          if (sig === toFunctionSelector('getConfigCommitment(address)')) return state.config

          if (sig === toFunctionSelector('isAdminKey(address,address)')) return zeroHash
        }

        assert.ok(calls.has(sig), 'unknown chain function: ' + sig)
        return calls.get(sig)
      }
      case 'eth_sendRawTransaction': {
        assert.ok(state.sends.length < 4)
        const bytes = args[0] as Hex
        state.sends.push(bytes)

        if (state.sends.length === 1) throw Error('lost send response')

        return keccak256(bytes)
      }
      default:
        throw Error('unknown chain method: ' + method)
    }
  }

  const server = createServer(async (req, res) => {
    const host = req.headers['x-fixture-host']
    let peer = typeof host === 'string' ? (peerKinds.get(host) ?? 'other') : 'local-chain'

    try {
      let body = ''

      for await (const chunk of req) {
        body += chunk.toString()
        assert.ok(body.length <= 98304)
      }

      const json = (x: unknown) =>
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(x))

      if (!host || host === new URL(tempoModerato.rpcUrls.default.http[0]).hostname) {
        const { method, id, params } = JSON.parse(body)
        peer = rpcMethods.has(method) ? 'rpc-' + method.slice(4).toLowerCase() : 'rpc-other'

        const result = chain ? chain.rpc(method, params, 'service') : rpc(method, params)
        return json({ jsonrpc: '2.0', id, result })
      }

      if (host === '169.254.169.254') {
        if (req.url === '/latest/api/token' && req.method === 'PUT') return res.end('demo-token')

        assert.equal(req.headers['x-aws-ec2-metadata-token'], 'demo-token')

        if (req.url === '/latest/meta-data/iam/security-credentials/') return res.end('demo-role')

        assert.equal(req.url, '/latest/meta-data/iam/security-credentials/demo-role')
        return json({
          Code: 'Success',
          AccessKeyId: 'ASIA0000000000000000',
          SecretAccessKey: 'x'.repeat(40),
          Token: 'x'.repeat(32),
          Expiration: new Date(system.clock.now() + 3600000).toISOString(),
        })
      }

      assert.ok(req.headers.authorization?.startsWith('AWS4-HMAC-SHA256 '))
      const target = req.headers['x-amz-target']

      if (host === 'kms.eu-north-1.amazonaws.com') {

        // C signs each reviewed digest at most once, and only the one the driver expects now.
        if (target === 'TrentService.Sign') {
          state.signRequests++
          const digest = chain?.expectedDigest()
          assert.ok(digest && !state.signed.includes(digest))
          const keyArn =
            'arn:aws:kms:eu-north-1:123456789012:key/00000000-0000-4000-8000-000000000001'
          assert.deepEqual(JSON.parse(body), {
            KeyId: keyArn,
            MessageType: 'DIGEST',
            SigningAlgorithm: 'ECDSA_SHA_256',
            Message: Buffer.from(digest.slice(2), 'hex').toString('base64'),
          })
          state.signatures++
          state.signed.push(digest)
          const signature = Secp256k1.sign({ payload: digest, privateKey: toHex(1n, { size: 32 }) })
          return json({
            KeyId: keyArn,
            SigningAlgorithm: 'ECDSA_SHA_256',
            Signature: Buffer.from(Signature.toDerBytes(signature)).toString('base64'),
          })
        }

        assert.equal(target, 'TrentService.GetPublicKey')
        return json({
          KeyId: JSON.parse(body).KeyId,
          KeySpec: 'ECC_SECG_P256K1',
          KeyUsage: 'SIGN_VERIFY',
          SigningAlgorithms: ['ECDSA_SHA_256'],
          PublicKey: Buffer.from(
            '3056301006072a8648ce3d020106052b8104000a034200' + point.slice(2),
            'hex',
          ).toString('base64'),
        })
      }

      if (host === 'dynamodb.eu-north-1.amazonaws.com') {
        const q = JSON.parse(body)
        assert.deepEqual(q.Key, { scope: { S: 'wallet-recovery' } })

        if (target === 'DynamoDB_20120810.GetItem') {
          assert.equal(q.ConsistentRead, true)
          return json({
            Item: {
              ...q.Key,
              db_id: { S: 'db-TEST' },
              generation: { N: '1' },
              revision: { N: String(state.revision) },
              ...(state.writer && { writer: { S: state.writer } }),
            },
          })
        }

        assert.equal(target, 'DynamoDB_20120810.UpdateItem')
        const { ':xid': writer, ...values } = q.ExpressionAttributeValues
        assert.deepEqual(values, {
          ':previous': { N: String(state.revision) },
          ':next': { N: String(state.revision + 1n) },
          ':db': { S: 'db-TEST' },
          ':gen': { N: '1' },
        })
        assert.match(writer?.S, /^[1-9]\d*$/)
        state.revision++
        state.writer = writer.S
        return json({})
      }

      if (host === 'sqs.eu-north-1.amazonaws.com') {
        const q = JSON.parse(body)
        assert.equal(q.QueueUrl, pins.queueUrl)

        if (target === 'AmazonSQS.ReceiveMessage') {
          assert.ok(q.MaxNumberOfMessages >= 1 && q.MaxNumberOfMessages <= 10)
          return json({ Messages: state.queue.slice(0, q.MaxNumberOfMessages) })
        }

        assert.equal(target, 'AmazonSQS.DeleteMessage')
        const index = state.queue.findIndex((m) => m.ReceiptHandle === q.ReceiptHandle)
        assert.ok(index >= 0, 'unknown receipt handle')
        state.queue.splice(index, 1)
        state.deleted++
        return json({})
      }

      assert.equal(host, 'email.eu-north-1.amazonaws.com')
      const identity = '/v2/email/identities/' + encodeURIComponent(pins.sender)
      const set = encodeURIComponent(pins.configurationSet)

      if (req.method === 'GET' && req.url === identity) {
        return json({ VerifiedForSendingStatus: true })
      }

      // Delivery events only; no OPEN or CLICK tracking that would rewrite the veto link.
      if (req.method === 'GET') {
        assert.equal(req.url, `/v2/email/configuration-sets/${set}/event-destinations`)
        return json({
          EventDestinations: [
            {
              Name: 'recovery-delivery',
              Enabled: true,
              MatchingEventTypes: ['DELIVERY', 'BOUNCE', 'COMPLAINT'],
            },
          ],
        })
      }

      assert.equal(req.url, '/v2/email/outbound-emails')
      const mail = JSON.parse(body)
      assert.equal(mail.FromEmailAddress, pins.sender)
      assert.deepEqual(mail.Destination.ToAddresses, ['holder@example.invalid'])
      assert.ok(state.outbound < 16, 'outbound mail bound')
      state.outbound++
      const messageId = 'fixture-' + state.outbound
      const text = mail.Content.Simple.Body.Text.Data
      state.mail = text

      if (mail.ConfigurationSetName !== undefined) {
        assert.equal(mail.ConfigurationSetName, pins.configurationSet)
        assert.equal(mail.EmailTags.length, 1)
        assert.equal(mail.EmailTags[0].Name, 'recovery-intent')
        const intentId = mail.EmailTags[0].Value
        assert.ok(!state.notices.some((n) => n.intentId === intentId), 'second notice')
        state.notices.push({ messageId, intentId, inbox: 'holder@example.invalid', text })
      }

      return json({ MessageId: messageId })
    } catch {

      // Count the refusal by fixed peer or chain-method label only (see the driver diagnostic).
      state.refusals++
      state.refused = peer
      return res.writeHead(400).end('{}')
    }
  })
  return { state, server, deliver }
}
