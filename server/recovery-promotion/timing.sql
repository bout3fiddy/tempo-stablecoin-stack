-- Replace the fixed week check without changing a row, signature or open promotion. The existing
-- update guard keeps source, finalized_at and valid_after immutable after this insert check.
ALTER TABLE recovery.promotion DROP CONSTRAINT promotion_check,
  ADD CONSTRAINT promotion_after_inclusion CHECK (valid_after > finalized_at);

CREATE FUNCTION recovery.check_promotion_timing() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  terms jsonb;
  period integer;
  opens bigint;
  closes bigint;
  expiry bigint;
BEGIN
  SELECT review INTO STRICT terms FROM recovery.operation WHERE id=NEW.source;
  period := CASE WHEN terms ? 'recoveryPeriodSeconds'
    THEN (terms->>'recoveryPeriodSeconds')::integer ELSE 604800 END;
  opens := (terms->>'validAfter')::bigint;
  closes := (terms->>'validBefore')::bigint;
  expiry := least(opens + 604800, closes + period);
  IF (terms->>'action'='replace' AND period BETWEEN 1 AND 604800 AND
      opens <= NEW.finalized_at AND NEW.finalized_at < closes AND
      NEW.valid_after >= expiry AND NEW.valid_after >= NEW.finalized_at + period) IS NOT TRUE THEN
    RAISE EXCEPTION 'Promotion outside original recovery terms';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER check_promotion_timing BEFORE INSERT ON recovery.promotion
  FOR EACH ROW EXECUTE FUNCTION recovery.check_promotion_timing();
