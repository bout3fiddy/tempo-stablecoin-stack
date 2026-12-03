-- The outflow lane (server/recovery-service/outflow.ts): one row per wallet that has had an active
-- replacement intent. It keeps that wallet on Demo Issuer's TIP-403 blocklist while one is active.
-- Schema only. Installed once, guarded by table recovery.outflow_lane: deploy/recovery/init.sql for
-- the operator, context.ts for the loopback store.
CREATE TABLE recovery.outflow_lane (
  wallet text PRIMARY KEY CHECK (wallet ~ '^0x[0-9a-f]{40}$'),
  -- clear: no transaction of this lane can still land. sealed: exactly one may.
  phase text NOT NULL CHECK (phase IN ('clear','sealed')),
  seq bigint NOT NULL CHECK (seq >= 0),
  -- Last settled membership, and the generation that confirmed it against a trusted read.
  blocked boolean NOT NULL,
  confirmed bigint CHECK (confirmed > 0),
  target boolean,
  nonce numeric(20,0) CHECK (nonce >= 0 AND nonce < 18446744073709551616),
  valid_before bigint CHECK (valid_before > 0),
  final_bytes recovery.material,
  tx_hash recovery.digest UNIQUE,
  next_ms bigint NOT NULL DEFAULT 0,
  CHECK ((phase = 'sealed') = (final_bytes IS NOT NULL)),
  CHECK ((final_bytes IS NULL) = (tx_hash IS NULL)),
  CHECK ((final_bytes IS NULL) = (target IS NULL)),
  CHECK ((final_bytes IS NULL) = (nonce IS NULL)),
  CHECK ((final_bytes IS NULL) = (valid_before IS NULL))
);
CREATE INDEX outflow_due ON recovery.outflow_lane(next_ms, wallet);
-- Every phase change advances seq by exactly one; nothing else does. Sealed bytes never change.
CREATE FUNCTION recovery.guard_outflow_lane() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.wallet IS DISTINCT FROM NEW.wallet
    OR (OLD.phase <> NEW.phase AND NEW.seq <> OLD.seq + 1)
    OR (OLD.phase = NEW.phase AND NEW.seq <> OLD.seq)
    OR (OLD.phase = 'sealed' AND NEW.phase = 'sealed'
      AND (OLD.final_bytes, OLD.tx_hash) IS DISTINCT FROM (NEW.final_bytes, NEW.tx_hash))
    OR (OLD.phase = 'sealed' AND NEW.phase = 'clear' AND OLD.target IS DISTINCT FROM NEW.blocked
      AND OLD.blocked IS DISTINCT FROM NEW.blocked)
  THEN RAISE EXCEPTION 'Invalid outflow lane transition'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_outflow_lane BEFORE UPDATE ON recovery.outflow_lane
  FOR EACH ROW EXECUTE FUNCTION recovery.guard_outflow_lane();
-- When each generation first ran the lane. Its finalized reads are trusted one signing window
-- later, once every transaction an earlier generation signed is final or can never land.
CREATE TABLE recovery.outflow_generation (
  generation bigint PRIMARY KEY CHECK (generation > 0),
  started_ms bigint NOT NULL CHECK (started_ms > 0)
);
