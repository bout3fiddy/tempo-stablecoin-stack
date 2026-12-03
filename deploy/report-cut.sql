-- Run with psql -XqAt -v ON_ERROR_STOP=1; stream directly to sha256sum, never a log.
-- Match reportDatabase's namespace choice AS service. Name both views explicitly when needed:
-- a dropped or inaccessible projection must fail, never fall through to the immutable base row.
\set FETCH_COUNT 256
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL ROLE service;
SET LOCAL search_path TO ledger;
SELECT CASE WHEN needed THEN 'report_' || md5(current_schema()) ELSE current_schema() END AS ns
FROM needs_legacy_projection \gset
SELECT :'ns';
SELECT 'history',name,sha256 FROM schema_migrations ORDER BY name COLLATE "C";
SELECT 'event',to_jsonb(e)::text FROM :"ns".finalized_events e ORDER BY e.id;
SELECT 'obligation',to_jsonb(f)::text FROM :"ns".funded_obligations f ORDER BY f.operation_id;
SELECT 'cursor',to_jsonb(c)::text FROM scan_cursors c ORDER BY chain_id,emitter COLLATE "C",
  stream COLLATE "C";
SELECT 'partial',to_jsonb(p)::text FROM scan_partial p ORDER BY chain_id,token COLLATE "C";
SELECT 'gap',to_jsonb(g)::text FROM settlement_gaps g ORDER BY attempt_id;
SELECT 'deferred',to_jsonb(e)::text FROM scan_exceptions e ORDER BY chain_id,token COLLATE "C",
  tx_hash COLLATE "C";
SELECT 'unverified',id FROM unverified_legacy_events ORDER BY id;
COMMIT;
