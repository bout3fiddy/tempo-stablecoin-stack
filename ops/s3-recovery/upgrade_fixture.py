"""Print released ledger DDL for the native PostgreSQL upgrade integration.

Use the same receipt-to-SQL resolution as the restore rehearsal. No database connection, Git
history, old deployment checkout or copy of a migration body is required.
"""

import argparse

from common import require
from rehearse import release_sql


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--through-004', action='store_true')
    limited = parser.parse_args().through_004
    through = '004-wallet-recovery.sql' if limited else '003-session-credential.sql'
    print('CREATE TABLE schema_migrations (name text PRIMARY KEY, sha256 text NOT NULL, '
          'applied_at timestamptz NOT NULL DEFAULT now());')
    count = 0

    for name, sha, sql in release_sql():
        if name.endswith('.sql') and name > through:
            continue

        print(sql)
        print(f"INSERT INTO schema_migrations(name,sha256) VALUES ('{name}','{sha}');")
        count += 1

        if name == '012-recovery-paths':
            break

    require(count == 13 + int(limited) and name == '012-recovery-paths', 'upgrade history')
