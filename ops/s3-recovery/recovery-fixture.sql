-- Synthetic app-owned state on the migrated ledger. The bank deposit still belongs to A.
-- A challenge predates activation; only B has a session for A's wallet after cutover.
INSERT INTO login_challenges(challenge,expires_at) VALUES ('before-cutover',now()+interval '1m');
INSERT INTO recovery_signers
  (id,public_key,signer,wallet,role,counter,operation_id,config_commitment)
SELECT id,'0x'||repeat(k,128),'0x'||repeat(k,40),'0x'||repeat('1',40),role,n,op,
  '0x'||repeat('a',64) FROM (VALUES
  ('helper','8','H',2,'setup'),('replacement','9','B',3,'replace')) AS v(id,k,role,n,op);
INSERT INTO recovery_submissions(operation_id,wallet,transaction_hash)
VALUES ('replace','0x'||repeat('1',40),'0x'||repeat('b',64));
INSERT INTO recovery_activations(id,operation_id,transaction_hash,block_hash,block_number,
  config_commitment,token,cap_units,activated_at,expires_at)
VALUES ('replacement','replace','0x'||repeat('b',64),'0x'||repeat('c',64),123,
  '0x'||repeat('d',64),'0x'||repeat('3',40),25000,now()-interval '8 days',now()-interval '1 day');
INSERT INTO wallet_sessions(digest,recovered_id,expires_at)
VALUES ('limited-session','replacement',now()+interval '5m');

-- An unrelated wallet is still entitled to its original session and outstanding exchange ticket.
INSERT INTO credentials(id,public_key,rp_id,wallet,counter)
VALUES ('unrotated','0x'||repeat('e',128),'fixture.invalid','0x'||repeat('e',40),1);
INSERT INTO wallet_sessions(digest,credential_id,expires_at)
VALUES ('original-session','unrotated',now()+interval '10m');
INSERT INTO recovery_enrollment_tickets(digest,session_digest,operation_id,expires_at)
VALUES ('opaque-ticket','original-session','setup-next',now()+interval '1m');
