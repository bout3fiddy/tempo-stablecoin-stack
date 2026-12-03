"""Optional scheduling hints, never test inventory or pass/fail evidence."""

import json
import math
from pathlib import Path
import platform
import re
import sys
from xml.etree import ElementTree


PROFILE = Path(__file__).with_name('node24-linux-x64.timings.json')
LIMIT = 128 * 1024


def profile_host():

    # dependencies() independently checks v24.16.0 before the Node groups start.
    return sys.platform == 'linux' and platform.machine() == 'x86_64'


def read_small(path):
    if path.is_symlink() or not path.is_file():
        raise ValueError('not a regular timing file')

    with path.open('rb') as stream:
        data = stream.read(LIMIT + 1)

    if len(data) > LIMIT:
        raise ValueError('oversized timing file')

    return data


def valid_seconds(value):
    return type(value) in (float, int) and 0 < value <= 600 and math.isfinite(value)


def measured_seconds(report, files):
    """Read only complete file-level JUnit from file-times.mjs, after TAP verification."""

    try:
        root = ElementTree.fromstring(read_small(report))
        times = {}

        if root.tag != 'testsuite':
            return {}

        for case in root:
            path = case.get('file')
            seconds = float(case.get('time', 'nan'))

            if (case.tag != 'testcase' or len(case) or path in times or
                    case.get('name') != 'file summary' or not valid_seconds(seconds)):
                return {}

            times[path] = seconds

        return times if times.keys() == set(files) else {}
    except (OSError, ValueError, ElementTree.ParseError):
        return {}


def load_profile(files, path=PROFILE):
    """Reviewed, complete measurements from one green pinned required run. No cache or env input."""

    try:
        data = json.loads(read_small(path))
        times = data['seconds']

        if (data['platform'] == 'ubuntu-22.04-x64-node24.16.0' and
                re.fullmatch(r'[1-9][0-9]*', data['green_run_id']) and
                re.fullmatch('[0-9a-f]{40}', data['revision']) and isinstance(times, dict) and
                times.keys() == set(files) and all(map(valid_seconds, times.values()))):
            return times
    except (OSError, KeyError, TypeError, ValueError, RecursionError):
        pass

    return {}


def balanced_pair(files, times):
    """Largest measured file first to the lighter shard. Stable ties by path and shard index."""

    if len(files) < 2 or not all(path in times for path in files):
        return None

    shards = ([], [])
    totals = [0.0, 0.0]

    for path in sorted(files, key=lambda path: (-times[path], path)):
        index = int(totals[1] < totals[0])
        shards[index].append(path)
        totals[index] += times[path]

    return shards
