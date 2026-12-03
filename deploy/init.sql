-- Runs only on first initialization. Never persist bootstrap passwords in SQL or client argv.
DO $$
DECLARE role_name text; password_text text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['migrator','service'] LOOP
    password_text := rtrim(pg_read_file('/run/secrets/' || role_name), E'\n');
    IF password_text !~ '^[A-Za-z0-9_-]{32,128}$' THEN
      RAISE EXCEPTION 'invalid database credential file';
    END IF;
    EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L', role_name, password_text);
  END LOOP;
END $$;
REVOKE ALL ON DATABASE demousd FROM PUBLIC;
GRANT CONNECT ON DATABASE demousd TO migrator, service;
-- 007 creates a private derived report namespace on ledgers with legacy evidence.
GRANT CREATE ON DATABASE demousd TO migrator;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA ledger AUTHORIZATION migrator;
GRANT USAGE ON SCHEMA ledger TO service;
ALTER ROLE migrator IN DATABASE demousd SET search_path=ledger;
ALTER ROLE service IN DATABASE demousd SET search_path=ledger;
