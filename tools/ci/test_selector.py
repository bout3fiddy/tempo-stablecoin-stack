"""Integration: real push plans, child argv, Node TAP, fault propagation and pass-cache recovery,
coverage of every tracked file, the deployment lanes' routing and image contexts, and an aborted
lane's whole process tree, through a real Playwright web server.

Run with the project venv: python -m pytest -p tools.ci.pytest_policy tools/ci/test_selector.py.
Only the two permitted payment properties execute, and Docker builds the app image twice (the
negative control). PostgreSQL and the sweep are planned, not run.
"""

from argparse import Namespace
from contextlib import ExitStack, nullcontext, suppress
import fcntl
import os
from pathlib import Path
import posixpath
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import check  # noqa: E402

REVIEW = 'web/payments/review.test.ts'
HISTORY = 'web/payments/history.test.ts'
MIXED = {
    REVIEW: 'every unit survives display → reviewed signing input → finalized receipt',
    HISTORY: 'paging reaches every older record exactly once and ends explicitly',
}


def mixed_children(plan, home):
    home.mkdir()
    mixed = {}
    entries = []

    lanes, file_slots, browser_workers = check.worker_limits()
    assert 1 <= lanes <= 2 and 1 <= browser_workers <= file_slots <= 8

    lanes = check.lanes_for(plan, home, {})

    # Planned, never run: remove each lane's private socket directory now.
    for lane in lanes:
        if lane.name.startswith('node ') or lane.name in check.DEPLOY:
            lane.cleanup()

    for lane in lanes:
        for step in lane.steps:
            argv, _, _, verify = step

            for arg in argv:
                if arg.startswith('--test-concurrency='):
                    assert 1 <= int(arg.split('=')[1]) <= file_slots

                if arg.startswith('--workers='):
                    assert int(arg.split('=')[1]) == browser_workers

            if '--test' in argv:
                entries.extend(arg for arg in argv if arg.endswith(('.test.ts', '.test.mjs')))

            for path, title in MIXED.items():
                if path not in argv:
                    continue

                assert path not in mixed and argv[-1] == path
                assert [arg for arg in argv if arg.endswith('.test.ts')] == [path]
                assert f'--test-name-pattern=^(?:{title})$' in argv
                assert verify and plan.keys['node', path] in lane.proves
                mixed[path] = step

    assert sorted(entries) == sorted(path for group in plan.node.values() for path in group)
    assert len(set(entries)) == len(entries)
    return mixed


def verify_plans(files, scratch):
    full = check.push_plan(files, set(), all_checks=True)
    assert full.full and full.reason == '--all' and full.needs_postgres
    assert full.simulation == ['simulation'] and full.python == list(check.PYTHON)
    assert full.static == [*check.STATIC, *check.TYPECHECKS] and full.browser == list(check.BROWSER)
    assert 'db/transaction.database.test.ts' in full.node['database']
    assert 'sim/ledger/sponsored.database.test.ts' in full.node['sim']
    assert 'integration/entry.test.ts' in full.node['other']
    assert {p for group in full.node.values() for p in group} == {
        p for p, names in full.cases.items() if names != []
    }
    assert set(mixed_children(full, scratch / 'full')) == MIXED.keys()

    assert full.deploy == list(check.DEPLOY)
    assert full.tla == list(check.TLA)

    for changed in ({'package.json'}, None):
        fallback = check.push_plan(files, changed)
        assert fallback.full and fallback.node == full.node and fallback.cases == full.cases

    # A deleted file selects only what still names it (this suite does) and the static checks.
    gone = check.push_plan(files, {'gone/source.ts'})
    assert not gone.full and gone.python == ['tools/ci'] and not gone.untested
    assert gone.size() == len(gone.static) + 1

    affected = check.push_plan(files, {'shared/protocol/intent.ts'})
    assert not affected.full and affected.needs_postgres and affected.simulation

    # The recovery rehearsal reads the release's migration SQL, receipts and first-run claim as
    # text: a change to one selects it, a change to what first-run.ts merely imports does not.
    assert full.rehearsal == list(check.REHEARSAL)

    for path, selected in (('server/main/first-run.ts', True), ('server/links/schema.ts', True),
                           ('deploy/runtime/ledger.ts', True), ('server/storage/outbox.ts', True),
                           ('ops/s3-recovery/postgres.py', True),
                           ('server/payments/operations.ts', False)):
        plan = check.push_plan(files, {path})
        assert not plan.full and (plan.rehearsal == list(check.REHEARSAL)) == selected, path
    assert REVIEW in mixed_children(affected, scratch / 'affected')
    sweep = check.push_plan(files, set(), sweep=True)
    assert sweep.sweep and sweep.needs_postgres and sweep.simulation
    assert set(mixed_children(sweep, scratch / 'sweep')) == MIXED.keys()

    # Exercise the actual children, only after verifying their command lines.
    home = scratch / 'children'

    children = mixed_children(full, home)
    env = check.test_environment(home, full)

    with (home / 'mixed.log').open('w') as log:
        for argv, overrides, deadline, verify in children.values():
            check.execute(argv, dict(env, **overrides), log, deadline)
            verify()

    # Node can exit zero with just a file-level pass when no case matched. The verifier for
    # the actual selected child must refuse that report, not cache it as a property pass.
    argv, overrides, deadline, verify = children[REVIEW]
    absent = ['--test-name-pattern=^(?!)$' if arg.startswith('--test-name-pattern=') else arg
              for arg in argv]

    with (home / 'no-match.log').open('w') as log:
        check.execute(absent, dict(env, **overrides), log, deadline)

    try:
        verify()
    except check.gate.SafeRefusal:
        pass
    else:
        raise AssertionError('Node counted a file with no matching cases as a pass')


def verify_failure_and_cache(files, root):
    """Private copy of the real reviewed-signing property. A data input can fail it alone."""
    source = check.ROOT
    read = lambda path: (source / path).read_text(errors='replace')  # noqa: E731
    graph, _ = check.build_graph(files, read)
    inputs = check.closure({REVIEW}, graph) | {
        'package.json', 'package-lock.json', 'tools/ci/cases.mjs',
    }

    for path in inputs:
        target = root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source / path, target)

    (root / 'node_modules').symlink_to(source / 'node_modules', target_is_directory=True)
    property_file = root / REVIEW
    data = 'fixture/expected.txt'
    (root / 'fixture').mkdir()
    inputs.add(data)
    original = property_file.read_text()
    needle = 'assert.equal(op.receipt?.units, n)'
    assert original.count(needle) == 1
    instrumented = "import { readFileSync } from 'node:fs'\n" + original.replace(
        needle, needle + "\n      assert.equal(readFileSync('fixture/expected.txt', "
        "'utf8'), 'settled')")
    property_file.write_text(instrumented)
    args = Namespace(all=False, no_cache=False, dry_run=False, sweep=False)

    with ExitStack() as contexts:
        for module, key, value in ((check, 'ROOT', root), (check.gate, 'ROOT', root),
                                   (check, 'CACHE', root / 'cache'), (tempfile, 'tempdir', root)):
            contexts.enter_context(patch.object(module, key, value))

        for value, status in [('wrong', 1), ('settled', 0)]:
            (root / data).write_text(value)
            plan = check.push_plan(inputs, {data})
            assert plan.node == {'other': [REVIEW]} and plan.cases[REVIEW] == [MIXED[REVIEW]]

            # Exercise the Node-only plan through the push orchestrator. The selector's own
            # Python regression also reads these files; do not recursively invoke it here.
            plan = check.Plan('filtered Node integration', node=plan.node, cases=plan.cases,
                              keys=plan.keys, static=[])
            assert not plan.needs_postgres and mixed_children(plan, root / value).keys() == {REVIEW}
            key = plan.keys['node', REVIEW]

            # A real invocation starts with a fresh process cancellation token.
            with patch.object(check, 'abort', threading.Event()):
                assert check.run_plan(plan, None, args) == status

            assert (key in check.load_passes()) == (status == 0)

        cached = check.push_plan(inputs, {data})
        cached = check.Plan('warm Node integration', node=cached.node, cases=cached.cases,
                            keys=cached.keys, static=[])
        assert check.run_plan(cached, None, args) == 0
        assert not cached.node and cached.cached == 1

        # Classification is a shared cache input, even if app and test bytes are unchanged.
        with (root / 'tools/ci/cases.mjs').open('a') as policy:
            policy.write('\n// selector revision\n')

        fresh = check.push_plan(inputs, {data})
        check.drop_cached(fresh, check.load_passes())
        assert fresh.node == {'other': [REVIEW]} and fresh.cached == 0

        # Rename an existing isolated example: unknown cases fail planning, never execute.
        property_file.write_text(instrumented.replace('tampered quote or calldata', 'unknown case'))

        try:
            check.push_plan(inputs, {data})
        except subprocess.CalledProcessError as error:
            assert error.cmd == ['node', 'tools/ci/cases.mjs']
        else:
            raise AssertionError('unclassified case accepted')


def test_push_admission_and_deadline(tmp_path, capsys):
    """A failed exclusive child must not launch its siblings or borrow an earlier cache pass."""

    files = set(check.git('ls-files', '-z').split('\0')) - {''}
    full = check.push_plan(files, {'package.json'})
    assert full.full and full.simulation == ['simulation']
    key = full.keys['simulation', 'simulation']
    args = Namespace(all=False, no_cache=True, sweep=False, dry_run=False)
    keys = {lane: full.keys[lane] for lane in (('simulation', 'simulation'), ('static', 'lint'),
                                               ('static', 'determinism'))}

    def selected():
        return check.Plan('admission integration', static=['lint', 'determinism'],
                          simulation=full.simulation, keys=keys)

    # Use the real lane command and untouched push budget. Force its supervisor's deadline
    # at launch, before it needs a server. The normal complete PostgreSQL run is a host gate.
    execute = check.execute
    started = []

    def expire_simulation(argv, env, log, seconds):
        started.append(argv)

        if 'sim/lane.ts' in argv:
            assert argv[-4:] == ['--key', key, '--budget', '5'] and seconds == 250
            seconds = 0

        execute(argv, env, log, seconds)

    # Never resolve a hostname, even if the child runs before the supervisor can signal it.
    urls = {'DATABASE_URL': f'postgresql:///demousd_test?host={tmp_path}'}

    with (patch.object(check, 'CACHE', tmp_path / 'cache'),
          patch.object(tempfile, 'tempdir', tmp_path),
          patch.object(check, 'abort', threading.Event()),
          patch.object(check, 'postgres', return_value=nullcontext(urls)),
          patch.object(check, 'execute', expire_simulation)):
        check.save_passes({key})

        # A concurrent holder owns the whole run, not just the final JSON replacement.
        with (check.CACHE / 'gate.lock').open('a') as holder:
            fcntl.flock(holder, fcntl.LOCK_EX | fcntl.LOCK_NB)
            assert check.run_plan(selected(), None, args) == 1
            assert not started and check.load_passes() == {key}

        assert check.run_plan(selected(), None, args) == 1
        assert len(started) == 1 and 'sim/lane.ts' in started[0]
        assert 'FAIL  simulation: deadline 0s' in capsys.readouterr().out
        log, = tmp_path.glob('demousd-check-*/simulation.log')
        assert log.read_text().splitlines()[0] == 'command: ' + ' '.join(started[0])
        assert not check.load_passes()
        retry = selected()
        check.drop_cached(retry, check.load_passes())
        assert retry.simulation == ['simulation'] and retry.static == ['lint', 'determinism']


def verify_coverage(files):
    """Every tracked file is read by a check or excused with its reason, and every excuse names
    a tracked file no check reads: an excuse that outlived its reason would hide a real check."""
    plan = check.push_plan(files, set(files))
    assert not plan.untested, plan.untested
    assert {path for path, _ in plan.excused} == set(check.excuses())


def verify_routing(files, capsys, scratch):
    """The routing reproductions, on this tree. Its runs use a private pass cache
    and lock: the gate running this suite holds the real one."""
    with patch.object(check, 'CACHE', scratch / 'cache'):
        routing(files, capsys)


def routing(files, capsys):

    # 4dc4b65 changed .dockerignore: every key changed, 134 Node files and the wallet UI suite
    # reran, and nothing built the image. A deployment file selects the lanes that run it.
    for path, lanes in (('.dockerignore', {'image app', 'first-run package'}),
                        ('Dockerfile', {'image app', 'first-run package'}),
                        ('local/Dockerfile.dockerignore', {'image local'}),
                        ('local/compose.yaml', {'local compose'}),
                        ('deploy/compose', {'first-run package'}),
                        ('deploy/proxy.conf', {'proxy config'}),
                        ('infra/hosted-staging/terraform/main.tf', {'terraform staging'}),
                        ('deploy/observability/terraform/main.tf', {'terraform observability'}),
                        # The tests cd to the root, then run ./deploy.sh; it sources the operator
                        # and names its scripts as $REPO/..., and they reach the recovery image.
                        ('deploy.sh', {'recovery deploy', 'recovery wallet start'}),
                        ('deploy/recovery/check-ses', {'recovery deploy'}),
                        ('Dockerfile.recovery', {'image recovery', 'recovery bridge image',
                                                 'recovery deploy'}),
                        ('deploy/recovery/edge.Caddyfile', {'recovery proxy'}),
                        ('server/recovery-store/migrate.sh', {'recovery deploy'})):
        plan = check.push_plan(files, {path})
        assert not plan.full and not plan.untested and not plan.browser, (path, plan.browser)
        assert lanes <= set(plan.deploy), (path, plan.deploy)

    # Changing an unrelated TLA+ spec selects only tla models (no Postgres or lint).
    tla_plan = check.push_plan(files, {'tla/outflow/OutflowPauseRecovery.tla'})
    assert not tla_plan.full and not tla_plan.untested and not tla_plan.static
    assert not tla_plan.needs_postgres and not tla_plan.browser and not tla_plan.deploy
    assert tla_plan.tla == ['tla models']

    # Changing the trace validation spec or DST trace emitter selects tla trace validation + Postgres.
    trace_plan = check.push_plan(files, {'tla/trace/MintRedemptionAccountingTrace.tla'})
    assert not trace_plan.full and not trace_plan.untested
    assert trace_plan.needs_postgres and set(trace_plan.tla) == set(check.TLA)
    emitter_plan = check.push_plan(files, {'sim/trace/accounting.ts'})
    assert not emitter_plan.full and not emitter_plan.untested
    assert emitter_plan.needs_postgres and 'tla trace validation' in emitter_plan.tla

    # Changing the wallet redesign spec selects only the wallet redesign lane (plus static checks),
    # and an orphaned Playwright spec under web/tests/ must fail as UNTESTED.
    redesign_plan = check.push_plan(files, {'web/tests/design-e2e/redesign.spec.ts'})
    assert not redesign_plan.full and not redesign_plan.untested
    assert redesign_plan.browser == ['wallet redesign']

    orphan_spec = posixpath.join('web', 'tests', 'orphan-e2e', 'orphan.spec.ts')
    orphan_text = {orphan_spec: "import { test } from '@playwright/test'\n"}
    orphan_read = lambda path: orphan_text.get(path) or (check.ROOT / path).read_text(  # noqa: E731
        errors='replace')
    orphan_graph, orphan_dirs = check.build_graph(files | {orphan_spec}, orphan_read)
    orphan_plan = check.select({orphan_spec}, files | {orphan_spec}, orphan_graph, orphan_dirs,
                               check.inventory(files), orphan_read)
    assert orphan_plan.untested == [(orphan_spec, 'no check reads it')]
    assert not orphan_plan.browser

    # Shipping server code ships both images: each rebuilds over its new context.
    assert {'image app', 'image local'} <= set(check.push_plan(files, {'server/main/index.ts'})
                                                .deploy)

    # a61ac81, 8f37776 and 0551242 changed scripts no entry reached: the gate printed that, then
    # passed on cached keys. Such a file now fails planning, and nothing runs.
    script = posixpath.join('deploy', 'unregistered')  # quoted, this suite would read it
    text = {script: '#!/usr/bin/env bash\nbash deploy/compose config\n'}

    def read(path):
        return text.get(path) or (check.ROOT / path).read_text(errors='replace')

    graph, directories = check.build_graph(files | {script}, read)
    assert 'deploy/compose' in graph[script]
    plan = check.select({script}, files | {script}, graph, directories, check.inventory(files),
                        read)
    # deploy.sh ships the deploy directory, so the checks that read it are selected; the
    # refusal comes first and none of them runs.
    assert plan.untested == [(script, 'no check reads it')]
    args = Namespace(all=False, no_cache=False, dry_run=False, sweep=False)
    capsys.readouterr()
    assert check.run_plan(plan, None, args) == 1
    out = capsys.readouterr().out
    assert f'UNTESTED  {script}' in out and 'check FAILED' in out and ' ok ' not in out

    # An excused file passes, and says on every such push that it was not tested. (Chosen, not
    # quoted: a path this suite names is one this suite reads. An excused host script that
    # deploy.sh names selects the checks that read deploy.sh, so take one nothing names.)
    plans = ((path, check.push_plan(files, {path})) for path in sorted(check.excuses()))
    waived, plan = next((path, plan) for path, plan in plans if not plan.size())
    assert plan.excused and not plan.untested
    assert check.run_plan(plan, None, args) == 0
    out = capsys.readouterr().out
    assert f'not tested here: {waived}' in out and 'nothing run' in out

    # Checks skipped because they passed on these exact inputs are counted, never called a run.
    plan = check.push_plan(files, {'deploy/proxy.conf'})
    total = plan.size()

    with patch.object(check, 'load_passes', lambda: set(plan.keys.values())):
        assert check.run_plan(plan, None, args) == 0

    out = capsys.readouterr().out
    assert f'nothing run: all {total} selected checks passed before on these exact inputs' in out


def verify_image_context(files, scratch):
    """Each image lane keys on exactly the tracked files Docker sends as its build context: a
    recipe that copies the whole context out, with the image's own ignore file."""
    read = lambda path: (check.ROOT / path).read_text(errors='replace')  # noqa: E731

    for name in check.IMAGES:
        dockerfile = check.DEPLOY[name][0]
        ignore = next(path for path in (dockerfile + '.dockerignore', '.dockerignore')
                      if path in files)
        recipe = scratch / name.replace(' ', '-')
        recipe.mkdir(parents=True)
        (recipe / 'Dockerfile').write_text('FROM scratch\nCOPY . /\n')

        if ignore != '.dockerignore':
            shutil.copyfile(check.ROOT / ignore, recipe / 'Dockerfile.dockerignore')

        sent = recipe / 'context'
        env = dict(os.environ, DOCKER_CONFIG=check.docker_config(recipe))
        subprocess.run([*check.DOCKER, 'buildx', 'build', '--quiet', '--output',
                        f'type=local,dest={sent}', '-f', str(recipe / 'Dockerfile'), '.'],
                       cwd=check.ROOT, env=env, check=True, capture_output=True)
        context = {str(path.relative_to(sent)) for path in sent.rglob('*') if path.is_file()}
        recipe_files = {dockerfile, ignore}
        keyed = check.image_inputs(name, files, read)
        assert keyed - recipe_files == context & files - recipe_files, name
        assert len(context & files) > 100, name


def verify_image_lane(files, root):
    """Negative control: the app image lane fails when its context loses a module the image
    imports (the timing.sql class), and passes on the same copy before that."""
    source = check.ROOT
    read = lambda path: (source / path).read_text(errors='replace')  # noqa: E731
    inputs = check.image_inputs('image app', files, read) | {'package.json', 'package-lock.json'}

    for path in inputs:
        (root / path).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source / path, root / path)

    (root / 'node_modules').symlink_to(source / 'node_modules', target_is_directory=True)
    args = Namespace(all=False, no_cache=True, dry_run=False, sweep=False)

    with ExitStack() as contexts:
        for module, key, value in ((check, 'ROOT', root), (check.gate, 'ROOT', root),
                                   (check, 'CACHE', root / 'cache'), (tempfile, 'tempdir', root)):
            contexts.enter_context(patch.object(module, key, value))

        for status in (0, 1):
            if status:
                with (root / '.dockerignore').open('a') as ignore:
                    ignore.write('server/main/protected.ts\n')

            plan = check.Plan('image lane', deploy=['image app'], static=[])
            check.attach_keys(plan, inputs, {}, {})

            with patch.object(check, 'abort', threading.Event()):
                assert check.run_plan(plan, None, args) == status


def verify_abort_reaps(root):
    """An aborted lane takes its whole process tree with it. Playwright starts each web server
    (every UI suite has one) in a session of its own, which a kill of the lane's group missed."""
    root.mkdir()
    (root / 'node_modules').symlink_to(check.ROOT / 'node_modules', target_is_directory=True)

    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        port = probe.getsockname()[1]

    (root / 'server.mjs').write_text(
        "import { createServer } from 'node:http'\n"
        "import { writeFileSync } from 'node:fs'\n"
        f"createServer((_, reply) => reply.end('up')).listen({port}, '127.0.0.1', () =>\n"
        "  writeFileSync('server.pid', String(process.pid)))\n")
    (root / 'hold.spec.mjs').write_text(
        "import { test } from '@playwright/test'\n"
        "test('hold', async () => { await new Promise(() => {}) })\n")
    (root / 'playwright.config.mjs').write_text(
        "export default { testDir: '.', testMatch: 'hold.spec.mjs', timeout: 0, workers: 1,\n"
        f"  webServer: {{ command: 'node server.mjs', url: 'http://127.0.0.1:{port}',\n"
        "    reuseExistingServer: false } }\n")
    argv = [str(check.ROOT / 'node_modules/.bin/playwright'), 'test', '--reporter=line', '-c',
            str(root / 'playwright.config.mjs')]
    written = root / 'server.pid'
    log_path = root / 'lane.log'
    outcome = []
    server = None

    def alive(pid):
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False

        return True

    try:
        with patch.object(check, 'abort', threading.Event()), log_path.open('w') as log:
            def lane():
                try:
                    check.execute(argv, dict(os.environ), log, 120)
                except check.gate.SafeRefusal as error:
                    outcome.append(str(error))

            runner = threading.Thread(target=lane)
            runner.start()
            deadline = time.monotonic() + 90

            while not (written.exists() and written.read_text()):
                assert runner.is_alive() and time.monotonic() < deadline, log_path.read_text()
                time.sleep(0.1)

            server = int(written.read_text())

            with check.children_lock:
                (child,) = check.children

            # The server sits outside the lane's process group: killing that group alone misses it.
            assert os.getpgid(server) != child.pid and alive(server)
            check.abort.set()
            runner.join(30)
            assert not runner.is_alive() and outcome == ['cancelled'], outcome

        deadline = time.monotonic() + 10

        while alive(server):
            assert time.monotonic() < deadline, f'web server {server} outlived its aborted lane'
            time.sleep(0.1)
    finally:
        if server is not None:
            with suppress(ProcessLookupError):
                os.kill(server, signal.SIGKILL)


def test_push_selector_and_children(tmp_path, capsys):
    files = set(check.git('ls-files', '-z').split('\0')) - {''}
    verify_plans(files, tmp_path)
    verify_coverage(files)
    verify_routing(files, capsys, tmp_path / 'routing')
    verify_image_context(files, tmp_path / 'contexts')
    verify_failure_and_cache(files, tmp_path / 'checkout')
    verify_image_lane(files, tmp_path / 'image')
    verify_abort_reaps(tmp_path / 'reap')
