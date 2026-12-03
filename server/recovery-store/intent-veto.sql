-- Veto receipt: a vetoed intent keeps the hash of the veto capability that stopped it, so the same
-- capability presented again (a lost reply, or the email link opened twice) is answered as
-- received. Nobody without that capability learns the outcome. 'vetoed' is terminal
-- (recovery.guard_intent), so a receipt never changes once written. Schema only: no row changes.
-- Installed once, guarded by constraint intent_veto_receipt: deploy/recovery/init.sql for the
-- operator, migrateRecovery (migrate.ts) for the loopback store.
ALTER TABLE recovery.intent ADD COLUMN vetoed_hash recovery.digest,
  ADD CONSTRAINT intent_veto_receipt CHECK (vetoed_hash IS NULL OR state = 'vetoed');
