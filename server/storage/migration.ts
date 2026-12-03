import { verifiedSchema } from './verified-schema.ts'
import { compositionSchema } from './composition-schema.ts'
import { paymentLinkSchema } from '../links/schema.ts'
import { createHash } from 'node:crypto'
import { lock, migrate, type Database } from '../../db/index.ts'
import type { Files } from '../../shared/runtime/index.ts'

// Extension to the merged 02 schema; never edit or re-run an applied migration.
const schema = `ALTER TABLE signed_attempts ADD UNIQUE(id,operation_id);
CREATE TABLE issuance_attempts (
  attempt_id uuid PRIMARY KEY REFERENCES signed_attempts(id),
  operation_id uuid NOT NULL UNIQUE REFERENCES funded_obligations(operation_id),
  payer wallet_address NOT NULL, fee_token wallet_address NOT NULL,
  ceiling uint256 NOT NULL CHECK (ceiling>0),
  FOREIGN KEY(attempt_id,operation_id) REFERENCES signed_attempts(id,operation_id)
);
CREATE TRIGGER immutable_issuance_attempt BEFORE UPDATE OR DELETE ON issuance_attempts
  FOR EACH ROW EXECUTE FUNCTION reject_change();
CREATE TABLE token_activity (
  chain_id bigint NOT NULL, token wallet_address NOT NULL, tx_hash bytes32 NOT NULL,
  log_index integer NOT NULL, block_number bigint NOT NULL, block_hash bytes32 NOT NULL,
  sender wallet_address NOT NULL, recipient wallet_address NOT NULL, units uint256 NOT NULL,
  PRIMARY KEY(chain_id,token,tx_hash,log_index)
);
CREATE INDEX ON token_activity(chain_id,token,sender,block_number DESC);
CREATE INDEX ON token_activity(chain_id,token,recipient,block_number DESC);
CREATE TABLE wallet_blocks (
  chain_id bigint NOT NULL, token wallet_address NOT NULL, owner wallet_address NOT NULL,
  block_number bigint NOT NULL, block_hash bytes32 NOT NULL, units uint256 NOT NULL,
  PRIMARY KEY(chain_id,token,owner)
);`

export async function migrateIssuance(db: Database, files: Pick<Files, 'read'>) {
  await migrate(db, files)
  await apply(db, '005-issuance', schema)
  await apply(db, '005-recovery', recovery)
  await apply(db, '005-receipt-windows', receiptWindows)
}

export async function migrateService(db: Database, files: Pick<Files, 'read'>) {
  await migrateIssuance(db, files)
  await apply(db, '006-composition', compositionSchema)
  await apply(db, '007-verified-replay', verifiedSchema)
  await apply(db, '008-recovery-fences', recoveryFences)
  await apply(db, '009-issuer-retry', issuerRetry)
  await apply(db, '010-payment-links', paymentLinkSchema)
  await apply(db, '011-demo-top-ups', demoTopUps)
  await apply(db, '012-recovery-paths', recoveryPaths)
  await apply(db, '013-recovery-lapse', recoveryLapse)
  await apply(db, '014-lifecycle-guards', lifecycleGuards)
}

// Recovery without a stalled startup. A finalized reverted issuer attempt minted nothing and
// left its reference unconsumed, so like an attempt proven absent it permits the next attempt
// for the same deposit (server/storage/receipts.ts). Confirmed demo top-ups are the history the
// daily quotas count: the service may delete only unconfirmed proposals
// (server/admin/demo-journal.ts), whatever its table grant allows.
const recoveryPaths = `CREATE OR REPLACE FUNCTION require_issuer_absence() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT FROM issuance_attempts i JOIN signed_attempts a ON a.id=i.attempt_id
    WHERE i.operation_id=NEW.operation_id AND NOT (a.state='reverted' AND a.closed_at IS NOT NULL)
    AND NOT EXISTS (SELECT FROM issuer_absences x WHERE x.attempt_id=i.attempt_id)) THEN
    RAISE EXCEPTION 'earlier issuer attempt not proven absent';
  END IF;
  RETURN NEW;
END $$;
CREATE FUNCTION retain_confirmed_top_up() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'confirmed top-ups are retained'; END $$;
CREATE TRIGGER retain_confirmed_top_up BEFORE DELETE ON demo_top_ups FOR EACH ROW
  WHEN (OLD.state <> 'proposed') EXECUTE FUNCTION retain_confirmed_top_up();`

// A recovery packet proven unable to land (chain/recovery/lapse.ts: a finalized block at or after
// its validBefore with its nonce unconsumed) must not hold the wallet forever. The proof is kept
// append-only; only then may the signer and submission rows that packet reserved be removed, so
// the next attempt and A's own authority see the wallet as before it. An activated reservation
// keeps its rows: the activation foreign keys refuse the delete (server/recovery-bridge/lapse.ts).
const recoveryLapse = `CREATE TABLE recovery_lapses (
  operation_id text PRIMARY KEY CHECK (length(operation_id) BETWEEN 1 AND 256),
  wallet wallet_address NOT NULL REFERENCES credentials(wallet),
  transaction_hash bytes32 NOT NULL UNIQUE,
  block_hash bytes32 NOT NULL,
  block_number bigint NOT NULL CHECK (block_number >= 0),
  released jsonb NOT NULL CHECK (octet_length(released::text) <= 16384)
);
CREATE TRIGGER pin_recovery_lapse BEFORE UPDATE OR DELETE ON recovery_lapses
  FOR EACH ROW EXECUTE FUNCTION reject_change();
CREATE FUNCTION release_lapsed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM recovery_lapses l
      WHERE l.operation_id=OLD.operation_id AND l.wallet=OLD.wallet) THEN
    RAISE EXCEPTION 'Only a recorded lapse releases a recovery reservation';
  END IF;
  RETURN OLD;
END $$;
DROP TRIGGER pin_recovery_signer ON recovery_signers;
CREATE TRIGGER pin_recovery_signer BEFORE UPDATE OF
  id, public_key, signer, wallet, role, operation_id, config_commitment ON recovery_signers
  FOR EACH ROW EXECUTE FUNCTION reject_change();
CREATE TRIGGER release_recovery_signer BEFORE DELETE ON recovery_signers
  FOR EACH ROW EXECUTE FUNCTION release_lapsed();
DROP TRIGGER pin_recovery_submission ON recovery_submissions;
CREATE TRIGGER pin_recovery_submission BEFORE UPDATE ON recovery_submissions
  FOR EACH ROW EXECUTE FUNCTION reject_change();
CREATE TRIGGER release_recovery_submission BEFORE DELETE ON recovery_submissions
  FOR EACH ROW EXECUTE FUNCTION release_lapsed();`

// The ledger's lifecycle columns were named state machines enforced only by writer convention:
// the service role may UPDATE them, and nothing stopped a terminal operation, a closed attempt,
// a set-once link or a passkey counter from moving back. Every current writer already keeps these
// rules; the database now refuses the rest.
// These are transition rules, not immutability: their own reject_regression() keeps them apart
// from reject_change() guards (sim/domain/ledger/immutable.database.test.ts reads those). The
// CHECKs are NOT VALID: rows written before this release are not re-judged.
const lifecycleGuards = `CREATE FUNCTION reject_regression() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'illegal ledger transition'; END $$;
ALTER TABLE operations ADD CONSTRAINT operation_state CHECK (state IN
  ('prepared','funded','signed','queued','submitted','unknown','burned','settled','finalized',
  'failed','expired')) NOT VALID;
CREATE TRIGGER operation_terminal BEFORE UPDATE OF state ON operations FOR EACH ROW
  WHEN (OLD.state IN ('finalized','failed','expired','settled') AND NEW.state<>OLD.state)
  EXECUTE FUNCTION reject_regression();
ALTER TABLE signed_attempts ADD CONSTRAINT attempt_state CHECK (state IN ('queued','submitted',
  'unknown','stalled','finalized','reverted','expired') AND (closed_at IS NULL) =
  (state IN ('queued','submitted','unknown','stalled'))) NOT VALID;
CREATE TRIGGER attempt_closed BEFORE UPDATE OF state,closed_at ON signed_attempts FOR EACH ROW
  WHEN (OLD.closed_at IS NOT NULL AND (NEW.state<>OLD.state
    OR NEW.closed_at IS DISTINCT FROM OLD.closed_at))
  EXECUTE FUNCTION reject_regression();
CREATE TRIGGER mint_job_settled BEFORE UPDATE OF state ON mint_jobs FOR EACH ROW
  WHEN (OLD.state='settled' AND NEW.state<>OLD.state) EXECUTE FUNCTION reject_regression();
CREATE TRIGGER event_linked_once BEFORE UPDATE OF operation_id ON finalized_events FOR EACH ROW
  WHEN (OLD.operation_id IS NOT NULL AND NEW.operation_id IS DISTINCT FROM OLD.operation_id)
  EXECUTE FUNCTION reject_regression();
CREATE TRIGGER minted_once BEFORE UPDATE OF minted_event_id ON funded_obligations FOR EACH ROW
  WHEN (OLD.minted_event_id IS NOT NULL
    AND NEW.minted_event_id IS DISTINCT FROM OLD.minted_event_id)
  EXECUTE FUNCTION reject_regression();
CREATE TRIGGER payout_linked_once BEFORE UPDATE OF receipt_id ON burn_payables FOR EACH ROW
  WHEN (OLD.receipt_id IS NOT NULL AND NEW.receipt_id IS DISTINCT FROM OLD.receipt_id)
  EXECUTE FUNCTION reject_regression();
CREATE TRIGGER credential_counter_advances BEFORE UPDATE OF counter ON credentials FOR EACH ROW
  WHEN (NEW.counter<OLD.counter) EXECUTE FUNCTION reject_regression();
CREATE TRIGGER signer_counter_advances BEFORE UPDATE OF counter ON recovery_signers
  FOR EACH ROW WHEN (NEW.counter<OLD.counter) EXECUTE FUNCTION reject_regression();
CREATE TRIGGER keep_confirmed_top_up_state BEFORE UPDATE OF state ON demo_top_ups FOR EACH ROW
  WHEN (OLD.state<>'proposed' AND NEW.state='proposed') EXECUTE FUNCTION reject_regression();`

// Public demo top-ups (server/admin/demo-journal.ts): one row per proposal, and the shared,
// durable spend and rate limits every service process reads under one advisory lock. The
// service may delete only expired unconfirmed proposals (deploy/runtime/grants.sql).
const demoTopUps = `CREATE TABLE demo_top_ups (
  id uuid PRIMARY KEY,
  target text NOT NULL CHECK (target IN ('sponsor','issuer','treasury','pool')),
  recipient text NOT NULL CHECK (recipient ~ '^0x[0-9a-f]{40}([0-9a-f]{24})?$'),
  units numeric(20,0) CHECK (units IS NULL OR units > 0),
  confirmation text NOT NULL CHECK (confirmation ~ '^[0-9a-f]{64}$'),
  state text NOT NULL CHECK (state IN
    ('proposed','confirmed','executing','submitted','settled','failed','uncertain')),
  proposed_at timestamptz NOT NULL,
  confirmed_at timestamptz,
  claimed_at timestamptz,
  reference text CHECK (reference IS NULL OR length(reference) <= 1200),
  notice text CHECK (notice IS NULL OR length(notice) <= 200),
  CHECK ((state = 'proposed') = (confirmed_at IS NULL)),
  CHECK (state NOT IN ('submitted','settled') OR reference IS NOT NULL)
);
CREATE INDEX demo_top_ups_confirmed ON demo_top_ups (target, confirmed_at)
  WHERE confirmed_at IS NOT NULL;
CREATE INDEX demo_top_ups_proposed ON demo_top_ups (proposed_at) WHERE state = 'proposed';`

// An issuer attempt proven absent past its validity (finalized cut at or after validBefore, its
// nonce unconsumed there) is retired, and issuance signs again for the same deposit reference.
// A further attempt for an operation requires that proof for every earlier one.
const issuerRetry = `CREATE TABLE issuer_absences (
  attempt_id uuid PRIMARY KEY REFERENCES issuance_attempts(attempt_id),
  operation_id uuid NOT NULL, block_number bigint NOT NULL CHECK(block_number>=0),
  block_hash bytes32 NOT NULL, finalized_timestamp bigint NOT NULL,
  finalized_nonce uint256 NOT NULL,
  FOREIGN KEY(attempt_id,operation_id) REFERENCES signed_attempts(id,operation_id)
);
CREATE TRIGGER immutable_issuer_absence BEFORE UPDATE OR DELETE ON issuer_absences
  FOR EACH ROW EXECUTE FUNCTION reject_change();
CREATE FUNCTION check_issuer_absence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM signed_attempts a WHERE a.id=NEW.attempt_id
    AND a.operation_id=NEW.operation_id AND a.closed_at IS NULL AND a.nonce=NEW.finalized_nonce
    AND a.expires_at<=to_timestamp(NEW.finalized_timestamp)) THEN
    RAISE EXCEPTION 'absence proof does not cover the attempt';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER check_issuer_absence BEFORE INSERT ON issuer_absences
  FOR EACH ROW EXECUTE FUNCTION check_issuer_absence();
ALTER TABLE issuance_attempts DROP CONSTRAINT issuance_attempts_operation_id_key;
CREATE INDEX ON issuance_attempts(operation_id);
CREATE FUNCTION require_issuer_absence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT FROM issuance_attempts i WHERE i.operation_id=NEW.operation_id
    AND NOT EXISTS (SELECT FROM issuer_absences x WHERE x.attempt_id=i.attempt_id)) THEN
    RAISE EXCEPTION 'earlier issuer attempt not proven absent';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER issuer_retry BEFORE INSERT ON issuance_attempts
  FOR EACH ROW EXECUTE FUNCTION require_issuer_absence();`

const recoveryFences = `CREATE INDEX legacy_projection_height ON finalized_events
  (chain_id,block_number) WHERE event_type IN ('unmatchedMint','unmatchedBurn') OR
  (event_type='mint' AND fields ? 'ref');
CREATE VIEW unverified_legacy_events AS SELECT e.id,e.chain_id,e.block_number
  FROM finalized_events e WHERE (e.event_type IN ('unmatchedMint','unmatchedBurn') OR
  (e.event_type='mint' AND e.fields ? 'ref')) AND NOT EXISTS
  (SELECT FROM verified_legacy_events v WHERE v.event_id=e.id);
-- A 007 writer may already have certified an incomplete cut. Preserve its checkpoint but
-- do not let the report or absence prover use it. Re-scan affected chains from token birth.
DELETE FROM scan_partial p WHERE EXISTS (SELECT FROM unverified_legacy_events e
  WHERE e.chain_id=p.chain_id AND e.block_number<=p.block_number);
UPDATE scan_cursors c SET stream='pre-008-' || stream WHERE stream IN ('activity','settlement')
  AND EXISTS (SELECT FROM unverified_legacy_events e WHERE e.chain_id=c.chain_id
  AND e.block_number<=c.block_number);
CREATE TABLE retirement_effects (
  attempt_id uuid PRIMARY KEY REFERENCES sponsored_attempts(attempt_id),
  event_id bigint NOT NULL REFERENCES finalized_events(id)
);`

// A single deployment per database. Check the durable lane inside the funding transaction,
// including corporate credits. Existing idempotent operations don't insert a new movement.
const recovery = `CREATE VIEW issuer_health AS SELECT NOT (
  EXISTS (SELECT FROM mint_jobs WHERE state='stalled' OR
    (state='ready' AND failures>0 AND
      (failures>1 OR lease_owner IS NULL OR lease_until<=clock_timestamp()))) OR
  EXISTS (SELECT FROM issuance_attempts i JOIN signed_attempts a ON a.id=i.attempt_id
    WHERE closed_at IS NULL AND
      (state IN ('unknown','stalled') OR expires_at<=clock_timestamp()))) AS healthy;
CREATE FUNCTION check_issuer_health() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT (SELECT healthy FROM issuer_health) THEN
    RAISE EXCEPTION 'Issuer reconciliation required' USING ERRCODE='P0503';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER issuer_admission BEFORE INSERT ON bank_movements FOR EACH ROW
  WHEN (NEW.kind IN ('deposit','corporate_deposit')) EXECUTE FUNCTION check_issuer_health();
UPDATE operations o SET state='unknown' FROM mint_jobs j WHERE j.operation_id=o.id
  AND o.state='funded' AND j.state='stalled';
CREATE TABLE scan_partial (
  chain_id bigint NOT NULL, token wallet_address NOT NULL, block_number bigint NOT NULL,
  block_hash bytes32 NOT NULL, next_tx integer NOT NULL CHECK(next_tx>=0),
  next_log integer NOT NULL CHECK(next_log>=0), large jsonb, PRIMARY KEY(chain_id,token));
CREATE TABLE scan_exceptions (
  chain_id bigint NOT NULL, token wallet_address NOT NULL, tx_hash bytes32 NOT NULL,
  block_number bigint NOT NULL, block_hash bytes32 NOT NULL, log_count integer NOT NULL,
  PRIMARY KEY(chain_id,token,tx_hash));`

// Old partial offsets may denote retained (not posted) logs. Replay from the last complete
// block, never promote discovery. Keep legacy exception locators until the receipt is replayed.
const receiptWindows = `INSERT INTO scan_cursors
SELECT DISTINCT ON (chain_id,emitter) chain_id,emitter,'replay-anchor',block_number,block_hash
FROM (SELECT chain_id,token AS emitter,block_number,block_hash FROM scan_partial
  UNION ALL SELECT chain_id,emitter,block_number,block_hash FROM scan_cursors
  WHERE stream='discovery') old ORDER BY chain_id,emitter,block_number DESC;
DELETE FROM scan_partial;
DELETE FROM scan_cursors WHERE stream='discovery';
CREATE INDEX ON scan_exceptions(chain_id,token,block_number);
ALTER TABLE token_activity ADD COLUMN native_transfer boolean NOT NULL DEFAULT false;
CREATE INDEX ON token_activity(chain_id,token,tx_hash,recipient,sender,units)
  WHERE native_transfer;`

async function apply(db: Database, name: string, schema: string) {
  const digest = createHash('sha256').update(schema).digest('hex')
  await db.transaction(async (tx) => {
    await lock(tx, 'demousd:migrations')
    const { rows } = await tx.query('SELECT sha256 FROM schema_migrations WHERE name=$1', [name])

    if (rows.length) {
      if (rows[0]!.sha256 !== digest) throw new Error('Issuance schema checksum mismatch')

      return
    }

    await tx.exec(schema)
    await tx.query('INSERT INTO schema_migrations(name,sha256) VALUES ($1,$2)', [name, digest])
  })
}
