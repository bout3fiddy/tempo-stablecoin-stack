CREATE SCHEMA recovery;
REVOKE ALL ON SCHEMA recovery FROM PUBLIC;

CREATE TABLE recovery.version (version integer PRIMARY KEY CHECK (version = 1));
INSERT INTO recovery.version VALUES (1);

CREATE DOMAIN recovery.digest AS text CHECK (VALUE ~ '^0x[0-9a-f]{64}$');
CREATE DOMAIN recovery.key_id AS text CHECK (VALUE ~ '^0x([0-9a-f]{2}){1,128}$');
CREATE DOMAIN recovery.material AS text CHECK (VALUE ~ '^0x[0-9a-f]+$'
  AND length(VALUE) BETWEEN 4 AND 131074 AND length(VALUE) % 2 = 0);

CREATE TABLE recovery.enrollment (
  wallet text PRIMARY KEY CHECK (wallet ~ '^0x[0-9a-f]{40}$'),
  epoch integer NOT NULL CHECK (epoch > 0),
  generation bigint NOT NULL CHECK (generation > 0),
  chain_id integer NOT NULL CHECK (chain_id > 0),
  holder recovery.key_id NOT NULL,
  cosigner recovery.key_id NOT NULL,
  config recovery.digest NOT NULL,
  inbox text NOT NULL CHECK (octet_length(inbox) BETWEEN 1 AND 320),
  verified boolean NOT NULL,
  CHECK (holder <> cosigner)
);

CREATE TABLE recovery.intent (
  id uuid PRIMARY KEY,
  wallet text NOT NULL REFERENCES recovery.enrollment(wallet),
  epoch integer NOT NULL CHECK (epoch > 0),
  generation bigint NOT NULL CHECK (generation > 0),
  config recovery.digest NOT NULL,
  chain_id integer NOT NULL CHECK (chain_id > 0),
  digest recovery.digest NOT NULL UNIQUE,
  replacement recovery.key_id NOT NULL,
  expires_ms bigint NOT NULL,
  earliest_ms bigint NOT NULL CHECK (earliest_ms >= 0 AND earliest_ms < expires_ms),
  requested_ms bigint NOT NULL,
  wait_ms bigint NOT NULL CHECK (wait_ms > 0),
  material recovery.material NOT NULL,
  state text NOT NULL CHECK (state IN ('notice', 'delivering', 'waiting', 'signing', 'sealed',
    'vetoed', 'expired', 'superseded', 'finalized', 'reverted')),
  veto_hash recovery.digest,
  delivery_hash recovery.digest UNIQUE,
  not_before_ms bigint,
  claim uuid,
  final_bytes recovery.material,
  tx_hash recovery.digest UNIQUE,
  block_hash recovery.digest,
  block_number bigint CHECK (block_number >= 0),
  CHECK (expires_ms > requested_ms),
  CHECK ((state IN ('delivering', 'waiting')) = (veto_hash IS NOT NULL)),
  CHECK ((not_before_ms IS NULL) = (delivery_hash IS NULL)),
  CHECK (not_before_ms >= earliest_ms),
  CHECK (state NOT IN ('waiting', 'signing', 'sealed', 'finalized', 'reverted')
    OR (delivery_hash IS NOT NULL AND not_before_ms < expires_ms)),
  CHECK ((state = 'signing') = (claim IS NOT NULL)),
  CHECK ((state IN ('sealed', 'finalized', 'reverted')) = (tx_hash IS NOT NULL)),
  CHECK ((tx_hash IS NULL) = (final_bytes IS NULL)),
  CHECK ((state IN ('finalized', 'reverted')) = (block_hash IS NOT NULL)),
  CHECK ((block_hash IS NULL) = (block_number IS NULL))
);

CREATE UNIQUE INDEX one_active_intent ON recovery.intent(wallet)
  WHERE state IN ('notice', 'delivering', 'waiting', 'signing', 'sealed');

-- Sealing is write-once, even for another writer with UPDATE permission on the journal.
CREATE FUNCTION recovery.guard_intent() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.wallet, NEW.epoch, NEW.generation, NEW.config, NEW.chain_id, NEW.digest,
      NEW.replacement, NEW.expires_ms, NEW.earliest_ms, NEW.requested_ms, NEW.wait_ms, NEW.material)
    IS DISTINCT FROM
     (OLD.id, OLD.wallet, OLD.epoch, OLD.generation, OLD.config, OLD.chain_id, OLD.digest,
      OLD.replacement, OLD.expires_ms, OLD.earliest_ms, OLD.requested_ms, OLD.wait_ms, OLD.material)
  OR (OLD.final_bytes IS NOT NULL AND (NEW.final_bytes, NEW.tx_hash)
    IS DISTINCT FROM (OLD.final_bytes, OLD.tx_hash))
  OR (OLD.delivery_hash IS NOT NULL AND (NEW.delivery_hash, NEW.not_before_ms)
    IS DISTINCT FROM (OLD.delivery_hash, OLD.not_before_ms))
  OR NOT (CASE OLD.state
    WHEN 'notice' THEN NEW.state IN ('delivering', 'expired', 'superseded')
    WHEN 'delivering' THEN NEW.state IN ('waiting', 'vetoed', 'expired', 'superseded')
    WHEN 'waiting' THEN NEW.state IN ('signing', 'vetoed', 'expired', 'superseded')
    WHEN 'signing' THEN NEW.state IN ('sealed', 'expired', 'superseded')
    WHEN 'sealed' THEN NEW.state IN ('finalized', 'reverted')
    ELSE false END)
  THEN
    RAISE EXCEPTION 'Invalid recovery journal transition';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_intent BEFORE UPDATE ON recovery.intent
  FOR EACH ROW EXECUTE FUNCTION recovery.guard_intent();

-- Append only transition history; no inbox, capability, bearer material or provider payloads.
CREATE TABLE recovery.transition (
  sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  intent_id uuid NOT NULL REFERENCES recovery.intent(id),
  state text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE FUNCTION recovery.record_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO recovery.transition(intent_id, state) VALUES (NEW.id, NEW.state);
  RETURN NULL;
END;
$$;
CREATE TRIGGER record_transition AFTER INSERT OR UPDATE OF state ON recovery.intent
  FOR EACH ROW EXECUTE FUNCTION recovery.record_transition();
