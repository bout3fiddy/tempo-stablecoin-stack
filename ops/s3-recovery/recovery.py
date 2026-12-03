"""Backup or validate one isolated restore; there is deliberately no resume command."""

import argparse
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from common import (DOCKER, HEX, MAX_DUMP, UUID, Refusal, digest, file_digest, json_bytes,
                    matches, private_dir, read_private, require, run, seal)
from postgres import IMAGE, PG, grants_digest, release_history
from storage import DAY, RETENTION, Fixture, S3, aws, config, version
from target import check_ticket, fresh_mount, new_cluster, vacant_host

# Earlier cuts do not attest to wallet recovery. Never apply this release's grants to them.
FORMAT = 'demousd-18.7-v4'


def _pinned_record(raw, pin, store, now):
    require(matches(HEX, pin) and digest(raw) == pin, 'independent current cut pin mismatch')
    r = json.loads(raw)
    require(isinstance(r, dict) and r.get('format') == FORMAT,
            'incompatible archive format; use the matching release in isolation')
    require(set(r) == {'format', 'mode', 'config', 'version', 'size', 'sha256', 'started',
            'retain_until', 'operation', 'cut'}
            and r['mode'] == store.mode and r['config'] == store.cfg, 'wrong backup destination')
    require(type(r['started']) is int and 0 <= now - r['started'] <= RETENTION,
            'outside operational retention window')
    require(type(r['retain_until']) is int and r['retain_until'] >= r['started'] + RETENTION
            and r['retain_until'] > now, 'insufficient retention')
    version(r['version'])
    require(type(r['size']) is int and 0 < r['size'] < MAX_DUMP and matches(HEX, r['sha256'])
            and matches(UUID, r['operation']), 'invalid archive record')
    cut = r['cut']
    require(set(cut) == {'counts', 'cents', 'attempts', 'report', 'proof', 'movements',
                         'sequences', 'locale', 'grants', 'service_access', 'first_run', 'history',
                         'wallet_identity'}
            and cut['history'] == digest(release_history()) and cut['grants'] == grants_digest()
            and all(matches(HEX, cut[k]) for k in ('attempts', 'report', 'proof', 'movements',
                                                   'sequences', 'locale', 'service_access',
                                                   'first_run', 'wallet_identity'))
            and matches(r'\d+(\|\d+){3}', cut['counts']) and matches(r'0|[1-9]\d{0,6}',
            cut['cents']), 'invalid cut record')
    return r


def validate_record(raw, pin, store, now):
    r = _pinned_record(raw, pin, store, now)
    require(0 <= now - r['started'] <= DAY, 'stale or future cut')
    return r


def source_evidence(cfg, pg, record):
    """Match the repository's whole-disk Nitro source layout. Never attach or mount it."""

    live = Path('/srv/demousd')
    require(live.resolve() == live and live.is_mount() and os.geteuid() == 0, 'live mount')
    src = run(DOCKER + ['inspect', '-f', '{{range .Mounts}}{{if eq .Destination '
              '"/var/lib/postgresql"}}{{.Type}} {{.Source}}{{end}}{{end}}', pg.cid])
    require(src == b'bind /srv/demousd/postgres\n', 'wrong source container mount')
    target, dev, fsroot = run(['findmnt', '-nro', 'TARGET,SOURCE,FSROOT', '--target',
                              str(live / 'postgres')]).decode().split()
    require(target == str(live) and matches('/dev/nvme[0-9]+n1', dev) and fsroot == '/',
            'wrong source mount')
    require(run(['lsblk', '-ndo', 'TYPE,SERIAL', dev]).decode().split() ==
            ['disk', cfg['source_volume'].replace('-', '')], 'wrong source volume')
    require(record.parent.stat().st_dev != live.stat().st_dev, 'off-volume record required')
    result = aws(cfg['region'], 'ec2', 'describe-volumes', '--volume-ids', cfg['source_volume'])
    vs = result['Volumes']
    require(len(vs) == 1 and vs[0]['VolumeId'] == cfg['source_volume'] and vs[0]['Encrypted']
            is True and vs[0]['AvailabilityZone'] == cfg['source_az'] and vs[0]['State'] == 'in-use'
            and vs[0]['MultiAttachEnabled'] is False and len(vs[0]['Attachments']) == 1,
            'source EBS evidence')


def backup(store, pg, operation, path, record):
    private_dir(record.absolute().parent)
    require(not record.exists() and not record.is_symlink(), 'new record required')

    if store.mode == 'fixture':
        layout = run(DOCKER + ['inspect', '-f', '{{.HostConfig.NetworkMode}} '
                     '{{index .Config.Labels "demousd.s3-fixture"}} {{.Config.Image}} '
                     '{{if index .HostConfig.Tmpfs "/var/lib/postgresql"}}tmpfs{{end}}'
                     '{{range .Mounts}}{{if ne .Type "tmpfs"}}unexpected{{end}}{{end}}', pg.cid])
        require(layout.decode().strip() == f'none yes {IMAGE} tmpfs', 'not a rehearsal source')
    else:
        source_evidence(store.cfg, pg, record)
        store.check()  # Control plane only; never grant object reads to the source writer.

    started = int(time.time())
    cut = pg.dump(path, operation, store.cfg['source_system'])
    size = path.stat().st_size
    require(0 < size < MAX_DUMP, 'archive size limit')
    sha = file_digest(path)
    until = int(time.time()) + RETENTION
    ver = store.put(path, sha, until)
    data = json_bytes(dict(format=FORMAT, mode=store.mode, config=store.cfg,
                           version=ver, size=size, sha256=sha, started=started, retain_until=until,
                           operation=operation, cut=cut))
    validate_record(data, digest(data), store, int(time.time()))
    seal(record, data)


def prepare(store, record, pin, path):
    rec = validate_record(read_private(record), pin, store, int(time.time()))
    return verified_download(store, rec, path)


def prepare_incident(store, record, pin, path, ticket):
    now = int(time.time())
    require(store.mode == 'aws', 'AWS incident ticket required')
    check_ticket(store.cfg, ticket, pin)
    loss = ticket['loss_at']
    rec = _pinned_record(read_private(record), pin, store, now)
    require(loss <= now and 0 <= loss - rec['started'] <= DAY, 'stale at loss or invalid loss')
    return verified_download(store, rec, path)


def verified_download(store, rec, path):
    store.get(rec, path)
    require(path.stat().st_size == rec['size'] and file_digest(path) == rec['sha256'],
            'archive integrity mismatch')
    return rec


def parser():
    p = argparse.ArgumentParser(description=__doc__)
    sub = p.add_subparsers(dest='command', required=True)

    for command in ('backup', 'verify', 'restore'):
        s = sub.add_parser(command)
        s.add_argument('--config', required=True, type=Path)
        s.add_argument('--record', required=True, type=Path)
        s.add_argument('--scratch', required=True, type=Path)
        s.add_argument('--fixture-store', type=Path, help='private rehearsal directory; never AWS')

        if command == 'backup':
            s.add_argument('--source-cid', required=True)
            s.add_argument('--operation', required=True)
            s.add_argument('--writers-fenced', action='store_true', required=True)
        else:
            s.add_argument('--record-sha256', required=True, help='from independent current ticket')

            if command == 'restore':
                s.add_argument('--destination', type=Path, help='required NEW EBS authorization')

    return p


def main():
    a = parser().parse_args()
    os.umask(0o077)
    scratch = private_dir(a.scratch)
    cfg = config(json.loads(read_private(a.config)))
    store = Fixture(cfg, a.fixture_store) if a.fixture_store else S3(cfg)

    with tempfile.TemporaryDirectory(dir=scratch) as tmp:
        tempfile.tempdir = tmp
        path = Path(tmp) / 'archive'

        if a.command == 'backup':
            backup(store, PG(a.source_cid), a.operation, path, a.record)
            print('Version recorded. Independent custody/verification still required.')
        elif a.command == 'verify':
            prepare(store, a.record, a.record_sha256, path)
            print('Specific version and independent record verified; no target opened.')
        else:
            vacant_host()
            require((a.destination is None) == (store.mode == 'fixture'), 'target mode mismatch')

            if a.destination:
                d = json.loads(read_private(a.destination))
                rec = prepare_incident(store, a.record, a.record_sha256, path, d)
                parent = fresh_mount(cfg, d)
            else:
                rec = prepare(store, a.record, a.record_sha256, path)
                parent = None

            with new_cluster(parent) as pg:
                pg.restore(path, rec)

            print('Isolated SQL cut verified. Target stopped. No authority to sign or resume.')


def guarded(work):
    try:
        work()
    except Refusal as e:
        sys.exit(f'Refused: {e}. Keep writers fenced.')
    except (OSError, ValueError, KeyError, IndexError, TypeError, AttributeError,
            subprocess.SubprocessError):
        sys.exit('Refused: private input, timeout or command failure. Keep writers fenced.')


if __name__ == '__main__':
    guarded(main)
