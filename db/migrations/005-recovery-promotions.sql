-- Preserve the limited activation and the verified replacement window at the owner cutover.
CREATE TABLE recovery_promotions (
  id text PRIMARY KEY REFERENCES recovery_activations(id),
  operation_id uuid NOT NULL UNIQUE,
  transaction_hash bytes32 NOT NULL UNIQUE,
  block_hash bytes32 NOT NULL,
  block_number bigint NOT NULL CHECK (block_number >= 0),
  config_commitment bytes32 NOT NULL,
  replacement_valid_before bigint NOT NULL CHECK (replacement_valid_before > 0),
  cutover_order bigint NOT NULL DEFAULT nextval('login_order')
);
CREATE TRIGGER pin_recovery_promotion BEFORE UPDATE OR DELETE ON recovery_promotions
  FOR EACH ROW EXECUTE FUNCTION reject_change();

-- Even a process without promoted-owner hooks must not authenticate B through the old grant.
CREATE OR REPLACE VIEW wallet_login_keys AS
  SELECT c.id, c.public_key, c.rp_id, c.wallet, NULL::timestamptz AS expires_at,
         'original'::text AS authority, c.wallet AS signer
  FROM credentials c WHERE NOT EXISTS (
    SELECT FROM recovery_submissions r WHERE r.wallet=c.wallet)
  UNION ALL
  SELECT r.id, r.public_key, c.rp_id, c.wallet, a.expires_at, 'limited'::text, r.signer
  FROM recovery_activations a JOIN recovery_signers r USING(id) JOIN credentials c USING(wallet)
  WHERE NOT EXISTS (SELECT FROM recovery_promotions p WHERE p.id=a.id);
