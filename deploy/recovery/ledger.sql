-- Run as the ledger owner in the protected ledger DB, before configuring the reverse mTLS route.
-- Separate from the recovery RDS. The service can consume a proof, never undo or replace it.
BEGIN;
SET LOCAL search_path = pg_catalog;
CREATE SCHEMA IF NOT EXISTS recovery_bridge;
REVOKE ALL ON SCHEMA recovery_bridge FROM PUBLIC;
CREATE TABLE IF NOT EXISTS recovery_bridge.inbox (
  bridge_id uuid PRIMARY KEY,
  generation bigint NOT NULL CHECK (generation > 0),
  wallet ledger.wallet_address NOT NULL REFERENCES ledger.credentials(wallet),
  inbox text NOT NULL CHECK (octet_length(inbox) BETWEEN 3 AND 254),
  operation_id uuid UNIQUE,
  proof_hash text UNIQUE CHECK (proof_hash ~ '^[a-f0-9]{64}$'),
  accepted_hash text CHECK (accepted_hash = proof_hash),
  expires_at timestamptz NOT NULL,
  CHECK ((operation_id IS NULL) = (proof_hash IS NULL)),
  CHECK (accepted_hash IS NULL OR proof_hash IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS bridge_inbox_wallet ON recovery_bridge.inbox(wallet,generation);
CREATE OR REPLACE FUNCTION recovery_bridge.pin_inbox() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.accepted_hash IS NOT NULL OR OLD.expires_at > clock_timestamp() THEN
      RAISE EXCEPTION 'Cannot delete a live recovery inbox witness';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.operation_id IS NOT NULL AND
     (OLD.operation_id,OLD.proof_hash) IS DISTINCT FROM (NEW.operation_id,NEW.proof_hash)
     OR OLD.accepted_hash IS NOT NULL AND OLD.accepted_hash IS DISTINCT FROM NEW.accepted_hash
  THEN RAISE EXCEPTION 'Immutable recovery inbox witness'; END IF;
  RETURN NEW;
END; $$;
CREATE OR REPLACE TRIGGER pin_inbox BEFORE UPDATE OR DELETE ON recovery_bridge.inbox
  FOR EACH ROW EXECUTE FUNCTION recovery_bridge.pin_inbox();
GRANT USAGE ON SCHEMA recovery_bridge TO service;
GRANT SELECT, DELETE, INSERT(bridge_id,generation,wallet,inbox,expires_at),
  UPDATE(operation_id,proof_hash,accepted_hash) ON recovery_bridge.inbox TO service;
-- The only binding a recovery peer can release. Identity, proof and packet are append-only;
-- settlement and the bounded send counter are the only mutable columns.
CREATE TABLE IF NOT EXISTS recovery_bridge.packet (
  id uuid PRIMARY KEY,
  generation bigint NOT NULL CHECK (generation > 0),
  claim uuid UNIQUE,
  wallet ledger.wallet_address NOT NULL REFERENCES ledger.credentials(wallet),
  nonce numeric(20) NOT NULL CHECK (nonce >= 0),
  evidence jsonb NOT NULL CHECK (octet_length(evidence::text) <= 65536),
  bytes text NOT NULL CHECK (bytes ~ '^0x76([0-9a-f]{2}){1,}$' AND length(bytes) <= 32770),
  hash ledger.bytes32 NOT NULL UNIQUE,
  day integer NOT NULL CHECK (day >= 0),
  sends integer NOT NULL DEFAULT 0 CHECK (sends BETWEEN 0 AND 3),
  settled ledger.bytes32,
  UNIQUE(wallet,nonce)
);
-- Preserve sequential reservations at lane zero. Promotions use nonce zero in a unique
-- digest-derived 256-bit lane and must never alias the wallet's sequential nonce zero.
ALTER TABLE recovery_bridge.packet ADD COLUMN IF NOT EXISTS nonce_key numeric(78,0)
  NOT NULL DEFAULT 0 CHECK (nonce_key >= 0 AND nonce_key < power(2::numeric,256));
ALTER TABLE recovery_bridge.packet DROP CONSTRAINT IF EXISTS packet_wallet_nonce_key;
-- A packet resolves once: settled by its finalized receipt, or lapsed when a finalized block at
-- or after its validBefore still shows its nonce unconsumed (server/recovery-bridge/lapse.ts).
-- A lapsed packet can never land, so it no longer holds its lane.
ALTER TABLE recovery_bridge.packet ADD COLUMN IF NOT EXISTS lapsed ledger.bytes32;
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conname = 'packet_one_resolution'
      AND conrelid = 'recovery_bridge.packet'::regclass) THEN
    ALTER TABLE recovery_bridge.packet ADD CONSTRAINT packet_one_resolution
      CHECK (settled IS NULL OR lapsed IS NULL);
  END IF;
END $$;
DROP INDEX IF EXISTS recovery_bridge.packet_lane;
CREATE UNIQUE INDEX IF NOT EXISTS packet_live_lane ON recovery_bridge.packet(wallet,nonce_key,nonce)
  WHERE lapsed IS NULL;
GRANT SELECT, INSERT(id,generation,claim,wallet,nonce,nonce_key,evidence,bytes,hash,day),
  UPDATE(sends,settled,lapsed) ON recovery_bridge.packet TO service;
COMMIT;
