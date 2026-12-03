import type { Database } from '../../db/index.ts'

// Select the derived relations for the operator reader only. SET LOCAL takes no snapshot,
// so ledgerSnapshot can still establish repeatable read before its first data read. pg_catalog
// is listed last explicitly: left implicit it is searched first, and the simulator's schema-local
// now() (virtual SQL time) would lose to the real clock. No app schema defines a pg_catalog
// name, so production resolution is unchanged.
export async function reportDatabase(db: Database): Promise<Database> {
  const path = await db.transaction(async (tx) => {
    const { rows } =
      await tx.query(`SELECT needed, format('%I, %I, pg_catalog',
      'report_' || md5(current_schema()), current_schema()) AS path,
      to_regclass(format('%I.finalized_events',
      'report_' || md5(current_schema()))) AS events,
      has_schema_privilege(to_regnamespace('report_' || md5(current_schema())), 'USAGE') AS usable
      FROM needs_legacy_projection`)

    if (!rows[0]!.needed) return null

    if (!rows[0]!.usable || !rows[0]!.events) throw new Error('Missing canonical report namespace')

    return rows[0]!.path
  })

  if (!path) return db

  return {
    transaction: (read) =>
      db.transaction(async (tx) => {
        await tx.query(`SET LOCAL search_path TO ${path}`)
        return read(tx)
      }),
  }
}
