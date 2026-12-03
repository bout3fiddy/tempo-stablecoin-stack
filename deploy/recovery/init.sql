-- Operator psql over verified RDS TLS, ON_ERROR_STOP, one transaction. Never repair a fence.
SET LOCAL search_path = pg_catalog;
SET LOCAL statement_timeout = '15s';
SET LOCAL lock_timeout = '3s';
SELECT pg_advisory_xact_lock(hashtextextended('recovery-migration', 0));
DO $$ BEGIN
  IF current_database() <> 'demousd_recovery' OR current_user <> 'recovery_admin' OR EXISTS (
    SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname NOT IN ('recovery','information_schema') AND n.nspname !~ '^pg_'
      AND c.relkind IN ('r','p','v','m','f','S')
  ) THEN RAISE EXCEPTION 'Unexpected recovery database'; END IF;
END $$;
SELECT to_regnamespace('recovery') IS NULL AS fresh \gset
\if :fresh
  -- Initializing revision zero is legal only in the original, empty database at cursor zero.
  SELECT 1 / (:'revision'::bigint = 0 AND :'gen'::bigint = 1)::int;
  \ir ../../server/recovery-store/001-journal.sql
  CREATE TABLE recovery.fence (
    singleton boolean PRIMARY KEY CHECK (singleton),
    db_id text NOT NULL,
    generation bigint NOT NULL CHECK (generation > 0),
    revision bigint NOT NULL CHECK (revision >= 0)
  );
  INSERT INTO recovery.fence VALUES (true, :'db_id', 1, 0);
  CREATE ROLE recovery_service LOGIN;
\endif
-- Fail on a missing row, changed DB incarnation, ambiguous CAS or unsupported schema version.
SELECT 1 / ((SELECT count(*) = 1 FROM recovery.version WHERE version = 1) AND EXISTS (
  SELECT FROM recovery.fence WHERE singleton AND db_id = :'db_id' AND generation = :'gen'::bigint
    AND revision = :'revision'::bigint
))::int;
SELECT to_regclass('recovery.operation') IS NULL AS needs_operations \gset
\if :needs_operations
  \ir ../../server/recovery-service/operations.sql
\endif
REVOKE ALL ON DATABASE demousd_recovery FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT rds_iam TO recovery_service;
GRANT CONNECT ON DATABASE demousd_recovery TO recovery_service;
GRANT USAGE ON SCHEMA recovery TO recovery_service;
GRANT SELECT ON recovery.version, recovery.enrollment, recovery.intent, recovery.fence
  TO recovery_service;
GRANT INSERT, UPDATE ON recovery.enrollment, recovery.intent TO recovery_service;
GRANT INSERT ON recovery.transition TO recovery_service;
GRANT SELECT,INSERT ON recovery.operation,recovery.browser_step,recovery.new_key
  TO recovery_service;
GRANT UPDATE(phase,inbox_hash,ack_hash,inbox_verified,config,keys,epoch,expires_ms,review,
  approval,final_bytes,tx_hash,next_ms) ON recovery.operation TO recovery_service;
-- Existing journals take each later operations.sql migration, never a service-owned DDL grant.
-- The operator extracts each section separately (recovery_migration) and passes it as its own
-- psql include. Each step has its own installed-state guard, so a journal that already has a
-- step never replays it. A half-applied step is never repaired here: refuse and investigate.
SELECT EXISTS (SELECT FROM pg_attribute WHERE attrelid = 'recovery.operation'::regclass
    AND attname = 'possession' AND NOT attisdropped) AS has_possession,
  EXISTS (SELECT FROM pg_trigger WHERE tgname = 'guard_possession'
    AND tgrelid = 'recovery.operation'::regclass) AS has_possession_guard \gset
SELECT 1 / (:'has_possession' = :'has_possession_guard')::int;
\if :has_possession
\else
  \ir :possession_sql
\endif
SELECT EXISTS (SELECT FROM pg_constraint WHERE conname = 'veto_only_notice'
    AND conrelid = 'recovery.operation'::regclass) AS has_veto_only,
  to_regclass('recovery.notice_delivery') IS NOT NULL AS has_notice_delivery \gset
SELECT 1 / (:'has_veto_only' = :'has_notice_delivery')::int;
\if :has_veto_only
\else
  -- The step seals its own deterministic row changes for revision.sql; see operations.sql.
  \ir :veto_only_sql
\endif
SELECT 1 / (EXISTS (SELECT FROM pg_attribute WHERE attrelid = 'recovery.operation'::regclass
    AND attname = 'possession' AND NOT attisdropped)
  AND EXISTS (SELECT FROM pg_trigger WHERE tgname = 'guard_possession'
    AND tgrelid = 'recovery.operation'::regclass)
  AND EXISTS (SELECT FROM pg_constraint WHERE conname = 'veto_only_notice'
    AND conrelid = 'recovery.operation'::regclass)
  AND to_regclass('recovery.notice_delivery') IS NOT NULL)::int;
-- Lapse (server/recovery-store/intent-lapse.sql, server/recovery-service/operation-lapse.sql):
-- each applied once under its own guard.
SELECT EXISTS (SELECT FROM pg_constraint WHERE conname = 'intent_lapse_state'
    AND conrelid = 'recovery.intent'::regclass) AS has_intent_lapse,
  to_regclass('recovery.operation_due') IS NOT NULL AS has_operation_due \gset
\if :has_intent_lapse
\else
  \ir ../../server/recovery-store/intent-lapse.sql
\endif
\if :has_operation_due
\else
  \ir ../../server/recovery-service/operation-lapse.sql
\endif
-- Veto receipt (server/recovery-store/intent-veto.sql), applied once under its own guard.
SELECT EXISTS (SELECT FROM pg_constraint WHERE conname = 'intent_veto_receipt'
    AND conrelid = 'recovery.intent'::regclass) AS has_veto_receipt \gset
\if :has_veto_receipt
\else
  \ir ../../server/recovery-store/intent-veto.sql
\endif
-- Outflow lane (server/recovery-service/outflow-lane.sql), applied once under its own guard.
SELECT to_regclass('recovery.outflow_lane') IS NOT NULL AS has_outflow_lane,
  to_regclass('recovery.outflow_generation') IS NOT NULL AS has_outflow_generation \gset
SELECT 1 / (:'has_outflow_lane' = :'has_outflow_generation')::int;
\if :has_outflow_lane
\else
  \ir ../../server/recovery-service/outflow-lane.sql
\endif
-- The lane never deletes a row and never rewrites its wallet; a generation start is write-once.
GRANT SELECT, INSERT(wallet,phase,seq,blocked), UPDATE(phase,seq,blocked,confirmed,target,nonce,
  valid_before,final_bytes,tx_hash,next_ms) ON recovery.outflow_lane TO recovery_service;
GRANT SELECT, INSERT ON recovery.outflow_generation TO recovery_service;
GRANT UPDATE(possession) ON recovery.operation TO recovery_service;
-- Delivery evidence is write-once: the service records and reads it, never rewrites or deletes it.
REVOKE ALL ON recovery.notice_delivery FROM recovery_service;
GRANT SELECT, INSERT ON recovery.notice_delivery TO recovery_service;
GRANT UPDATE(pending) ON recovery.browser_step TO recovery_service;
GRANT SELECT,UPDATE(used) ON recovery.operation_capacity TO recovery_service;
-- The application role verifies the installed schema; only the operator may create it.
SELECT to_regclass('recovery.promotion') IS NULL AS needs_promotion \gset
\if :needs_promotion
  \ir ../../server/recovery-promotion/journal.sql
\endif
SELECT EXISTS (SELECT FROM pg_trigger WHERE tgrelid='recovery.promotion'::regclass
  AND tgname='check_promotion_timing') AS has_promotion_timing \gset
\if :has_promotion_timing
\else
  \ir ../../server/recovery-promotion/timing.sql
\endif
SELECT EXISTS (SELECT FROM pg_constraint WHERE conname = 'promotion_lapse_phase'
    AND conrelid = 'recovery.promotion'::regclass) AS has_promotion_lapse \gset
\if :has_promotion_lapse
\else
  \ir ../../server/recovery-promotion/promotion-lapse.sql
\endif
GRANT SELECT, INSERT(id,source,attempt,nonce,digest,birth_block,finalized_at,valid_after,
  gas,max_fee,priority_fee,sponsor,phase), UPDATE(phase,claim,b,h,final_bytes,tx_hash,block_hash,
  next_ms) ON recovery.promotion TO recovery_service;
GRANT UPDATE (revision) ON recovery.fence TO recovery_service;
\ir revision.sql
