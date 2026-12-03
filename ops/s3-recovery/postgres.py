"""All DB access is via pinned local container ID and Unix socket; no DSN or password."""

import hashlib
import re
import select
import subprocess
from contextlib import contextmanager

from common import (DOCKER, ENV, HEX, MAX_DUMP, MIB, ROOT, UUID, digest, limits, matches,
                    require, run)

DB = 'demousd'
IMAGE = 'postgres:18.7-trixie'
REPORT = 'report_' + hashlib.md5(b'ledger', usedforsecurity=False).hexdigest()

# Release files this tool reads as text, by repository path (the push gate's rehearsal lane
# follows these names, tools/ci/check.py). Their imports are never run.
BASE = ['001-payments.sql', '002-delivery.sql', '003-session-credential.sql',
        '004-wallet-recovery.sql', '005-recovery-promotions.sql']
LEDGER = 'deploy/runtime/ledger.ts'
GRANTS = 'deploy/runtime/grants.sql'
FIRST_RUN = 'server/main/first-run.ts'
BEGIN = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;'
END = '\nCOMMIT;\n'
ROLES = '''CREATE ROLE migrator LOGIN;
CREATE ROLE service NOLOGIN;
REVOKE ALL ON DATABASE demousd FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT CONNECT, CREATE ON DATABASE demousd TO migrator;
GRANT CONNECT ON DATABASE demousd TO service;
ALTER ROLE migrator IN DATABASE demousd SET search_path=ledger;
ALTER ROLE service IN DATABASE demousd SET search_path=ledger;'''
ACL = """SELECT current_schema()='ledger' AND NOT pg_has_role('service','migrator','MEMBER')
  AND NOT has_database_privilege(current_database(),'CREATE,TEMP')
  AND NOT has_schema_privilege('ledger','CREATE')
  AND has_table_privilege('bank_movements','INSERT')
  AND has_table_privilege('delivery_receipts','SELECT')
  AND has_table_privilege('recovery_promotions','SELECT')
  AND NOT has_column_privilege('recovery_promotions','cutover_order','INSERT')
  AND NOT has_any_column_privilege('recovery_promotions','UPDATE')
  AND NOT has_table_privilege('recovery_promotions','DELETE,TRUNCATE')
  AND NOT has_table_privilege('signed_attempts','DELETE,TRUNCATE')
  AND NOT has_column_privilege('signed_attempts','signed_bytes','UPDATE')
  AND NOT EXISTS (SELECT FROM (VALUES ('cash_position'), ('cash_movements'),
    ('schema_migrations')) AS t(n) WHERE has_any_column_privilege(n,'INSERT,UPDATE')
    OR has_table_privilege(n,'DELETE,TRUNCATE'))
  AND (SELECT nspowner='migrator'::regrole FROM pg_namespace WHERE nspname='ledger')
  AND NOT has_function_privilege('ledger.post_cash()', 'EXECUTE')
  AND (SELECT prosecdef AND proowner='migrator'::regrole AND
    proconfig=ARRAY['search_path=pg_catalog, ledger, pg_temp'] FROM pg_proc
    WHERE oid='ledger.post_cash()'::regprocedure)
  AND NOT EXISTS (SELECT FROM pg_proc p JOIN pg_namespace n ON p.pronamespace=n.oid
    WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema' AND p.prosecdef
    AND p.oid<>'ledger.post_cash()'::regprocedure)
  AND NOT EXISTS (SELECT FROM pg_class c WHERE c.relnamespace=to_regnamespace('first_run') AND
    (has_table_privilege(c.oid,'INSERT,UPDATE,DELETE,TRUNCATE')
    OR has_any_column_privilege(c.oid,'INSERT,UPDATE')))
  AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname='first_run' AND
    (nspowner<>'migrator'::regrole OR has_schema_privilege(oid,'CREATE')))
  AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member IN ('service'::regrole,
    'migrator'::regrole))
  AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname IN ('service','migrator') AND
    (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls));"""
CASH = """SELECT p.cents FROM cash_position p WHERE p.singleton
    AND p.cents=(SELECT sum(delta_cents) FROM cash_movements)
    AND p.cents=(SELECT sum(CASE WHEN kind='redemption' THEN -cents ELSE cents END)
    FROM bank_movements);"""
COUNTS = """SELECT (SELECT count(*) FROM bank_movements), (SELECT count(*) FROM signed_attempts),
    (SELECT count(*) FROM delivery_receipts), (SELECT count(*) FROM funded_obligations);"""
ATTEMPTS = """SELECT id,operation_id,network_hash,nonce_key,nonce,state,sha256(signed_bytes)
    FROM signed_attempts ORDER BY id;"""


def source(path):
    """A release file as written, by repository path (no newline translation)."""
    return (ROOT / path).read_bytes().decode()


def grants_digest():
    return digest((ROOT / GRANTS).read_bytes())


def literals(path):
    """A TypeScript module's plain template-literal constants by name, exactly the strings the
    runtime holds. One with an interpolation or an escape is not plain text and is left out."""
    found = re.findall(r'^(?:export )?const (\w+) = `([^`]*)`', source(path), re.M)
    return {name: text for name, text in found if '${' not in text and '\\' not in text}


def claim_schema():
    """The first-run claim DDL that prepareFirstRun runs (server/main/first-run.ts), read from
    the release: a managed ledger's permanent first_run schema, never a copy of it."""
    text = literals(FIRST_RUN).get('claimSchema')
    require(text is not None and text.startswith('CREATE SCHEMA first_run;'), 'first-run claim')
    return text


def claim_grants():
    """The claim DDL's own privilege statements. A restore is made without ACLs and re-applies
    them, as it re-applies deploy/runtime/grants.sql to the ledger."""
    statements = re.findall(r'^(?:GRANT|REVOKE) [^;]*;', claim_schema(), re.M)
    require(statements, 'first-run claim grants')
    return '\n'.join(statements) + '\n'


# Stable effective service access to application schemas, relations and columns, independent
# of OIDs. Not equivalence of cluster roles, authentication or all possible PostgreSQL privileges.
SPACES = "('ledger','first_run','" + REPORT + "')"
SERVICE_ACCESS = """WITH rel AS (SELECT n.nspname,c.relname,c.oid,c.relkind FROM pg_class c
    JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN """ + SPACES + """),
  access AS (SELECT nspname,relname,'' AS col,p FROM rel,
    unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES',
      'TRIGGER','MAINTAIN']) p
    WHERE relkind IN ('r','p','v','m') AND has_table_privilege(oid,p)
    UNION ALL SELECT nspname,relname,attname,p FROM rel JOIN pg_attribute a ON a.attrelid=rel.oid,
    unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) p WHERE relkind IN ('r','p','v','m')
    AND attnum>0 AND NOT attisdropped AND has_column_privilege(rel.oid,attnum,p)
    UNION ALL SELECT nspname,relname,'',p FROM rel,unnest(ARRAY['USAGE','SELECT','UPDATE']) p
    WHERE relkind='S' AND has_sequence_privilege(oid,p)
    UNION ALL SELECT nspname,'','',p FROM pg_namespace,unnest(ARRAY['USAGE','CREATE']) p
    WHERE nspname IN """ + SPACES + """ AND has_schema_privilege(oid,p))
  SELECT to_jsonb(access)::text COLLATE "C" FROM access ORDER BY 1;"""

# The first-run claim as the superuser sees it: owners, columns, constraints, the append-only
# triggers and their function, and every row. Empty on a ledger the first-run lane never claimed.
FIRST_RUN_CUT = r"""SELECT 'schema',nspowner::regrole FROM pg_namespace WHERE nspname='first_run';
SELECT 'relation',relname,relkind,relowner::regrole FROM pg_class
  WHERE relnamespace=to_regnamespace('first_run') ORDER BY relname COLLATE "C";
SELECT 'column',attrelid::regclass,attnum,attname,format_type(atttypid,atttypmod),attnotnull,
  pg_get_expr(adbin,adrelid) FROM pg_attribute LEFT JOIN pg_attrdef
  ON adrelid=attrelid AND adnum=attnum WHERE attnum>0 AND NOT attisdropped AND attrelid IN
  (SELECT oid FROM pg_class WHERE relnamespace=to_regnamespace('first_run'))
  ORDER BY attrelid::regclass::text COLLATE "C",attnum;
SELECT 'constraint',conrelid::regclass,conname,pg_get_constraintdef(oid) FROM pg_constraint
  WHERE connamespace=to_regnamespace('first_run')
  ORDER BY conrelid::regclass::text COLLATE "C",conname COLLATE "C";
SELECT 'trigger',pg_get_triggerdef(oid),tgenabled FROM pg_trigger WHERE NOT tgisinternal
  AND tgrelid IN (SELECT oid FROM pg_class WHERE relnamespace=to_regnamespace('first_run'))
  ORDER BY pg_get_triggerdef(oid) COLLATE "C";
SELECT 'function',pg_get_functiondef(oid),proowner::regrole FROM pg_proc
  WHERE pronamespace=to_regnamespace('first_run') ORDER BY oid::regprocedure::text COLLATE "C";
SELECT format('SELECT %L,to_jsonb(t)::text COLLATE "C" AS r FROM first_run.%I t ORDER BY r',
  relname,relname) FROM pg_class WHERE relnamespace=to_regnamespace('first_run')
  AND relkind IN ('r','p') ORDER BY relname COLLATE "C" \gexec
"""

# The application owns identity in the ledger. This is not a backup of the separate recovery
# authority's journal. Include every value, not just row counts or credential IDs: e.g. two
# activations may grant different caps and a challenge's issue order fences a retired signer.
# Stable PK ordering, relation-tagged row hashes, no session material in client output.
IDENTITY_ROWS = (
    ('credentials', 'id'), ('login_challenges', 'challenge'), ('wallet_sessions', 'digest'),
    ('recovery_signers', 'id'), ('recovery_submissions', 'operation_id'),
    ('recovery_activations', 'id'), ('recovery_enrollment_tickets', 'digest'),
    ('recovery_promotions', 'id'), ('wallet_login_keys', 'id'),
)
IDENTITY_CUT = '\n'.join(
    f"SELECT '{table}',sha256(convert_to(to_jsonb(r)::text,'UTF8')) FROM ledger.{table} r "
    f'ORDER BY {key} COLLATE "C";' for table, key in IDENTITY_ROWS
)

# Some bindings are established by the app under a lock, not by a composite FK. Do not bless a
# preexisting mismatch just because it survives the trip through pg_dump and pg_restore.
IDENTITY_BINDINGS = """SELECT NOT EXISTS (SELECT FROM recovery_signers r JOIN credentials c
      ON c.id=r.id OR c.wallet=r.signer)
    AND NOT EXISTS (SELECT FROM recovery_signers b WHERE b.role='B' AND NOT EXISTS
      (SELECT FROM recovery_signers h WHERE h.wallet=b.wallet AND h.role='H'))
    AND NOT EXISTS (SELECT FROM recovery_submissions s WHERE NOT EXISTS
      (SELECT FROM recovery_signers b WHERE b.operation_id=s.operation_id
        AND b.wallet=s.wallet AND b.role='B'))
    AND NOT EXISTS (SELECT FROM recovery_activations a JOIN recovery_signers b USING(id)
      JOIN recovery_submissions s ON s.operation_id=a.operation_id
      WHERE b.wallet<>s.wallet OR b.operation_id<>a.operation_id OR b.role<>'B'
        OR s.transaction_hash<>a.transaction_hash)
    AND NOT EXISTS (SELECT FROM recovery_promotions p JOIN recovery_activations a USING(id)
      WHERE p.block_number<=a.block_number OR p.cutover_order<=a.cutover_order
        OR p.transaction_hash=a.transaction_hash OR p.config_commitment=a.config_commitment)
    AND NOT EXISTS (SELECT FROM recovery_promotions p JOIN wallet_login_keys k USING(id))
    AND NOT EXISTS (SELECT FROM wallet_sessions w JOIN credentials c ON w.credential_id=c.id
      JOIN recovery_signers b ON b.wallet=c.wallet JOIN recovery_activations a ON a.id=b.id);"""

# One receipt of deploy/runtime/ledger.ts's extension list, however it is wrapped.
RECEIPT = re.compile(r"\[\s*'([^']*)'\s*,\s*'([^']*)'\s*,?\s*\]")


def migrations():
    """The release's receipts in application order: the base files by digest, then every
    extension that deploy/runtime/ledger.ts lists. Checks their shape (the base files, nothing
    but receipts in the list, well-formed and unique names and digests), never how many there are
    or which comes last: a release adds migrations."""
    base = ROOT / 'db/migrations'
    names = sorted(p.name for p in base.iterdir())
    require(names == BASE, 'unsupported base migrations')
    receipts = [(n, digest((base / n).read_bytes())) for n in names]
    lists = re.findall(r'^const extensions = \[(.*?)^\] as const$', source(LEDGER), re.M | re.S)
    require(len(lists) == 1, 'release history')
    entries = re.sub(r'//[^\n]*', '', lists[0])
    require(not RECEIPT.sub('', entries).replace(',', '').strip(), 'release history')
    extensions = RECEIPT.findall(entries)
    require(extensions and all(matches(r'[0-9]{3}-[a-z0-9]+(?:-[a-z0-9]+)*', n)
                               and matches(HEX, sha) for n, sha in extensions), 'release history')
    receipts += extensions
    require(len({n for n, _ in receipts}) == len(receipts), 'duplicate migration receipt')
    return dict(receipts)


def release_history():
    return ''.join(f'{k}|{v}\n' for k, v in sorted(migrations().items())).encode()


class PG:
    def __init__(self, cid):
        require(matches(HEX, cid), 'full container ID required')
        self.cid = cid

    def cmd(self, *args):
        return DOCKER + ['exec', '-i', '-u', 'postgres', '-e', 'PGHOST=/var/run/postgresql',
                         '-e', 'PGOPTIONS=-c statement_timeout=120s -c lock_timeout=5s '
                         '-c transaction_timeout=240s -c timezone=UTC -c datestyle=ISO,YMD',
                         self.cid, 'timeout', '240', *args]

    def client(self, user='postgres', *, line_buffered=False):
        buffering = ['stdbuf', '-oL'] if line_buffered else []
        return self.cmd(*buffering, 'psql', '-XqAtw', '-P', 'pager=off', '-v', 'ON_ERROR_STOP=1',
                        '-U', user, '-d', DB)

    def sql(self, text, *, user='postgres', cap=MIB):
        return run(self.client(user), data=text.encode(), seconds=130, cap=cap)

    def check(self):
        for name in ('psql', 'pg_dump', 'pg_restore'):
            require(re.fullmatch(rb'\w+ \(PostgreSQL\) 18\.7(?: \([^\n]+\))?\n',
                                 run(self.cmd(name, '--version'))), 'PG 18.7 tools required')

        require(self.sql('SHOW server_version_num;') == b'180007\n', 'PG 18.7 server required')
        return self.sql('SELECT system_identifier FROM pg_control_system();').decode().strip()

    def quiet(self):
        require(self.sql("""SELECT NOT EXISTS (SELECT FROM pg_stat_activity WHERE
            datname=current_database() AND pid<>pg_backend_pid() AND backend_type='client backend')
            AND NOT EXISTS (SELECT FROM pg_prepared_xacts)
            AND NOT EXISTS (SELECT FROM pg_subscription)
            AND NOT EXISTS (SELECT FROM pg_largeobject_metadata)
            AND NOT EXISTS (SELECT FROM pg_extension WHERE extname<>'plpgsql')
            AND NOT EXISTS (SELECT FROM pg_publication)
            AND NOT EXISTS (SELECT FROM pg_event_trigger)
            AND NOT EXISTS (SELECT FROM pg_foreign_server)
            AND NOT EXISTS (SELECT FROM pg_foreign_data_wrapper)
            AND NOT EXISTS (SELECT FROM pg_default_acl)
            AND NOT EXISTS (SELECT FROM pg_seclabel)
            AND NOT EXISTS (SELECT FROM pg_tablespace WHERE spcname NOT IN
              ('pg_default','pg_global'))
            AND NOT EXISTS (SELECT FROM pg_database WHERE datname NOT IN
              ('postgres','demousd','template0','template1'))
            AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname !~ '^pg_' AND rolname NOT IN
              ('postgres','service','migrator'))
            AND (SELECT count(*)=2 AND bool_and(setdatabase=(SELECT oid FROM pg_database WHERE
              datname=current_database()) AND setrole IN ('service'::regrole,'migrator'::regrole)
              AND setconfig=ARRAY['search_path=ledger']) FROM pg_db_role_setting)
            AND NOT EXISTS (SELECT FROM pg_depend WHERE refclassid='pg_namespace'::regclass
              AND refobjid='public'::regnamespace)
            AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN
            ('public','ledger','first_run','information_schema','""" + REPORT + """'))
            AND NOT EXISTS (SELECT FROM pg_class WHERE relnamespace='public'::regnamespace);""")
                == b't\n', 'source not quiescent or unsupported database')

    def locale_digest(self):
        return digest(self.sql("""SELECT encoding,datlocprovider,datcollate,datctype,datlocale,
            datcollversion FROM pg_database WHERE datname=current_database();"""))

    def sequences(self):
        return self.sql(r"""SELECT format('SELECT %L,last_value,is_called FROM ledger.%I',
            relname,relname) FROM pg_class WHERE relkind='S' AND relnamespace='ledger'::regnamespace
            ORDER BY relname COLLATE "C" \gexec
""")

    @contextmanager
    def snapshot(self):
        with subprocess.Popen(self.client(line_buffered=True), env=ENV, stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                              preexec_fn=lambda: limits(MIB)) as p:
            try:
                p.stdin.write((BEGIN + '\nSELECT pg_export_snapshot();\n').encode())
                p.stdin.flush()
                require(select.select([p.stdout], [], [], 10)[0], 'snapshot timeout')
                token = p.stdout.readline(128).decode().rstrip('\n')
                require(matches('[0-9A-F]{8}-[0-9A-F]{8}-[0-9]+', token), 'snapshot export')
                yield token
                p.stdin.write(b'COMMIT;\n\\q\n')
                p.stdin.flush()
                require(p.wait(timeout=10) == 0, 'snapshot holder failed')
            finally:
                if p.poll() is None:
                    p.kill()
                    p.wait(timeout=10)

    def cut(self, operation, token=None):
        require(matches(UUID, operation), 'receipt UUID')
        prefix = BEGIN + '\n'

        if token:
            require(matches('[0-9A-F]{8}-[0-9A-F]{8}-[0-9]+', token), 'snapshot token')
            prefix += f"SET TRANSACTION SNAPSHOT '{token}';\n"

        role = 'SET LOCAL ROLE service; SET LOCAL search_path TO ledger;\n'

        def query(sql, cap=MIB):
            return self.sql('\\set FETCH_COUNT 256\n' + prefix + role + sql + END, cap=cap)

        require(query(ACL) == b't\n', 'service authority')
        history = query('SELECT name,sha256 FROM schema_migrations ORDER BY name COLLATE "C";')
        require(history == release_history(), 'migration receipts')
        proof = query(f"\\set operation_id '{operation}'\n" + source('deploy/proof.sql'))
        proof = proof.decode().strip()
        cash = query(CASH).decode().strip()
        counts = query(COUNTS).decode().strip()
        require(matches(HEX, proof) and matches('0|[1-9][0-9]{0,6}', cash)
                and matches(r'\d+(\|\d+){3}', counts), 'bank or receipt cut')
        report = source('deploy/report-cut.sql')
        require(report.count(BEGIN) == 1, 'unsupported report transaction')
        # The archive custodian already reads the whole ledger for pg_dump. Do not broaden a
        # runtime role's SELECT permissions for archive validation.
        owner = prefix + 'SET LOCAL ROLE migrator; SET LOCAL search_path=ledger;\n'
        require(self.sql(owner + IDENTITY_BINDINGS + END) == b't\n', 'wallet identity bindings')
        identity = self.sql('\\set FETCH_COUNT 256\n' + owner + IDENTITY_CUT + END, cap=16*MIB)
        return dict(proof=proof, cents=cash, counts=counts, grants=grants_digest(),
                    wallet_identity=digest(identity),
                    history=digest(history),
                    service_access=digest(query(SERVICE_ACCESS)),
                    attempts=digest(query(ATTEMPTS, 16*MIB)),
                    movements=digest(query(source('deploy/movements.sql'), 16*MIB)),
                    report=digest(self.sql(report.replace(BEGIN, prefix), cap=16*MIB)),
                    first_run=digest(self.sql(prefix + FIRST_RUN_CUT + END, cap=16*MIB)),
                    sequences=digest(self.sequences()), locale=self.locale_digest())

    def dump(self, path, operation, system):
        require(self.check() == system, 'source system identifier')
        self.quiet()

        with self.snapshot() as token:
            cut = self.cut(operation, token)

            with path.open('xb') as f:
                run(self.cmd('pg_dump', '-Fc', '--compress=none', '--no-acl', '--no-owner',
                             '--no-tablespaces', '--no-security-labels', '--no-publications',
                             '--no-subscriptions', '--lock-wait-timeout=5s', '--snapshot', token,
                             '-n', 'ledger', '-n', 'first_run', '-n', REPORT, '-U', 'postgres',
                             '-w', DB), output=f, seconds=150, cap=MAX_DUMP)

        self.quiet()
        require(self.cut(operation) == cut, 'source cut changed during backup')
        return cut

    def verify_cut(self, record):
        require(self.cut(record['operation']) == record['cut'], 'restored cut mismatch')

    def restore(self, path, record):
        system = self.check()
        require(system != record['config']['source_system'], 'source is not a restore target')
        require(self.sql("""SELECT NOT EXISTS (SELECT FROM pg_roles WHERE rolname !~ '^pg_' AND
            rolname<>'postgres') AND NOT EXISTS (SELECT FROM pg_largeobject_metadata)
            AND NOT EXISTS (SELECT FROM pg_type WHERE typnamespace='public'::regnamespace)
            AND NOT EXISTS (SELECT FROM pg_proc WHERE pronamespace='public'::regnamespace)
            AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_'
            AND nspname NOT IN ('public','information_schema')) AND NOT EXISTS (SELECT FROM pg_class
            WHERE relnamespace='public'::regnamespace) AND current_database()='demousd'
            AND current_setting('listen_addresses')='';""") == b't\n', 'target not fresh')
        require(self.locale_digest() == record['cut']['locale'], 'target encoding or locale')
        self.sql('BEGIN;\n' + ROLES + END)

        with path.open('rb') as f:
            run(self.cmd('pg_restore', '--no-owner', '--no-acl', '--no-tablespaces',
                         '--no-security-labels', '--single-transaction', '-U', 'migrator',
                         '-w', '-d', DB), stdin=f, seconds=150)

        # A managed first-run ledger keeps its claim and completion: restored, never reseeded.
        claimed = self.sql("SELECT to_regnamespace('first_run') IS NOT NULL;") == b't\n'
        self.sql('BEGIN; SET LOCAL search_path=ledger; GRANT USAGE ON SCHEMA ledger TO service;\n'
                 + source(GRANTS) + (claim_grants() if claimed else '') + END, user='migrator')
        self.sql('ALTER ROLE migrator NOLOGIN;')
        self.verify_cut(record)
        require(self.sql("""SELECT count(*)=2 AND bool_and(NOT rolcanlogin AND rolpassword IS NULL)
            FROM pg_authid WHERE rolname IN ('service','migrator');""") == b't\n', 'role lockdown')
