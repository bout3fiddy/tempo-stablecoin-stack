-- An upgrade setup left 'uncertain' (workflow.ts seal) becomes due again so that, once its window
-- has passed, a lapse proof (chain/recovery/lapse.ts) can expire it and free the onboarding index.
-- Schema only. Installed once, guarded by index operation_due: deploy/recovery/init.sql for the
-- operator, context.ts for the loopback store.
DROP INDEX recovery.recovery_due;
CREATE INDEX operation_due ON recovery.operation(generation,next_ms,id) WHERE phase IN
  ('opening','notice','sign-upgrade','sealed','activate','uncertain');
