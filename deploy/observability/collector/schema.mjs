// Independent export boundary. Schema additions require explicit review on both sides.
const workerStages = [
  'worker_issue',
  'worker_broadcast',
  'worker_poll_stalled',
  'worker_scan',
  'worker_expire_unsigned',
  'worker_payout',
]
const progressValues = ['advanced', 'none', 'unreported']
const stages = new Map([
  ['http', ['request']],
  [
    'identity',
    [
      'challenge',
      'challenge_store',
      'challenge_spend',
      'transaction_open',
      'credential_lookup',
      'credential_insert',
      'counter_update',
      'verification',
      'session',
    ],
  ],
  [
    'service',
    [
      'ready',
      'worker',
      'scan_snapshot',
      'backing_report',
      'startup_process',
      'startup_ledger',
      'startup_deployment',
      'startup_payment_checks',
      'startup_sheet',
      'startup_quarantine',
      'startup_admission',
      'startup_signers',
      'startup_handlers',
      'listen',
      'drain',
      ...workerStages,
    ],
  ],
  [
    'browser_failure_untrusted',
    [
      'first_use',
      'create_credential',
      'challenge',
      'request_options',
      'get_assertion',
      'session',
      'local_binding',
    ],
  ],
])
const serverCauses = [
  'refused',
  'stale',
  'invalid_proof',
  'capacity',
  'unknown',
  'pass_unhealthy',
  'probe_refused',
  'probe_timeout',
  'overdue',
]
const browserCauses = [
  'not_allowed_ambiguous',
  'aborted',
  'security',
  'unsupported',
  'server_denied',
  'unknown',
]
const capabilities = ['insecure', 'no_passkey', 'no_json', 'available', 'unknown']
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max

export function reconstruct(bytes) {
  if (bytes.length > 512 || bytes.at(-1) !== 10) return

  const text = bytes.subarray(0, -1).toString('latin1')

  if (/[^ -~]/.test(text)) return

  let input

  try {
    input = JSON.parse(text)
  } catch {
    return
  }

  if (!input || typeof input !== 'object' || Array.isArray(input)) return

  const { event, stage, outcome, cause, capability, progress, status, durationMs } = input
  const { dropped, suppressed, supportRef } = input

  if (!stages.get(event)?.includes(stage) || !['ok', 'failed'].includes(outcome)) return

  if (!integer(dropped, 0, Number.MAX_SAFE_INTEGER)) return

  if (!integer(suppressed, 0, Number.MAX_SAFE_INTEGER)) return

  if (
    supportRef !== undefined &&
    (typeof supportRef !== 'string' ||
      supportRef.length !== 18 ||
      !/^S-[a-f0-9]{16}$/.test(supportRef))
  )
    return

  const record = { event, stage, outcome, dropped, suppressed, supportRef }

  if (event === 'browser_failure_untrusted') {
    if (outcome !== 'failed' || !capabilities.includes(capability)) return

    if (!browserCauses.includes(cause)) return

    Object.assign(record, { cause, capability })
  } else {
    if (cause !== undefined && !serverCauses.includes(cause)) return

    if (status !== undefined && !integer(status, 100, 599)) return

    if (durationMs !== undefined && !integer(durationMs, 0, 600000)) return

    // Progress is only a successful worker pass summary; never on other stages or failures.
    if (
      progress !== undefined &&
      (event !== 'service' ||
        outcome !== 'ok' ||
        !workerStages.includes(stage) ||
        !progressValues.includes(progress))
    )
      return

    Object.assign(record, { cause, progress, status, durationMs })
  }

  if (Object.keys(input).some((key) => !Object.hasOwn(record, key))) return

  return JSON.stringify(record)
}
