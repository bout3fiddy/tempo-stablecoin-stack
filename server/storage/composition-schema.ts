// Existing issuance attempts, immutable references and cash legs stay intact.
export const compositionSchema = `
CREATE SEQUENCE review_revision AS integer;
CREATE TABLE sponsored_reviews (
  operation_id uuid PRIMARY KEY REFERENCES operations(id), quote_id uuid NOT NULL UNIQUE,
  generation integer NOT NULL CHECK(generation>0),
  format_version integer NOT NULL CHECK(format_version=1),
  digest bytes32 NOT NULL, route_height bigint NOT NULL CHECK(route_height>=0),
  route_hash bytes32 NOT NULL, receiver wallet_address NOT NULL,
  authorized boolean NOT NULL CHECK(authorized),
  blocked_reason integer NOT NULL CHECK(blocked_reason=0),
  UNIQUE(operation_id,generation)
);
CREATE TRIGGER immutable_sponsored_review BEFORE UPDATE OR DELETE ON sponsored_reviews
  FOR EACH ROW EXECUTE FUNCTION reject_change();
CREATE TABLE sponsored_attempts (
  attempt_id uuid PRIMARY KEY, operation_id uuid NOT NULL UNIQUE, generation integer NOT NULL,
  payer wallet_address NOT NULL, fee_token wallet_address NOT NULL, ceiling uint256 NOT NULL,
  budget_day integer NOT NULL CHECK(budget_day>=0), CHECK(ceiling>0),
  FOREIGN KEY(operation_id,generation) REFERENCES sponsored_reviews(operation_id,generation),
  FOREIGN KEY(attempt_id,operation_id) REFERENCES signed_attempts(id,operation_id)
);
CREATE TRIGGER immutable_sponsored_attempt BEFORE UPDATE OR DELETE ON sponsored_attempts
  FOR EACH ROW EXECUTE FUNCTION reject_change();
CREATE TABLE wallet_budget (
  owner wallet_address NOT NULL, day integer NOT NULL, reserved uint256 NOT NULL DEFAULT 0,
  spent uint256 NOT NULL DEFAULT 0, PRIMARY KEY(owner,day)
);
CREATE TABLE sponsor_budget (
  payer wallet_address NOT NULL, token wallet_address NOT NULL, reserved uint256 NOT NULL DEFAULT 0,
  settled_block bigint NOT NULL DEFAULT 0 CHECK(settled_block>=0), PRIMARY KEY(payer,token)
);
CREATE TABLE handoff_limit (
  owner wallet_address PRIMARY KEY REFERENCES credentials(wallet),
  since timestamptz NOT NULL, requests integer NOT NULL CHECK(requests BETWEEN 1 AND 30)
);
CREATE TABLE payout_retries (
  operation_id uuid PRIMARY KEY REFERENCES burn_payables(operation_id),
  failures integer NOT NULL CHECK(failures BETWEEN 0 AND 10), due timestamptz NOT NULL,
  stalled boolean NOT NULL DEFAULT false
);
CREATE TABLE incompatible_funding (
  operation_id uuid PRIMARY KEY REFERENCES funded_obligations(operation_id),
  recorded_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER immutable_quarantine BEFORE UPDATE OR DELETE ON incompatible_funding
  FOR EACH ROW EXECUTE FUNCTION reject_change();
CREATE OR REPLACE VIEW issuer_health AS SELECT NOT (
  EXISTS (SELECT FROM mint_jobs j WHERE NOT EXISTS
    (SELECT FROM incompatible_funding q WHERE q.operation_id=j.operation_id) AND
    (state='stalled' OR (state='ready' AND failures>0 AND
      (failures>1 OR lease_owner IS NULL OR lease_until<=clock_timestamp())))) OR
  EXISTS (SELECT FROM issuance_attempts i JOIN signed_attempts a ON a.id=i.attempt_id
    WHERE closed_at IS NULL AND
      (state IN ('unknown','stalled') OR expires_at<=clock_timestamp())) OR
  EXISTS (SELECT FROM incompatible_funding q JOIN signed_attempts a USING(operation_id)
    WHERE closed_at IS NULL)) AS healthy;
-- Old activity checkpoints did not certify the operator event index. Replay from token birth.
CREATE TABLE settlement_gaps (
  attempt_id uuid PRIMARY KEY REFERENCES signed_attempts(id), block_number bigint NOT NULL,
  block_hash bytes32 NOT NULL
);
CREATE TABLE pre_composition_partial AS SELECT * FROM scan_partial;
DELETE FROM scan_partial;
UPDATE scan_cursors SET stream='pre-composition-' || stream
  WHERE stream IN ('activity','settlement');
`
