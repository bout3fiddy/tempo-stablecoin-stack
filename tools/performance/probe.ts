import assert from 'node:assert/strict'

export const probeWork = { iterations: 4_000_000, warmupPasses: 2 } as const
export const expectedChecksum = 903530241

// Serialized by Playwright: keep this function independent of module bindings. Warm the same
// loop that is measured; its carried checksum makes both warmups part of the verified result.
export function rendererProbe({ iterations, warmupPasses }: typeof probeWork) {
  let checksum = 1
  let start = 0

  for (let pass = 0; pass <= warmupPasses; pass++) {
    if (pass === warmupPasses) start = performance.now()

    for (let i = 0; i < iterations; i++) checksum = Math.imul(checksum ^ i, 16777619)
  }

  return { elapsedMs: performance.now() - start, checksum: checksum >>> 0 }
}

type Reading = ReturnType<typeof rendererProbe>
export interface ProbePair {
  before: Reading
  after: Reading
}

function read(value: unknown, deadlineMs: number): Reading {
  assert.ok(value && typeof value === 'object' && 'elapsedMs' in value && 'checksum' in value)
  const { elapsedMs, checksum } = value
  assert.ok(typeof elapsedMs === 'number' && elapsedMs > 0 && elapsedMs <= deadlineMs)
  assert.equal(checksum, expectedChecksum)
  return { elapsedMs, checksum }
}

export function probeStats(raw: unknown, count: number, deadlineMs: number) {
  assert.ok(Array.isArray(raw) && raw.length === count && count > 0)
  const observations = raw.map((pair: unknown) => {
    assert.ok(pair && typeof pair === 'object' && 'before' in pair && 'after' in pair)
    const before = read(pair.before, deadlineMs)
    const after = read(pair.after, deadlineMs)
    const ratio = after.elapsedMs / before.elapsedMs
    assert.ok(Number.isFinite(ratio) && ratio > 0)
    return { before, after, ratio }
  })
  const ratios = observations.map(({ ratio }) => ratio).sort((a, b) => a - b)
  return {
    ...probeWork,
    observations,
    minRatio: ratios[0]!,
    p50Ratio: ratios[Math.ceil(count / 2) - 1]!,
    maxRatio: ratios[count - 1]!,
  }
}

export class ThrottleGuardError extends Error {
  constructor(readonly throttle: ReturnType<typeof probeStats>) {
    super('Throttle probe median outside provisional guard')
  }
}
