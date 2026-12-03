import type { PoolClient } from 'pg'
import { awsJson, type CredentialSource } from '../pool-funding/aws.ts'
import {
  recoveryDatabase,
  requireRecovery as check,
  type RecoveryIamConnection,
} from '../recovery-store/database.ts'
import type { GenerationPin } from './fence.ts'
import { boundedText, type PrivateTransport } from './transport.ts'

// One cursor for the dedicated database, not a per-wallet sequence. Take the row lock BEFORE
// reading Dynamo. Otherwise a successful concurrent writer can look like a restored snapshot.
export function revisionFence(
  io: PrivateTransport,
  credentials: CredentialSource,
  pin: GenerationPin,
  connection: RecoveryIamConnection,
) {
  check(/^[\w.-]{3,255}$/.test(pin.table))
  check(/^db-[A-Z0-9]{1,64}$/.test(pin.resourceId))
  check(pin.generation > 0n)
  check(pin.generation <= 9223372036854775807n)
  const db = recoveryDatabase(connection)
  const Key = { scope: { S: 'wallet-recovery' } }
  const stopController = new AbortController()
  let stopped = false

  function latchStop() {
    if (stopped) return

    stopped = true
    stopController.abort()
  }

  async function dynamo(method: 'GetItem' | 'UpdateItem', body: object) {
    check(!stopped)
    const signal = io.scheduler.timeout(2000)

    try {
      return await awsJson(
        {
          credentials,
          region: 'eu-north-1',
          now: () => io.clock.now(),
          timeout: () => signal,
          async fetch(url, init) {
            const r = await io.fetch(url, { ...init, signal, redirect: 'error' })
            return { status: r.status, headers: r.headers, text: () => boundedText(r, 4096) }
          },
        },
        'dynamodb',
        'DynamoDB_20120810.' + method,
        { TableName: pin.table, Key, ...body },
      )
    } catch {

      // An ambiguous UpdateItem can leave the external cursor one ahead and requires startup
      // reconcile(). A transient read-only GetItem error causes no state ambiguity: refuse the
      // single call without wedging the process.
      if (method === 'UpdateItem') latchStop()

      throw new Error('External recovery revision unavailable')
    }
  }

  async function cursor(tx: PoolClient, writer: boolean) {
    const { rows } = await tx.query(`SELECT db_id,generation,revision FROM recovery.fence
      WHERE singleton FOR ${writer ? 'UPDATE' : 'SHARE'}`)
    const row = rows[0]
    check(row)
    check(rows.length === 1)
    check(row.db_id === pin.resourceId)
    check(row.generation === String(pin.generation))
    check(/^(0|[1-9]\d{0,18})$/.test(row.revision))
    return BigInt(row.revision)
  }

  async function current(signal?: AbortSignal) {
    signal?.throwIfAborted()
    await db.transaction(async (tx) => {
      const revision = await cursor(tx, false)
      const r = await dynamo('GetItem', { ConsistentRead: true })
      const item = r.Item as Record<string, { N?: string; S?: string }> | undefined

      if (
        item?.scope?.S !== Key.scope.S ||
        item.db_id?.S !== pin.resourceId ||
        item.generation?.N !== String(pin.generation) ||
        item.revision?.N !== String(revision)
      ) {
        latchStop()
      }

      check(!stopped)
    })
    signal?.throwIfAborted()
    check(!stopped)
    return pin.generation
  }

  // Called on the SAME client after protected writes and before COMMIT. A failed SQL commit
  // after the external CAS strands the cursor one ahead; the CAS records this transaction's ID so
  // that reconcile() can later prove the stranding writer aborted.
  async function beforeCommit(tx: PoolClient) {
    const dirty = await tx.query(`SELECT current_setting('demousd.recovery_dirty',true) AS dirty`)

    if (dirty.rows[0]?.dirty !== 'yes') return

    const previous = await cursor(tx, true)
    const next = previous + 1n
    check(next <= 9223372036854775807n)
    const result = await tx.query(
      `UPDATE recovery.fence SET revision=$1 WHERE singleton
      AND generation=$2 AND db_id=$3 AND revision=$4 RETURNING revision`,
      [String(next), String(pin.generation), pin.resourceId, String(previous)],
    )
    check(result.rows[0]?.revision === String(next))
    const writer = await tx.query(`SELECT pg_current_xact_id()::text AS xid`)
    const xid = writer.rows[0]?.xid
    check(typeof xid === 'string')
    check(/^[1-9]\d{0,19}$/.test(xid))
    await dynamo('UpdateItem', {
      ConditionExpression: '#db = :db AND #gen = :gen AND #rev = :previous',
      UpdateExpression: 'SET #rev = :next, #writer = :xid',
      ExpressionAttributeNames: {
        '#db': 'db_id',
        '#gen': 'generation',
        '#rev': 'revision',
        '#writer': 'writer',
      },
      ExpressionAttributeValues: {
        ':db': { S: pin.resourceId },
        ':gen': { N: String(pin.generation) },
        ':previous': { N: String(previous) },
        ':next': { N: String(next) },
        ':xid': { S: xid },
      },
    })
    check(!stopped)
    await tx.query(`SELECT set_config('demousd.recovery_dirty','sealed',true)`)
  }

  // Run once at startup, before current(). A writer whose external CAS applied but whose SQL
  // commit then failed (an ambiguous CAS reply, a refused COMMIT, a kill between the two) leaves
  // the external revision exactly one ahead. Advance the cursor to it only when that writer's
  // own transaction is aborted in this database: none of its rows committed, so nothing is lost
  // or replayed. Under the row lock no other writer is in flight. Trust boundary: AWS RDS PITR
  // allocates a new DbiResourceId (db_id), which stops admission before reconcile(); same-db_id
  // physical volume snapshots captured mid-commit are outside this xid check.
  async function reconcile(signal?: AbortSignal) {
    signal?.throwIfAborted()
    await db.transaction(async (tx) => {
      const revision = await cursor(tx, true)
      const r = await dynamo('GetItem', { ConsistentRead: true })
      const item = r.Item as Record<string, { N?: string; S?: string }> | undefined
      const pinned =
        item?.scope?.S === Key.scope.S &&
        item.db_id?.S === pin.resourceId &&
        item.generation?.N === String(pin.generation)

      if (!pinned || item.revision?.N === String(revision)) return

      check(item.revision?.N === String(revision + 1n))
      const xid = item.writer?.S
      check(typeof xid === 'string')
      check(/^[1-9]\d{0,19}$/.test(xid))
      const status = await tx.query(`SELECT pg_xact_status($1::xid8) AS status`, [xid])
      check(status.rows[0]?.status === 'aborted')
      const advanced = await tx.query(
        `UPDATE recovery.fence SET revision=$1 WHERE singleton AND generation=$2 AND db_id=$3
        AND revision=$4 RETURNING revision`,
        [String(revision + 1n), String(pin.generation), pin.resourceId, String(revision)],
      )
      check(advanced.rows[0]?.revision === String(revision + 1n))
    })
    signal?.throwIfAborted()
  }

  // Structural typing alone cannot prove that an older store consumes beforeCommit. Refuse
  // startup unless the installed transaction manager invokes the hook on its checked-out client.
  async function verifyCommitBoundary() {
    let active: PoolClient | undefined
    let witnessed = false
    const boundary = {
      ...connection,
      async beforeCommit(tx: PoolClient) {
        check(tx === active)
        check(!witnessed)
        await beforeCommit(tx)
        witnessed = true
      },
    }
    const probe = recoveryDatabase(boundary)

    try {
      await probe.transaction(async (tx) => {
        active = tx
      })
      check(witnessed)
    } finally {
      await probe.close()
    }
  }

  return {
    current,
    reconcile,
    beforeCommit,
    verifyCommitBoundary,
    stopped: stopController.signal,
    close: db.close,
  }
}
