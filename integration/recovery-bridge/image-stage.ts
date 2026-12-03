import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'

// The driver may be killed or time out without running a catch handler. The shell reads only
// this fixed stage label; it never reads Docker logs, assertion diffs or request bodies.
export function imageStage(stage: ImageStage) {
  writeFileSync('/fixture-stage', stage)
}

export type ImageStage =
  | 'ledger'
  | 'mtls'
  | 'ready'
  | 'source-anchor'
  | 'issuer-key'
  | 'original-challenge'
  | 'original-session'
  | 'original-eligibility'
  | 'inbox-binding'
  | 'mail'
  | 'credentials'
  | 'review-policy'
  | 'review-prepare'
  | 'review-pins'
  | 'owner-signature'
  | 'premature-approval'
  | 'holder-challenge'
  | 'holder-proof'
  | 'owner-approval'
  | 'promotion-open'
  | 'promotion-approval'
  | 'journal-release'
  | 'journal-seal'
  | 'journal-sql-type'
  | 'journal-sql-privilege'
  | 'journal-sql-constraint'
  | 'journal-packet'
  | 'journal-proof-control'
  | 'journal-fee-control'
  | 'journal-idempotence'
  | 'journal-reservation'
  | 'replay'
  | 'receipt'
  | 'settlement'
  | 'fence'
  | 'browser-bundle'
  | 'browser-launch'
  | 'browser-version'
  | 'browser-page'
  | 'browser-webauthn'
  | 'browser-credential'
  | 'chain-peers'
  | 'bridge-listener'
  | 'browser-login'
  | 'browser-enroll'
  | 'enroll-head'
  | 'enroll-broadcast'
  | 'enroll-final'
  | 'daily-login'
  | 'veto-request'
  | 'veto-notice'
  | 'veto-delivery'
  | 'veto'
  | 'silent-request'
  | 'silent-notice'
  | 'silent-wait'
  | 'release'
  | 'release-broadcast'
  | 'replacement-final'
  | 'limited-login'
  | 'limited-payment'
  | 'retired-original'
  | 'promotion-early'
  | 'expiry'
  | 'promotion-mature'
  | 'promotion-terms'
  | 'promotion-broadcast'
  | 'promotion-final'
  | 'promoted-login'
  | 'promoted-payment'

export type DiagnosticValue = string | number | boolean | null
const maxDiagnosticFacts = 32
const maxDiagnosticBytes = 1024

// One secret-free failure summary beside the stage label, printed by the shell after a strict
// pattern check. Keys are fixed lowercase words; values are enums, flags or integers. Never pass
// identifiers, bearers, hashes, addresses, bytes, proofs or exception text.
export function imageDiagnostic(facts: Record<string, DiagnosticValue>) {
  const entries = Object.entries(facts)
  assert.ok(entries.length > 0 && entries.length <= maxDiagnosticFacts)
  const line = entries
    .map(([key, value]) => {
      assert.ok(/^[a-z][a-z-]{0,23}$/.test(key), 'diagnostic key')
      const text = value === null ? 'unknown' : typeof value === 'boolean' ? yes(value) : `${value}`
      const safe = /^-?[a-z0-9][a-z0-9-]{0,39}$/.test(text)
      return key + '=' + (safe ? text : 'invalid')
    })
    .join(' ')
  assert.ok(line.length <= maxDiagnosticBytes)
  writeFileSync('/fixture-diagnostic', line)
}

function yes(value: boolean) {
  return value ? 'yes' : 'no'
}

// Only a fixed lowercase assertion label survives, such as a waitFor label. Digits are refused, so
// no hex value, identifier or count can pass; everything else is reported as "other".
export function failureLabel(error: unknown) {
  const message = error instanceof Error ? error.message : ''
  const fixed = /^[A-Za-z][A-Za-z ,']{0,63}$/.test(message)
  return fixed
    ? message
        .toLowerCase()
        .replace(/[ ,']+/g, '-')
        .slice(0, 40)
    : 'other'
}

// Trace only the first fee reservation. Expected rejections and retries must not hide the
// failing boundary. No database message, detail, parameters or proof enter the stage file.
export async function firstReservation<T>(reserve: () => Promise<T>) {
  imageStage('journal-seal')

  try {
    return await reserve()
  } catch (error) {
    if (error instanceof Error && 'code' in error) {
      switch (error.code) {
        case '42P08':
        case '42804':
          imageStage('journal-sql-type')
          break
        case '42501':
          imageStage('journal-sql-privilege')
          break
        case '23503':
        case '23505':
        case '23514':
          imageStage('journal-sql-constraint')
          break
      }
    }

    throw error
  }
}
