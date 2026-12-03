import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { postgres, type Database } from '../../db/index.ts'
import { system } from '../../shared/runtime/index.ts'
import { certificateHash } from '../../server/recovery-bridge/tls.ts'
import { migrateService } from '../../server/storage/migration.ts'

// No production DB, remote URL or PGlite fallback. Host supplies an isolated empty cluster and
// discards it after this journey. Run with PGHOST=<its Unix socket> node --import tsx --test ...
//
// With `clock`, every ledger transaction also sees the mounted fixture clock: the bridge's fee
// window and packet checks call clock_timestamp(), which a disposable fixture_clock schema
// shadows ahead of pg_catalog. The cluster clock and the production SQL are unchanged.
export async function openLedger(clock?: { offsetMs(): number }) {
  const host = process.env.PGHOST
  const provided = process.env.DATABASE_URL
  let database = 'recovery_bridge_test'
  let fixture: Pool | undefined
  let target: string | undefined

  if (provided) {
    const url = URL.parse(provided)
    assert.ok(url && ['postgres:', 'postgresql:'].includes(url.protocol))
    assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    assert.ok(url.pathname === '/demousd_test' && !url.search && !url.hash)

    // The shared gate ledger is never migrated, granted to a service role or truncated.
    database = 'bridge_' + system.entropy.uuid().replaceAll('-', '')
    fixture = new Pool({ connectionString: provided, max: 1 })

    try {
      await fixture.query(`CREATE DATABASE ${database}`)
    } catch (error) {
      await fixture.end()
      throw error
    }

    url.pathname = '/' + database
    target = url.href
  } else assert.ok(host?.startsWith('/'))

  const pool = new Pool({ ...(target ? { connectionString: target } : { host, database }), max: 4 })

  async function close() {
    await pool.end()

    if (!fixture) return

    try {
      await fixture.query(`DROP DATABASE ${database}`)
    } finally {
      await fixture.end()
    }
  }

  const admin = postgres(pool)

  function scope() {
    if (!clock) return 'SET LOCAL search_path=ledger'

    const offset = clock.offsetMs()
    assert.ok(Number.isSafeInteger(offset) && offset >= 0)
    return `SET LOCAL search_path=ledger,fixture_clock,pg_catalog;
      SET LOCAL fixture.offset_ms='${offset}'`
  }

  function asRole(role: 'service' | 'migrator'): Database {
    return {
      transaction: (work) =>
        admin.transaction(async (tx) => {
          await tx.exec(`SET LOCAL ROLE ${role}; ${scope()}`)
          return work(tx)
        }),
    }
  }

  try {
    const { rows } =
      await pool.query(`SELECT current_database() AS db,to_regnamespace('ledger') AS ledger,
      to_regnamespace('recovery_bridge') AS bridge`)
    assert.deepEqual(rows, [{ db: database, ledger: null, bridge: null }])
    await pool.query(`DO $$ DECLARE r text; BEGIN
      FOREACH r IN ARRAY ARRAY['migrator','service'] LOOP
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname=r) THEN
          EXECUTE format('CREATE ROLE %I NOLOGIN',r);
        ELSIF EXISTS (SELECT FROM pg_roles WHERE rolname=r AND (rolsuper OR rolcanlogin
          OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)) THEN
          RAISE EXCEPTION 'Unsafe fixture role';
        END IF;
      END LOOP;
    END $$;
      CREATE SCHEMA ledger AUTHORIZATION migrator;
      GRANT USAGE ON SCHEMA ledger TO service`)

    if (clock) {
      await pool.query(`CREATE SCHEMA fixture_clock;
        CREATE FUNCTION fixture_clock.clock_timestamp() RETURNS timestamptz
        LANGUAGE sql VOLATILE AS $$ SELECT pg_catalog.clock_timestamp() +
          (pg_catalog.current_setting('fixture.offset_ms')::float8 / 1000) * interval '1 second' $$;
        GRANT USAGE ON SCHEMA fixture_clock TO migrator, service`)
    }

    const owner = asRole('migrator')
    await migrateService(owner, system.files)
    await owner.transaction((tx) =>
      tx.exec(system.files.read('deploy/runtime/grants.sql', 16384).toString()),
    )

    await pool.query(system.files.read('deploy/recovery/ledger.sql', 16384).toString())
    return { db: asRole('service'), close }
  } catch (error) {
    await close()
    throw error
  }
}

export function tlsPeers() {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-pki-'))
  const run = (...args: string[]) =>
    execFileSync('openssl', args, { cwd: dir, stdio: 'ignore', timeout: 5000 })
  const read = (f: string) => readFileSync(join(dir, f))

  try {
    run(
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:P-256',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=disposable',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-keyout',
      'ca.key',
      '-out',
      'ca',
    )

    function issue(name: string, usage: string) {
      run(
        'req',
        '-new',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:P-256',
        '-nodes',
        '-subj',
        '/CN=' + name,
        '-keyout',
        name + '.key',
        '-out',
        name + '.csr',
      )
      writeFileSync(
        join(dir, 'ext'),
        `basicConstraints=critical,CA:FALSE\nextendedKeyUsage=${usage}\n` +
          `subjectAltName=DNS:${name}\n`,
      )
      run(
        'x509',
        '-req',
        '-in',
        name + '.csr',
        '-days',
        '1',
        '-CA',
        'ca',
        '-CAkey',
        'ca.key',
        '-CAcreateserial',
        '-extfile',
        'ext',
        '-out',
        name + '.crt',
      )
      const cert = read(name + '.crt')
      return {
        cert,
        key: read(name + '.key'),
        ca: read('ca'),
        pin: certificateHash(new X509Certificate(cert).raw),
      }
    }

    const server = issue('ledger-recovery.internal', 'serverAuth')
    const client = issue('recovery', 'clientAuth')
    const other = issue('other', 'clientAuth')
    return {
      server: { ...server, peer: client.pin },
      client: { ...client, peer: server.pin },
      other: { ...other, peer: server.pin },
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
