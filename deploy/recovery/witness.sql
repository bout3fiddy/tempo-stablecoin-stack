-- Read only, as the ledger owner, for ./deploy.sh recovery-input (deploy/recovery/operator): the
-- live staged inbox witnesses of one wallet, generation and inbox that no holder accepted yet. The
-- service stages one per enroll request, before it sends the verification mail. psql variables
-- wallet (lowercase), generation and inbox.
SELECT 'witness', wallet, operation_id, floor(extract(epoch FROM expires_at) * 1000)::bigint
FROM recovery_bridge.inbox
WHERE wallet = :'wallet' AND generation = :'generation' AND inbox = :'inbox'
  AND operation_id IS NOT NULL AND accepted_hash IS NULL AND expires_at > clock_timestamp()
ORDER BY expires_at;
