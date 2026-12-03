"""Disposable synthetic rehearsal. Never takes a production CID, config, disk or record.

Builds a synthetic ledger from this release's own migrations (and, like a managed first-run
ledger, its first_run claim), backs it up with the real pg_dump, destroys the source, restores
into fresh clusters with pg_restore and checks the cut, ACLs, seed evidence and refusals.
Clusters are throwaway postgres:18.7-trixie containers on tmpfs with no network; the image must
already be loaded (nothing is pulled).

    python3 ops/s3-recovery/rehearse.py --scratch DIR --approve-fenced-fixture-sql
        on a dedicated recovery host: root, and an otherwise empty Docker daemon
    python3 ops/s3-recovery/rehearse.py --scratch DIR --approve-fenced-fixture-sql \
        --shared-docker TOKEN
        on a shared daemon (the push gate, tools/ci/check.py): every check is held to the
        containers labelled demousd.s3-run=TOKEN (32 hex), which the caller removes if killed

DIR is a private (0700) directory. Exit status 0 means every check passed.
"""

import argparse
import json
import os
import posixpath
import re
import tempfile
import time
from pathlib import Path

from common import (HERE, ROOT, Refusal, digest, json_bytes, private_dir, read_private,
                    require, seal)
from postgres import (BASE, COUNTS, END, GRANTS, REPORT, ROLES, claim_schema, literals,
                      migrations, source)
from recovery import backup, guarded, prepare, validate_record
from storage import DAY, Fixture
from target import Host, new_cluster

OP = '00000000-0000-4000-8000-000000000001'
CONFIG = dict(account='123456789012', region='us-east-1', bucket='fixture-only-archive',
              source_az='us-east-1a', source_volume='vol-' + 'a' * 17,
              key=f'demousd/daily/{OP}.dump', kms='arn:aws:kms:us-east-1:123456789012:key/' + OP,
              release_sha256='a' * 64)


LEGACY = """INSERT INTO finalized_events
    (chain_id,emitter,tx_hash,log_index,block_number,block_hash,event_type,fields)
    VALUES(42431,'0x'||repeat('8',40),'0x'||repeat('2',64),0,1,'0x'||repeat('3',64),
      'unmatchedMint','{}');"""

# migrateService applies every extension migration. Its module and what that imports hold the
# SQL; db/index.ts creates the receipt table.
MIGRATOR = 'server/storage/migration.ts'
HISTORY = 'db/index.ts'
IMPORT = re.compile(r"\bfrom '(\.{1,2}/[^'\n]+)'")

# A managed first-run ledger's claim and completion (prepareFirstRun, completeFirstRun), naming
# the fixture's one deposit (fixture.sql).
CLAIM = """INSERT INTO first_run.claim(evidence_sha256,rp_id,chain_id,token,controller,sponsor,
    issuer,issuer_nonce) VALUES (repeat('a',64),'fixture.invalid',42431,'0x'||repeat('3',40),
    '0x'||repeat('2',40),'0x'||repeat('1',40),'0x'||repeat('2',40),0);"""
COMPLETION = """INSERT INTO first_run.completion(deposit_id,reference,mint_hash,bank_receipt_id)
    VALUES ('00000000-0000-4000-8000-000000000001','0x'||repeat('4',64),'0x'||repeat('6',64),
    '00000000-0000-4000-8000-000000000002');"""
SEED = """SELECT (SELECT count(*) FROM first_run.claim)=1
  AND (SELECT count(*) FROM first_run.completion)=1
  AND EXISTS (SELECT FROM first_run.claim c JOIN first_run.completion d ON d.singleton
    WHERE c.rp_id='fixture.invalid' AND c.chain_id=42431 AND c.issuer_nonce=0
    AND d.deposit_id='00000000-0000-4000-8000-000000000001' AND d.mint_hash='0x'||repeat('6',64)
    AND d.bank_receipt_id='00000000-0000-4000-8000-000000000002');"""


def modules(start):
    """`start` and every repository module it imports by relative path, transitively (spelled
    with .ts, .js or no extension)."""
    seen, stack = set(), [start]

    while stack:
        path = stack.pop()

        if path not in seen:
            seen.add(path)

            for spec in IMPORT.findall(source(path)):
                base = posixpath.normpath(posixpath.join(posixpath.dirname(path), spec))
                stem = base.removesuffix('.js').removesuffix('.ts')
                found = [t for t in (stem + '.ts', stem + '/index.ts')
                         if not t.startswith('../') and (ROOT / t).is_file()]
                stack += found[:1]

    return sorted(seen)


def release_sql():
    """Every migration of the release in application order, with its SQL: the base files, then
    each extension that deploy/runtime/ledger.ts lists, found by its receipt digest among the
    plain template literals of migrateService's module and everything it imports. There is no
    map of which constant holds which migration to fall behind: a receipt whose SQL is not found
    there, exactly, refuses."""
    texts = {}

    for path in modules(MIGRATOR):
        for text in literals(path).values():
            texts.setdefault(digest(text.encode()), text)

    for name, sha in migrations().items():
        text = source('db/migrations/' + name) if name in BASE else texts.get(sha)
        require(text is not None and digest(text.encode()) == sha, 'release migration SQL')
        yield name, sha, text


def bootstrap_sql(projection, claimed):

    # Only this synthetic source needs migration DDL. Read the actual SQL, never maintain copies.
    history = re.findall(r'`(CREATE TABLE IF NOT EXISTS schema_migrations \([^`]*\))`',
                         source(HISTORY))
    require(len(history) == 1, 'migration history table')
    sql = ['BEGIN;', ROLES, 'CREATE SCHEMA ledger AUTHORIZATION migrator;',
           'GRANT USAGE ON SCHEMA ledger TO service;', 'SET LOCAL ROLE migrator;',
           'SET LOCAL search_path=ledger;']

    # As prepareFirstRun does on a fresh ledger: the claim, then every migration and the grants,
    # in one owner transaction.
    if claimed:
        sql += [claim_schema(), CLAIM]

    sql.append(history[0] + ';')

    for name, sha, text in release_sql():
        sql += [text, f"INSERT INTO schema_migrations(name,sha256) VALUES ('{name}','{sha}');"]

        if projection and name == '006-composition':
            sql.append(LEGACY)

    return '\n'.join(sql + [source(GRANTS), END])


def refused(work, errors=(Refusal,)):
    try:
        work()
    except errors:
        return

    raise Refusal('expected rehearsal refusal did not occur')


def faults(store, record, pin, root):
    """Only call with our own private fixture version, after the source is gone."""

    raw = read_private(record)
    rec = json.loads(raw)
    now = int(time.time())
    archive, meta = store.paths(rec['version'])
    moved = archive.with_suffix('.hidden')
    archive.rename(moved)
    refused(lambda: prepare(store, record, pin, root / 'missing'), (FileNotFoundError,))
    moved.rename(archive)

    with archive.open('r+b') as f:
        original = f.read(1)
        f.seek(0)
        f.write(bytes([original[0] ^ 1]))

    refused(lambda: prepare(store, record, pin, root / 'corrupt'))

    with archive.open('r+b') as f:
        f.write(original)

    refused(lambda: validate_record(raw, '0' * 64, store, now))
    refused(lambda: validate_record(raw, pin, store, rec['started'] + DAY + 1))

    # Even a correctly pinned older record must be refused before retrieving its dump.
    for archive_format in ('demousd-18.7-v2', 'demousd-18.7-v3'):
        excluded = {'history', 'wallet_identity'}

        if archive_format == 'demousd-18.7-v2':
            excluded.add('first_run')

        old_cut = {k: v for k, v in rec['cut'].items() if k not in excluded}
        old = json_bytes({**rec, 'format': archive_format, 'cut': old_cut})

        try:
            validate_record(old, digest(old), store, now)
        except Refusal as error:
            require(str(error).startswith('incompatible archive format'), 'legacy format refusal')
        else:
            raise Refusal('pre-recovery archive accepted')

    # A current format label is not proof that the source included the current migrations.
    stale = json_bytes({**rec, 'cut': {**rec['cut'], 'history': '0' * 64}})
    refused(lambda: validate_record(stale, digest(stale), store, now))
    wrong = json_bytes({**rec, 'version': OP})
    refused(lambda: validate_record(wrong, pin, store, now))
    original_meta = read_private(meta)
    meta.write_bytes(json_bytes({**json.loads(original_meta), 'version': OP}))
    refused(lambda: prepare(store, record, pin, root / 'wrong-version'))
    meta.write_bytes(original_meta)
    other = Fixture({**store.cfg, 'bucket': 'different-destination'}, store.root)
    refused(lambda: prepare(other, record, pin, root / 'wrong'))


ORACLE = """SELECT (SELECT count(*) FROM bank_movements)=1
  AND EXISTS (SELECT FROM bank_movements WHERE id='00000000-0000-4000-8000-000000000002'
    AND cents=37 AND kind='deposit' AND alias='fake:checking')
  AND (SELECT count(*) FROM signed_attempts)=1 AND EXISTS (SELECT FROM signed_attempts
    WHERE network_hash='0x'||repeat('6',64) AND state='finalized' AND closed_at IS NOT NULL)
  AND (SELECT count(*) FROM delivery_receipts)=1 AND EXISTS (SELECT FROM delivery_receipts
    WHERE tx_hash='0x'||repeat('6',64) AND block_hash='0x'||repeat('5',64) AND units=370000)
  AND (SELECT cents FROM cash_position)=37;"""
FRESH = """INSERT INTO operations(id,owner,kind,request_key,chain_id,controller,token,reference,
    units,cents,alias,recipient,state,created_at,reviewed_route)
  SELECT '00000000-0000-4000-8000-000000000004',owner,kind,'fixture-new',chain_id,controller,
    token,'0x'||repeat('9',64),10000,1,alias,recipient,'funded',now(),reviewed_route
  FROM operations WHERE request_key='fixture-cut';
INSERT INTO bank_movements(id,operation_id,kind,cents,alias)
  SELECT '00000000-0000-4000-8000-000000000005',id,kind,cents,alias FROM operations
  WHERE request_key='fixture-new';
INSERT INTO funded_obligations(operation_id,credit_id) SELECT operation_id,id FROM bank_movements
  WHERE id='00000000-0000-4000-8000-000000000005';
INSERT INTO mint_jobs(operation_id) SELECT id FROM operations WHERE request_key='fixture-new';"""


def fixture_work(pg, origin, pin, ticket, host):

    # A frozen, independent *synthetic* transcript: no external side effects possible, known
    # single closed attempt/bank receipt, and the sole writer's tmpfs no longer exists.
    decision = dict(source_destroyed=origin, target=pg.cid, pin=pin,
                    transcript=digest(ORACLE.encode()), decision='fixture-sql-only')
    require(json.loads(read_private(ticket)) == decision, 'work gate')
    require(host.containers() == [pg.cid] and pg.cid != origin, 'fixture fence')
    prefix = 'BEGIN; SET LOCAL ROLE service; SET LOCAL search_path=ledger;\n'
    require(pg.sql(prefix + ORACLE + END) == b't\n', 'synthetic reconciliation failed')
    pg.sql(prefix + FRESH + END)
    require(pg.sql(prefix + COUNTS + '\nSELECT cents FROM cash_position;' + END)
            == b'2|1|1|2\n38\n', 'fresh synthetic funding mismatch')


def check_namespace(pg, projection):
    report = pg.sql(source('deploy/report-cut.sql'))
    expected = REPORT if projection else 'ledger'
    require(report.split(b'\n', 1)[0] == expected.encode(), 'unexpected report namespace')


def check_claim(pg, claimed):
    """A first-run ledger's seed evidence: the owner reads the claim and its completion, the
    service reads the claim, and both records stay append-only. Absent on an unclaimed ledger."""

    if not claimed:
        require(pg.sql("SELECT to_regnamespace('first_run') IS NULL;") == b't\n', 'stray claim')
        return

    owner = 'BEGIN; SET LOCAL ROLE migrator;\n'
    require(pg.sql(owner + SEED + END) == b't\n', 'first-run seed evidence')
    require(pg.sql('BEGIN; SET LOCAL ROLE service; SELECT count(*) FROM first_run.claim;' + END)
            == b'1\n', 'service cannot read the first-run claim')

    for table in ('claim', 'completion'):
        refused(lambda t=table: pg.sql(owner + f'DELETE FROM first_run.{t};' + END))

    require(pg.sql(owner + SEED + END) == b't\n', 'first-run evidence changed')


def check_recovery(pg, promoted):
    owner = 'BEGIN; SET LOCAL ROLE migrator; SET LOCAL search_path=ledger;\n'
    state = """(SELECT count(*) FROM wallet_login_keys)=1
      AND NOT EXISTS (SELECT FROM wallet_login_keys WHERE id='replacement')
      AND NOT EXISTS (SELECT FROM wallet_sessions WHERE digest='limited-session')
      AND EXISTS (SELECT FROM recovery_promotions p JOIN recovery_activations a USING(id)
        WHERE p.id='replacement' AND p.block_number>a.block_number
          AND p.cutover_order>a.cutover_order)""" if promoted else """
      (SELECT count(*) FROM wallet_login_keys)=2 AND NOT EXISTS (SELECT FROM recovery_promotions)
      AND EXISTS (SELECT FROM wallet_login_keys k JOIN wallet_sessions w ON w.recovered_id=k.id
        WHERE k.id='replacement' AND k.authority='limited' AND w.digest='limited-session')"""
    require(pg.sql(owner + f"""SELECT (SELECT count(*) FROM credentials)=2 AND {state}
      AND NOT EXISTS (SELECT FROM wallet_login_keys WHERE id IN ('fixture','helper'))
      AND EXISTS (SELECT FROM recovery_signers b JOIN operations o ON o.owner=b.wallet
        JOIN recovery_activations a ON a.id=b.id
        JOIN recovery_submissions s ON s.operation_id=a.operation_id JOIN login_challenges l ON true
        WHERE b.id='replacement' AND s.operation_id='replace'
          AND s.transaction_hash=a.transaction_hash
          AND a.block_number=123 AND a.token=o.token AND a.cap_units=25000
          AND l.challenge='before-cutover' AND l.issued_order<a.cutover_order)
      AND EXISTS (SELECT FROM recovery_enrollment_tickets t JOIN wallet_sessions w
        ON t.session_digest=w.digest JOIN wallet_login_keys k ON k.id=w.credential_id
        WHERE k.id='unrotated' AND k.authority='original' AND t.operation_id='setup-next');"""
                   + END)
            == b't\n', 'restored recovery identity and ownership')

    # As owner, no-op updates of pinned evidence must raise the immutable-ledger exception.
    # They cannot be refused merely because service lacked UPDATE or because an FK was violated.
    pinned = [('recovery_signers', 'signer'), ('recovery_submissions', 'wallet'),
              ('recovery_activations', 'block_hash')]

    if promoted:
        pinned.append(('recovery_promotions', 'block_hash'))

    for table, column in pinned:
        pg.sql(owner + f"""DO $$ BEGIN
          UPDATE {table} SET {column}={column};
          RAISE EXCEPTION 'mutation accepted';
        EXCEPTION WHEN raise_exception THEN
          IF SQLERRM <> 'immutable ledger record' THEN RAISE; END IF;
        END $$;""" + END)


def exercise(root, projection, claimed, host):
    for folder in ('store', 'evidence'):
        (root / folder).mkdir(mode=0o700)

    record = root / 'evidence/cut.json'

    with new_cluster(host=host) as src:
        store = Fixture(dict(CONFIG, source_system=src.check()), root / 'store')
        src.sql(bootstrap_sql(projection, claimed))
        src.sql('BEGIN; SET LOCAL ROLE service; SET LOCAL search_path=ledger;\n'
                + (HERE / 'fixture.sql').read_text() + (HERE / 'recovery-fixture.sql').read_text()
                + ((HERE / 'promotion-fixture.sql').read_text() if projection else '') + END)

        if claimed:
            src.sql('BEGIN; SET LOCAL ROLE migrator;\n' + COMPLETION + END)

        check_namespace(src, projection)
        check_claim(src, claimed)
        backup(store, src, OP, root / 'dump', record)
        pin = digest(read_private(record))  # simulate a separate private custodian, not S3
        (root / 'dump').unlink()

    host.vacant()  # source removed including its tmpfs, not just another DB on the same instance
    faults(store, record, pin, root)
    rec = prepare(store, record, pin, root / 'download')
    require(rec['cut']['counts'] == '1|1|1|1' and rec['cut']['cents'] == '37', 'source fixture')

    with new_cluster(host=host) as dst:
        dst.sql('CREATE TABLE public.keep_me(n int);')
        refused(lambda: dst.restore(root / 'download', rec))
        require(dst.sql("SELECT to_regclass('public.keep_me') IS NOT NULL AND NOT EXISTS "
                        "(SELECT FROM pg_roles WHERE rolname IN ('migrator','service'));")
                == b't\n', 'nonempty target mutated')

    with new_cluster(host=host) as dst:
        dst.restore(root / 'download', rec)
        check_namespace(dst, projection)
        check_claim(dst, claimed)
        check_recovery(dst, promoted=projection)
        ticket = root / 'evidence/fixture-decision.json'
        refused(lambda: fixture_work(dst, src.cid, pin, ticket, host), (FileNotFoundError,))
        prefix = 'BEGIN; SET LOCAL ROLE service; SET LOCAL search_path=ledger;\n'
        require(dst.sql(prefix + ORACLE + END) == b't\n', 'fixture evidence disagrees')
        decision = dict(source_destroyed=src.cid, target=dst.cid, pin=pin,
                        transcript=digest(ORACLE.encode()), decision='fixture-sql-only')
        seal(ticket, json_bytes(decision))
        fixture_work(dst, src.cid, pin, ticket, host)

        # Negative control: same rows, owner, cash and receipts; only B's counter is different.
        # Re-pin the post-funding cut so an unrelated financial change cannot cause this refusal.
        cut = dst.cut(OP)
        dst.sql("UPDATE ledger.recovery_signers SET counter=counter+1 WHERE id='replacement';")
        try:
            dst.verify_cut({**rec, 'cut': cut})
        except Refusal as error:
            require(str(error) == 'restored cut mismatch', 'unexpected wallet counter refusal')
        else:
            raise Refusal('changed recovery counter accepted')

    kind = 'first-run claim' if claimed else 'no claim'
    print(f'Fixture only ({kind}, projection {projection}): source destroyed; refusals, restored '
          'cut, ACLs, seed evidence and fresh SQL verified.')


def main():
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--scratch', required=True)
    parser.add_argument('--approve-fenced-fixture-sql', action='store_true', required=True)
    parser.add_argument('--shared-docker', metavar='TOKEN',
                        help='shared daemon: hold every check to this run\'s labelled containers')
    a = parser.parse_args()
    os.umask(0o077)
    host = Host(a.shared_docker)
    host.vacant()

    # A managed first-run ledger starts empty, so it never needs the legacy projection; a ledger
    # with legacy evidence predates first-run claims.
    for projection, claimed in ((False, True), (True, False)):
        with tempfile.TemporaryDirectory(dir=private_dir(a.scratch)) as tmp:
            tempfile.tempdir = tmp
            exercise(Path(tmp), projection, claimed, host)


if __name__ == '__main__':
    guarded(main)
