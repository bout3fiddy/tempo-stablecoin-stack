-- credentials remains the immutable registration and unique ledger owner, even after A retires.
-- Neither H nor B becomes another row in wallet balances, receipts or payment-link ownership.
CREATE TABLE recovery_signers (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 1366 AND id ~ '^[A-Za-z0-9_-]+$'),
  public_key text NOT NULL UNIQUE CHECK (public_key ~ '^0x[0-9a-f]{128}$'),
  signer wallet_address NOT NULL UNIQUE,
  wallet wallet_address NOT NULL REFERENCES credentials(wallet) CHECK (wallet <> signer),
  role text NOT NULL CHECK (role IN ('H','B')),
  counter bigint NOT NULL CHECK (counter BETWEEN 0 AND 4294967295),
  operation_id text NOT NULL CHECK (length(operation_id) BETWEEN 1 AND 256),
  config_commitment bytes32 NOT NULL,
  UNIQUE (wallet, role), UNIQUE (id, role, operation_id)
);
CREATE TRIGGER pin_recovery_signer BEFORE UPDATE OF
  id, public_key, signer, wallet, role, operation_id, config_commitment
  OR DELETE ON recovery_signers
  FOR EACH ROW EXECUTE FUNCTION reject_change();

-- Arm only a reviewed, signed, durable submission, immediately before broadcast. Unknown
-- outcomes stay locked; resubmission and activation use the same journaled operation and hash.
CREATE TABLE recovery_submissions (
  operation_id text PRIMARY KEY,
  wallet wallet_address NOT NULL UNIQUE REFERENCES credentials(wallet),
  transaction_hash bytes32 NOT NULL UNIQUE,
  UNIQUE (operation_id,transaction_hash)
);
CREATE TRIGGER pin_recovery_submission BEFORE UPDATE OR DELETE ON recovery_submissions
  FOR EACH ROW EXECUTE FUNCTION reject_change();
-- Login challenges are anonymous. Order issuance against activation without relying on clock
-- equality or skew between app processes. Both writers take the login:challenge-capacity lock.
CREATE SEQUENCE login_order AS bigint CACHE 1 NO CYCLE;
ALTER TABLE login_challenges ADD COLUMN issued_order bigint NOT NULL DEFAULT nextval('login_order');

CREATE TABLE recovery_activations (
  cutover_order bigint NOT NULL DEFAULT nextval('login_order'),
  id text PRIMARY KEY,
  role text NOT NULL DEFAULT 'B' CHECK (role = 'B'),
  operation_id text NOT NULL UNIQUE,
  FOREIGN KEY (operation_id,transaction_hash)
    REFERENCES recovery_submissions(operation_id,transaction_hash),
  FOREIGN KEY (id,role,operation_id) REFERENCES recovery_signers(id,role,operation_id),
  transaction_hash bytes32 NOT NULL UNIQUE,
  block_hash bytes32 NOT NULL,
  block_number bigint NOT NULL CHECK (block_number >= 0),
  config_commitment bytes32 NOT NULL,
  token wallet_address NOT NULL,
  cap_units uint256 NOT NULL CHECK (cap_units > 0),
  activated_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at > activated_at)
);
CREATE TRIGGER pin_recovery_activation BEFORE UPDATE OR DELETE ON recovery_activations
  FOR EACH ROW EXECUTE FUNCTION reject_change();

ALTER TABLE wallet_sessions ALTER COLUMN credential_id DROP NOT NULL,
  ADD COLUMN recovered_id text REFERENCES recovery_activations(id),
  ADD CHECK (num_nonnulls(credential_id,recovered_id) = 1);
CREATE INDEX ON wallet_sessions(credential_id);

CREATE VIEW wallet_login_keys AS
  SELECT c.id, c.public_key, c.rp_id, c.wallet, NULL::timestamptz AS expires_at,
         'original'::text AS authority, c.wallet AS signer
  FROM credentials c WHERE NOT EXISTS (
    SELECT FROM recovery_submissions r WHERE r.wallet=c.wallet)
  UNION ALL
  SELECT r.id, r.public_key, c.rp_id, c.wallet, a.expires_at, 'limited'::text, r.signer
  FROM recovery_activations a JOIN recovery_signers r USING(id) JOIN credentials c USING(wallet);

-- Short-lived opaque exchange tokens. No session secret crosses into the recovery service.
CREATE TABLE recovery_enrollment_tickets (
  digest text PRIMARY KEY,
  session_digest text NOT NULL REFERENCES wallet_sessions(digest) ON DELETE CASCADE,
  operation_id text NOT NULL CHECK (length(operation_id) BETWEEN 1 AND 256),
  expires_at timestamptz NOT NULL,
  UNIQUE(session_digest, operation_id)
);
CREATE INDEX ON recovery_enrollment_tickets(expires_at);
