import { recoveryPeriod, weekSeconds } from '../../chain/recovery/plan.ts'
import { createHash } from 'node:crypto'
import type { Runtime } from '../../shared/runtime/index.ts'
import type { Ports, Settings } from '../recovery-service/model.ts'
import { signingClaims } from './claim.ts'
import { atStage } from './stage.ts'
import { moderato } from './tempo.ts'
import { enrollmentVerifier, type EnrollmentOrigin } from './enrollment.ts'
import { revisionFence } from './revision.ts'
import { journalMail, noticeDeliveries, type LandingLink } from './mail.ts'
import { validMailbox } from '../recovery-mail/proof.ts'
import { recoveryRds } from './rds.ts'
import { recoveryCredentials } from './role.ts'
import { pinnedKms, pinnedSigner, replacementSigner } from './signing.ts'
import { account, type LedgerBridge, type PurposeEvidence } from '../recovery-bridge/protocol.ts'
import { outflowPorts } from './outflow.ts'
import type { PrivateTransport } from './transport.ts'

// Supplied by private service composition. Nothing here originates in a public route. Keep the
// authenticated enrollment origin separate from any restored journal, even on a single host.
export interface DurableBindings extends Pick<Ports, 'activateLimited'> {
  sponsorPacket(
    input: Parameters<Ports['sponsorPacket']>[0],
    signal: AbortSignal,
    evidence: PurposeEvidence,
  ): ReturnType<Ports['sponsorPacket']>
  pins: Pick<Settings, 'sessionPublicKey' | 'capUnits' | 'sponsor' | 'token'>
  promotionSponsor: LedgerBridge['promotionSponsor']
  promotionSealed: LedgerBridge['promotionSealed']
  prepareOwner: LedgerBridge['prepareOwner']
  commitOwner: LedgerBridge['commitOwner']
  deliver: LedgerBridge['deliver']
  sealed: LedgerBridge['sealed']
  reviewPolicy: LedgerBridge['reviewPolicy']
  stageInbox: LedgerBridge['stageInbox']
  enrollment: EnrollmentOrigin
  landing: LandingLink
}

function requireBinding(value: unknown) {
  if (typeof value !== 'function') throw new Error('Missing durable recovery authority bindings')
}

function validateDurableBindings(durable: DurableBindings) {
  if (!durable) throw new Error('Missing durable recovery authority bindings')

  requireBinding(durable.enrollment)
  requireBinding(durable.reviewPolicy)
  requireBinding(durable.promotionSponsor)
  requireBinding(durable.promotionSealed)
  requireBinding(durable.prepareOwner)
  requireBinding(durable.commitOwner)
  requireBinding(durable.deliver)
  requireBinding(durable.sealed)
  requireBinding(durable.stageInbox)
  requireBinding(durable.sponsorPacket)
  requireBinding(durable.activateLimited)
  requireBinding(durable.landing)
}

function requiredEnv(env: Runtime['env'], name: string) {
  const value = env[name]

  if (!value || value.length > 512) throw new Error('Missing recovery configuration')

  return value
}

function readRecoveryConfig(env: Runtime['env']) {
  if (env.RP_ID !== 'demousd.example') throw new Error('Invalid recovery site')

  if (env.ORIGIN !== 'https://demousd.example') throw new Error('Invalid recovery site')

  if (env.AWS_REGION !== 'eu-north-1') throw new Error('Invalid recovery site')

  const period = env.RECOVERY_PERIOD_SECONDS ?? String(weekSeconds)

  if (!/^[1-9][0-9]{0,5}$/.test(period)) throw new Error('Invalid recovery period')

  const recoveryPeriodSeconds = recoveryPeriod(Number(period))
  const expected = requiredEnv(env, 'RECOVERY_GENERATION')

  if (!/^[1-9]\d{0,18}$/.test(expected)) throw new Error('Invalid recovery generation')

  const recipient = env.RECOVERY_TEST_RECIPIENT

  if (recipient && !validMailbox(recipient)) throw new Error('Invalid restricted recipient')

  const pins = {
    keyArn: requiredEnv(env, 'RECOVERY_KMS_KEY_ARN'),
    sec1: requiredEnv(env, 'RECOVERY_EXPECTED_SIGNER'),
  }
  return {
    origin: env.ORIGIN,
    recoveryPeriodSeconds,
    generation: BigInt(expected),
    pins,
    cosigner: pinnedSigner(pins.sec1),
    recipient,
    rdsCaSha256: requiredEnv(env, 'RECOVERY_RDS_CA_SHA256'),
    fenceTable: requiredEnv(env, 'RECOVERY_FENCE_TABLE'),
    resourceId: requiredEnv(env, 'RECOVERY_DB_RESOURCE_ID'),
    sender: requiredEnv(env, 'RECOVERY_SES_FROM'),
    configurationSet: requiredEnv(env, 'RECOVERY_SES_CONFIGURATION_SET'),
    deliveryQueueUrl: requiredEnv(env, 'RECOVERY_DELIVERY_QUEUE_URL'),
    feeToken: env.RECOVERY_FEE_TOKEN,
  }
}

async function openFencedConnection(
  runtime: Runtime,
  io: PrivateTransport,
  credentials: ReturnType<typeof recoveryCredentials>,
  config: ReturnType<typeof readRecoveryConfig>,
) {
  const rds = recoveryRds(runtime, credentials)

  if (createHash('sha256').update(rds.ssl.ca).digest('hex') !== config.rdsCaSha256) {
    throw new Error('Recovery RDS trust mismatch')
  }

  const connection = Object.freeze({
    host: rds.host,
    port: rds.port,
    user: rds.user,
    ca: rds.ssl.ca,
    getAuthToken: rds.password,
  })
  const fence = revisionFence(
    io,
    credentials,
    { table: config.fenceTable, resourceId: config.resourceId, generation: config.generation },
    connection,
  )

  try {
    await atStage('commit-boundary', fence.verifyCommitBoundary)
    await atStage('external-fence', async () => {
      await fence.reconcile()
      await fence.current()
    })
  } catch (error) {
    await fence.close()
    throw error
  }

  return { connection, fence }
}

function buildMailPort(
  submit: ReturnType<typeof journalMail>,
  claims: ReturnType<typeof signingClaims>,
  durable: DurableBindings,
  recipient: string | undefined,
): Ports['mail'] {
  return async (message, signal) => {
    if (recipient && message.inbox !== recipient) throw new Error('Unapproved recipient')

    if (message.purpose === 'verify-inbox') {
      const notice = await claims.inboxNotice(message.id, message.inbox, message.token, signal)
      await durable.stageInbox(notice, signal)
    }

    await submit(message, signal)
  }
}

async function buildSigningHandles(
  io: PrivateTransport,
  credentials: ReturnType<typeof recoveryCredentials>,
  config: ReturnType<typeof readRecoveryConfig>,
  settings: Settings,
  fence: ReturnType<typeof revisionFence>,
  claims: ReturnType<typeof signingClaims>,
) {
  const sign = await atStage('signer', () => pinnedKms(io, credentials, config.pins))
  const signClaim = await replacementSigner(
    io,
    credentials,
    config.pins,
    fence.current,
    claims.load,
    sign,
  )

  // C's fee token turns the outflow lane on. The deployed compose file requires it, so only
  // the image fixtures, which script no blocklist, run the authority without the lane.
  const outflow =
    config.feeToken === undefined
      ? undefined
      : outflowPorts(
          io,
          {
            token: settings.token,
            cosigner: config.cosigner,
            feeToken: account(config.feeToken),
            generation: config.generation,
          },
          sign,
          claims.activeIntent,
          fence.current,
        )
  return { sign, signClaim, outflow }
}

export async function prepareRecovery(
  runtime: Runtime,
  send: PrivateTransport['fetch'],
  durable: DurableBindings,
) {
  validateDurableBindings(durable)
  const config = readRecoveryConfig(runtime.env)
  const io = { fetch: send, clock: runtime.clock, scheduler: runtime.scheduler }
  const credentials = recoveryCredentials(io)
  const { connection, fence } = await openFencedConnection(runtime, io, credentials, config)
  const client = (signal: AbortSignal) => moderato(io, signal)
  const verifyEnrollment = enrollmentVerifier(io, config.cosigner, durable.enrollment)
  const settings: Settings = Object.freeze({
    ...durable.pins,
    recoveryPeriodSeconds: config.recoveryPeriodSeconds,
    origin: config.origin,
    database: Object.freeze({ ...connection, beforeCommit: fence.beforeCommit }),
    generation: config.generation,
    cosigner: config.cosigner,
  })
  const submit = journalMail(
    io,
    credentials,
    config.sender,
    durable.landing,
    config.configurationSet,
  )
  const claims = signingClaims(settings, runtime.clock, verifyEnrollment)
  const delivered = noticeDeliveries(
    io,
    credentials,
    {
      queueUrl: config.deliveryQueueUrl,
      sender: config.sender,
      configurationSet: config.configurationSet,
    },
    claims.deliveries,
  )
  const mail = buildMailPort(submit, claims, durable, config.recipient)

  try {
    const { sign, signClaim, outflow } = await buildSigningHandles(
      io,
      credentials,
      config,
      settings,
      fence,
      claims,
    )
    return {
      settings,
      sign,
      client,
      currentGeneration: fence.current,
      stopped: fence.stopped,
      verifyEnrollment,
      signClaim,
      outflow,
      async sponsorPacket(input: Parameters<Ports['sponsorPacket']>[0], signal: AbortSignal) {
        const proof = await claims.purpose(input.id, input.claimId, signal)
        await fence.current(signal)
        return durable.sponsorPacket(input, signal, proof)
      },
      mail,
      delivered,
      async close() {
        await Promise.all([claims.close(), fence.close()])
      },
    }
  } catch (error) {
    await Promise.all([claims.close(), fence.close()])
    throw error
  }
}
