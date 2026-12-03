// Recovery proofs are not login challenges or Tempo transaction digests.
export const recoveryChallengeDomain = 'demoUSD/recovery/v1/'
export const recoveryNonceBytes = 32
export const recoveryTimeoutMs = 120_000
export const recoveryProofLimitBytes = 32_768

// The backup key is a discoverable passkey whose user handle names its wallet, so a signed-out
// recovery starts from the key alone. One handle per wallet: a later setup on the same
// authenticator replaces the earlier backup key instead of leaving a dead one in the picker.
export const backupHandlePrefix = 'demoUSD/backup/v1:'

// Recovery starts with sha256(domain + backup credential ID) as 0x-prefixed lowercase hex.
// It is a lookup handle, not authority: the backup key still has to prove possession and sign.
export const backupStartDomain = 'demoUSD/backup-key/v1:'

export type RecoveryRole = 'A' | 'H' | 'B'
export type RegistrationRole = Exclude<RecoveryRole, 'A'>

// Only this request and the browser's native credential JSON cross the ceremony boundary.
export type RecoveryRequest = { origin: string } & (
  | { kind: 'register'; role: RegistrationRole; options: PublicKeyCredentialCreationOptionsJSON }
  | { kind: 'possess'; role: RecoveryRole; options: PublicKeyCredentialRequestOptionsJSON }
)

export interface RecoveryKey {
  readonly id: string
  readonly publicKey: `0x${string}` // Canonical lowercase X || Y, as in wallet/identity.
  readonly rpId: string
  readonly address: string // Signer address, not necessarily the wallet being recovered.
  readonly counter: number
}

export interface RecoveryContext {
  readonly operationId: string
  readonly replayContext: string
  readonly intent: string
  readonly configCommitment: string
  readonly wallet: string
}

// Server results only. Registration with none attestation is not proof of possession.
export type VerifiedRecoveryCredential = RecoveryContext & {
  readonly credential: RecoveryKey
} & (
    | { readonly kind: 'registered'; readonly role: RegistrationRole }
    | { readonly kind: 'possession-verified'; readonly role: RecoveryRole }
  )
