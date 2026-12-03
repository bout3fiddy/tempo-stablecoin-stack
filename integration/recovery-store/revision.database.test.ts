// Use disposable PostgreSQL only; never use an installed production fence. RECOVERY_TEST_CA_FILE
// selects native PostgreSQL TLS; otherwise the loopback fixture provides the TLS endpoint.
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import type { TestContext } from 'node:test'
import fc from 'fast-check'
import { fileURLToPath } from 'node:url'
import { system } from '../../shared/runtime/index.ts'
import { revisionFence } from '../../server/recovery-runtime/revision.ts'
import type { PrivateTransport } from '../../server/recovery-runtime/transport.ts'
import {
  recoveryDatabase,
  RecoveryRefusal,
  type RecoveryIamConnection,
} from '../../server/recovery-store/database.ts'
import { migrateRecovery } from '../../server/recovery-store/migrate.ts'
import { loopbackPostgresTls } from './tls-fixture.ts'
import { deferred, fixtureUrl, world } from './world.ts'
import * as legacy from './legacy-store.ts'

const testOptions = { timeout: 30000 }
const pin = { table: 'test-journal', resourceId: 'db-FIXTURE', generation: 1n }
const credentials = async () => ({
  accessKeyId: 'fixture',
  secretAccessKey: 'fixture',
  sessionToken: null,
  expiresAt: null,
})

async function connection(t: TestContext): Promise<RecoveryIamConnection> {
  const url = new URL(fixtureUrl())
  const caFile = process.env.RECOVERY_TEST_CA_FILE
  const tls = caFile
    ? { port: Number(url.port || 5432), ca: system.files.read(caFile, 512 * 1024).toString('utf8') }
    : await loopbackPostgresTls(url)

  if ('close' in tls) t.after(tls.close)

  return {
    host: 'localhost',
    port: tls.port,
    user: decodeURIComponent(url.username),
    ca: tls.ca,
    getAuthToken: async () => decodeURIComponent(url.password),
  }
}

// Load the unmodified runtime probe with only its store import pointed at the older contract.
async function legacyProbe(io: PrivateTransport, target: RecoveryIamConnection) {
  const url = new URL('../../server/recovery-runtime/revision.ts?legacy', import.meta.url)
  const hooks = registerHooks({
    resolve(specifier, context, resolve) {
      if (context.parentURL === url.href && specifier === '../recovery-store/database.ts') {
        return resolve(new URL('./legacy-store.ts', import.meta.url).href, context)
      }

      return resolve(specifier, context)
    },
  })

  try {
    const loaded: typeof import('../../server/recovery-runtime/revision.ts') = await import(
      url.href
    )
    return loaded.revisionFence(io, credentials, pin, target)
  } finally {
    hooks.deregister()
  }
}

test(
  'readiness witnesses the same client, not merely a successful COMMIT',
  testOptions,
  async (t) => {
    const io = {
      ...system,
      fetch: async () => assert.fail('readiness probe must not burn revisions'),
    }
    const target = await connection(t)
    const current = revisionFence(io, credentials, pin, target)
    const old = await legacyProbe(io, target)

    try {
      await migrateRecovery(fixtureUrl(), system.files)
      let version: number | undefined
      await assert.rejects(
        migrateRecovery(
          {
            ...target,
            async beforeCommit(tx) {
              const result = await tx.query('SELECT version FROM recovery.version')
              version = result.rows[0]?.version
              throw new RecoveryRefusal()
            },
          },
          system.files,
        ),
        RecoveryRefusal,
      )
      assert.equal(version, 1)

      await fc.assert(
        fc.asyncProperty(fc.integer({ min: 1, max: 3 }), async (attempts) => {
          for (let i = 0; i < attempts; i++) {
            const previous = legacy.completed
            await current.verifyCommitBoundary()
            await assert.rejects(old.verifyCommitBoundary(), RecoveryRefusal)
            assert.equal(legacy.completed, previous + 1)
          }
        }),
        { seed: 70241, numRuns: 2 },
      )
    } finally {
      await Promise.all([current.close(), old.close()])
    }
  },
)

const deliveryFaults = ['reject', 'aborted SQL', 'timeout', 'migration recursion'] as const

async function deliveryFault(
  target: RecoveryIamConnection,
  fault: (typeof deliveryFaults)[number],
) {
  const w = world()
  const observer = w.worker()
  const { terms, scope } = w.packet()
  const release = deferred()
  const finished = deferred()
  let failedBackend = 0
  let nextBackend = 0
  let reconnect = false
  let lateQueryRefused = false
  let observed: string | undefined
  let calls = 0
  const writer = w.worker(system.scheduler, {
    ...target,
    async beforeCommit(tx) {
      calls++
      const r = await tx.query(
        'SELECT state,pg_backend_pid() AS pid FROM recovery.intent WHERE id=$1',
        [scope.id],
      )

      if (reconnect) {
        nextBackend = r.rows[0]?.pid
        return
      }

      failedBackend = r.rows[0]?.pid
      observed = r.rows[0]?.state

      if (fault === 'migration recursion') return migrateRecovery(target, system.files)

      if (fault === 'aborted SQL') {
        await assert.rejects(tx.query('SELECT 1 / 0'), { code: '22012' })
        return
      }

      if (fault === 'timeout') {
        await tx.query("SET LOCAL idle_in_transaction_session_timeout='50ms'")
        await release.done

        try {
          await tx.query('SELECT 1')
        } catch {
          lateQueryRefused = true
        } finally {
          finished.release()
        }

        return
      }

      throw new RecoveryRefusal()
    },
  })

  try {
    await observer.enroll(w.wallet, 0)
    await observer.open(terms)
    await assert.rejects(writer.deliver(scope), RecoveryRefusal)
    assert.equal(calls, 1)
    assert.equal(observed, 'delivering')
    assert.ok(failedBackend > 0)
    reconnect = true
    assert.equal(await writer.enrollmentEpoch(w.wallet), 1)
    assert.ok(nextBackend > 0 && nextBackend !== failedBackend)
    assert.equal((await observer.active(w.wallet))?.state, 'notice')
    assert.equal(w.state.deliveries, 0)

    if (fault === 'timeout') {
      release.release()
      await finished.done
      assert.equal(lateQueryRefused, true)
    }
  } finally {
    release.release()
    await w.close()
  }
}

test('failed commit hooks cannot release a journal notice', testOptions, async (t) => {
  const target = await connection(t)
  await migrateRecovery(fixtureUrl(), system.files)
  await fc.assert(
    fc.asyncProperty(fc.constantFrom(...deliveryFaults), (fault) => deliveryFault(target, fault)),
    {
      examples: deliveryFaults.map((fault) => [fault]),
      seed: 70241,
      numRuns: deliveryFaults.length,
    },
  )
})

const crashPoints = [
  'before CAS',
  'rotated generation',
  'lost CAS reply',
  'SQL commit refusal',
  'after commit',
  'rewound after commit',
] as const

const fixtureTables = [
  'operation',
  'operation_capacity',
  'browser_step',
  'new_key',
  'enrollment',
  'intent',
  'transition',
  'promotion',
  'outflow_lane',
  'outflow_generation',
]

async function installFixture(db: ReturnType<typeof recoveryDatabase>) {
  const path = fileURLToPath(new URL('../../deploy/recovery/revision.sql', import.meta.url))
  const triggers = system.files.read(path, 8192).toString('utf8')

  // Prefix only fixture objects: do not install triggers on other tests' journal tables or
  // introduce an unrelated schema that would (correctly) block a concurrent migration.
  await db.transaction(async (tx) => {
    await tx.query(`CREATE TABLE recovery.fence (singleton boolean PRIMARY KEY, db_id text,
      generation bigint, revision bigint)`)
    await tx.query('INSERT INTO recovery.fence VALUES (true,$1,1,0)', [pin.resourceId])

    for (const table of fixtureTables) {
      await tx.query(`CREATE TABLE recovery.fixture_${table} (n integer)`)
    }

    await tx.query(triggers.replaceAll('recovery.', 'recovery.fixture_'))
  })
}

async function crash(
  target: RecoveryIamConnection,
  point: (typeof crashPoints)[number],
  writes: number,
) {
  const observer = recoveryDatabase(target)
  let generation = pin.generation
  let external = 0
  let writerXid: string | undefined
  let requests = 0
  const io: PrivateTransport = {
    ...system,
    async fetch(_url, init) {
      const body = JSON.parse(String(init.body))
      const method = new Headers(init.headers).get('x-amz-target')

      if (method === 'DynamoDB_20120810.GetItem') {
        assert.equal(body.ConsistentRead, true)
        return Response.json({
          Item: {
            scope: { S: 'wallet-recovery' },
            db_id: { S: pin.resourceId },
            generation: { N: String(generation) },
            revision: { N: String(external) },
            ...(writerXid && { writer: { S: writerXid } }),
          },
        })
      }

      assert.equal(method, 'DynamoDB_20120810.UpdateItem')
      requests++
      const values = body.ExpressionAttributeValues
      assert.equal(body.ConditionExpression, '#db = :db AND #gen = :gen AND #rev = :previous')
      assert.equal(values[':db'].S, pin.resourceId)
      assert.equal(values[':gen'].N, String(pin.generation))

      if (values[':gen'].N !== String(generation)) throw new Error('generation CAS refused')

      assert.equal(values[':previous'].N, String(external))
      assert.equal(values[':next'].N, String(external + 1))

      if (point === 'before CAS') throw new Error('refused CAS')

      assert.equal(body.UpdateExpression, 'SET #rev = :next, #writer = :xid')
      assert.match(values[':xid'].S, /^[1-9]\d*$/)
      external++
      writerXid = values[':xid'].S

      if (point === 'lost CAS reply') throw new Error('reply lost')

      return Response.json({})
    },
  }
  const fence = revisionFence(io, credentials, pin, target)
  const restart = revisionFence(io, credentials, pin, target)
  const writer = recoveryDatabase({ ...target, beforeCommit: fence.beforeCommit })
  let created = false
  let restarted = false

  try {
    await installFixture(observer)
    created = true
    assert.equal(await fence.current(), 1n)
    await assert.rejects(
      observer.transaction((tx) => tx.query('INSERT INTO recovery.fixture_intent VALUES (0)')),
      RecoveryRefusal,
    )
    await writer.transaction((tx) => tx.query('DELETE FROM recovery.fixture_intent WHERE false'))
    assert.equal(requests, 0)

    if (point === 'rotated generation') generation++

    const mutation = writer.transaction(async (tx) => {
      await tx.query('INSERT INTO recovery.fixture_intent SELECT generate_series(1,$1::int)', [
        writes,
      ])

      if (point === 'SQL commit refusal') {
        await tx.query(`CREATE TEMP TABLE collision (n int UNIQUE DEFERRABLE INITIALLY DEFERRED)`)
        await tx.query('INSERT INTO collision VALUES (1),(1)')
      }

      return writes
    })
    const committed = point === 'after commit' || point === 'rewound after commit'

    if (committed) assert.equal(await mutation, writes)
    else await assert.rejects(mutation, RecoveryRefusal)

    const result = await observer.transaction((tx) =>
      tx.query(`SELECT revision, (SELECT count(*)::int FROM recovery.fixture_intent) AS writes
        FROM recovery.fence`),
    )
    assert.deepEqual(result.rows, [
      { revision: committed ? '1' : '0', writes: committed ? writes : 0 },
    ])
    assert.equal(requests, 1)
    assert.equal(external, point === 'before CAS' || point === 'rotated generation' ? 0 : 1)

    // A restored copy keeps its db_id but carries an older cursor: the external revision is one
    // ahead of a writer that did commit. That gap is not a stranded abort and stays refused.
    if (point === 'rewound after commit')
      await observer.transaction((tx) => tx.query('UPDATE recovery.fence SET revision=0'))

    const stranded = point === 'lost CAS reply' || point === 'SQL commit refusal'

    if (point === 'before CAS' || point === 'after commit')
      assert.equal(await restart.current(), 1n)
    else await assert.rejects(restart.current(), RecoveryRefusal)

    // A fresh process, replacing the one above, reconciles before its first read. Only a
    // proven-aborted writer one revision behind is repaired; the rotated generation and the
    // rewound copy stay stranded.
    restarted = true
    await restart.close()
    const next = revisionFence(io, credentials, pin, target)

    try {
      if (stranded || point === 'before CAS' || point === 'after commit') {
        await next.reconcile()
        assert.equal(await next.current(), 1n)
        const repaired = await observer.transaction((tx) =>
          tx.query('SELECT revision FROM recovery.fence'),
        )
        assert.deepEqual(repaired.rows, [{ revision: point === 'before CAS' ? '0' : '1' }])
      } else {
        if (point === 'rewound after commit')
          await assert.rejects(next.reconcile(), RecoveryRefusal)
        else await next.reconcile()

        await assert.rejects(next.current(), RecoveryRefusal)
      }
    } finally {
      await next.close()
    }
  } finally {
    try {
      if (created)
        await observer.transaction(async (tx) => {
          for (const table of fixtureTables) await tx.query(`DROP TABLE recovery.fixture_${table}`)

          await tx.query(
            'DROP FUNCTION recovery.fixture_mark_dirty(), recovery.fixture_require_sealed()',
          )
          await tx.query('DROP TABLE recovery.fence')
        })
    } finally {
      await Promise.all([
        writer.close(),
        observer.close(),
        fence.close(),
        ...(restarted ? [] : [restart.close()]),
      ])
    }
  }
}

test('external revision and Postgres have distinct crash boundaries', testOptions, async (t) => {
  const target = await connection(t)
  await migrateRecovery(fixtureUrl(), system.files)
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom(...crashPoints),
      fc.integer({ min: 1, max: 16 }),
      (point, writes) => crash(target, point, writes),
    ),
    {
      examples: crashPoints.map((point) => [point, 3]),
      seed: 70241,
      numRuns: crashPoints.length + 2,
    },
  )
})

test(
  'transient GetItem errors do not wedge revisionFence, while mismatches latch stopped',
  testOptions,
  async (t) => {
    const target = await connection(t)
    await migrateRecovery(fixtureUrl(), system.files)
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 3 }), async (blips) => {
        const observer = recoveryDatabase(target)
        let mode: 'ok' | 'transient' | 'mismatch' = 'ok'
        const io: PrivateTransport = {
          ...system,
          async fetch(_url, init) {
            const method = new Headers(init.headers).get('x-amz-target')
            assert.equal(method, 'DynamoDB_20120810.GetItem')

            if (mode === 'transient') throw new Error('transient network blip')

            return Response.json({
              Item: {
                scope: { S: 'wallet-recovery' },
                db_id: { S: pin.resourceId },
                generation: { N: String(pin.generation) },
                revision: { N: mode === 'mismatch' ? '1' : '0' },
              },
            })
          },
        }
        const fence = revisionFence(io, credentials, pin, target)
        let created = false

        try {
          await installFixture(observer)
          created = true
          assert.equal(await fence.current(), 1n)
          assert.equal(fence.stopped.aborted, false)

          mode = 'transient'

          for (let i = 0; i < blips; i++) {
            await assert.rejects(fence.current(), RecoveryRefusal)
            assert.equal(fence.stopped.aborted, false, 'transient GetItem must not latch stopped')
          }

          mode = 'ok'
          assert.equal(await fence.current(), 1n, 'recovers cleanly once GetItem succeeds')
          assert.equal(fence.stopped.aborted, false)

          mode = 'mismatch'
          await assert.rejects(fence.current(), RecoveryRefusal)
          assert.equal(fence.stopped.aborted, true, 'confirmed mismatch must latch stopped')

          mode = 'ok'
          await assert.rejects(fence.current(), RecoveryRefusal, 'latched stop stays refused')
        } finally {
          try {
            if (created) {
              await observer.transaction(async (tx) => {
                for (const table of fixtureTables) {
                  await tx.query(`DROP TABLE recovery.fixture_${table}`)
                }

                await tx.query(
                  'DROP FUNCTION recovery.fixture_mark_dirty(), recovery.fixture_require_sealed()',
                )
                await tx.query('DROP TABLE recovery.fence')
              })
            }
          } finally {
            await Promise.all([observer.close(), fence.close()])
          }
        }
      }),
      { seed: 70242, numRuns: 2, examples: [[2]] },
    )
  },
)
