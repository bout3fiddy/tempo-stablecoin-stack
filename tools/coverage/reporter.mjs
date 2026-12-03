import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { relative } from 'node:path'

// Positive inventory: a new fixture or generated .ts next to production code is not admitted.
const inventory = readFileSync(new URL('./product.txt', import.meta.url), 'utf8')
  .trim()
  .split('\n')
const product = new Set(inventory)
assert.equal(product.size, inventory.length)
assert.ok(product.size <= 512)

const exclusions = [
  'Only paths in tools/coverage/product.txt are candidates; new paths require review.',
  'Tests, fixtures, harnesses, test-support, declarations, dependencies and generated outputs.',
  'SQL execution (including SQL embedded in TS), Vyper/contracts, Terraform, shell and assets.',
  'Chain/deployment tooling and observability collector outside the listed runtime files.',
]
const gaps = [
  'V8 branch ranges omit branches inside uncalled functions; not a static branch denominator.',
  'Process death is simulated in one process (sim/process.ts); no real child is killed.',
  'No browser engine, authenticator hardware, live chain, real bank, cloud or restore coverage.',
  'V8 ranges mapped by Node are execution counts, not proof of authorization or conservation.',
]
const behaviorPaths = {
  'Assertion, cookie, ownership and operator isolation': [
    'server/identity/session.database.test.ts',
  ],
  'Intent-bound final burn before payable; reject wrong or missing logs': [
    'server/redemption/settle.database.test.ts',
  ],
  'Atomic funding, simulated send/burn/payout and balanced sheet': [
    'sim/service.database.test.ts',
    'sim/ledger/sponsored.database.test.ts',
  ],
  'Simulated process deaths and restarts; original mint and bank receipt, conservation': [
    'sim/faults.database.test.ts',
    'sim/faults/crash.database.test.ts',
  ],
  'Duplicate credit for one deposit instruction is caught (mutant witness)': [
    'sim/workload/mutants.database.test.ts',
  ],
}

function integer(value) {
  assert.ok(Number.isSafeInteger(value) && value >= 0, 'Invalid reporter count')
  return value
}

export function convertCoverage(summary) {
  const files = {}
  const totals = { lines: [0, 0], branches: [0, 0] }

  for (const file of summary.files) {
    const path = relative(summary.workingDirectory, file.path)

    if (!product.has(path)) continue

    assert.ok(!Object.hasOwn(files, path), 'Duplicate mapped source')
    const row = {
      lines: [integer(file.coveredLineCount), integer(file.totalLineCount)],
      branches: [integer(file.coveredBranchCount), integer(file.totalBranchCount)],
    }

    for (const key of ['lines', 'branches']) {
      assert.ok(row[key][0] <= row[key][1], 'Inconsistent reporter counts')
      totals[key][0] += row[key][0]
      totals[key][1] += row[key][1]
    }

    files[path] = row
  }

  return { totals, files, unmeasuredFiles: inventory.filter((path) => !Object.hasOwn(files, path)) }
}

const mapped = new Set(Object.values(behaviorPaths).flat())
const isFile = (path) => statSync(path, { throwIfNoEntry: false })?.isFile() === true

function summarize(data) {
  const counts = {}

  for (const key of ['tests', 'passed', 'failed', 'skipped', 'cancelled', 'todo']) {
    counts[key] = integer(data.counts[key])
  }

  return { success: data.success === true, ...counts }
}

function observations(mode, summaries, failedFiles, exists) {
  const result = {}
  let complete = true

  for (const [behavior, paths] of Object.entries(behaviorPaths)) {
    result[behavior] = paths.map((path) => {
      const selected = true
      const present = exists(path)
      const counts = summaries.get(path) ?? null
      let status

      if (!present) status = 'missing'
      else if (failedFiles.has(path)) status = 'fail'
      else if (!counts) status = 'missing'
      else if (!counts.success || counts.failed || counts.cancelled) status = 'fail'
      else if (counts.skipped || counts.todo) status = 'skip'
      else if (counts.tests && counts.passed === counts.tests) status = 'pass'
      else status = 'missing'

      if (!present || (selected && status !== 'pass')) complete = false

      return { path, present, selected, status, counts }
    })
  }

  return { behaviorMap: result, complete }
}

function referenceHit(summary) {

  // A .ts filename alone is not proof: tsx emits compact JavaScript under that URL.
  const reference = 'shared/protocol/reference.ts'
  const line =
    readFileSync(reference, 'utf8')
      .split('\n')
      .findIndex((text) => text.startsWith('export function operationRef(')) + 1
  const file = summary.files.find(
    (item) => relative(summary.workingDirectory, item.path) === reference,
  )

  return (
    line > 1 &&
    !!file?.functions.some((fn) => fn.name === 'operationRef' && fn.line === line && fn.count > 0)
  )
}

export async function buildReport(events, revision, mode, exists = isFile) {
  assert.match(revision, /^[0-9a-f]{40}$/)
  assert.ok(mode === 'postgres')
  let coverage
  let referenceMapped = false
  let outcome
  const failedFiles = new Set()
  const summaries = new Map()

  for await (const { type, data } of events) {
    if (type === 'test:coverage') {
      coverage = convertCoverage(data.summary)
      referenceMapped = referenceHit(data.summary)
    }

    if (type === 'test:fail' && data.file) {
      const path = relative(process.cwd(), data.file)

      if (/^(?:[\w-]+\/)+[\w.-]+\.test\.ts$/.test(path) && path.length <= 200) {
        failedFiles.add(path)
        assert.ok(failedFiles.size <= 512)
      }
    }

    if (type === 'test:summary') {
      if (!data.file) outcome = summarize(data)
      else {
        const path = relative(process.cwd(), data.file)

        if (mapped.has(path)) {
          assert.ok(!summaries.has(path), 'Duplicate mapped test summary')
          summaries.set(path, summarize(data))
        }
      }
    }
  }

  assert.ok(outcome, 'Missing final test summary')
  const measured = coverage && coverage.totals.lines[1] > 0 && coverage.totals.branches[1] > 0

  const { behaviorMap, complete } = observations(mode, summaries, failedFiles, exists)

  return {
    schemaVersion: 2,
    valid: Boolean(measured && referenceMapped && outcome.success && outcome.tests && complete),
    revision,
    revisionSource: 'caller-supplied, not resolved by runner',
    node: process.version,
    mode,
    testSelection: '**/*.test.ts',
    includedPaths: inventory,
    outcome: { ...outcome, failedFiles: [...failedFiles].sort() },
    referenceMapped,
    metric: {
      counts: '[covered,total] over reported product files only',
      lines: 'Mapped physical lines including blank lines and comments, not executable statements',
      branches: 'V8-reported ranges only, omitting branches in uncalled functions',
    },
    coverage: coverage ?? convertCoverage({ files: [] }),
    exclusions,
    gaps,
    behaviorMap,
  }
}

export default async function* reporter(events) {
  const artifact = await buildReport(
    events,
    process.env.COVERAGE_REVISION,
    process.env.COVERAGE_MODE,
  )

  if (!artifact.valid) process.exitCode = 1

  const json = JSON.stringify(artifact)
  assert.ok(Buffer.byteLength(json) <= 128 * 1024, 'Coverage artifact too large')
  yield json + '\n'
}
