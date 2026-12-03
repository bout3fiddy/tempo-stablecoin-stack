-- A remains the sole ledger owner. After promotion the limited session is gone and the
-- pre-promotion view cannot authenticate B. Neither receipt is replaced or overwritten.
INSERT INTO recovery_promotions(id,operation_id,transaction_hash,block_hash,block_number,
  config_commitment,replacement_valid_before)
SELECT id,'00000000-0000-4000-8000-000000000007','0x'||repeat('7',64),'0x'||repeat('8',64),
  block_number+7,'0x'||repeat('f',64),extract(epoch FROM activated_at)::bigint+60
FROM recovery_activations WHERE id='replacement';
DELETE FROM wallet_sessions WHERE recovered_id='replacement';
