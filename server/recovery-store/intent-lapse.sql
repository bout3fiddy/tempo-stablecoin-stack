-- Lapse: a sealed recovery packet whose validBefore passed unincluded, with its nonce unconsumed
-- at a finalized block, can never land (chain/recovery/lapse.ts). It leaves the wallet's active
-- lane and keeps that block as evidence. Schema only: no row changes.
-- Installed once, guarded by constraint intent_lapse_state: deploy/recovery/init.sql for the
-- operator, migrateRecovery (migrate.ts) for the loopback store.
DO $$
DECLARE c record; n integer := 0;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'recovery.intent'::regclass
      AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%''finalized''%' LOOP
    EXECUTE format('ALTER TABLE recovery.intent DROP CONSTRAINT %I', c.conname);
    n := n + 1;
  END LOOP;
  IF n <> 4 THEN RAISE EXCEPTION 'Unexpected recovery intent constraints'; END IF;
END $$;
ALTER TABLE recovery.intent
  ADD CONSTRAINT intent_lapse_state CHECK (state IN ('notice', 'delivering', 'waiting',
    'signing', 'sealed', 'vetoed', 'expired', 'superseded', 'finalized', 'reverted', 'lapsed')),
  ADD CONSTRAINT intent_lapse_delivery CHECK (state NOT IN ('waiting', 'signing', 'sealed',
    'finalized', 'reverted', 'lapsed') OR (delivery_hash IS NOT NULL AND not_before_ms < expires_ms)),
  ADD CONSTRAINT intent_lapse_bytes CHECK ((state IN ('sealed', 'finalized', 'reverted', 'lapsed'))
    = (tx_hash IS NOT NULL)),
  ADD CONSTRAINT intent_lapse_block CHECK ((state IN ('finalized', 'reverted', 'lapsed'))
    = (block_hash IS NOT NULL));
CREATE OR REPLACE FUNCTION recovery.guard_intent() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.wallet, NEW.epoch, NEW.generation, NEW.config, NEW.chain_id, NEW.digest,
      NEW.replacement, NEW.expires_ms, NEW.earliest_ms, NEW.requested_ms, NEW.wait_ms, NEW.material)
    IS DISTINCT FROM
     (OLD.id, OLD.wallet, OLD.epoch, OLD.generation, OLD.config, OLD.chain_id, OLD.digest,
      OLD.replacement, OLD.expires_ms, OLD.earliest_ms, OLD.requested_ms, OLD.wait_ms, OLD.material)
  OR (OLD.final_bytes IS NOT NULL AND (NEW.final_bytes, NEW.tx_hash)
    IS DISTINCT FROM (OLD.final_bytes, OLD.tx_hash))
  OR (OLD.delivery_hash IS NOT NULL AND (NEW.delivery_hash, NEW.not_before_ms)
    IS DISTINCT FROM (OLD.delivery_hash, OLD.not_before_ms))
  OR NOT (CASE OLD.state
    WHEN 'notice' THEN NEW.state IN ('delivering', 'expired', 'superseded')
    WHEN 'delivering' THEN NEW.state IN ('waiting', 'vetoed', 'expired', 'superseded')
    WHEN 'waiting' THEN NEW.state IN ('signing', 'vetoed', 'expired', 'superseded')
    WHEN 'signing' THEN NEW.state IN ('sealed', 'expired', 'superseded')
    WHEN 'sealed' THEN NEW.state IN ('finalized', 'reverted', 'lapsed')
    ELSE false END)
  THEN
    RAISE EXCEPTION 'Invalid recovery journal transition';
  END IF;
  RETURN NEW;
END;
$$;
