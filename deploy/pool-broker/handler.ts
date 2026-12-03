// The pool funding broker's Lambda entry (runtime nodejs24.x, native TypeScript type stripping;
// index.mjs re-exports `handler`). deploy/pool-broker/apply packages this file with
// server/pool-funding, the production dependencies and the serving manifest as manifest.json,
// and publishes it as a version the EC2 role alone may invoke. Configuration is the function's
// environment, set by infra/hosted-staging/pool-broker:
//
//   POOL_BROKER_KEY_ARN              the float key (non-exportable secp256k1 KMS key)
//   POOL_BROKER_TABLE                the journal's DynamoDB table
//   POOL_BROKER_MANIFEST_SHA256      the packaged manifest's reviewed digest
//   POOL_BROKER_RPC_URL              optional Moderato RPC; the chain's default otherwise
//   AWS_REGION, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN   set by Lambda
import { readFileSync } from 'node:fs'
import { brokerJournal } from '../../server/pool-funding/journal.ts'
import { poolBroker, type PoolBroker } from '../../server/pool-funding/broker.ts'
import { dynamoRecords, fixedCredentials, kmsFloatKey } from '../../server/pool-funding/aws.ts'
import { moderatoClient, moderatoFaucet, rpcChain } from '../../server/pool-funding/chain.ts'
import { bindFloat, floatAddress, manifestPins } from '../../server/pool-funding/terms.ts'

function setting(name: string, pattern: RegExp) {
  const value = process.env[name] ?? ''

  if (!pattern.test(value)) throw new Error(`Invalid ${name}`)

  return value
}

async function build(): Promise<PoolBroker> {
  const aws = {
    region: setting('AWS_REGION', /^[a-z]{2}(?:-[a-z]+)+-\d$/),
    credentials: fixedCredentials({
      accessKeyId: setting('AWS_ACCESS_KEY_ID', /^[A-Z0-9]{16,128}$/),
      secretAccessKey: setting('AWS_SECRET_ACCESS_KEY', /^\S{16,128}$/),
      sessionToken: process.env.AWS_SESSION_TOKEN || null,
      expiresAt: null,
    }),
    fetch: (url: string, init: Parameters<typeof fetch>[1]) => fetch(url, init),
    now: () => Date.now(),
    timeout: (ms: number) => AbortSignal.timeout(ms),
  }
  const manifest = manifestPins(
    readFileSync(new URL('../../manifest.json', import.meta.url)),
    setting('POOL_BROKER_MANIFEST_SHA256', /^[a-f0-9]{64}$/),
  )
  const key = kmsFloatKey(aws, setting('POOL_BROKER_KEY_ARN', /^arn:aws:kms:\S+$/))
  const pins = bindFloat(manifest, floatAddress(await key.publicKey()))
  const rpc = process.env.POOL_BROKER_RPC_URL
  const client = moderatoClient(rpc ? setting('POOL_BROKER_RPC_URL', /^https:\/\/\S+$/) : undefined)
  console.log(JSON.stringify({ event: 'pool-broker-ready', float: pins.float }))
  return poolBroker({
    pins,
    journal: brokerJournal(dynamoRecords(aws, setting('POOL_BROKER_TABLE', /^[\w.-]{3,255}$/))),
    chain: rpcChain(client, pins),
    sign: (digest) => key.sign(digest),
    faucet: moderatoFaucet(client, pins),
    now: () => Math.floor(Date.now() / 1000),
  })
}

let ready: Promise<PoolBroker> | null = null

/** One request ID per invocation; the reply is the broker's truthful status. */
export async function handler(event: unknown) {
  ready ??= build().catch((error: unknown) => {
    ready = null
    throw error
  })
  const broker = await ready
  const reply = await broker.handle(event)
  console.log(
    JSON.stringify({
      event: 'pool-broker-reply',
      requestId: reply.requestId,
      outcome: reply.outcome,
      stage: reply.stage,
      transaction: reply.transaction,
    }),
  )
  return reply
}
