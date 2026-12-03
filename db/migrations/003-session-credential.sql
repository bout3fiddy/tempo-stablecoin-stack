-- A legacy session records a wallet, not the credential used at login. Require a new proof.
DELETE FROM wallet_sessions;
ALTER TABLE wallet_sessions
  DROP COLUMN wallet,
  ADD COLUMN credential_id text NOT NULL REFERENCES credentials(id) ON DELETE CASCADE;

-- Changing wallets requires a new proof and cookie, not retargeting a session.
CREATE TRIGGER immutable_session_binding BEFORE UPDATE ON wallet_sessions
  FOR EACH ROW EXECUTE FUNCTION reject_change();

-- Session readback joins to this binding. Only the assertion counter may advance in place.
CREATE TRIGGER immutable_credential_binding BEFORE UPDATE OF id, public_key, wallet, rp_id
  ON credentials FOR EACH ROW EXECUTE FUNCTION reject_change();
