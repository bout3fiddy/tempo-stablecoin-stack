// Payment links (010). Append-only evidence: terms, checkout bindings and delivery outcomes are
// immutable once written. Status is derived on read from these facts and the clock; nothing here
// is ever edited, so a replayed scan or a retried checkout cannot rewrite a recorded outcome.
export const paymentLinkSchema = `
CREATE TABLE payment_links (
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{22}$'),
  owner wallet_address NOT NULL REFERENCES credentials(wallet),
  request_key text NOT NULL CHECK (length(request_key) BETWEEN 1 AND 128),
  chain_id bigint NOT NULL CHECK (chain_id > 0),
  token wallet_address NOT NULL,
  recipient wallet_address NOT NULL,
  units bigint NOT NULL CHECK (units BETWEEN 1 AND 10000000000),
  memo bytes32 NOT NULL UNIQUE,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  UNIQUE(owner, request_key),
  CHECK (recipient = owner),
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '7 days')
);
CREATE INDEX payment_links_page ON payment_links(owner, created_at DESC, id DESC);
CREATE TRIGGER immutable_payment_link BEFORE UPDATE OR DELETE ON payment_links
  FOR EACH ROW EXECUTE FUNCTION reject_change();

-- A checkout transfer signs transferWithMemo with exactly the stored link terms.
CREATE TABLE operation_links (
  operation_id uuid PRIMARY KEY REFERENCES operations(id),
  link_id text NOT NULL REFERENCES payment_links(id),
  memo bytes32 NOT NULL
);
CREATE INDEX operation_links_link ON operation_links(link_id);
CREATE TRIGGER immutable_operation_link BEFORE UPDATE OR DELETE ON operation_links
  FOR EACH ROW EXECUTE FUNCTION reject_change();
CREATE FUNCTION check_operation_link() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM operations o JOIN payment_links l ON l.id=NEW.link_id
    WHERE o.id=NEW.operation_id AND o.kind='transfer' AND l.memo=NEW.memo
      AND o.recipient=l.recipient AND o.units=l.units AND o.chain_id=l.chain_id
      AND o.token=l.token AND o.owner<>l.owner AND o.expires_at<=l.expires_at)
  THEN RAISE EXCEPTION 'checkout does not match the stored link terms'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER check_operation_link BEFORE INSERT ON operation_links
  FOR EACH ROW EXECUTE FUNCTION check_operation_link();

-- One row per finalized TransferWithMemo log carrying a link memo, keyed by its log position.
-- transfer_log_index is the paired TIP-20 Transfer; it is null only when no unambiguous pair
-- exists. Only 'filled' completes a link, and at most once.
CREATE TABLE link_deliveries (
  chain_id bigint NOT NULL CHECK (chain_id > 0),
  tx_hash bytes32 NOT NULL,
  log_index integer NOT NULL CHECK (log_index >= 0),
  transfer_log_index integer CHECK (transfer_log_index >= 0),
  block_number bigint NOT NULL CHECK (block_number >= 0),
  block_hash bytes32 NOT NULL,
  block_time timestamptz NOT NULL,
  token wallet_address NOT NULL,
  sender wallet_address NOT NULL,
  credited wallet_address NOT NULL,
  units uint256 NOT NULL,
  link_id text NOT NULL REFERENCES payment_links(id),
  outcome text NOT NULL CHECK (outcome IN
    ('filled','duplicate','underpaid','overpaid','late','held','unmatched')),
  PRIMARY KEY (chain_id, tx_hash, log_index),
  CHECK ((outcome = 'unmatched') = (transfer_log_index IS NULL))
);
CREATE UNIQUE INDEX link_single_fill ON link_deliveries(link_id) WHERE outcome='filled';
CREATE UNIQUE INDEX link_transfer_log ON link_deliveries(chain_id, tx_hash, transfer_log_index)
  WHERE transfer_log_index IS NOT NULL;
CREATE INDEX link_deliveries_link ON link_deliveries(link_id, block_number DESC, log_index DESC);
CREATE TRIGGER immutable_link_delivery BEFORE UPDATE OR DELETE ON link_deliveries
  FOR EACH ROW EXECUTE FUNCTION reject_change();
CREATE FUNCTION check_link_fill() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.outcome='filled' AND NOT EXISTS (SELECT FROM payment_links l WHERE l.id=NEW.link_id
    AND l.chain_id=NEW.chain_id AND l.token=NEW.token AND l.recipient=NEW.credited
    AND l.units=NEW.units AND NEW.block_time<=l.expires_at)
  THEN RAISE EXCEPTION 'fill does not match the stored link terms'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER check_link_fill BEFORE INSERT ON link_deliveries
  FOR EACH ROW EXECUTE FUNCTION check_link_fill();
`
