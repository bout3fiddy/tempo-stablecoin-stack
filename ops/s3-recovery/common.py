"""Bounded local I/O. Child output and arguments never reach the operator log."""

import hashlib
import json
import os
import re
import resource
import stat
import subprocess
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
MIB = 1024 * 1024
MAX_DUMP = 256 * MIB
HEX = r'[0-9a-f]{64}'
UUID = r'[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}'
DOCKER = ['docker', '--host', 'unix:///var/run/docker.sock']
ENV = dict(PATH=os.defpath + ':/usr/local/bin', HOME='/nonexistent', LC_ALL='C',
           AWS_CONFIG_FILE='/dev/null', AWS_SHARED_CREDENTIALS_FILE='/dev/null',
           AWS_MAX_ATTEMPTS='1', AWS_IGNORE_CONFIGURED_ENDPOINT_URLS='true',
           AWS_CLI_AUTO_PROMPT='off', AWS_PAGER='')


class Refusal(Exception):
    """Messages must be static: they may be printed."""


def require(value, message):
    if not value:
        raise Refusal(message)


def matches(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value, re.ASCII) is not None


def private_dir(path):
    p = Path(path).absolute()
    s = p.stat()
    require(p.resolve() == p and stat.S_ISDIR(s.st_mode) and s.st_uid == os.geteuid()
            and not s.st_mode & 0o077, 'private directory required')
    return p


def read_private(path, limit=16384):
    path = Path(path)
    private_dir(path.absolute().parent)
    s = path.lstat()
    require(stat.S_ISREG(s.st_mode) and not s.st_mode & 0o077 and s.st_uid == os.geteuid()
            and 0 < s.st_size <= limit, 'invalid private input')

    with path.open('rb') as f:
        data = f.read(limit + 1)

    require(len(data) == s.st_size, 'input changed')
    return data


def seal(path, data):
    private_dir(Path(path).absolute().parent)

    with Path(path).open('xb') as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())

    fd = os.open(Path(path).parent, os.O_DIRECTORY)

    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def file_digest(path):
    size = path.stat().st_size
    require(0 < size <= MAX_DUMP, 'archive size')
    h = hashlib.sha256()

    with path.open('rb') as f:
        for _ in range((size + MIB - 1) // MIB):
            h.update(f.read(MIB))

        require(not f.read(1) and f.tell() == size, 'archive changed')

    return h.hexdigest()


def limits(cap):
    resource.setrlimit(resource.RLIMIT_FSIZE, (cap, cap))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))


def run(args, *, data=None, stdin=None, output=None, cap=MIB, seconds=30):
    with tempfile.TemporaryFile() as tmp:
        input_file = subprocess.DEVNULL if data is None and stdin is None else stdin
        result = subprocess.run(args, input=data, stdin=input_file,
                                stdout=output if output is not None else tmp,
                                stderr=subprocess.DEVNULL, timeout=seconds, env=ENV,
                                preexec_fn=lambda: limits(cap), check=False)
        require(result.returncode == 0, 'external command refused or exceeded limit')

        if output is not None:
            return None

        require(tmp.tell() < cap, 'control output exceeded limit')
        tmp.seek(0)
        return tmp.read(cap)


def json_bytes(value):
    return (json.dumps(value, sort_keys=True, separators=(',', ':')) + '\n').encode()
