-- Lapse for promotions, as for intents (server/recovery-store/intent-lapse.sql): a sealed promotion
-- whose window passed with its lane's nonce unconsumed at a finalized block can never land. It
-- keeps that block and stops holding its source's active promotion. Schema only: no row changes.
-- Installed once, guarded by constraint promotion_lapse_phase: deploy/recovery/init.sql for the
-- operator, migratePromotion (journal.ts) for the loopback store.
DO $$
DECLARE c record; n integer := 0;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'recovery.promotion'::regclass
      AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%''recorded''%' LOOP
    EXECUTE format('ALTER TABLE recovery.promotion DROP CONSTRAINT %I', c.conname);
    n := n + 1;
  END LOOP;
  IF n <> 3 THEN RAISE EXCEPTION 'Unexpected recovery promotion constraints'; END IF;
END $$;
ALTER TABLE recovery.promotion
  ADD CONSTRAINT promotion_lapse_phase CHECK (phase IN
    ('review','claimed','signing','sealed','recorded','expired','reverted','lapsed')),
  ADD CONSTRAINT promotion_lapse_bytes CHECK ((tx_hash IS NOT NULL)
    = (phase IN ('sealed','recorded','reverted','lapsed'))),
  ADD CONSTRAINT promotion_lapse_block CHECK ((block_hash IS NOT NULL)
    = (phase IN ('recorded','reverted','lapsed')));
DROP INDEX recovery.promotion_active;
CREATE UNIQUE INDEX promotion_active ON recovery.promotion(source)
  WHERE phase NOT IN ('expired','reverted','lapsed');
CREATE OR REPLACE FUNCTION recovery.guard_promotion() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.id,OLD.source,OLD.attempt,OLD.nonce,OLD.digest,OLD.birth_block,OLD.finalized_at,
      OLD.valid_after,OLD.gas,OLD.max_fee,OLD.priority_fee,OLD.sponsor) IS DISTINCT FROM
     (NEW.id,NEW.source,NEW.attempt,NEW.nonce,NEW.digest,NEW.birth_block,NEW.finalized_at,
      NEW.valid_after,NEW.gas,NEW.max_fee,NEW.priority_fee,NEW.sponsor)
    OR (OLD.claim IS NOT NULL AND (NEW.claim,NEW.b,NEW.h) IS DISTINCT FROM (OLD.claim,OLD.b,OLD.h))
    OR (OLD.tx_hash IS NOT NULL AND (OLD.final_bytes,OLD.tx_hash) IS DISTINCT FROM
      (NEW.final_bytes,NEW.tx_hash))
    OR NOT (CASE OLD.phase WHEN 'review' THEN NEW.phase IN ('claimed','expired')
      WHEN 'claimed' THEN NEW.phase IN ('signing','expired')
      WHEN 'signing' THEN NEW.phase IN ('sealed','expired')
      WHEN 'sealed' THEN NEW.phase IN ('sealed','recorded','reverted','lapsed') ELSE false END)
  THEN RAISE EXCEPTION 'Invalid promotion transition'; END IF;
  RETURN NEW;
END;
$$;
