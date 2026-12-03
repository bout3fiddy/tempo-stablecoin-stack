CREATE DOMAIN wallet_address AS text CHECK (VALUE ~ '^0x[0-9a-f]{40}$');
CREATE DOMAIN bytes32 AS text CHECK (VALUE ~ '^0x[0-9a-f]{64}$');
CREATE DOMAIN uint256 AS numeric CHECK (
  VALUE = trunc(VALUE) AND VALUE >= 0 AND
  VALUE <= 115792089237316195423570985008687907853269984665640564039457584007913129639935
);

CREATE TABLE credentials (
  id text PRIMARY KEY,
  public_key text NOT NULL CHECK (public_key ~ '^0x[0-9a-f]{128}$'),
  rp_id text NOT NULL,
  wallet wallet_address NOT NULL UNIQUE,
  counter bigint NOT NULL CHECK (counter BETWEEN 0 AND 4294967295)
);
CREATE TABLE login_challenges (
  challenge text PRIMARY KEY,
  expires_at timestamptz NOT NULL
);
CREATE INDEX ON login_challenges(expires_at);
CREATE TABLE wallet_sessions (
  digest text PRIMARY KEY,
  wallet wallet_address NOT NULL REFERENCES credentials(wallet),
  expires_at timestamptz NOT NULL
);
CREATE INDEX ON wallet_sessions(expires_at);
CREATE TABLE admin_sessions (digest text PRIMARY KEY, expires_at timestamptz NOT NULL);
CREATE INDEX ON admin_sessions(expires_at);
CREATE TABLE admin_login_limit (
  singleton boolean PRIMARY KEY CHECK (singleton),
  window_start timestamptz NOT NULL,
  attempts integer NOT NULL CHECK (attempts BETWEEN 1 AND 5)
);

CREATE TABLE operations (
  id uuid PRIMARY KEY,
  owner wallet_address NOT NULL,
  kind text NOT NULL CHECK (kind IN ('deposit','corporate_deposit','transfer','redemption')),
  request_key text NOT NULL CHECK (length(request_key) BETWEEN 1 AND 128),
  chain_id bigint NOT NULL CHECK (chain_id > 0),
  controller wallet_address NOT NULL,
  token wallet_address NOT NULL,
  reference bytes32 NOT NULL UNIQUE,
  units bigint NOT NULL CHECK (units BETWEEN 1 AND 10000000000),
  cents integer,
  alias text,
  recipient wallet_address NOT NULL,
  state text NOT NULL,
  intent jsonb,
  expires_at timestamptz,
  created_at timestamptz NOT NULL,
  UNIQUE(owner,kind,request_key),
  UNIQUE(id,kind,cents,alias),
  CHECK ((kind='transfer' AND cents IS NULL AND alias IS NULL) OR
    (kind <> 'transfer' AND cents IS NOT NULL AND cents BETWEEN 1 AND 10000
      AND units=cents::bigint*10000 AND alias IS NOT NULL AND recipient=owner)),
  CHECK ((kind='corporate_deposit' AND alias='fake:treasury') OR
    (kind IN ('deposit','redemption') AND alias IN ('fake:checking','fake:savings')) OR
    kind='transfer'),
  CHECK ((kind IN ('deposit','corporate_deposit') AND intent IS NULL AND expires_at IS NULL) OR
    (kind IN ('redemption','transfer') AND intent IS NOT NULL AND expires_at IS NOT NULL))
);
CREATE UNIQUE INDEX wallet_unsigned_lane ON operations(owner) WHERE state='prepared';
CREATE INDEX ON operations(owner,created_at);
CREATE INDEX ON operations(state,created_at);
CREATE INDEX ON operations(owner,expires_at) WHERE kind IN ('redemption','transfer') AND
  state NOT IN ('expired','settled','failed','finalized');
CREATE FUNCTION reject_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'immutable ledger record'; END $$;
CREATE TRIGGER immutable_operation_terms BEFORE UPDATE OF
  id, owner, kind, request_key, chain_id, controller, token, reference, units, cents, alias,
  recipient, intent, expires_at, created_at ON operations
  FOR EACH ROW EXECUTE FUNCTION reject_change();

CREATE TABLE finalized_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chain_id bigint NOT NULL CHECK (chain_id > 0),
  emitter wallet_address NOT NULL,
  tx_hash bytes32 NOT NULL,
  log_index integer NOT NULL CHECK (log_index >= 0),
  block_number bigint NOT NULL CHECK (block_number >= 0),
  block_hash bytes32 NOT NULL,
  event_type text NOT NULL,
  fields jsonb NOT NULL,
  operation_id uuid REFERENCES operations(id),
  UNIQUE(chain_id,emitter,tx_hash,log_index),
  UNIQUE(id,operation_id)
);
CREATE TABLE scan_cursors (
  chain_id bigint NOT NULL, emitter wallet_address NOT NULL, stream text NOT NULL,
  block_number bigint NOT NULL, block_hash bytes32 NOT NULL,
  PRIMARY KEY(chain_id,emitter,stream)
);

CREATE TABLE bank_movements (
  id uuid PRIMARY KEY,
  operation_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('deposit','corporate_deposit','redemption')),
  cents integer NOT NULL CHECK (cents BETWEEN 1 AND 10000),
  alias text NOT NULL,
  posted_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(operation_id,kind), UNIQUE(id,operation_id),
  FOREIGN KEY(operation_id,kind,cents,alias) REFERENCES operations(id,kind,cents,alias)
);
CREATE TRIGGER immutable_bank BEFORE UPDATE OR DELETE ON bank_movements
  FOR EACH ROW EXECUTE FUNCTION reject_change();
CREATE TABLE cash_movements (
  bank_id uuid PRIMARY KEY REFERENCES bank_movements(id),
  delta_cents integer NOT NULL CHECK (delta_cents <> 0)
);
CREATE TRIGGER immutable_cash BEFORE UPDATE OR DELETE ON cash_movements
  FOR EACH ROW EXECUTE FUNCTION reject_change();
-- Constant-time capacity check. Reconcile this projection against SUM(cash_movements).
CREATE TABLE cash_position (
  singleton boolean PRIMARY KEY CHECK (singleton),
  cents integer NOT NULL CHECK (cents BETWEEN 0 AND 1000000)
);
INSERT INTO cash_position VALUES (true,0);
CREATE FUNCTION post_cash() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE delta integer := CASE WHEN NEW.kind='redemption' THEN -NEW.cents ELSE NEW.cents END;
BEGIN
  INSERT INTO cash_movements(bank_id,delta_cents) VALUES (NEW.id,delta);
  UPDATE cash_position SET cents=cents+delta WHERE singleton;
  IF NOT FOUND THEN RAISE EXCEPTION 'missing cash control account'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER post_bank_cash AFTER INSERT ON bank_movements
  FOR EACH ROW EXECUTE FUNCTION post_cash();

CREATE TABLE funded_obligations (
  operation_id uuid PRIMARY KEY REFERENCES operations(id),
  credit_id uuid NOT NULL UNIQUE,
  minted_event_id bigint UNIQUE,
  FOREIGN KEY(credit_id,operation_id) REFERENCES bank_movements(id,operation_id),
  FOREIGN KEY(minted_event_id,operation_id) REFERENCES finalized_events(id,operation_id)
);
CREATE TABLE mint_jobs (
  operation_id uuid PRIMARY KEY REFERENCES funded_obligations(operation_id),
  state text NOT NULL DEFAULT 'ready',
  lease_owner text, lease_until timestamptz,
  next_run_at timestamptz NOT NULL DEFAULT now(),
  failures integer NOT NULL DEFAULT 0 CHECK (failures >= 0)
);
CREATE INDEX ON mint_jobs(state,next_run_at,lease_until);
CREATE INDEX ON funded_obligations(operation_id) WHERE minted_event_id IS NULL;

CREATE TABLE signed_attempts (
  id uuid PRIMARY KEY, operation_id uuid NOT NULL REFERENCES operations(id),
  chain_id bigint NOT NULL, sender wallet_address NOT NULL,
  nonce_key uint256 NOT NULL, nonce uint256 NOT NULL,
  signed_bytes bytea NOT NULL CHECK (octet_length(signed_bytes) BETWEEN 1 AND 131072),
  network_hash bytes32 NOT NULL UNIQUE, expires_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'queued', closed_at timestamptz,
  next_run_at timestamptz NOT NULL DEFAULT now(), lease_until timestamptz, lease_owner text,
  failures integer NOT NULL DEFAULT 0 CHECK (failures >= 0)
);
CREATE UNIQUE INDEX live_nonce ON signed_attempts(chain_id,sender,nonce_key,nonce)
  WHERE closed_at IS NULL;
CREATE UNIQUE INDEX live_operation ON signed_attempts(operation_id) WHERE closed_at IS NULL;
CREATE INDEX ON signed_attempts(next_run_at,lease_until) WHERE closed_at IS NULL;
CREATE TRIGGER immutable_attempt BEFORE UPDATE OF
  id,operation_id,chain_id,sender,nonce_key,nonce,signed_bytes,network_hash,expires_at
  ON signed_attempts FOR EACH ROW EXECUTE FUNCTION reject_change();

CREATE TABLE burn_payables (
  operation_id uuid PRIMARY KEY,
  kind text NOT NULL DEFAULT 'redemption' CHECK (kind='redemption'),
  cents integer NOT NULL, alias text NOT NULL,
  burn_event_id bigint NOT NULL UNIQUE, redeem_event_id bigint NOT NULL UNIQUE,
  receipt_id uuid UNIQUE,
  CHECK (burn_event_id <> redeem_event_id),
  FOREIGN KEY(operation_id,kind,cents,alias) REFERENCES operations(id,kind,cents,alias),
  FOREIGN KEY(burn_event_id,operation_id) REFERENCES finalized_events(id,operation_id),
  FOREIGN KEY(redeem_event_id,operation_id) REFERENCES finalized_events(id,operation_id),
  FOREIGN KEY(receipt_id,operation_id) REFERENCES bank_movements(id,operation_id)
);
CREATE VIEW unpaid_burns AS SELECT p.* FROM burn_payables p
  WHERE NOT EXISTS (SELECT 1 FROM bank_movements b WHERE b.operation_id=p.operation_id
    AND b.kind='redemption');
