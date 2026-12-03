import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import fc from 'fast-check'
import { testDatabase } from '../db/test-database.ts'
import { runs } from '../sim/budget.ts'
import { checkAdmission, checkedStartup, Refusal, type StartupMode } from './runtime/startup.ts'

// Properties of the startup gates. Every refusal names only its constant stage; no injected
// error text crosses the boundary.

// ---------------------------------------------------------------- EBS attachment records

// deploy/volume reads `aws ec2 describe-volumes` text through volume_metadata_ok. One bash
// process judges a whole batch of generated records.
const metadata = 'deploy/volume-metadata'
const judge = `source "$1"
while IFS= read -r -d '' mode && IFS= read -r -d '' record && IFS= read -r -d '' expected; do
  if volume_metadata_ok "$mode" "$record" "$expected"; then printf 1; else printf 0; fi
done`

interface Volume {
  mode: string
  record: string
  expected: string
}

const snapshotId = /^snap-[a-f0-9]+$/
const recordPattern =
  /^(?:True|true)\t(?:unseeded|snap-[a-f0-9]+)\tattached\t(?:False|false)$/

// The documented contract: one exact four-column record of an encrypted, attached, single-attach
// volume whose snapshot field is a literal `unseeded` or a snapshot ID. A restore also needs a
// well-formed expected snapshot ID equal to that field; any other mode is refused.
function admitted({ mode, record, expected }: Volume) {
  if (!recordPattern.test(record)) return false

  if (mode === 'live') return true

  return mode === 'restore' && snapshotId.test(expected) && record.split('\t')[1] === expected
}

const ascii = (chars: string, maxLength = 8, minLength = 0) =>
  fc.string({ unit: fc.constantFrom(...chars), minLength, maxLength })
const hex = (min: number, max: number) => ascii('0123456789abcdef', max, min)
const goodSnapshot = fc.oneof(fc.constant('unseeded'), hex(1, 17).map((h) => 'snap-' + h))
const badSnapshot = fc.oneof(
  fc.constantFrom('', 'snap-', 'snap-0123ABCD', 'SNAP-01234567', 'snap-01234567 ', 'Unseeded'),
  ascii('abcdefsnpu-0189 AT'),
)
// A well-formed record, then at most one corrupted column or a changed shape.
const flag = ascii('TtrueFals ')
const columns = {
  encrypted: [
    fc.constantFrom('True', 'true'),
    fc.oneof(fc.constantFrom('False', 'TRUE', ''), flag),
  ],
  snapshot: [goodSnapshot, badSnapshot],
  state: [
    fc.constant('attached'),
    fc.oneof(fc.constantFrom('detached', 'attaching', 'Attached', ''), ascii('atched ')),
  ],
  multi: [fc.constantFrom('False', 'false'), fc.oneof(fc.constantFrom('True', 'true', ''), flag)],
} as const
type Column = keyof typeof columns
const record = fc
  .constantFrom<Column | 'none' | 'extra' | 'short' | 'twice' | 'newline'>(
    'none', 'none', 'none', 'encrypted', 'snapshot', 'state', 'multi', 'extra', 'short', 'twice',
    'newline',
  )
  .chain((damage) =>
    fc
      .tuple(
        ...(Object.keys(columns) as Column[]).map((name) => columns[name][name === damage ? 1 : 0]),
      )
      .map((values) => {
        const line = values.join('\t')

        if (damage === 'extra') return line + '\textra'
        if (damage === 'short') return values.slice(0, 3).join('\t')
        if (damage === 'twice') return line + '\n' + line
        if (damage === 'newline') return line + '\n'

        return line
      }),
  )
const snapshot = fc.oneof(goodSnapshot, badSnapshot)
const volume = record.chain((line) =>
  fc.record({
    mode: fc.constantFrom('live', 'restore', 'restore', 'attach', ''),
    record: fc.constant(line),
    expected: fc.oneof(
      fc.constant(line.split('\t')[1] ?? ''),
      fc.constant(''),
      hex(1, 17).map((h) => 'snap-' + h),
      snapshot,
    ),
  }),
)

const unseeded = 'True\tunseeded\tattached\tFalse'
const clone = 'True\tsnap-01234567\tattached\tFalse'
// The records deploy/test-volume asserts, folded in as a fixed batch.
const fixtures: Volume[] = [
  { mode: 'live', record: unseeded, expected: '' },
  { mode: 'live', record: clone, expected: '' },
  { mode: 'restore', record: clone, expected: 'snap-01234567' },
  { mode: 'restore', record: unseeded, expected: 'snap-01234567' },
  { mode: 'restore', record: clone, expected: 'snap-12345678' },
  ...[
    'True\t\tattached\tFalse',
    'False\tunseeded\tattached\tFalse',
    'True\tunseeded\tdetached\tFalse',
    'True\tunseeded\tattached\tTrue',
    clone + '\textra',
    clone + '\n' + clone,
  ].map((bad) => ({ mode: 'live', record: bad, expected: '' })),
]

test('volume_metadata_ok admits exactly the documented attachment record', () => {
  fc.assert(
    fc.property(fc.array(volume, { minLength: 16, maxLength: 64 }), (batch) => {
      const input = batch.map((v) => `${v.mode}\0${v.record}\0${v.expected}\0`).join('')
      const verdicts = execFileSync('bash', ['-c', judge, 'judge', metadata], {
        input,
        encoding: 'utf8',
      })
      assert.equal(verdicts, batch.map((v) => (admitted(v) ? '1' : '0')).join(''))
    }),
    { seed: 0x5a71, numRuns: runs(10, 250), examples: [[fixtures]] },
  )
})

// ---------------------------------------------------------------- checked startup

const gates = ['history', 'ledger', 'policy', 'secrets', 'chain', 'migrate', 'grants']
const stageOf: Record<string, string> = {
  history: 'migration checksum',
  ledger: 'ledger',
  policy: 'public policy',
  secrets: 'secrets',
  chain: 'chain',
  migrate: 'migration',
  grants: 'grants',
}

// The gate sequence a correct startup runs, and where it stops: every identity gate in order
// before any mutation; preflight stops there; start migrates only when a migration is pending,
// then grants. No marker, approval or attestation gate exists (AGENTS.md).
function expected(mode: StartupMode, pending: boolean, fail: string | null) {
  const calls: string[] = []
  const plan = ['history', 'ledger', 'policy', 'secrets', 'chain']

  if (mode === 'start') plan.push(...(pending ? ['migrate'] : []), 'grants')

  for (const step of plan) {
    calls.push(step)

    if (step === fail) return { calls, refusal: stageOf[step]! }
  }

  return { calls, refusal: null }
}

test('startup runs every identity gate in order before any mutation, then migrates', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom<StartupMode>('start', 'preflight'),
      fc.boolean(),
      fc.constantFrom(null, ...gates),
      async (mode, pending, fail) => {
        const calls: string[] = []
        const step = (name: string) => () => {
          calls.push(name)

          if (name === fail) throw new Error('private details')
        }
        const result = checkedStartup(mode, {
          history: async () => {
            step('history')()
            return pending
          },
          ledger: step('ledger'),
          policy: step('policy'),
          secrets: step('secrets'),
          chain: step('chain'),
          migrate: step('migrate'),
          grants: step('grants'),
        })
        const outcome = expected(mode, pending, fail)

        if (outcome.refusal === null) await result
        else
          await assert.rejects(
            result,
            (e) => e instanceof Refusal && e.message === outcome.refusal,
          )

        assert.deepEqual(calls, outcome.calls)
      },
    ),
    {
      seed: 0x5a72,
      numRuns: runs(40, 400),
      examples: [
        ['start', true, null],
        ['start', false, null],
        ['preflight', true, null],
        ...gates.map((g) => ['start', true, g] as [StartupMode, boolean, string]),
      ],
    },
  )
})

// ---------------------------------------------------------------- admission

test('the backing report runs as service after start commits; failures redacted', async (t) => {
  const { db, close } = await testDatabase()
  t.after(close)
  let probe = 0

  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom<StartupMode>('start', 'preflight'),
      fc.constantFrom('ok', 'sql', 'throw'),
      fc.boolean(),
      async (mode, prepare, reportFails) => {
        const table = `committed_probe_${probe++}`
        const calls: string[] = []
        const result = checkAdmission(
          mode,
          async (role, work) => {
            calls.push(role)
            await work(db)
            calls.push('done')
          },
          async (tx) => {
            calls.push('prepare')
            await tx.exec(`CREATE TABLE ${table} (id int)`)

            if (prepare === 'sql') await tx.exec('SELECT * FROM missing_probe')
            if (prepare === 'throw') throw new Error('private prepare details')
          },
          async (service) => {
            // Reads what the migrator transaction committed: never before that commit.
            await service.transaction((tx) => tx.query(`SELECT id FROM ${table}`))
            calls.push('report')

            if (reportFails) throw new Error('private report details')
          },
        )
        const refused = (stage: string) => (e: unknown) =>
          e instanceof Refusal && e.message === stage

        if (prepare !== 'ok') {
          await assert.rejects(result, refused('database'))
          assert.deepEqual(calls, ['migrator', 'prepare'])
        } else if (mode === 'preflight') {
          await result
          assert.deepEqual(calls, ['migrator', 'prepare', 'done'])
        } else if (reportFails) {
          await assert.rejects(result, refused('backing report'))
          assert.deepEqual(calls, ['migrator', 'prepare', 'done', 'service', 'report'])
        } else {
          await result
          assert.deepEqual(calls, ['migrator', 'prepare', 'done', 'service', 'report', 'done'])
        }
      },
    ),
    {
      seed: 0x5a73,
      numRuns: runs(6, 60),
      examples: [
        ['start', 'ok', true],
        ['preflight', 'ok', true],
        ['start', 'sql', false],
      ],
    },
  )
})
