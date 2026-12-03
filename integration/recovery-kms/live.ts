// Opt in by running: node --import tsx integration/recovery-kms/live.ts
// Public deployment pins: RECOVERY_KMS_REGION, RECOVERY_KMS_KEY_ARN, RECOVERY_KMS_SIGNER.
// RECOVERY_KMS_PROFILE names an AWS CLI v2 profile for a temporary recovery role with only
// kms:GetPublicKey and kms:Sign on that dedicated ARN. Do not use the app, admin or float role.
// Set ISSUER_ADDRESS, TOKEN_ADMIN_ADDRESS and POOL_FLOAT_ADDRESS from the same deployment.
// No key creation, policy edits, user input, transaction construction or signature output.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { hashMessage, isAddress, isAddressEqual, recoverAddress, zeroAddress } from 'viem'
import { system } from '../../shared/runtime/index.ts'
import { fixedCredentials } from '../../server/pool-funding/aws.ts'
import { createRecoveryKmsSigner } from '../../server/recovery-kms/index.ts'

function required(name: string) {
  const value = process.env[name]

  if (!value) throw new Error(`Required: ${name}`)

  return value
}

function address(name: string) {
  const value = required(name)

  if (!isAddress(value) || value === zeroAddress) throw new Error(`Invalid address: ${name}`)

  return value
}

async function profileRole(profile: string) {
  if (!/^[\w.-]{1,64}$/.test(profile)) throw new Error('Invalid recovery role profile')

  try {

    // Keep short-lived credentials in memory. Do not relay CLI output, including on failure.
    const args = ['configure', 'export-credentials', '--profile', profile, '--format', 'process']
    const { stdout } = await promisify(execFile)('aws', args, { timeout: 15_000, maxBuffer: 8192 })
    const role = JSON.parse(stdout)
    const expiresAt = Date.parse(role.Expiration)

    if (
      role.Version !== 1 ||
      typeof role.AccessKeyId !== 'string' ||
      typeof role.SecretAccessKey !== 'string' ||
      typeof role.SessionToken !== 'string' ||
      !role.SessionToken ||
      !Number.isFinite(expiresAt) ||
      expiresAt < system.clock.now() + 30_000
    )
      throw new Error('Invalid temporary role')

    return fixedCredentials({
      accessKeyId: role.AccessKeyId,
      secretAccessKey: role.SecretAccessKey,
      sessionToken: role.SessionToken,
      expiresAt,
    })
  } catch {
    throw new Error('Unable to load temporary recovery role credentials from AWS CLI v2')
  }
}

if (process.argv.length !== 2) throw new Error('The live challenge takes no arguments')

const keyArn = required('RECOVERY_KMS_KEY_ARN')
const region = required('RECOVERY_KMS_REGION')
const expectedSigner = address('RECOVERY_KMS_SIGNER')

for (const name of ['ISSUER_ADDRESS', 'TOKEN_ADMIN_ADDRESS', 'POOL_FLOAT_ADDRESS']) {
  if (isAddressEqual(expectedSigner, address(name)))
    throw new Error('Recovery requires its own key')
}

const credentials = await profileRole(required('RECOVERY_KMS_PROFILE'))
const signer = await createRecoveryKmsSigner(
  { region, keyArn, expectedSigner },
  { credentials, fetch, clock: system.clock, scheduler: system.scheduler },
)
const hash = hashMessage('demoUSD/wallet-recovery/kms-integration/v1: not a transaction')
const signature = await signer.signDigest(hash)
const recovered = await recoverAddress({ hash, signature }).catch(() => {
  throw new Error('Could not recover the live challenge signer')
})

if (!isAddressEqual(recovered, expectedSigner)) throw new Error('Recovery challenge mismatch')

console.info('Recovery KMS challenge verified')
