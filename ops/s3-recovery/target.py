"""Never accepts a DB/volume to overwrite. Allocate a new cluster or refuse."""

import os
import subprocess
import time
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path

from common import DOCKER, HEX, UUID, Refusal, matches, require, run
from postgres import DB, IMAGE, PG
from storage import aws

MOUNT = Path('/srv/demousd-s3-restore')


class Host:
    """The Docker daemon clusters start on. By default the dedicated recovery host: root, no
    production state, and an otherwise empty daemon, so every container on it is this run's. A
    shared daemon (only the rehearsal, in the push gate) holds the same checks to the containers
    labelled with the caller's random run token, and never lists, stops or removes another."""

    def __init__(self, token=None):
        require(token is None or matches('[0-9a-f]{32}', token), 'run token')
        self.labels = [] if token is None else ['--label', f'demousd.s3-run={token}']

    def containers(self):
        scope = ['--filter', 'label=' + self.labels[1]] if self.labels else []
        return run(DOCKER + ['ps', '-aq', '--no-trunc', *scope]).decode().split()

    def vacant(self):
        require((self.labels or os.geteuid() == 0) and not Path('/run/demousd').exists()
                and not Path('/srv/demousd/postgres').exists(), 'dedicated recovery host required')
        require(self.containers() == [], 'dedicated empty Docker daemon required')


DEDICATED = Host()


def vacant_host():
    DEDICATED.vacant()


def check_ticket(c, d, pin):
    require(isinstance(d, dict) and set(d) == {'volume', 'az', 'kms', 'instance', 'fs_uuid',
            'record_sha256', 'old_writers_fenced', 'new_blank_volume', 'loss_at'},
            'destination fields')
    require(type(d['loss_at']) is int and d['record_sha256'] == pin, 'incident evidence')
    require(d['old_writers_fenced'] is True and d['new_blank_volume'] is True
            and matches(HEX, d['record_sha256']) and matches(UUID, d['fs_uuid']), 'target evidence')
    require(matches('vol-[a-f0-9]{17}', d['volume']) and d['volume'] != c['source_volume']
            and matches('i-[a-f0-9]{17}', d['instance']) and matches(c['region'] + '[a-z]', d['az'])
            and d['az'] != c['source_az'] and matches(
                f"arn:aws:kms:{c['region']}:{c['account']}:key/" + UUID, d['kms']), 'wrong AZ/disk')


def validate_destination(d, v):
    require(v['VolumeId'] == d['volume'] and v['AvailabilityZone'] == d['az']
            and v['Encrypted'] is True and v['KmsKeyId'] == d['kms'] and v['State'] == 'in-use'
            and v['MultiAttachEnabled'] is False and v.get('SnapshotId') in (None, ''),
            'not new encrypted EBS')
    created = datetime.fromisoformat(v['CreateTime'].replace('Z', '+00:00'))
    require(created.tzinfo and d['loss_at'] <= created.timestamp() <= time.time(),
            'target must be newly provisioned after loss')
    a = v['Attachments']
    require(len(a) == 1 and a[0]['State'] == 'attached' and a[0]['InstanceId'] == d['instance']
            and a[0]['DeleteOnTermination'] is False, 'volume attachment')


def fresh_mount(c, d):
    """Read-only host inspection, after independent incident ticket validation."""

    volumes = aws(c['region'], 'ec2', 'describe-volumes', '--volume-ids', d['volume'])['Volumes']
    require(len(volumes) == 1, 'volume evidence')
    validate_destination(d, volumes[0])
    require(MOUNT.resolve() == MOUNT and MOUNT.is_mount(), 'dedicated mount required')
    mounts = run(['findmnt', '-Rnro', 'TARGET', '--mountpoint', str(MOUNT)])
    require(mounts.decode().splitlines() == [str(MOUNT)], 'nested target mounts')
    fields = run(['findmnt', '-nro', 'TARGET,SOURCE,UUID,FSTYPE,FSROOT',
                  '--mountpoint', str(MOUNT)])
    target, dev, fs_uuid, fs, root = fields.decode().split()
    require(target == str(MOUNT) and fs_uuid == d['fs_uuid'] and fs == 'ext4' and root == '/'
            and matches('/dev/nvme[0-9]+n1', dev), 'whole ext4 Nitro mount required')
    serial = run(['lsblk', '-ndo', 'TYPE,SERIAL', dev]).decode().split()
    require(serial == ['disk', d['volume'].replace('-', '')], 'device serial')

    for entry in MOUNT.iterdir():
        require(entry.name == 'lost+found' and not entry.is_symlink() and entry.is_dir()
                and next(entry.iterdir(), None) is None, 'target mount is not empty')

    require(os.statvfs(MOUNT).f_bavail * os.statvfs(MOUNT).f_frsize >= 2 * 1024**3,
            'need at least 2 GiB free')
    return MOUNT / 'postgres'


# Never use the production init script (it reads passwords). No TCP/trust rule in the new
# PGDATA, even if initialization or restore is interrupted. Map only container OS postgres.
INIT = '''set -eu
umask 077
initdb -D "$PGDATA" --auth-local=peer --auth-host=reject --no-instructions >/dev/null
printf '%s\\n' 'local demousd migrator peer map=recovery' 'local all postgres peer' > \
"$PGDATA/pg_hba.conf"
printf '%s\\n' 'recovery postgres migrator' > "$PGDATA/pg_ident.conf"
printf "%s\\n" "listen_addresses=''" >> "$PGDATA/postgresql.conf"
exec postgres -D "$PGDATA" -c log_statement=none -c log_min_error_statement=panic
'''
PREPARE = '''set -eu
export PGDATA=/var/lib/postgresql/18/docker
chown postgres:postgres /var/lib/postgresql
chmod 0700 /var/lib/postgresql
install -d -o postgres -g postgres -m 0700 "$PGDATA"
exec gosu postgres sh -c "$1"
'''


@contextmanager
def new_cluster(parent=None, host=DEDICATED):
    host.vacant()
    require(run(DOCKER + ['image', 'inspect', '--format', '{{.Id}}', IMAGE]).strip(),
            'preloaded release image required')
    mount = ['--label', 'demousd.s3-fixture=yes', *host.labels,
             '--tmpfs', '/var/lib/postgresql:rw,size=384m']

    if parent is not None:
        require(parent == MOUNT / 'postgres' and host is DEDICATED, 'wrong cluster parent')
        parent.mkdir(mode=0o700, exist_ok=False)
        mount = ['--mount', f'type=bind,src={parent},dst=/var/lib/postgresql']

    # No published ports, socket mounts, bootstrap secrets, restarts or persistent logs.

    cid = run(DOCKER + ['run', '-d', '--pull', 'never', '--network', 'none', '--restart', 'no',
                        '--log-driver', 'none', '--memory', '640m', '--memory-swap', '640m',
                        '--pids-limit', '128', '--ulimit', 'core=0', *mount,
                        '--entrypoint', 'sh', IMAGE, '-c', PREPARE, 'init', INIT]).decode().strip()
    pg = PG(cid)

    try:
        for _ in range(60):

            # initdb may briefly use a standalone backend, not the final postmaster. A probe that
            # outlasts its deadline (a busy daemon) is not ready yet, like one that fails.
            try:
                comm = run(DOCKER + ['exec', cid, 'cat', '/proc/1/comm'], seconds=3)
                ready = comm == b'postgres\n'

                if ready:
                    run(pg.cmd('pg_isready', '-q', '-U', 'postgres', '-d', 'postgres'), seconds=5)
                    break
            except (Refusal, subprocess.TimeoutExpired):
                pass

            time.sleep(1)
        else:
            raise Refusal('new cluster startup timeout')

        require(host.containers() == [cid], 'host isolation changed')
        run(pg.cmd('createdb', '-U', 'postgres', '-w', DB))
        yield pg
    finally:

        # Only the exact full ID returned by our run. Preserve bind-mounted data on any failure.
        try:
            run(DOCKER + ['stop', '-t', '30', cid], seconds=40)
            require(run(DOCKER + ['inspect', '-f', '{{.State.ExitCode}}', cid]) == b'0\n',
                    'unclean shutdown; quarantine target')
        finally:
            run(DOCKER + ['rm', '-fv', cid])
