#!/usr/bin/env python3
"""Non-cloud gate. Run with python3 -I -B in a clean, disposable checkout."""

from concurrent.futures import ThreadPoolExecutor, as_completed
import contextlib
import json
from contextvars import ContextVar
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from xml.etree import ElementTree

# The local and hosted entry points run under Python -I.
sys.path.insert(0, str(Path(__file__).resolve().parent))
import scheduling

ROOT = Path(__file__).resolve().parents[2]
REFUSAL = 'native PostgreSQL 18.7 required'


class Refusal(RuntimeError):
    pass


class CommandExit(Refusal):
    def __init__(self, program, returncode):
        super().__init__(f'{program} exited {returncode}')
        self.returncode = returncode


class SafeRefusal(Refusal):
    """Public gate diagnostic. Never include private paths, argv, or subprocess output."""


class CommandDeadline(subprocess.TimeoutExpired):
    """Work deadline; a timeout from the subsequent cleanup must still fail the gate."""


class ControlReadError(SafeRefusal):
    """Command finished and was cleaned up, but its control reply could not be read."""


class StepFailed(SafeRefusal):
    """Only a gate label and numeric status."""


def public_reason(error):

    # Arbitrary exceptions (including Refusal) may contain credentials or child output.
    if isinstance(error, CommandExit):
        return f'command exited {error.returncode:d}'

    return str(error) if isinstance(error, SafeRefusal) else type(error).__name__


def environment(home):

    # PATH is a trusted host toolchain, not a source of app configuration.
    return dict(PATH=os.environ['PATH'], HOME=str(home), LANG='C', LC_ALL='C', CI='1',
                TMPDIR=str(home), AWS_EC2_METADATA_DISABLED='true', PLAYWRIGHT_BROWSERS_PATH='0',
                UV_PYTHON_DOWNLOADS='never', PYTHONDONTWRITEBYTECODE='1')


# A signal handler that raises can interrupt Popen before ownership is recorded, or
# interrupt shutdown between signal and wait. Only observe cancellation at safe points.
cancel_signal = None
lane_abort = ContextVar('lane_abort', default=None)


class LaneAborted(Refusal):
    pass


def request_cancel(signum, _frame):
    global cancel_signal
    cancel_signal = signum


def check_cancel():
    if cancel_signal is not None:
        raise SafeRefusal(f'interrupted by {signal.Signals(cancel_signal).name}')

    event = lane_abort.get()

    if event is not None and event.is_set():
        raise LaneAborted('sibling lane failed')


def wait_for_exit(child, seconds):
    deadline = time.monotonic() + seconds
    flags = os.WEXITED | os.WNOHANG | os.WNOWAIT

    while time.monotonic() < deadline:
        check_cancel()

        event = os.waitid(os.P_PID, child.pid, flags)

        if event is not None and event.si_pid == child.pid:
            return

        time.sleep(0.05)

    raise CommandDeadline(child.args, seconds)


def supervise(child, seconds):
    try:
        wait_for_exit(child, seconds)
    finally:

        # WNOWAIT keeps the leader PID reserved, even on success. Never poll or
        # reap it before addressing its group. ESRCH alone means no group remains.
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        except PermissionError:

            # Reap an exited leader but never turn denied group cleanup into success.
            with contextlib.suppress(subprocess.TimeoutExpired):
                child.wait(timeout=1)

            raise

        child.wait(timeout=5)

    if child.returncode:
        raise CommandExit(child.args[0], child.returncode)


@contextlib.contextmanager
def timed(label):
    start = time.monotonic()
    print(f'START {label}', flush=True)
    status = 'failed'

    try:
        yield
        status = 'ok'
    finally:
        print(f'END {label} {status} {time.monotonic() - start:.3f}s', flush=True)


def run(argv, env, seconds=60, *, capture=False, label=None):
    check_cancel()

    # Stream suite logs. Only short control replies (versions, tracked paths, SQL) are buffered.
    sink = tempfile.TemporaryFile() if capture else contextlib.nullcontext()

    with timed('step ' + (label or Path(argv[0]).name)), sink as output:
        child = subprocess.Popen(argv, cwd=ROOT, env=env, stdin=subprocess.DEVNULL,
                                 stdout=output, start_new_session=True)

        try:
            supervise(child, seconds)
        except subprocess.TimeoutExpired:
            if label and lane_abort.get() is not None:
                raise StepFailed(f'{label}: deadline {seconds}s') from None

            raise
        except Refusal:
            if label and lane_abort.get() is not None and child.returncode not in (None, 0) and (
                    not lane_abort.get().is_set() and cancel_signal is None):
                raise StepFailed(f'{label}: exit {child.returncode}') from None

            raise

        if capture:
            try:
                output.seek(0)
                reply = output.read(128 * 1024 + 1)

                if len(reply) > 128 * 1024:
                    raise ControlReadError('control reply exceeded 128 KiB')

                return reply.decode().strip()
            except (UnicodeError, OSError) as error:
                raise ControlReadError('unreadable control reply') from error


def pg_tools(env):
    chosen = os.environ.get('CI_PG_BIN')

    if chosen is not None and not Path(chosen).is_absolute():
        raise SafeRefusal(f'{REFUSAL}: CI_PG_BIN must be absolute')

    tools = {}

    for name in ('postgres', 'initdb', 'psql'):
        path = shutil.which(str(Path(chosen) / name) if chosen else name, path=env['PATH'])

        if not path:
            raise SafeRefusal(f'{REFUSAL}: {name} not found')

        version = run([path, '--version'], env, capture=True)

        if not re.fullmatch(rf'{name} \(PostgreSQL\) 18\.7(?: \([^\n]+\))?', version):

            # Preserve a plain numeric mismatch, never arbitrary tool output or vendor suffixes.
            pattern = rf'{name} \(PostgreSQL\) (\d{{1,3}}\.\d{{1,3}})'
            plain = re.fullmatch(pattern, version, re.ASCII)

            if plain:
                raise SafeRefusal(f'{REFUSAL}: found {name} (PostgreSQL) {plain[1]}')

            raise SafeRefusal(f'{REFUSAL}: unexpected {name} version')

        tools[name] = path

    return tools


def verify_server(row, data, database):
    if row != f'180007|{data}|{database}':
        raise SafeRefusal('connected server is not the owned PostgreSQL 18.7 database')


def database_urls(env, tools, data, port, user, password):
    client = [tools['psql'], '-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1',
              '-h', '127.0.0.1', '-p', port, '-U', user]
    auth = dict(env, PGPASSWORD=password, PGCONNECT_TIMEOUT='3', PGREQUIREAUTH='scram-sha-256')
    probe = ("SELECT current_setting('server_version_num'),"
             "current_setting('data_directory'),current_database()")

    for db in ('postgres', 'demousd_test', 'demousd_recovery'):
        if db != 'postgres':
            run([*client, '-d', 'postgres', '-c', f'CREATE DATABASE {db}'], auth)

        row = run([*client, '-d', db, '-c', probe], auth, capture=True)
        verify_server(row, data, db)

    print(f'Owned PostgreSQL 180007 at 127.0.0.1:{port}; verified private data directory '
          'and databases postgres, demousd_test, demousd_recovery.', flush=True)
    base = f'postgresql://{user}:{password}@127.0.0.1:{port}/'
    return dict(env, DATABASE_URL=base + 'demousd_test', RECOVERY_DATABASE_URL=base + 'demousd_recovery')


def stop_postmaster(pg):
    if pg.poll() is not None:
        raise SafeRefusal('postmaster exited before shutdown; child state unknown')

    # PG children can be in separate sessions. Signal only their supervisor;
    # give immediate shutdown longer than its internal five-second grace period.
    for signum, seconds in ((signal.SIGINT, 10), (signal.SIGQUIT, 10)):
        os.kill(pg.pid, signum)

        try:
            status = pg.wait(timeout=seconds)
        except subprocess.TimeoutExpired:
            continue

        if status == 0 and signum == signal.SIGINT:
            return

        raise SafeRefusal(f'postmaster required {signum.name} or exited abnormally: {status}')

    os.kill(pg.pid, signal.SIGKILL)
    pg.wait(timeout=5)
    raise SafeRefusal('postmaster required SIGKILL; child state unknown')


@contextlib.contextmanager
def scratch_directory():
    home = Path(tempfile.mkdtemp(prefix='demousd-ci-')).resolve()

    try:
        yield home
    finally:
        if (home / 'postmaster-unconfirmed').exists():
            print(f'Unconfirmed shutdown: preserving private scratch {home}', file=sys.stderr)
        else:
            shutil.rmtree(home)


@contextlib.contextmanager
def cluster(home, env, tools):
    marker = home / 'postmaster-unconfirmed'
    marker.touch(exist_ok=False)
    data = home / 'pgdata'
    user = 'ci_' + secrets.token_hex(16)
    password = secrets.token_hex(32)
    pwfile = home / 'init-password'
    pwfile.write_text(password + '\n')
    run([tools['initdb'], '-D', data, '-U', user, '-A', 'scram-sha-256',
         '--pwfile', pwfile, '--no-locale', '-E', 'UTF8'], env)
    pwfile.unlink()

    with socket.socket() as available:
        available.bind(('127.0.0.1', 0))
        port = str(available.getsockname()[1])

    # If another listener wins the port race, our postmaster cannot reach ready.
    args = [tools['postgres'], '-D', data, '-h', '127.0.0.1', '-p', port,
            '-c', 'unix_socket_directories=']

    with (home / 'pg.log').open('w+') as log:
        pg = subprocess.Popen(args, cwd=home, env=env, stdin=subprocess.DEVNULL, stdout=log,
                              stderr=subprocess.STDOUT, start_new_session=True)

        try:
            for _ in range(150):
                check_cancel()

                if pg.poll() is not None:
                    raise SafeRefusal('owned postmaster exited during startup')

                if (data / 'postmaster.pid').exists():
                    lines = (data / 'postmaster.pid').read_text().splitlines()

                    if len(lines) >= 8 and lines[0] == str(pg.pid) and lines[7].strip() == 'ready':
                        break

                time.sleep(0.1)
            else:
                raise SafeRefusal('owned postmaster did not become ready within 15 seconds')

            yield database_urls(env, tools, data, port, user, password)
        finally:
            stop_postmaster(pg)
            marker.unlink()


def case_inventory(files, env=None):
    """None: all registrations permitted; list: only these exact case names (possibly none)."""
    result = subprocess.run(['node', 'tools/ci/cases.mjs'], cwd=ROOT, env=env,
                            input=json.dumps(sorted(files)), text=True, stdout=subprocess.PIPE,
                            timeout=60, check=True)
    cases = json.loads(result.stdout)
    expected = {path for path in files if path.endswith(('.test.ts', '.test.mjs'))}

    if set(cases) != expected:
        raise SafeRefusal('incomplete Node case inventory')

    return cases


def case_batches(files, cases):
    """A name filter is process-wide: never share one mixed file's filter with another file."""
    whole = [path for path in files if cases[path] is None]

    if whole:
        yield whole, []

    for path in files:
        names = cases[path]

        if names is not None:
            if not names:
                raise SafeRefusal('attempt to execute an excluded suite')

            yield [path], names


def case_args(names):
    if not names:
        return []

    # Escape JavaScript RegExp metacharacters, not Python's larger re.escape set.
    escaped = [re.sub(r'([\\^$.*+?()\[\]{}|])', r'\\\1', name) for name in names]
    return ['--test-name-pattern=^(?:' + '|'.join(escaped) + ')$']


def check_tap(report, names=()):

    # Node does not count skipped suites as skipped tests. Inspect result records at
    # every nesting level, not diagnostic comments or just the last summary block.
    result = re.compile(rb'^\s*(?:not )?ok\b', re.I)
    directive = re.compile(rb'\s#\s*(?:skip|todo)\b', re.I)
    line_limit = 64 * 1024
    size = report.stat().st_size

    if size > 64 * 1024 * 1024:
        raise SafeRefusal('Node report exceeded 64 MiB')

    expected = sorted(names)
    observed = []

    with report.open('rb') as stream:
        remaining = size

        while remaining:
            line = stream.readline(min(line_limit + 1, remaining))

            if not line:
                raise SafeRefusal('Node report truncated during verification')

            remaining -= len(line)

            if len(line) > line_limit:
                raise SafeRefusal('Node report line exceeded 64 KiB')

            if result.match(line) and directive.search(line):
                raise SafeRefusal('Node result contains a skipped or todo directive')

            if expected and (passed := re.fullmatch(rb'ok \d+ - (.*)\n', line)):
                observed.append(passed[1].decode())

        if stream.read(1):
            raise SafeRefusal('Node report grew during verification')

        stream.seek(max(0, size - 2048))
        tail = stream.read(2048).decode(errors='replace')

    counts = re.search(r'\n# tests ([1-9]\d*)\n# suites \d+\n# pass (\d+)\n# fail 0\n'
                       r'# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms [\d.]+\s*\Z', tail)

    if not counts or counts[1] != counts[2]:
        raise SafeRefusal('incomplete Node suite or non-passing, skipped or todo tests')

    if expected and (sorted(observed) != expected or int(counts[1]) != len(expected)):
        raise SafeRefusal('filtered Node results do not match selected cases')

    print(f'Node summary verified: {counts[1]} passed, zero failures/skips/todos.')


def check_pytest(report, contract_suite=False):
    if report.stat().st_size > 4 * 1024 * 1024:
        raise SafeRefusal('Python report exceeded 4 MiB')

    root = ElementTree.parse(report).getroot()
    cases = root.findall('./testsuite/testcase')

    expected = 'test_redirected_mint_rollback[mutant]'
    matched = 0

    for case in cases:
        skipped = case.find('skipped')

        if case.find('error') is not None or case.find('failure') is not None:
            raise SafeRefusal('failed Python case')

        if skipped is None:
            continue

        if not (contract_suite
                and case.get('classname') == 'contracts.tests.test_controller_machine'
                and case.get('name') == expected and skipped.get('type') == 'pytest.xfail'
                and skipped.get('message') == 'redirected mint consumed its reference'):
            raise SafeRefusal('unexpected skipped Python case')

        matched += 1

    if not cases or matched != int(contract_suite):
        raise SafeRefusal('incomplete Python suite or missing expected mutation result')


def npm_install_env(env):

    # Only npm ci gets this optional download store; never forward ambient npm config.
    raw = os.environ.get('CI_NPM_CACHE')

    if raw is None:
        return env

    path = Path(raw)

    if (not path.is_absolute() or path.resolve() != path or path.is_relative_to(ROOT)
            or ROOT.is_relative_to(path) or not path.is_dir()):
        raise SafeRefusal('CI_NPM_CACHE must be a canonical directory outside the checkout')

    stat = path.stat()

    if stat.st_uid != os.getuid() or stat.st_mode & 0o077:
        raise SafeRefusal('CI_NPM_CACHE must be owned and private')

    return dict(env, npm_config_cache=str(path))


def dependencies(env):
    if run(['git', 'status', '--porcelain', '--ignored'], env, capture=True):
        raise SafeRefusal('use a clean disposable checkout, including ignored files')

    print('Revision:', run(['git', 'rev-parse', 'HEAD'], env, capture=True), flush=True)

    for argv, expected in [(['node', '-v'], 'v24.16.0'), (['uv', '--version'], 'uv 0.13.4'),
                           (['python3.12', '-V'], 'Python 3.12.12')]:
        if run(argv, env, capture=True).split(' (')[0] != expected:
            raise SafeRefusal(f'required tool: {expected}')

    run(['npm', 'ci', '--no-audit', '--no-fund'], npm_install_env(env), 240, label='npm ci')
    run(['uv', 'sync', '--locked', '--python', 'python3.12'], env, 300, label='uv sync')
    run(['node_modules/.bin/playwright', 'install', 'chromium'], env, 300, label='chromium install')
    compose = run(['docker-compose', 'version', '--short'], env, capture=True)

    if compose.removeprefix('v') != '2.40.3':
        raise SafeRefusal('required tool: Docker Compose 2.40.3 (render only)')


# Every TypeScript project, by gate name and tsconfig directory or file. check.py gives each its
# own incremental lane and typechecks() below runs each. A tracked tsconfig.json in neither this
# map nor UNTYPED fails both gates, so a new project cannot go unchecked.
TYPESCRIPT_PROJECTS = {
    'root': '.',
    'integration': 'integration',
    'web': 'web',
    'deploy': 'deploy',
    'fee-amm': 'tools/fee-amm',
    'fee-amm-browser': 'tools/fee-amm/browser',
    'local-journey': 'tools/local-journey',
    'passkey-browser': 'tools/passkey-browser',
    'performance': 'tools/performance',
    'hosted-journey': 'tools/hosted-journey',
    'hosted-recovery': 'tools/hosted-journey/recovery',
    'demo-management': 'integration/demo-management',
    'pool-funding': 'integration/pool-funding',
    'recovery-bridge': 'integration/recovery-bridge',
    'recovery-grants': 'integration/recovery-grants',
    'recovery-identity': 'integration/recovery-identity',
    'recovery-kms': 'integration/recovery-kms',
    'recovery-mail': 'integration/recovery-mail',
    'recovery-promotion': 'integration/recovery-promotion',
    'recovery-promotion-service': 'integration/recovery-promotion-service',
    'recovery-protocol': 'integration/recovery-protocol',
    'recovery-relay': 'integration/recovery-relay',
    'recovery-runtime': 'integration/recovery-runtime',
    'recovery-service': 'integration/recovery-service',
    'recovery-store': 'integration/recovery-store',
    'recovery-ui': 'integration/recovery-ui',
    'recovery-folders': 'tools/ci/tsconfig.recovery-folders.json',
}

# Projects the gates do not typecheck yet, each with the defect that keeps it out. Fix the
# defect, then move the project into TYPESCRIPT_PROJECTS.
UNTYPED = {}


def untyped_projects(files):
    """Tracked tsconfig.json directories that neither gate typechecks nor excuses."""

    registered = set(TYPESCRIPT_PROJECTS.values())
    assert len(registered) == len(TYPESCRIPT_PROJECTS), 'a project is registered twice'
    assert registered.isdisjoint(UNTYPED), 'a project is both typechecked and excused'
    found = {path.rpartition('/')[0] or '.' for path in files
             if path.rpartition('/')[2] == 'tsconfig.json'}
    return sorted(found - registered - set(UNTYPED))


def typechecks(env, hosted):
    tracked = set(run(['git', 'ls-files', '-z'], env, capture=True).split('\0')) - {''}
    untyped = untyped_projects(tracked)

    if untyped:
        raise SafeRefusal('unregistered TypeScript project: ' + ', '.join(untyped))

    if hosted:
        for config in ('tsconfig.json', 'integration/tsconfig.json'):
            run(['bun', 'check', '--project', config], env, 180, label=f'bun check {config}')

    # npm run typecheck runs these same projects in one process; each gets its own budget here.
    for project in TYPESCRIPT_PROJECTS.values():
        args = [] if project == '.' else ['-p', project]
        run(['node_modules/.bin/tsc', *args, '--noEmit'], env, 180, label=f'{project} typecheck')


def web_checks(env):
    run(['npm', 'run', 'build'], env, 120, label='web build')
    run(['node', '--import', 'tsx', 'web/tests/history.chromium.ts'], env, 120, label='history')
    run(['node_modules/.bin/playwright', 'test', '-c', 'web/tests/design-e2e/playwright.config.ts',
         '--project=desktop', '--project=phone', '--reporter=line'], env, 240,
        label='wallet redesign')
    run(['.venv/bin/python', '-I', 'deploy/observability/tests/compose.py', 'docker-compose'], env)
    run(['sh', 'tools/fee-amm/browser/run.sh'], env, 150, label='fee browser')
    run(['node', 'tools/passkey-browser/run.mjs'], env, 240, label='passkey browser')


def python_checks(home, env):
    for suite in ('contracts/tests',):
        python_report = home / (Path(suite).stem + '.xml')
        run(['.venv/bin/python', '-m', 'pytest', '-p', 'tools.ci.pytest_policy', '-ra',
             '--strict-markers', '-o', 'xfail_strict=1', f'--junitxml={python_report}', suite],
            env, 480, label=suite)
        check_pytest(python_report, contract_suite=suite == 'contracts/tests')
        python_report.unlink()


def node_inventory(env):
    print('deploy/sql.test.ts: native ACL checks only in the DEMOUSD_DISPOSABLE_PG Docker lane.\n'
          'Process death and recovery are simulated (sim/): no DB crash, restore, failover, RPO '
          'or RTO evidence.', flush=True)

    # Split the root suite by storage contract so each lane has its own required summary.
    tracked = run(['git', 'ls-files', '-z'], env, capture=True).split('\0')
    cases = case_inventory(set(tracked) - {''}, env)
    files = [path for path, names in cases.items() if names != []]
    database = [f for f in files if f.endswith('.database.test.ts')]
    recovery = [f for f in files if f.startswith('tests/recovery/')]
    other = sorted(set(files) - set(database) - set(recovery))

    for required in ('db/transaction.database.test.ts',):
        if required not in files:
            raise SafeRefusal(f'missing required test file: {required}')

    groups = dict(database=database, recovery=recovery, other=other)

    # The recovery group is empty since its tests moved into the simulation (sim/).
    if (not (database and other) or len(files) != len(set(files))
            or sum(map(len, groups.values())) != len(files)):
        raise SafeRefusal('empty or overlapping Node inventory')

    return groups, cases


def node_group(home, env, name, files, slots=1, measure=False, names=()):
    if not files:
        raise SafeRefusal('empty Node file list; refusing implicit test discovery')

    print(f'Node group {name}: files={len(files)} file_slots={slots}', flush=True)
    report = home / f'{name}.tap'
    junit = home / f'{name}-file-times.xml'
    timing_args = ['--test-reporter=./tools/ci/file-times.mjs',
                   f'--test-reporter-destination={junit}'] if measure else []
    run(['node', '--import', 'tsx', '--test', f'--test-concurrency={slots}', *case_args(names),
         *timing_args,
         '--test-reporter=spec', '--test-reporter-destination=stdout', '--test-reporter=tap',
         f'--test-reporter-destination={report}', *files], env, 600, label=f'node {name}')
    check_tap(report, names)
    report.unlink()

    if measure:
        times = scheduling.measured_seconds(junit, files)

        if times:
            print('Node measured seconds: ' + json.dumps(times, sort_keys=True), flush=True)
        else:
            print(f'No complete per-file timings for {name}', flush=True)

        junit.unlink(missing_ok=True)


def scheduled_group(home, env, name, files, slots, times, measure):
    shards = scheduling.balanced_pair(files, times) if slots == 2 else None

    if shards is None:
        node_group(home, env, name, files, slots, measure)
        return

    def worker(index):
        return lambda: node_group(home, env, f'{name}-{index + 1}', shards[index], 1, measure)

    joined_workers({'shard 1': worker(0), 'shard 2': worker(1)}, {'shard 1', 'shard 2'})


REQUIRED_LANES = frozenset({'lint', 'types', 'recovery', 'node', 'web', 'python'})


def run_lanes(lanes):
    joined_workers(lanes, REQUIRED_LANES)


def joined_workers(lanes, required):
    if lanes.keys() != required:
        raise SafeRefusal('incomplete lane plan')

    abort = lane_abort.get() or threading.Event()

    def execute(name):
        token = lane_abort.set(abort)

        try:
            with timed(f'lane {name}'):
                check_cancel()
                lanes[name]()
                check_cancel()
        except Exception as error:
            abort.set()

            # Keep cancellation distinct from the actionable failure in the originating lane.
            reason = ('sibling failed' if isinstance(error, LaneAborted) else
                      signal.Signals(cancel_signal).name if cancel_signal is not None else
                      public_reason(error))
            print(f'FAIL lane {name}: {reason}', file=sys.stderr, flush=True)
            return reason
        finally:
            lane_abort.reset(token)

        return None

    failures = []

    with ThreadPoolExecutor(max_workers=len(required)) as pool:
        futures = {pool.submit(execute, name): name for name in lanes}
        completed = set()

        for future in as_completed(futures):
            name = futures[future]
            reason = future.result()

            if reason is not None:
                failures.append(f'{name}: {reason}')

            completed.add(name)

    if completed != required:
        raise SafeRefusal('missing lane completion')

    if failures:
        raise SafeRefusal('failed lanes: ' + '; '.join(sorted(failures)))


def all_checks(home, env, test_env, hosted=None, omitted=None):
    groups, cases = node_inventory(env)
    measure = omitted is not None and scheduling.profile_host()
    times = (scheduling.load_profile(path for group in groups.values() for path in group)
             if measure else {})

    if omitted and omitted.issubset(groups['other']):
        groups['other'] = [path for path in groups['other'] if path not in omitted]

    print(f'Node inventory: {len(groups["database"])} database, {len(groups["recovery"])} '
          f'recovery, {len(groups["other"])} other; measured profile={bool(times)}', flush=True)
    recovery_home = home / 'recovery'
    recovery_home.mkdir(mode=0o700)

    # Recovery uses only demousd_recovery, private schemas and mkdtemp worker journals.
    # Only the database/other Node lane receives the app database.
    recovery_env = dict(env, HOME=str(recovery_home), TMPDIR=str(recovery_home),
                        RECOVERY_DATABASE_URL=test_env['RECOVERY_DATABASE_URL'])
    app_env = dict(env, DATABASE_URL=test_env['DATABASE_URL'])

    recovery_done = threading.Event()

    def recovery():
        if groups['recovery']:
            for batch, names in case_batches(groups['recovery'], cases):
                node_group(recovery_home, recovery_env, 'recovery', batch, 1, measure, names)

        recovery_done.set()

    def lint():
        run(['bun' if hosted else 'npm', 'run', 'lint'], env, 120, label='lint')

        if hosted:
            hosted.format_check(env)

    def app_node():
        for name in ('database', 'other'):

            # Reuse the second file slot only after the recovery group was cleaned up and verified.
            slots = 2 if recovery_done.is_set() else 1
            files = groups[name]

            for batch, names in case_batches(files, cases):
                if names:
                    node_group(home, app_env, name, batch, slots, measure, names)
                    continue

                if name == 'other' and hosted:
                    reports = home / 'compatibility'
                    reports.mkdir(mode=0o700)
                    batch = hosted.other_files(reports, env, app_env, batch, slots)

                scheduled_group(home, app_env, name, batch, slots, times, measure)

    run_lanes(dict(recovery=recovery, node=app_node, python=lambda: python_checks(home, env),
                   web=lambda: web_checks(env), lint=lint, types=lambda: typechecks(env, hosted)))


def main(hosted_plan=None, required_plan=None):
    if len(sys.argv) != 1:
        raise SafeRefusal('no external target or gate selection is accepted')

    os.umask(0o077)

    with scratch_directory() as home:
        env = environment(home)
        tools = pg_tools(env)  # First gate; before installs, connections or tests.
        hosted = hosted_plan(env) if hosted_plan else None
        omitted = required_plan(env) if required_plan else None
        dependencies(env)

        with cluster(home, env, tools) as test_env:
            all_checks(home, env, test_env, hosted, omitted)

    check_cancel()
    print('PASS: non-cloud fixtures only. Separate REQUIRED host lane: '
          'deploy/test-schema (postgres:18.7-trixie); not run by this gate.')


def entry(hosted_plan=None, required_plan=None):

    # Keep children waitable even when launched by a caller that ignores SIGCHLD.
    signal.signal(signal.SIGCHLD, signal.SIG_DFL)

    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, request_cancel)

    try:
        with timed('total gate'):
            main(hosted_plan, required_plan)
    except (Exception, KeyboardInterrupt) as error:
        sys.exit(f'Non-cloud gate refused: {public_reason(error)}')


if __name__ == '__main__':
    entry()
