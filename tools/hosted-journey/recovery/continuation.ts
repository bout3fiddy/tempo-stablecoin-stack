// One owner-authorized fresh enrollment for a campaign stranded in `email`. A refused or lost
// enroll reply leaves `busy` set with no continue or start code, and nothing can resume that
// setup. This is not a general way to clear a busy fence: it admits exactly one checkpoint shape,
// once per private directory. That shape is stage `email`, busy, the original release pins,
// wallets and daily credential, nothing spent or reserved, and no later evidence or received mail.
// The checkpoint must be at least 17 minutes old, so the stranded setup (15 minutes) and its staged
// inbox witness (16 minutes) have expired. run.ts then checks the finalized chain itself.
//
// The reservation is continuation.json: created exclusively, fsynced, and holding the original
// checkpoint and its SHA-256, before the checkpoint names it. It is never removed. A crash before
// creation leaves the stranded checkpoint unchanged. After that point, every continuation and
// every later stage is refused unless the checkpoint and the record name each other.
//
// The stranded stage signed in with A after its last checkpoint, so the ledger holds a higher
// WebAuthn counter than the saved credential. Replaying the saved count would be refused as a
// counter regression. The reservation advances the same credential's count by a fixed allowance;
// the record keeps the original.
import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { check } from '../../local-journey/safety.ts'
import { privateInput, type exclusive } from './private.ts'

export const continueFlag = '--continue-stranded-email'
export const strandedSettleMs = 17 * 60_000
export const signCountAllowance = 1_000
const recordName = 'continuation.json'

// Received inputs belong to the stranded setup; never match them to the new one.
const receivedInputs = ['verify.mail', 'verify.reference', 'veto.mail', 'notice.mail']
const strandedKeys: ReadonlySet<string> = new Set([
  'version',
  'stage',
  'busy',
  'origin',
  'build',
  'manifest',
  'spent',
  'payments',
  'wallet',
  'recipientPoint',
  'A',
])

export interface Continued {
  at: number
  original: string
}

// The fields of run.ts State that a continuation reads or binds.
export interface Checkpoint {
  version: number
  stage: string
  busy: boolean
  origin: string
  build: string
  manifest: string
  spent: readonly string[]
  payments: object
  wallet?: { sender: string; recipient: string }
  recipientPoint?: string
  A?: { credentialId: string; signCount: number }
  continued?: Continued
}

interface Reservation {
  from: 'email'
  at: number
  original: string
  checkpoint: Checkpoint
}

const sha256 = (raw: string) => createHash('sha256').update(raw, 'utf8').digest('hex')

function absent(dir: string, name: string) {
  try {
    lstatSync(join(dir, name))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true

    throw error
  }

  return false
}

// Read-only. Runs before any network read or write; `raw` is the checkpoint text as read.
export function strandedEmail(dir: string, s: Checkpoint, raw: string, now: number): Continued {
  check(absent(dir, recordName) && s.continued === undefined, 'Continuation already used')
  check(s.version === 4 && s.stage === 'email' && s.busy, 'Only a stranded email stage continues')
  check(
    Object.keys(s).every((key) => strandedKeys.has(key)) && s.wallet && s.A && s.recipientPoint,
    'Checkpoint is not the stranded email shape',
  )
  check(
    Array.isArray(s.spent) && s.spent.length === 0 && Object.keys(s.payments).length === 0,
    'Spend budget was reserved',
  )
  check(
    receivedInputs.every((name) => absent(dir, name)) && absent(dir, 'receipt.json'),
    'Remove mail inputs left from the stranded setup',
  )
  check(JSON.stringify(JSON.parse(raw)) === raw, 'Checkpoint is not canonical')
  const written = lstatSync(join(dir, 'state.json')).mtimeMs
  check(
    Number.isFinite(written) && written > 0 && now >= written + strandedSettleMs,
    'Stranded setup may still be live; rerun 17 minutes after its checkpoint',
  )
  return { at: now, original: sha256(raw) }
}

// The one atomic reservation. Call immediately before the email step, after live checks.
export function reserveContinuation(
  lock: Pick<ReturnType<typeof exclusive>, 'save' | 'record'>,
  s: Checkpoint,
  raw: string,
  continued: Continued,
) {
  check(
    s.continued === undefined &&
      s.stage === 'email' &&
      s.busy &&
      s.spent.length === 0 &&
      Object.keys(s.payments).length === 0 &&
      s.A &&
      Number.isSafeInteger(s.A.signCount) &&
      s.A.signCount >= 0 &&
      continued.original === sha256(raw),
    'Checkpoint changed before the continuation',
  )
  const reservation: Reservation = { from: 'email', ...continued, checkpoint: JSON.parse(raw) }
  lock.record(recordName, reservation)
  s.continued = { ...continued }
  s.A.signCount += signCountAllowance
  lock.save(s)
}

// Every run. The record and checkpoint must name each other, and the continued campaign keeps the
// original origin, build, manifest, both wallets and the daily credential while it exists.
export function boundContinuation(dir: string, s: Checkpoint) {
  const raw = privateInput(dir, recordName)

  if (raw === undefined) {
    check(s.continued === undefined, 'Continuation record missing')
    return
  }

  const r = JSON.parse(raw) as Reservation
  const o = r.checkpoint
  check(
    r.from === 'email' &&
      typeof o === 'object' &&
      o !== null &&
      sha256(JSON.stringify(o)) === r.original &&
      s.continued?.at === r.at &&
      s.continued.original === r.original,
    'Continuation reserved but not recorded in the checkpoint',
  )
  check(
    o.origin === s.origin &&
      o.build === s.build &&
      o.manifest === s.manifest &&
      o.wallet !== undefined &&
      o.wallet.sender === s.wallet?.sender &&
      o.wallet.recipient === s.wallet?.recipient &&
      o.recipientPoint === s.recipientPoint &&
      (s.A === undefined || s.A.credentialId === o.A?.credentialId),
    'Continuation bound to another campaign',
  )
}
