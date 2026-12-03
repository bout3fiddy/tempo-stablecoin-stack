-- Installed only in the dedicated recovery database after the journal migration. A fresh journal
-- runs this whole file. Each "-- Migration: <name>" section ends at the next such marker or at the
-- end of the file. An existing journal takes each section once, under its own installed-state
-- guard (deploy/recovery/init.sql for the operator, context.ts for the loopback store).
CREATE TABLE recovery.operation (
  id uuid PRIMARY KEY,
  bearer recovery.digest NOT NULL UNIQUE,
  locator recovery.digest,
  bridge_id uuid UNIQUE,
  source uuid REFERENCES recovery.operation(id),
  generation bigint NOT NULL CHECK (generation > 0),
  wallet text NOT NULL CHECK (wallet ~ '^0x[0-9a-f]{40}$'),
  inbox text NOT NULL CHECK (octet_length(inbox) BETWEEN 3 AND 254),
  epoch integer NOT NULL CHECK (epoch >= 0),
  config recovery.digest NOT NULL,
  phase text NOT NULL CHECK (phase IN ('verify-inbox','possess-A','register-H','possess-H',
    'register-B','possess-B','prepare','approve','opening','notice','sign-upgrade','sealed',
    'activate','enrolled','limited','uncertain','refused','expired','used')),
  keys jsonb NOT NULL CHECK (octet_length(keys::text) <= 16384),
  inbox_hash recovery.digest,
  ack_hash recovery.digest,
  inbox_verified boolean NOT NULL DEFAULT false,
  expires_ms bigint NOT NULL,
  review jsonb CHECK (octet_length(review::text) <= 8192),
  approval recovery.material,
  final_bytes recovery.material,
  tx_hash recovery.digest,
  next_ms bigint NOT NULL DEFAULT 0,
  CHECK ((source IS NULL) = (bridge_id IS NOT NULL)),
  CHECK ((source IS NULL) = (locator IS NOT NULL)),
  CHECK ((final_bytes IS NULL) = (tx_hash IS NULL))
);
CREATE UNIQUE INDEX recovery_locator ON recovery.operation(locator) WHERE locator IS NOT NULL;
CREATE UNIQUE INDEX onboarding ON recovery.operation(wallet,generation)
  WHERE source IS NULL AND phase NOT IN ('refused','expired','used');
CREATE INDEX recovery_children ON recovery.operation(source) WHERE source IS NOT NULL;
-- Bound retained private material as well as pending work. At capacity stop admitting work;
-- never evict a bridge replay marker, old credential birth or sealed operation to make space.
CREATE TABLE recovery.operation_capacity (
  singleton boolean PRIMARY KEY CHECK (singleton),
  used integer NOT NULL CHECK (used BETWEEN 0 AND 100000)
);
INSERT INTO recovery.operation_capacity VALUES (true,0);
CREATE FUNCTION recovery.reserve_operation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE recovery.operation_capacity SET used=used+1 WHERE singleton AND used<100000;
  IF NOT FOUND THEN RAISE EXCEPTION 'Recovery operation capacity exhausted'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER reserve_operation AFTER INSERT ON recovery.operation
  FOR EACH ROW EXECUTE FUNCTION recovery.reserve_operation();
CREATE INDEX recovery_due ON recovery.operation(generation,next_ms,id) WHERE phase IN
  ('opening','notice','sign-upgrade','sealed','activate');
CREATE TABLE recovery.browser_step (
  id uuid NOT NULL REFERENCES recovery.operation(id),
  step text NOT NULL,
  pending jsonb CHECK (octet_length(pending::text) <= 4096),
  PRIMARY KEY(id,step)
);
-- No recycling a previously registered key as a fresh replacement, even after a failed setup.
CREATE TABLE recovery.new_key (
  address text PRIMARY KEY,
  credential_id text NOT NULL UNIQUE CHECK (length(credential_id) <= 1366)
);
CREATE FUNCTION recovery.guard_operation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.id,OLD.bearer,OLD.source,OLD.locator,OLD.bridge_id,OLD.generation,OLD.wallet,OLD.inbox)
    IS DISTINCT FROM
     (NEW.id,NEW.bearer,NEW.source,NEW.locator,NEW.bridge_id,NEW.generation,NEW.wallet,NEW.inbox)
    OR (OLD.review IS NOT NULL AND OLD.review IS DISTINCT FROM NEW.review)
    OR (OLD.approval IS NOT NULL AND OLD.approval IS DISTINCT FROM NEW.approval)
    OR (OLD.final_bytes IS NOT NULL AND (OLD.final_bytes,OLD.tx_hash)
      IS DISTINCT FROM (NEW.final_bytes,NEW.tx_hash))
  THEN RAISE EXCEPTION 'Immutable operation changed'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_operation BEFORE UPDATE ON recovery.operation
  FOR EACH ROW EXECUTE FUNCTION recovery.guard_operation();

-- Migration: reviewed possession
ALTER TABLE recovery.operation ADD COLUMN possession jsonb
  CHECK (octet_length(possession::text) <= 65536);
CREATE FUNCTION recovery.guard_possession() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.possession IS NOT NULL OR OLD.review IS NULL OR NEW.review IS DISTINCT FROM OLD.review
    OR OLD.phase NOT IN ('possess-H','possess-B') OR NEW.phase <> 'approve'
    OR NEW.possession IS NULL
  THEN RAISE EXCEPTION 'Invalid possession transition'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_possession BEFORE UPDATE OF possession ON recovery.operation
  FOR EACH ROW EXECUTE FUNCTION recovery.guard_possession();

-- Migration: veto-only notice
-- Notices from the acknowledgement protocol carried a receipt link and will never get delivery
-- evidence. Expire them instead of letting them advance under the new rule; the requester starts
-- a new request. Waits that an acknowledgement already started keep their recorded not-before:
-- each began at proven receipt, so none becomes eligible earlier than before. ack_hash stays
-- only so existing column grants still resolve; it must remain NULL.
UPDATE recovery.intent SET state='expired', veto_hash=NULL WHERE state='delivering';
UPDATE recovery.operation SET ack_hash=NULL, next_ms=0 WHERE ack_hash IS NOT NULL;
-- These row changes follow only from this schema step: a restored pre-step copy lacks the
-- constraint, so the runtime refuses it until this identical step runs again. They consume no
-- external revision, so seal them for the operator journal's deferred revision check
-- (deploy/recovery/revision.sql). Run that check now: PostgreSQL refuses ALTER TABLE while
-- row events wait for deferred triggers.
SELECT set_config('demousd.recovery_dirty', 'sealed', true);
SET CONSTRAINTS ALL IMMEDIATE;
ALTER TABLE recovery.operation ADD CONSTRAINT veto_only_notice CHECK (ack_hash IS NULL);
-- Authenticated provider delivery evidence, one row per notice, written before the provider
-- event is deleted. No message body, token or provider payload. Never updated.
CREATE TABLE recovery.notice_delivery (
  intent_id uuid PRIMARY KEY REFERENCES recovery.intent(id),
  message_id text NOT NULL UNIQUE CHECK (message_id ~ '^[A-Za-z0-9_-]{1,255}$'),
  recipient recovery.digest NOT NULL,
  delivered_ms bigint NOT NULL CHECK (delivered_ms > 0)
);
