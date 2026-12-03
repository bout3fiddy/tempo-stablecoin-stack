-- Separate from the limited-key intent. No existing signature, sealed packet, wait or veto
-- transition can enter this table. At most 32 attempts per (already capacity-limited) operation.
CREATE TABLE recovery.promotion (
  id uuid PRIMARY KEY,
  source uuid NOT NULL REFERENCES recovery.intent(id),
  attempt smallint NOT NULL CHECK (attempt BETWEEN 1 AND 32),
  UNIQUE (source, attempt),
  nonce recovery.digest NOT NULL UNIQUE,
  digest recovery.digest NOT NULL UNIQUE,
  birth_block bigint NOT NULL CHECK (birth_block >= 0),
  finalized_at bigint NOT NULL CHECK (finalized_at > 0),
  valid_after bigint NOT NULL CHECK (valid_after >= finalized_at + 604800),
  gas bigint NOT NULL CHECK (gas > 0),
  max_fee numeric(78,0) NOT NULL CHECK (max_fee > 0),
  priority_fee numeric(78,0) NOT NULL CHECK (priority_fee >= 0 AND priority_fee <= max_fee),
  sponsor text NOT NULL CHECK (sponsor ~ '^0x[0-9a-f]{40}$'),
  phase text NOT NULL CHECK (phase IN
    ('review','claimed','signing','sealed','recorded','expired','reverted')),
  next_ms bigint NOT NULL DEFAULT 0 CHECK (next_ms >= 0),
  claim uuid UNIQUE,
  b recovery.material,
  h recovery.material,
  final_bytes recovery.material CHECK (length(final_bytes) <= 32770),
  tx_hash recovery.digest UNIQUE,
  block_hash recovery.digest,
  CHECK ((claim IS NULL) = (b IS NULL) AND (b IS NULL) = (h IS NULL)),
  CHECK (phase = 'expired' OR ((claim IS NULL) = (phase = 'review'))),
  CHECK ((tx_hash IS NULL) = (final_bytes IS NULL)),
  CHECK ((tx_hash IS NOT NULL) = (phase IN ('sealed','recorded','reverted'))),
  CHECK ((block_hash IS NOT NULL) = (phase IN ('recorded','reverted')))
);
CREATE UNIQUE INDEX promotion_active ON recovery.promotion(source)
  WHERE phase NOT IN ('expired','reverted');
CREATE INDEX promotion_due ON recovery.promotion(next_ms,id) WHERE phase='sealed';
CREATE FUNCTION recovery.guard_promotion() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.id,OLD.source,OLD.attempt,OLD.nonce,OLD.digest,OLD.birth_block,OLD.finalized_at,
      OLD.valid_after,OLD.gas,OLD.max_fee,OLD.priority_fee,OLD.sponsor) IS DISTINCT FROM
     (NEW.id,NEW.source,NEW.attempt,NEW.nonce,NEW.digest,NEW.birth_block,NEW.finalized_at,
      NEW.valid_after,NEW.gas,NEW.max_fee,NEW.priority_fee,NEW.sponsor)
    OR (OLD.claim IS NOT NULL AND (NEW.claim,NEW.b,NEW.h) IS DISTINCT FROM (OLD.claim,OLD.b,OLD.h))
    OR (OLD.tx_hash IS NOT NULL AND (OLD.final_bytes,OLD.tx_hash) IS DISTINCT FROM
      (NEW.final_bytes,NEW.tx_hash))
    OR NOT (CASE OLD.phase WHEN 'review' THEN NEW.phase IN ('claimed','expired')
      WHEN 'claimed' THEN NEW.phase IN ('signing','expired')
      WHEN 'signing' THEN NEW.phase IN ('sealed','expired')
      WHEN 'sealed' THEN NEW.phase IN ('sealed','recorded','reverted') ELSE false END)
  THEN RAISE EXCEPTION 'Invalid promotion transition'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_promotion BEFORE UPDATE ON recovery.promotion
  FOR EACH ROW EXECUTE FUNCTION recovery.guard_promotion();
