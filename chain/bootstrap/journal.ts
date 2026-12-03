import { closeSync, linkSync, lstatSync, openSync, unlinkSync } from 'node:fs'
import { keccak256, type Hex } from 'viem'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { checkBackup } from './backup.ts'
import { json, privateDir, syncDirectory } from './files.ts'
import { base, check, verifyBlob, type Compiler, type Stage, type Review } from './policy.ts'

const schema = `
  PRAGMA user_version=2;
  CREATE TABLE deployment(id INTEGER PRIMARY KEY CHECK(id=1), config TEXT NOT NULL) STRICT;
  CREATE TABLE review(
    id INTEGER PRIMARY KEY CHECK(id BETWEEN 1 AND 256),
    op TEXT NOT NULL CHECK(op IN ('factory','controller','roles','liquidity')),
    sender TEXT NOT NULL COLLATE NOCASE, lane INTEGER NOT NULL CHECK(lane=0),
    nonce INTEGER NOT NULL,
    expiry INTEGER NOT NULL, terms TEXT NOT NULL
  ) STRICT;
  CREATE TABLE attempt(id INTEGER PRIMARY KEY REFERENCES review(id), bytes TEXT NOT NULL,
    hash TEXT NOT NULL UNIQUE) STRICT;
  CREATE TABLE confirmed(id INTEGER PRIMARY KEY REFERENCES attempt(id), block TEXT NOT NULL,
    blockHash TEXT NOT NULL) STRICT;
  CREATE TABLE expired(id INTEGER PRIMARY KEY REFERENCES review(id), block TEXT NOT NULL,
    blockHash TEXT NOT NULL, timestamp INTEGER NOT NULL, absentHash TEXT) STRICT;
  CREATE VIEW active AS SELECT * FROM review WHERE id NOT IN (SELECT id FROM expired);
`
const constraints = `
  CREATE TRIGGER reserve_lane BEFORE INSERT ON review WHEN EXISTS(SELECT 1 FROM active
    WHERE op=NEW.op OR (sender=NEW.sender AND lane=NEW.lane
      AND id NOT IN (SELECT id FROM confirmed)))
    BEGIN SELECT RAISE(ABORT,'unresolved reservation'); END;
  CREATE TRIGGER live_attempt BEFORE INSERT ON attempt WHEN NEW.id NOT IN (SELECT id FROM active)
    BEGIN SELECT RAISE(ABORT,'superseded review'); END;
  CREATE TRIGGER expiry_evidence BEFORE INSERT ON expired WHEN
    NEW.id IN (SELECT id FROM confirmed) OR
    NEW.timestamp < (SELECT expiry FROM review WHERE id=NEW.id) OR
    NEW.absentHash IS NOT (SELECT hash FROM attempt WHERE id=NEW.id)
    BEGIN SELECT RAISE(ABORT,'invalid expiry proof'); END;
`

function configure(db: DatabaseSync) {
  for (const [name, value] of Object.entries({
    trusted_schema: 0,
    synchronous: 3,
    foreign_keys: 1,
    recursive_triggers: 1,
    fullfsync: 1,
  })) {
    db.exec(`PRAGMA ${name}=${value}`)
    check(db.prepare(`PRAGMA ${name}`).get()?.[name] === value, 'Unsafe SQLite settings')
  }

  check(db.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode === 'delete', 'DB mode')
}

function seal(db: DatabaseSync) {
  db.exec(constraints)

  for (const table of ['deployment', 'review', 'attempt', 'expired', 'confirmed']) {
    for (const verb of ['UPDATE', 'DELETE']) {
      db.exec(`CREATE TRIGGER v2_immutable_${table}_${verb} BEFORE ${verb} ON ${table}
        BEGIN SELECT RAISE(ABORT, 'immutable'); END`)
    }
  }
}

export function upgrade(dir: string, snapshot: string) {
  const path = join(privateDir(dir), 'bootstrap.sqlite')

  // Refuse unbacked, unsafe or missing source before opening SQLite, including create-on-open.
  checkBackup(path, snapshot)
  const db = new DatabaseSync(path)

  try {
    configure(db)
    db.exec('BEGIN IMMEDIATE')
    checkBackup(path, snapshot, db)
    check(db.prepare('PRAGMA user_version').get()?.user_version === 0, 'Not a legacy journal')
    db.exec(`ALTER TABLE deployment RENAME TO legacy_deployment;
      ALTER TABLE review RENAME TO legacy_review; ALTER TABLE attempt RENAME TO legacy_attempt;`)
    db.exec(schema)
    db.exec(`INSERT INTO deployment SELECT * FROM legacy_deployment;
      INSERT INTO review SELECT rowid,op,sender,lane,nonce,expiry,terms FROM legacy_review;
      INSERT INTO attempt SELECT r.rowid,a.bytes,a.hash FROM legacy_attempt a
        JOIN legacy_review r USING(op);`)
    check(
      db.prepare('SELECT COUNT(*) AS n FROM attempt').get()?.n ===
        db.prepare('SELECT COUNT(*) AS n FROM legacy_attempt').get()?.n,
      'Unlinked legacy attempt',
    )
    seal(db)
    db.exec('COMMIT')
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK')

    db.close()
  }
}

function initialize(path: string, dir: string, config: Record<string, unknown>) {
  base(config)
  const tmp = join(dir, `bootstrap-${randomUUID()}.tmp`)
  closeSync(openSync(tmp, 'wx', 0o600))

  try {
    const db = new DatabaseSync(tmp)

    try {
      configure(db)
      db.exec('BEGIN IMMEDIATE;' + schema)
      seal(db)
      db.prepare('INSERT INTO deployment VALUES(1,?)').run(json(config))
      db.exec('COMMIT')
    } finally {
      db.close()
    }

    linkSync(tmp, path) // Publish complete schema only, never replace an existing journal.
  } finally {
    unlinkSync(tmp)
    syncDirectory(dir)
  }
}

export class Journal {
  readonly db: DatabaseSync
  readonly config: Record<string, unknown>
  readonly policy: ReturnType<typeof base>
  readonly path: string
  readonly compile: Compiler | undefined

  constructor(dir: string, init?: Record<string, unknown>, compile?: Compiler) {
    this.path = join(privateDir(dir), 'bootstrap.sqlite')
    this.compile = compile

    if (init) initialize(this.path, dir, init)

    const stat = lstatSync(this.path)
    check(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid!(), 'Unsafe database')
    check((stat.mode & 0o077) === 0, 'Private database required')
    const db = new DatabaseSync(this.path)
    this.db = db

    try {
      configure(db)
      check(
        db.prepare('PRAGMA user_version').get()?.user_version === 2,
        'Unsupported journal: back up before legacy upgrade; do not reinitialize',
      )
      this.config = JSON.parse(
        String(db.prepare('SELECT config FROM deployment WHERE id=1').get()?.config),
      )
      this.policy = base(this.config)
    } catch (error) {
      db.close()
      throw error
    }
  }

  async lock<T>(work: () => Promise<T>) {
    this.db.exec('BEGIN IMMEDIATE')

    try {
      const result = await work()
      this.db.exec('COMMIT')
      return result
    } catch (e) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')

      throw e
    }
  }

  active(s: Stage) {
    const row = this.db.prepare('SELECT * FROM active WHERE op=?').get(s)

    if (!row) return undefined

    const review: Review = JSON.parse(String(row.terms))
    check(
      row.sender === review.plan.sender &&
        row.lane === review.nonceKey &&
        row.nonce === review.nonce &&
        row.expiry === review.validBefore &&
        review.plan.step === s,
      'Corrupt reservation',
    )
    return { id: Number(row.id), review }
  }

  review(s: Stage) {
    return this.active(s)?.review
  }

  expiryAnchor(s: Stage) {
    return this.db
      .prepare(
        `SELECT block, blockHash FROM expired JOIN review USING(id)
      WHERE op=? ORDER BY id DESC LIMIT 1`,
      )
      .get(s)
  }

  confirm(s: Stage, proof: { hash: string; blockNumber: string; blockHash: string }) {
    const current = this.active(s)
    check(current && this.attempt(s).hash === proof.hash, 'Missing prior signed attempt')
    this.db
      .prepare('INSERT INTO confirmed VALUES(?,?,?) ON CONFLICT(id) DO NOTHING')
      .run(current.id, proof.blockNumber, proof.blockHash)
    const row = this.db.prepare('SELECT * FROM confirmed WHERE id=?').get(current.id)
    check(
      row?.block === proof.blockNumber && row.blockHash === proof.blockHash,
      'Prior canonical receipt changed',
    )
  }

  reserve(s: Stage, r: Review) {
    this.db
      .prepare('INSERT INTO review(op,sender,lane,nonce,expiry,terms) VALUES(?,?,?,?,?,?)')
      .run(s, r.plan.sender, r.nonceKey, r.nonce, r.validBefore, json(r))
  }

  import(s: Stage, raw: string, approvedHash: string) {
    const current = this.active(s)
    check(current, 'No review to import against')
    const signed = verifyBlob(this.policy, s, current.review, raw, this.compile)
    check(signed.hash === approvedHash, 'Blob differs from approved signer hash')
    this.db
      .prepare('INSERT INTO attempt VALUES(?,?,?) ON CONFLICT(id) DO NOTHING')
      .run(current.id, signed.bytes, signed.hash)
    const stored = this.attempt(s)
    check(stored.bytes === signed.bytes, 'Different attempt already committed')
    return stored.hash
  }

  // For read-only recovery, including obsolete plans. Never use this path for execution.
  stored(s: Stage) {
    const current = this.active(s)
    const row = current && this.db.prepare('SELECT * FROM attempt WHERE id=?').get(current.id)
    check(current && row, 'Missing committed attempt for stage')
    const bytes = String(row.bytes)
    check(bytes.length <= 131072 && /^0x76(?:[0-9a-f]{2})+$/i.test(bytes), 'Invalid stored bytes')
    const hash = keccak256(bytes as Hex)
    check(hash === row.hash, 'Corrupt stored hash')
    return { bytes, hash, review: current.review }
  }

  attempt(s: Stage) {
    const { bytes, review } = this.stored(s)
    const signed = verifyBlob(this.policy, s, review, bytes, this.compile)
    return { ...signed, review }
  }
}
