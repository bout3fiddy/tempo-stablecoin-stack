#!/usr/bin/env python3
"""Portable TLC model-checking runner for demoUSD formal specifications (tla/).

Checks every TLA+ module and TLC configuration declared in tla/manifest.json and enforces
that no tracked .tla or .cfg file under tla/ is omitted from the manifest. Each TLC run
uses a private temporary -metadir and -noGenerateSpecTE so no states/ or *_TTrace_* files
are ever created inside the repository.

Usage:
    python3 -I -B tla/run.py                       run all fast-tier checks (pre-push lane)
    python3 -I -B tla/run.py --all                 run both fast and slow tiers (all 84 checks)
    python3 -I -B tla/run.py --filter outflow      run checks whose id/module matches substring
    python3 -I -B tla/run.py --list                validate manifest and print checks without TLC
    python3 -I -B tla/run.py --workers 4           run up to 4 TLC jobs concurrently
    python3 -I -B tla/run.py --timeout 120         override per-check deadline in seconds

Toolchain discovery (checked in order; no user-specific temp paths are hardcoded):
    tla2tools.jar:
      1. TLA2TOOLS_JAR or TLA2TOOLS environment variable
      2. <TLA_CACHE_DIR>/tla2tools.jar (passed by tools/ci/check.py as ~/.cache/demousd/tla-tools)
      3. Standard install locations (~/.cache/demousd/tla-tools, ~/.local/share/tla,
         /opt/homebrew/share/tla2tools, /usr/local/share/tla2tools, TLA+ Toolbox.app)
    java:
      1. JAVA environment variable
      2. A bundled JRE beside tla2tools.jar (<jar_dir>/jdk-*/Contents/Home/bin/java or bin/java)
      3. JAVA_HOME/bin/java
      4. `java` on PATH (verified runnable via `java -version`)

Exit status: 0 if every selected check matches its declared outcome (pass or expected
counterexample property); 1 on any unexpected violation, unexpected pass, timeout, or
missing toolchain.
"""

import argparse
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time

TLA_DIR = Path(__file__).resolve().parent
MANIFEST_PATH = TLA_DIR / 'manifest.json'
VALID_TIERS = frozenset({'fast', 'slow'})
VALID_EXPECTS = frozenset({'pass', 'violation'})
FAST_TIMEOUT_SECONDS = 60
SLOW_TIMEOUT_SECONDS = 600
MAX_WORKERS = 8

SINGLE_VIOLATION = re.compile(
    r'Error: (?:Invariant|Temporal property|Action property) (\S+) (?:is|was) violated\.'
)
MULTI_VIOLATION = re.compile(
    r'Error: (?:Invariants|Temporal properties|Action properties) ([^.\n]+) were violated\.'
)
STATES_RE = re.compile(r'^(\d+) states generated, (\d+) distinct states found', re.M)


@dataclass(frozen=True)
class CheckSpec:
    check_id: str
    module: str
    config: str
    tier: str
    expect: str
    violated: tuple[str, ...]


@dataclass(frozen=True)
class CheckResult:
    spec: CheckSpec
    ok: bool
    summary: str
    elapsed_seconds: float
    output_tail: str = ''


def safe_relpath(raw):
    """Ensure a manifest path stays strictly inside tla/ without traversal."""
    assert isinstance(raw, str)
    assert len(raw) > 0
    assert not raw.startswith('/')
    resolved = (TLA_DIR / raw).resolve()
    assert resolved.is_relative_to(TLA_DIR)
    assert resolved.is_file(), f'missing manifest target: tla/{raw}'
    return resolved


def parse_entry(raw):
    """Validate one manifest entry and return an immutable CheckSpec."""
    assert isinstance(raw, dict)
    check_id = raw.get('id')
    module = raw.get('module')
    config = raw.get('config')
    tier = raw.get('tier')
    expect = raw.get('expect')
    violated = raw.get('violated', [])

    assert isinstance(check_id, str) and len(check_id) > 0
    assert isinstance(module, str) and module.endswith('.tla')
    assert isinstance(config, str) and config.endswith('.cfg')
    assert tier in VALID_TIERS, f'invalid tier {tier!r} for {check_id}'
    assert expect in VALID_EXPECTS, f'invalid expect {expect!r} for {check_id}'
    assert isinstance(violated, list)
    assert all(isinstance(name, str) and len(name) > 0 for name in violated)
    assert (expect == 'violation') == (len(violated) > 0), check_id

    safe_relpath(module)
    safe_relpath(config)
    return CheckSpec(check_id, module, config, tier, expect, tuple(sorted(violated)))


def load_manifest():
    """Load tla/manifest.json and verify complete coverage of every .tla/.cfg under tla/."""
    assert MANIFEST_PATH.is_file(), f'missing {MANIFEST_PATH}'
    data = json.loads(MANIFEST_PATH.read_text(encoding='utf-8'))
    assert data.get('version') == 1, 'unsupported manifest version'
    raw_checks = data.get('checks')
    assert isinstance(raw_checks, list) and len(raw_checks) > 0

    specs = [parse_entry(entry) for entry in raw_checks]
    ids = [spec.check_id for spec in specs]
    assert len(ids) == len(set(ids)), 'duplicate check id in manifest.json'

    trace_specs = data.get('trace_specs', [])
    assert isinstance(trace_specs, list)

    for rel in trace_specs:
        assert isinstance(rel, str) and rel.endswith('.tla')
        safe_relpath(rel)

    covered = (
        {spec.module for spec in specs}
        | {spec.config for spec in specs}
        | set(trace_specs)
    )
    disk = {
        path.relative_to(TLA_DIR).as_posix()
        for path in TLA_DIR.rglob('*')
        if path.is_file() and path.suffix in ('.tla', '.cfg')
    }
    orphans = sorted(disk - covered)
    assert not orphans, f'unlisted TLA+ files not in manifest.json: {orphans}'
    return specs


def find_tla_jar():
    """Locate tla2tools.jar from env vars, cache dir, or standard install paths."""
    for var in ('TLA2TOOLS_JAR', 'TLA2TOOLS'):
        raw = os.environ.get(var)

        if raw:
            jar = Path(raw).expanduser()

            if not jar.is_file():
                raise RuntimeError(f'{var} does not point to a file: {jar}')

            return jar

    candidates = []
    cache_dir = os.environ.get('TLA_CACHE_DIR')

    if cache_dir:
        candidates.append(Path(cache_dir).expanduser() / 'tla2tools.jar')

    home = Path.home()
    candidates.extend([
        home / '.cache/demousd/tla-tools/tla2tools.jar',
        home / '.local/share/tla/tla2tools.jar',
        Path('/opt/homebrew/share/tla2tools/tla2tools.jar'),
        Path('/usr/local/share/tla2tools/tla2tools.jar'),
        Path('/Applications/TLA+ Toolbox.app/Contents/Eclipse/tla2tools.jar'),
    ])

    for path in candidates:
        if path.is_file():
            return path

    raise RuntimeError(
        'tla2tools.jar not found; set TLA2TOOLS_JAR or install it into '
        '~/.cache/demousd/tla-tools/tla2tools.jar'
    )


def java_runnable(path):
    """Return True when `path` executes `java -version` cleanly (filters macOS stub)."""
    assert isinstance(path, str) and len(path) > 0

    try:
        result = subprocess.run([path, '-version'], capture_output=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return False

    return result.returncode == 0


def find_java(jar_path):
    """Locate a working Java runtime from JAVA, sibling JRE beside jar, JAVA_HOME, or PATH."""
    assert isinstance(jar_path, Path)
    explicit = os.environ.get('JAVA')

    if explicit:
        if not java_runnable(explicit):
            raise RuntimeError(f'JAVA is not a runnable Java binary: {explicit}')

        return explicit

    candidates = []
    jar_dir = jar_path.parent

    for pattern in ('jdk-*/Contents/Home/bin/java', 'jdk-*/bin/java', 'jre*/bin/java'):
        candidates.extend(sorted(str(p) for p in jar_dir.glob(pattern) if p.is_file()))

    java_home = os.environ.get('JAVA_HOME')

    if java_home:
        candidates.append(str(Path(java_home) / 'bin/java'))

    which_java = shutil.which('java')

    if which_java:
        candidates.append(which_java)

    for candidate in candidates:
        if java_runnable(candidate):
            return candidate

    raise RuntimeError('no working Java runtime found; set JAVA or install JDK 17+')


def parse_tlc_output(output):
    """Extract outcome kind ('pass', 'violation', 'error'), violated properties, and stats."""
    assert isinstance(output, str)
    stats_match = STATES_RE.search(output)
    stats = f'{stats_match[1]} states ({stats_match[2]} distinct)' if stats_match else ''

    if 'Model checking completed. No error has been found.' in output:
        return 'pass', (), stats

    single = SINGLE_VIOLATION.search(output)

    if single:
        return 'violation', (single[1],), stats

    multi = MULTI_VIOLATION.search(output)

    if multi:
        parts = re.split(r',|\band\b', multi[1])
        names = tuple(sorted(part.strip() for part in parts if part.strip()))
        assert len(names) > 0
        return 'violation', names, stats

    return 'error', (), stats


def run_check(spec, java, jar, timeout_seconds):
    """Execute one TLC model check in a private temporary metadir and verify its outcome."""
    assert isinstance(spec, CheckSpec)
    assert timeout_seconds > 0
    module_path = safe_relpath(spec.module)
    config_path = safe_relpath(spec.config)
    metadir = tempfile.mkdtemp(prefix='tlc-demousd-')
    started = time.monotonic()

    try:
        argv = [
            java, '-Xmx1g', '-cp', str(jar), 'tlc2.TLC',
            '-workers', '1', '-deadlock', '-cleanup', '-noGenerateSpecTE',
            '-metadir', metadir, '-config', str(config_path), module_path.name,
        ]
        result = subprocess.run(
            argv, cwd=module_path.parent, capture_output=True, text=True,
            timeout=timeout_seconds,
        )
        elapsed = time.monotonic() - started
        output = result.stdout + '\n' + result.stderr
        kind, violated, stats = parse_tlc_output(output)

        if spec.expect == 'pass':
            ok = (kind == 'pass' and result.returncode == 0)
            detail = f'PASS ({stats})' if ok else f'expected pass, got {kind} {violated}'
        else:
            ok = (kind == 'violation' and violated == spec.violated)
            detail = (
                f'EXPECTED VIOLATION {",".join(violated)} ({stats})' if ok
                else f'expected violation {spec.violated}, got {kind} {violated}'
            )

        tail = '' if ok else '\n'.join(output.strip().splitlines()[-25:])
        return CheckResult(spec, ok, detail, elapsed, tail)
    except subprocess.TimeoutExpired:
        elapsed = time.monotonic() - started
        return CheckResult(spec, False, f'TIMEOUT after {timeout_seconds}s', elapsed)
    finally:
        shutil.rmtree(metadir, ignore_errors=True)


def select_checks(specs, include_all, pattern):
    """Filter manifest checks by tier and optional substring filter."""
    assert isinstance(specs, list)
    selected = [
        spec for spec in specs
        if (include_all or spec.tier == 'fast')
        and (not pattern or pattern in spec.check_id or pattern in spec.module)
    ]
    assert len(selected) > 0, f'no TLA+ checks matched (all={include_all}, filter={pattern!r})'
    return selected


def parse_args(argv):
    """Parse CLI arguments."""
    parser = argparse.ArgumentParser(description='Run demoUSD TLA+ / TLC checks from manifest.json')
    parser.add_argument('--all', action='store_true', help='include slow-tier checks')
    parser.add_argument('--filter', default='', help='substring match on check id or module')
    parser.add_argument('--list', action='store_true', help='validate manifest and list checks')
    parser.add_argument('--workers', type=int, default=min(4, os.cpu_count() or 1),
                        help='parallel TLC jobs (1..8)')
    parser.add_argument('--timeout', type=int, default=0, help='override per-check timeout (s)')
    args = parser.parse_args(argv)
    assert 1 <= args.workers <= MAX_WORKERS, f'workers must be in 1..{MAX_WORKERS}'
    assert args.timeout >= 0
    return args


def main(argv=None):
    args = parse_args(argv)
    specs = load_manifest()
    selected = select_checks(specs, args.all, args.filter)

    if args.list:
        for spec in selected:
            expected = 'pass' if spec.expect == 'pass' else f'violation:{",".join(spec.violated)}'
            print(f'{spec.tier:4s}  {spec.check_id:42s}  {expected}')
        print(f'manifest ok: {len(selected)}/{len(specs)} checks listed')
        return 0

    try:
        jar = find_tla_jar()
        java = find_java(jar)
    except RuntimeError as error:
        print(f'tla check FAILED: {error}', file=sys.stderr, flush=True)
        return 1

    started = time.monotonic()

    def execute(spec):
        default_limit = SLOW_TIMEOUT_SECONDS if spec.tier == 'slow' else FAST_TIMEOUT_SECONDS
        return run_check(spec, java, jar, args.timeout or default_limit)

    failures = []

    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        for res in pool.map(execute, selected):
            status = 'ok  ' if res.ok else 'FAIL'
            line = (f'  {status}  {res.spec.check_id:42s}  {res.elapsed_seconds:5.1f}s'
                    f'  {res.summary}')
            print(line, flush=True)

            if not res.ok:
                failures.append(res)

    elapsed = time.monotonic() - started

    if failures:
        for res in failures:
            print(f'\n--- FAIL {res.spec.check_id} ({res.spec.module} :: {res.spec.config}) ---',
                  file=sys.stderr)

            if res.output_tail:
                print(res.output_tail, file=sys.stderr)

        print(f'\ntla check FAILED: {len(failures)}/{len(selected)} failed in {elapsed:.1f}s',
              file=sys.stderr, flush=True)
        return 1

    print(f'tla check passed: {len(selected)} checks in {elapsed:.1f}s', flush=True)
    return 0


if __name__ == '__main__':
    sys.exit(main())
