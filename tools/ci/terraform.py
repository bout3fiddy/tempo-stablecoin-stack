"""Offline check of one Terraform module: its tracked files only, no backend, state or apply.

    python3 -I -B tools/ci/terraform.py MODULE COPY
    python3 -I -B tools/ci/terraform.py --script SCRIPT

The push gate's terraform lanes run this (tools/ci/check.py DEPLOY). It copies MODULE's tracked
files into the new directory COPY, so neither an untracked override nor a local .terraform takes
part and nothing is written beside the source. There it runs init without a backend (the lockfile
read-only when the module commits one), validate, and the module's tests, which use mock
providers. Providers come from TF_PLUGIN_CACHE_DIR and download once; nothing else uses the
network, and no credentials are read.

Terraform reaches each provider over a Unix socket in TMPDIR, and a socket path longer than 104
bytes (macOS) fails as "Failed to read any lines from plugin's stdout". The gate's private TMPDIR
is longer than that, so Terraform gets a short private one under /tmp, removed afterwards. The
lanes start together, and the AWS provider is large: on a loaded machine several at once missed
Terraform's fixed plugin start timeout. So one module runs at a time, on this machine, under a
lock on the shared cache, which also keeps two inits from writing to it at once.

--script runs a module's own Terraform test script (bash SCRIPT) under the same lock and short
TMPDIR, for a check that needs more than validate and the module's tests.
"""

import contextlib
import fcntl
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]


def main(module, copy):
    copy = Path(copy)
    assert module and not module.startswith(('/', '..')), module
    tracked = subprocess.run(['git', 'ls-files', '-z', '--', module], cwd=ROOT, check=True,
                             capture_output=True, text=True).stdout.split('\0')
    tracked = [path for path in tracked if path]
    assert tracked, f'{module} has no tracked files'
    copy.mkdir(mode=0o700)

    for path in tracked:
        target = copy / Path(path).relative_to(module.rstrip('/'))
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / path, target)

    # A module without a lockfile records one in the copy, from the cache.
    locked = (copy / '.terraform.lock.hcl').is_file()
    cache = Path(os.environ['TF_PLUGIN_CACHE_DIR'])
    cache.mkdir(parents=True, exist_ok=True)
    init = ['init', '-backend=false', '-input=false'] + (['-lockfile=readonly'] if locked else [])
    steps = [init, ['validate']]

    if any(path.endswith('.tftest.hcl') for path in tracked):
        steps.append(['test'])

    sockets = tempfile.mkdtemp(prefix='tf', dir='/tmp')

    try:
        env = dict(os.environ, TF_IN_AUTOMATION='1', CHECKPOINT_DISABLE='1', TMPDIR=sockets,
                   TF_DATA_DIR=str(copy / '.terraform'),
                   TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE='0' if locked else '1')

        with locked_cache(cache):
            for step in steps:
                print(f'terraform {" ".join(step)}', flush=True)
                subprocess.run(['terraform', *step, '-no-color'], cwd=copy, env=env, check=True)
    finally:
        shutil.rmtree(sockets, ignore_errors=True)


@contextlib.contextmanager
def locked_cache(cache):
    """Hold the machine's one Terraform turn: the plugin cache's lock."""
    with (cache / '.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def script(path):
    assert path and not path.startswith(('/', '..')) and (ROOT / path).is_file(), path
    cache = Path(os.environ['TF_PLUGIN_CACHE_DIR'])
    cache.mkdir(parents=True, exist_ok=True)
    sockets = tempfile.mkdtemp(prefix='tf', dir='/tmp')

    try:
        env = dict(os.environ, TF_IN_AUTOMATION='1', CHECKPOINT_DISABLE='1', TMPDIR=sockets)

        with locked_cache(cache):
            subprocess.run(['bash', path], cwd=ROOT, env=env, check=True)
    finally:
        shutil.rmtree(sockets, ignore_errors=True)


if __name__ == '__main__':
    if len(sys.argv) != 3:
        raise SystemExit('usage: tools/ci/terraform.py MODULE COPY | --script SCRIPT')

    if sys.argv[1] == '--script':
        script(sys.argv[2])
    else:
        main(*sys.argv[1:])
