-- Owned by the operator. Row triggers mark writes only, so status polling and empty worker scans
-- do not burn revisions. One external CAS covers every changed row of the same SQL transaction.
CREATE OR REPLACE FUNCTION recovery.mark_dirty() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  PERFORM set_config('demousd.recovery_dirty', 'yes', true);
  RETURN NULL;
END $$;
CREATE OR REPLACE FUNCTION recovery.require_sealed() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF current_setting('demousd.recovery_dirty',true) IS DISTINCT FROM 'sealed' THEN
    RAISE EXCEPTION 'Mutation missing external revision';
  END IF;
  RETURN NULL;
END $$;
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['operation','operation_capacity','browser_step','new_key',
    'enrollment','intent','transition','promotion','outflow_lane','outflow_generation'] LOOP
    EXECUTE format('CREATE OR REPLACE TRIGGER mark_dirty AFTER INSERT OR UPDATE OR DELETE
      ON recovery.%I FOR EACH ROW EXECUTE FUNCTION recovery.mark_dirty()', t);
    EXECUTE format('DROP TRIGGER IF EXISTS require_sealed ON recovery.%I', t);
    EXECUTE format('CREATE CONSTRAINT TRIGGER require_sealed
      AFTER INSERT OR UPDATE OR DELETE ON recovery.%I DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION recovery.require_sealed()', t);
  END LOOP;
END $$;
