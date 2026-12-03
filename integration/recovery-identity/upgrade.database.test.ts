import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import fc from 'fast-check'
import { runs } from '../../sim/budget.ts'
import { testDatabase } from '../../db/test-database.ts'
import { issueSession } from '../../server/identity/http.ts'
import { assertRecoveryMigration, createReceipt, world } from './world.ts'

// Build the old schema with its original files, not a hand-written approximation of 003.
// Apply 004 to this occupied ledger after the original registration, session and credit exist.
async function upgrade(sessionCount: number, seed: bigint) {
  assert.ok(process.env.DATABASE_URL, 'Migration requires real PostgreSQL')
  const cookies: string[] = []
  const { db, close } = await testDatabase(async (db) => {
    const w = world(db, seed)
    await db.transaction(async (tx) => {
      await tx.exec(`CREATE TABLE schema_migrations(name text PRIMARY KEY,sha256 text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now())`)

      for (const name of ['001-payments.sql', '002-delivery.sql', '003-session-credential.sql']) {
        const path = fileURLToPath(new URL(`../../db/migrations/${name}`, import.meta.url))
        const bytes = w.runtime.files.read(path, 524288)
        await tx.exec(bytes.toString('utf8'))
        await tx.query('INSERT INTO schema_migrations(name,sha256) VALUES($1,$2)', [
          name,
          createHash('sha256').update(bytes).digest('hex'),
        ])
      }

      await tx.query(
        `INSERT INTO credentials(id,public_key,rp_id,wallet,counter)
        VALUES($1,$2,'localhost',$3,0)`,
        [w.a.id, w.a.publicKey, w.a.wallet],
      )

      for (let i = 0; i < sessionCount; i++) {
        const session = await issueSession(
          tx,
          w.runtime.entropy,
          new Date(w.runtime.clock.now()),
          w.a.id,
        )
        cookies.push(`__Host-demousd-wallet=${session.value}`)
      }
    })
    await createReceipt(db, w)
  })

  try {
    await assertRecoveryMigration(db)
    const w = world(db, seed)
    const expected = { credentialId: w.a.id, publicKey: w.a.publicKey, wallet: w.a.wallet }

    for (const cookie of cookies) {
      const restored = await w.read(cookie)
      assert.equal(restored.status, 200)
      assert.deepEqual(await restored.json(), expected)
    }

    const fresh = await w.login(w.a)
    assert.equal(fresh.status, 200)
    assert.deepEqual(await fresh.json(), expected)
    const credits = await db.transaction((tx) =>
      tx.query('SELECT actual_credited_address,units::text FROM delivered_user_credits'),
    )
    assert.deepEqual(credits.rows, [{ actual_credited_address: w.a.wallet, units: '10000' }])
  } finally {
    await close()
  }
}

test('004 preserves the original registration, bound cookie and delivered credit', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 0, max: 4 }), fc.nat(), (count, seed) =>
      upgrade(count, BigInt(seed)),
    ),
    {
      seed: 525431,
      examples: [
        [1, 525431],
        [0, 525431],
        [4, 525431],
      ],
      numRuns: runs(4, 8),
    },
  )
})
