-- Do not synthesize reviews for existing operations. Legacy unsigned intents cannot be signed.
ALTER TABLE operations ADD COLUMN reviewed_route jsonb;
ALTER TABLE operations ADD CHECK (reviewed_route IS NULL OR (
  reviewed_route = jsonb_build_object(
    'requestedAddress', CASE WHEN kind='redemption' THEN controller ELSE recipient END,
    'resolvedReceiver', reviewed_route->>'resolvedReceiver',
    'blockHash', reviewed_route->>'blockHash',
    'expectedDisposition', reviewed_route->>'expectedDisposition') AND
  (reviewed_route->>'resolvedReceiver' ~ '^0x[0-9a-f]{40}$' AND
    reviewed_route->>'resolvedReceiver' <> '0x0000000000000000000000000000000000000000' AND
    reviewed_route->>'blockHash' ~ '^0x[0-9a-f]{64}$' AND
    reviewed_route->>'expectedDisposition' IN ('delivered','held')) IS TRUE AND
  (intent IS NULL OR intent->'reviewedRoute' IS NOT DISTINCT FROM reviewed_route)
));
CREATE FUNCTION require_review() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.reviewed_route IS NULL THEN RAISE EXCEPTION 'missing reviewed route'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER require_review BEFORE INSERT ON operations
  FOR EACH ROW EXECUTE FUNCTION require_review();
CREATE TRIGGER immutable_review BEFORE UPDATE OF reviewed_route OR DELETE ON operations
  FOR EACH ROW EXECUTE FUNCTION reject_change();

-- A log position has just one emitter. Allow a scanner to link an unmatched log later, but
-- never rewrite evidence underneath a delivery or payable.
CREATE UNIQUE INDEX finalized_log_position ON finalized_events(chain_id,tx_hash,log_index);
CREATE TRIGGER immutable_log BEFORE UPDATE OF id,chain_id,emitter,tx_hash,log_index,
  block_number,block_hash,event_type,fields ON finalized_events
  FOR EACH ROW EXECUTE FUNCTION reject_change();
CREATE TRIGGER keep_log BEFORE DELETE ON finalized_events
  FOR EACH ROW EXECUTE FUNCTION reject_change();

CREATE TABLE finalized_deliveries (
  operation_id uuid PRIMARY KEY REFERENCES operations(id),
  event_id bigint NOT NULL UNIQUE,
  evm_status text NOT NULL DEFAULT 'success' CHECK (evm_status='success'),
  disposition text NOT NULL CHECK (disposition IN ('delivered','held','burned')),
  requested_address wallet_address NOT NULL,
  resolved_receiver wallet_address NOT NULL,
  actual_credited_address wallet_address,
  units bigint NOT NULL,
  guard_witness text,
  reason text,
  recovery_authority wallet_address,
  FOREIGN KEY(event_id,operation_id) REFERENCES finalized_events(id,operation_id),
  UNIQUE(operation_id,event_id,disposition),
  CHECK (resolved_receiver <> '0x0000000000000000000000000000000000000000'),
  CHECK (actual_credited_address <> '0x0000000000000000000000000000000000000000'),
  CHECK ((disposition='burned' AND actual_credited_address IS NULL) OR
    (disposition='delivered' AND actual_credited_address IS NOT NULL AND
      actual_credited_address=resolved_receiver) OR
    (disposition='held' AND actual_credited_address IS NOT NULL AND
      actual_credited_address<>resolved_receiver)),
  CHECK ((disposition='held' AND reason IS NOT NULL AND reason IN ('tokenFilter','receivePolicy')
    AND recovery_authority IS NOT NULL AND guard_witness IS NOT NULL AND
    length(guard_witness) BETWEEN 4 AND 8194 AND length(guard_witness)%2=0 AND
    guard_witness ~ '^0x[0-9a-f]+$') OR
    (disposition<>'held' AND guard_witness IS NULL AND reason IS NULL
      AND recovery_authority IS NULL))
);
CREATE TRIGGER immutable_delivery BEFORE UPDATE OR DELETE ON finalized_deliveries
  FOR EACH ROW EXECUTE FUNCTION reject_change();
CREATE FUNCTION check_delivery_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM operations o JOIN finalized_events e ON e.operation_id=o.id
    WHERE o.id=NEW.operation_id AND o.chain_id=e.chain_id AND e.id=NEW.event_id AND
      NEW.units=o.units AND NEW.requested_address=CASE WHEN o.kind='redemption' THEN o.controller
        ELSE o.recipient END AND CASE NEW.disposition
      WHEN 'held' THEN e.event_type='TransferBlocked' AND e.emitter=NEW.actual_credited_address
      WHEN 'burned' THEN o.kind='redemption' AND e.event_type='burn' AND e.emitter=o.token
        AND NEW.resolved_receiver=o.controller
      ELSE o.kind<>'redemption' AND e.emitter=o.token AND e.event_type=CASE
        WHEN o.kind='transfer' THEN 'transfer' ELSE 'mint' END END)
  THEN RAISE EXCEPTION 'delivery does not match operation and source log'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER check_delivery BEFORE INSERT ON finalized_deliveries
  FOR EACH ROW EXECUTE FUNCTION check_delivery_source();

-- Positive evidence, not absence of a hold. FK validation intentionally fails closed for any
-- pre-upgrade payable lacking a verified disposition. Never infer one from its old payable row.
ALTER TABLE burn_payables ADD COLUMN required_disposition text NOT NULL DEFAULT 'burned'
  CHECK (required_disposition='burned');
ALTER TABLE burn_payables ADD FOREIGN KEY(operation_id,burn_event_id,required_disposition)
  REFERENCES finalized_deliveries(operation_id,event_id,disposition);
CREATE FUNCTION check_redeem_pair() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM operations o JOIN finalized_events b ON b.operation_id=o.id
    JOIN finalized_events r ON r.operation_id=o.id
    WHERE o.id=NEW.operation_id AND b.id=NEW.burn_event_id AND r.id=NEW.redeem_event_id
      AND r.event_type='redeem' AND r.emitter=o.controller AND r.chain_id=b.chain_id
      AND r.tx_hash=b.tx_hash AND r.block_hash=b.block_hash AND r.block_number=b.block_number)
  THEN RAISE EXCEPTION 'redeem and burn must match one finalized receipt'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER check_redeem_pair BEFORE INSERT OR UPDATE OF
  operation_id,burn_event_id,redeem_event_id ON burn_payables
  FOR EACH ROW EXECUTE FUNCTION check_redeem_pair();

-- Even a direct debit insert needs the payable; deposit credits do not.
ALTER TABLE bank_movements ADD COLUMN payout_operation_id uuid GENERATED ALWAYS AS
  (CASE WHEN kind='redemption' THEN operation_id END) STORED REFERENCES burn_payables(operation_id);

CREATE VIEW delivery_receipts AS SELECT d.*, e.chain_id,e.tx_hash,e.log_index,e.emitter,
  e.block_number,e.block_hash FROM finalized_deliveries d
  JOIN finalized_events e ON e.id=d.event_id;
CREATE VIEW held_deliveries AS SELECT * FROM delivery_receipts WHERE disposition='held';
-- Incoming activity only; not a balance. Excludes escrow, burns and non-user credits.
CREATE VIEW delivered_user_credits AS SELECT d.* FROM delivery_receipts d
  JOIN credentials c ON c.wallet=d.actual_credited_address WHERE d.disposition='delivered';
