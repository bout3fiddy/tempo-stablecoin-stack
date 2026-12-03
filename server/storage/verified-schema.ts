// Append to 006 without changing any ledger or previously recorded migration checksum.
export const verifiedSchema = `
-- Absence is a negative lookup. Do not walk all historical events for each stalled hash.
CREATE INDEX retirement_linked_effect ON finalized_events(chain_id,operation_id)
  WHERE operation_id IS NOT NULL;
CREATE INDEX retirement_ref_effect ON finalized_events(chain_id,emitter,(fields->>'ref'))
  WHERE fields ? 'ref';
CREATE INDEX retirement_principal ON finalized_events
  (chain_id,emitter,(fields->>'from'),(fields->>'amount'),block_number) WHERE event_type='transfer';
CREATE TABLE retirement_pages (
  attempt_id uuid PRIMARY KEY REFERENCES sponsored_attempts(attempt_id),
  first_block bigint NOT NULL CHECK(first_block>=0), next_block bigint NOT NULL,
  parent_hash bytes32 NOT NULL, CHECK(next_block>=first_block)
);
-- Positive finalized evidence cannot turn into absence on a later RPC response.
CREATE TABLE retirement_conflicts (
  attempt_id uuid PRIMARY KEY REFERENCES sponsored_attempts(attempt_id),
  block_number bigint NOT NULL, block_hash bytes32 NOT NULL,
  reason text NOT NULL CHECK(reason IN ('included','nonce'))
);
CREATE TRIGGER immutable_retirement_conflict BEFORE UPDATE OR DELETE ON retirement_conflicts
  FOR EACH ROW EXECUTE FUNCTION reject_change();
CREATE TABLE absent_attempts (
  attempt_id uuid PRIMARY KEY REFERENCES sponsored_attempts(attempt_id),
  generation integer NOT NULL,
  next_generation bigint NOT NULL CHECK(next_generation=generation::bigint+1),
  first_block bigint NOT NULL, block_number bigint NOT NULL CHECK(block_number>=first_block),
  block_hash bytes32 NOT NULL, finalized_timestamp bigint NOT NULL,
  finalized_nonce uint256 NOT NULL, event_cursor bigint NOT NULL CHECK(event_cursor>=block_number),
  cursor_hash bytes32 NOT NULL
);
CREATE TRIGGER immutable_absence BEFORE UPDATE OR DELETE ON absent_attempts
  FOR EACH ROW EXECUTE FUNCTION reject_change();
-- The report namespace projects only verified equivalents of immutable 005 evidence.
CREATE TABLE verified_legacy_events (
  event_id bigint PRIMARY KEY REFERENCES finalized_events(id), event_type text NOT NULL,
  fields jsonb NOT NULL, controller_event_id bigint UNIQUE REFERENCES finalized_events(id)
);
CREATE TRIGGER immutable_verified_event BEFORE UPDATE OR DELETE ON verified_legacy_events
  FOR EACH ROW EXECUTE FUNCTION reject_change();
CREATE VIEW needs_legacy_projection AS SELECT EXISTS (SELECT FROM finalized_events
  WHERE event_type IN ('unmatchedMint','unmatchedBurn') OR
    (event_type='mint' AND fields ? 'ref')) AS needed;
DO $$ DECLARE ns text := 'report_' || md5(current_schema()); BEGIN
  IF NOT (SELECT needed FROM needs_legacy_projection) THEN RETURN; END IF;
  EXECUTE format('CREATE SCHEMA %I', ns);
  EXECUTE format('CREATE VIEW %I.finalized_events AS SELECT e.id,e.chain_id,e.emitter,
    e.tx_hash,e.log_index,e.block_number,e.block_hash,e.operation_id,
    coalesce(v.event_type,e.event_type) AS event_type, coalesce(v.fields,e.fields) AS fields
    FROM finalized_events e LEFT JOIN verified_legacy_events v ON v.event_id=e.id', ns);
  EXECUTE format('CREATE VIEW %I.funded_obligations AS SELECT f.operation_id,f.credit_id,
    coalesce(v.event_id,f.minted_event_id) AS minted_event_id FROM funded_obligations f
    LEFT JOIN verified_legacy_events v ON v.controller_event_id=f.minted_event_id', ns);
END $$;
`
