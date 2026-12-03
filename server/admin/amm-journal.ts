import { closeSync, fsyncSync, lstatSync, openSync, readdirSync, realpathSync } from 'node:fs'
import { isAbsolute, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DatabaseSync } from 'node:sqlite'
import type { Hex } from 'viem'
import { manifestDigest, need, type Intent } from './amm-policy.ts'

// Local persistent POSIX volume, one journal for this treasury. Explicit offline initialization;
// the HTTP service must never silently recreate a missing reservation history.
function filename(dir: string) {
  const root = realpathSync(fileURLToPath(new URL('../../', import.meta.url)))
  need(
    isAbsolute(dir) && dir === realpathSync(dir) && dir !== root && !dir.startsWith(root + sep),
    'Use a physical private directory outside checkout',
  )
  const stat = lstatSync(dir)
  need(
    stat.isDirectory() && stat.uid === process.getuid!() && (stat.mode & 0o777) === 0o700,
    'Private journal directory (0700) required',
  )
  return join(dir, 'fee-amm.sqlite')
}

function openDatabase(path: string): DatabaseSync {
  const sqlite = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')
  return new sqlite.DatabaseSync(path)
}

function configure(db: DatabaseSync) {
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=EXTRA; PRAGMA fullfsync=ON;')
  need(
    db.prepare('PRAGMA synchronous').get()?.synchronous === 3 &&
      db.prepare('PRAGMA journal_mode').get()?.journal_mode === 'delete',
    'Unsafe journal mode',
  )
}

// `digest` binds the journal to one deployment manifest: the checkout's pinned manifest by
// default, or the serving release's manifest (amm-policy.ts `servingPins`).
export function initialize(dir: string, digest = manifestDigest) {
  need(/^[a-f0-9]{64}$/.test(digest), 'Expected a manifest SHA-256')
  const path = filename(dir)
  need(!readdirSync(dir).length, 'Initialize only an empty, dedicated journal directory')
  closeSync(openSync(path, 'wx', 0o600))
  const db = openDatabase(path)

  try {
    configure(db)
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE deployment(version INTEGER PRIMARY KEY CHECK(version=2),
        digest TEXT NOT NULL) STRICT;
      CREATE TABLE operations(id TEXT PRIMARY KEY, intent TEXT NOT NULL, nonce INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN
          ('preview','expired','superseded','pending','finalized','reverted')),
        hash TEXT UNIQUE, bytes TEXT, proof TEXT,
        CHECK(state='expired' OR (state IN ('preview','superseded'))=(hash IS NULL)),
        CHECK((hash IS NULL)=(bytes IS NULL)),
        CHECK((state IN ('preview','pending'))=(proof IS NULL))) STRICT;
      CREATE UNIQUE INDEX treasury_lane ON operations((1)) WHERE state IN ('preview','pending');
      CREATE UNIQUE INDEX spent_nonce ON operations(nonce) WHERE state != 'expired';
      CREATE TRIGGER immutable BEFORE UPDATE ON operations WHEN
        NEW.id != OLD.id OR NEW.intent != OLD.intent OR NEW.nonce != OLD.nonce OR NOT (
          (OLD.state='preview' AND NEW.state='pending') OR
          (OLD.state='preview' AND NEW.state IN ('expired','superseded') AND NEW.hash IS NULL) OR
          (OLD.state='pending' AND NEW.state IN ('expired','finalized','reverted') AND
            NEW.hash IS OLD.hash AND NEW.bytes IS OLD.bytes))
        BEGIN SELECT RAISE(ABORT,'invalid transition'); END;
      CREATE TRIGGER retain_history BEFORE DELETE ON operations
        BEGIN SELECT RAISE(ABORT,'immutable'); END;`)
    db.prepare('INSERT INTO deployment VALUES (2,?)').run(digest)
    db.exec('COMMIT')
  } finally {
    db.close()
  }

  const fd = openSync(dir, 'r')

  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

type Block = { block: string; blockHash: Hex }
type Expiry = Block & { timestamp: number; nonce: number }
export type SignedProof =
  | (Expiry & { state: 'expired'; receipt: 'absent'; transaction: 'absent' })
  | (Block & { state: 'reverted'; feeUnits: string })
  | (Block & {
      state: 'finalized'
      feeUnits: string
      validatorSpendUnits: string
      lpReceiveShares: string
      after: Pick<Intent['at'], 'userUnits' | 'validatorUnits' | 'shares' | 'totalShares'>
      previewMatch: boolean
    })
export type Proof = SignedProof | (Expiry & { state: 'expired' | 'superseded'; unsigned: true })
export type State = 'preview' | 'pending' | Proof['state']
export type Operation = { intent: Intent; state: State; hash: Hex | null; proof: Proof | null }
export class Journal {
  private db: DatabaseSync
  constructor(dir: string, digest = manifestDigest) {
    const path = filename(dir),
      stat = lstatSync(path)
    need(
      stat.isFile() &&
        stat.nlink === 1 &&
        stat.uid === process.getuid!() &&
        (stat.mode & 0o777) === 0o600,
      'Private operational journal required',
    )
    this.db = openDatabase(path)

    try {
      configure(this.db)
      need(
        this.db.prepare('SELECT digest FROM deployment WHERE version=2').get()?.digest === digest,
        'Incompatible operational journal version or deployment',
      )
    } catch (e) {
      this.close()
      throw e
    }
  }
  close() {
    this.db.close()
  }
  find(id?: string): Operation | null {
    const fields = 'SELECT intent,state,hash,proof FROM operations '
    const row =
      id === undefined
        ? this.db.prepare(fields + 'ORDER BY rowid DESC LIMIT 1').get()
        : this.db.prepare(fields + 'WHERE id=?').get(id)
    return row
      ? {
          intent: JSON.parse(String(row.intent)),
          state: row.state as State,
          hash: row.hash as Hex | null,
          proof: row.proof ? JSON.parse(String(row.proof)) : null,
        }
      : null
  }

  // No RPC inside this transaction. CAS + partial indexes protect independent processes.
  reserve(r: Intent) {
    this.db.exec('BEGIN IMMEDIATE')

    try {
      const existing = this.find(r.id)

      if (existing) {
        need(
          existing.intent.kind === r.kind && existing.intent.amountUnits === r.amountUnits,
          'Request ID already has different terms',
        )
      } else {
        const last = this.find()

        if (
          last?.state === 'preview' &&
          r.at.timestamp >= last.intent.validBefore &&
          BigInt(r.at.block) > BigInt(last.intent.at.block) &&
          r.nonce >= last.intent.nonce
        ) {
          const proof: Proof = {
            state: last.intent.nonce === r.nonce ? 'expired' : 'superseded',
            unsigned: true,
            block: r.at.block,
            blockHash: r.at.blockHash,
            timestamp: r.at.timestamp,
            nonce: r.nonce,
          }
          this.db
            .prepare("UPDATE operations SET state=?,proof=? WHERE id=? AND state='preview'")
            .run(proof.state, JSON.stringify(proof), last.intent.id)
        } else
          need(
            last?.state !== 'preview' && last?.state !== 'pending',
            'Treasury has an unresolved operation',
          )

        need(
          Number(this.db.prepare('SELECT count(*) AS n FROM operations').get()?.n) < 4096,
          'Journal capacity reached',
        )
        this.db
          .prepare("INSERT INTO operations(id,intent,nonce,state) VALUES(?,?,?,'preview')")
          .run(r.id, JSON.stringify(r), r.nonce)
      }

      this.db.exec('COMMIT')
    } finally {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
    }

    return this.find(r.id)!
  }
  bind(r: Intent, signed: { bytes: Hex; hash: Hex }) {
    this.db
      .prepare(
        `UPDATE operations SET state='pending',bytes=?,hash=?
      WHERE id=? AND intent=? AND state='preview'`,
      )
      .run(signed.bytes, signed.hash, r.id, JSON.stringify(r))
    return this.bound(r.id, signed.hash)
  }
  bound(id: string, hash: Hex): Hex {
    const row = this.db
      .prepare("SELECT bytes FROM operations WHERE id=? AND hash=? AND state='pending'")
      .get(id, hash)
    need(
      row && typeof row.bytes === 'string',
      'Attempt expired, settled or conflicts with a bound signature',
    )
    return row.bytes as Hex
  }
  settle(id: string, hash: Hex, proof: SignedProof) {
    this.db
      .prepare(`UPDATE operations SET state=?,proof=? WHERE id=? AND hash=? AND state='pending'`)
      .run(proof.state, JSON.stringify(proof), id, hash)
  }
}
