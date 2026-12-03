"""Properties of the push checker (tools/ci/check.py) over random synthetic repositories.

Selection is exact: a test runs if and only if a changed file is among the files it transitively
imports or names, a change to what every check reads runs everything, a deleted file selects what
still names it, and a changed file no check reads is reported untested, never passed by default.
The simulation lane (sim/lane.ts) is selected the same way, from its own entry. The pass cache
skips a check only when every input it reads is byte-identical to a recorded pass, in the same
mode: a push pass never stands in for a sweep pass, which runs every property suite at sweep
counts. Derandomized, so the gate itself is replayable and its result can be cached by content
like any other check.
"""

import os
import posixpath
import shutil
import sys
import tempfile
from pathlib import Path

from hypothesis import given, settings, strategies as st

sys.path.insert(0, str(Path(__file__).resolve().parent))
import check  # noqa: E402

DIRS = ('a', 'b', 'a/c', 'sim')
SOURCES = check.SOURCES
LANE, *LANE_DIRECTORIES = check.SIMULATION['simulation']

# The spellings that make a file a property, and the Python suite the repositories may hold.
FAST_CHECK = "import fc from 'fast-check'"
HYPOTHESIS = 'from hypothesis import given'
PYTHON_SUITE = 'contracts/tests'


def runs(push, sweep):
    """Examples of a property: `push` on the push path, `sweep` in a sweep (sim/budget.ts)."""
    return sweep if os.environ.get('SIM_SWEEP') == '1' else push


def sized(push, sweep):
    return settings(derandomize=True, database=None, deadline=None,
                    max_examples=runs(push, sweep))


replayable = sized(150, 1500)


@st.composite
def repositories(draw):
    """Source text, the true dependency edges and the test files of a random repository, which
    may have a simulation lane entry, files under the lane's directory roots (migrations), the
    run budget, files that are properties, and a Python suite."""
    modules = [f'{draw(st.sampled_from(DIRS))}/m{i}.ts' for i in range(draw(st.integers(1, 10)))]
    modules += [check.BUDGET] if draw(st.booleans()) else []
    python = [f'{PYTHON_SUITE}/test_p{i}.py' for i in range(draw(st.integers(0, 2)))]
    data = [f'data/d{i}.sql' for i in range(draw(st.integers(0, 3)))]
    unnamed = [f'{directory}m{i}.sql' for directory in LANE_DIRECTORIES
               for i in range(draw(st.integers(0, 2)))]
    folders = draw(st.lists(st.sampled_from(DIRS), min_size=1, max_size=6))
    tests = [draw(st.sampled_from((f'{folder}/t{i}.test.ts', f'{folder}/t{i}.database.test.ts',
                                   f'tests/recovery/t{i}.test.ts')))
             for i, folder in enumerate(folders)]
    lane = [LANE] if draw(st.booleans()) else []
    named = modules + tests + lane
    text = {'package.json': '{}\n', 'README.md': '# docs\n', 'db/migrations/001.sql': 'select 1;\n'}
    edges = {}

    for path in named:
        targets = draw(st.sets(st.sampled_from(modules), max_size=3)) - {path}
        lines = []

        # The three import spellings in this codebase: explicit .ts, extensionless, TS-ESM .js.
        for target in sorted(targets):
            relative = posixpath.relpath(target, posixpath.dirname(path))
            relative = relative if relative.startswith('.') else './' + relative
            spelling = draw(st.sampled_from(('.ts', '', '.js')))
            lines.append(f"import {{ x }} from '{relative[:-3]}{spelling}'")

        # A directory read (as migrations are) depends on every file in it.
        if data and draw(st.booleans()):
            lines.append("const migrations = 'data/'")
            targets |= set(data)

        # A folder named in a string ('../..') depends on every file in it, tests included.
        if draw(st.integers(0, 3)) == 0:
            folder = draw(st.sampled_from(DIRS))
            lines.append(f"const folder = '{folder}/'")
            targets |= {f for f in named if f.startswith(folder + '/')} - {path}

        if draw(st.integers(0, 3)) == 0:
            lines.append(FAST_CHECK)

        edges[path] = targets
        text[path] = '\n'.join(lines) + '\n'

    for path in data + unnamed:
        edges[path] = set()
        text[path] = 'select 1;\n'

    for path in python:
        edges[path] = set()
        text[path] = draw(st.sampled_from((HYPOTHESIS, 'import pytest'))) + '\n'

    return text, edges, sorted(set(tests))


def reach(edges, start):
    seen, stack = set(), [start]

    while stack:
        path = stack.pop()

        if path not in seen:
            seen.add(path)
            stack.extend(edges.get(path, ()))

    return seen


def selected(plan):
    return {test for tests in plan.node.values() for test in tests}


def lane_closure(text, edges):
    """The lane's entry closure, plus every file under its directory roots."""

    if LANE not in text:
        return set()

    named = {path for path in text for directory in LANE_DIRECTORIES
             if path.startswith(directory)}
    return set().union(reach(edges, LANE), *(reach(edges, path) for path in named))


def everything(plan):
    return plan.full


@replayable
@given(repositories())
def test_the_graph_is_exactly_the_imports_and_named_paths(repository):
    text, edges, _ = repository
    graph, _ = check.build_graph(set(text), text.__getitem__)
    assert graph == {path: edges[path] for path in text if path.endswith(check.SCANNED)}


@replayable
@given(repositories(), st.randoms(use_true_random=False))
def test_the_graph_does_not_depend_on_file_order(repository, random):
    text, _, _ = repository
    order = sorted(text)
    random.shuffle(order)
    shuffled = check.build_graph(order, text.__getitem__)[0]
    assert shuffled == check.build_graph(set(text), text.__getitem__)[0]


@replayable
@given(repositories(), st.data())
def test_selection_is_exactly_the_affected_tests_or_everything(repository, data):
    text, edges, tests = repository
    changed = data.draw(st.sets(st.sampled_from(sorted(text)), min_size=1))
    deleted = {'gone/removed.ts'} if data.draw(st.booleans()) else set()  # named by nothing

    # Delete a module that may still be imported: it stays a node with no content and no edges.
    modules = sorted(path for path in text if path.endswith('.ts') and path not in tests
                     and path != LANE)

    if modules and data.draw(st.booleans()):
        deleted.add(data.draw(st.sampled_from(modules)))

    changed |= deleted
    files = set(text) - deleted
    read = lambda path: '' if path in deleted else text[path]  # noqa: E731
    edges = {path: set() if path in deleted else targets for path, targets in edges.items()}
    graph, directories = check.build_graph(files | deleted, read)
    plan = check.select(set(changed), files, graph, directories, check.inventory(tests), read)
    closures = {test: reach(edges, test) for test in tests}
    lane = lane_closure({path: text[path] for path in files}, edges)
    python = {path for path in files if path.startswith(PYTHON_SUITE + '/')}
    reached = set().union(*closures.values()) | lane | python
    shared = {path for path in changed if check.shared_input(path)}

    # A deleted file no check reads makes every file that still names it untested.
    unread = changed - reached - shared
    expected = {path for path in unread & files if not path.endswith('.md')}
    expected |= {path for path in files if edges.get(path, set()) & (unread - files)
                 and path not in reached and not check.shared_input(path)}
    assert {path for path, _ in plan.untested} == expected and not plan.excused

    if shared:
        assert everything(plan) and selected(plan) == set(tests)
        assert plan.static == [*check.STATIC, *check.TYPECHECKS]
        assert plan.simulation == (['simulation'] if LANE in files else [])
        assert plan.python == ([PYTHON_SUITE] if python else [])
    else:
        assert not everything(plan)
        assert selected(plan) == {test for test, seen in closures.items() if seen & changed}
        assert plan.simulation == (['simulation'] if lane & changed else [])
        assert plan.python == ([PYTHON_SUITE] if python & changed else [])

        # Lint and typechecks run only when something they read changed.
        assert bool(plan.static) == any(path.endswith(SOURCES) for path in changed)


@sized(60, 600)
@given(repositories(), st.data())
def test_the_cache_skips_exactly_the_checks_whose_inputs_are_unchanged(repository, data):
    text, edges, tests = repository
    files = set(text)
    root = Path(tempfile.mkdtemp())
    saved = check.ROOT

    try:
        check.ROOT = root

        for path, content in text.items():
            (root / path).parent.mkdir(parents=True, exist_ok=True)
            (root / path).write_text(content)

        graph, directories = check.build_graph(files, text.__getitem__)
        groups = check.inventory(tests)
        first = check.full_plan('all', files, groups)
        check.attach_keys(first, files, graph, directories)
        passes = set(first.keys.values())

        edited = data.draw(st.sampled_from(sorted(files)))
        (root / edited).write_text(text[edited] + '// edited\n')
        again = check.full_plan('all', files, groups)
        check.attach_keys(again, files, graph, directories)
        check.drop_cached(again, passes)

        shared = check.shared_input(edited)
        read_by_sources = set().union(*(reach(edges, f) for f in files if f.endswith(SOURCES)))
        expected = set(tests) if shared else {t for t in tests if edited in reach(edges, t)}
        assert selected(again) == expected
        assert bool(again.static) == (shared or edited in read_by_sources)
        lane = lane_closure(text, edges)
        assert bool(again.simulation) == bool(lane and (shared or edited in lane))
    finally:
        check.ROOT = saved
        shutil.rmtree(root)


@sized(60, 600)
@given(repositories(), st.floats(0, 60), st.floats(0, 60))
def test_the_lane_key_is_its_inputs_and_budget(repository, budget, other):
    """The lane draws its new seeds from its key: the same inputs and budget, the same seeds."""
    text, _, _ = repository
    files = set(text)

    if LANE not in files:
        return

    graph, directories = check.build_graph(files, text.__getitem__)
    keys = []
    groups = check.inventory(files)

    for seconds in (budget, budget, other):
        plan = check.full_plan('all', files, groups)
        plan.sim_budget = seconds
        check.attach_keys(plan, files, graph, directories)
        keys.append(plan.keys['simulation', 'simulation'])

    assert keys[0] == keys[1]
    assert (keys[0] == keys[2]) == (f'{budget:g}' == f'{other:g}')
    assert check.full_plan('all', files, groups).needs_postgres


def keyed(plan, files, graph, directories):
    check.attach_keys(plan, files, graph, directories)
    return plan.keys


@sized(60, 600)
@given(repositories(), st.floats(0, 600))
def test_a_push_pass_never_stands_in_for_a_sweep_pass(repository, budget):
    """The mode is in every key: equal within a mode, and no key of one mode is a key of the
    other, so a recorded pass of either never skips a check of the other."""
    text, _, _ = repository
    files = set(text)
    graph, directories = check.build_graph(files, text.__getitem__)
    plans = {}
    groups = check.inventory(files)

    for sweep in (False, True):
        for _ in range(2):
            plan = check.full_plan('all', files, groups)
            plan.sweep, plan.sim_budget = sweep, budget
            plans.setdefault(sweep, []).append(keyed(plan, files, graph, directories))

    push, sweep = plans[False][0], plans[True][0]
    assert push == plans[False][1] and sweep == plans[True][1]
    assert push.keys() == sweep.keys()
    assert not set(push.values()) & set(sweep.values())

    for passes, mode in ((set(push.values()), True), (set(sweep.values()), False)):
        plan = check.full_plan('all', files, groups)
        plan.sweep, plan.sim_budget = mode, budget
        check.attach_keys(plan, files, graph, directories)
        expected = (plan.static, selected(plan), plan.python, plan.simulation)
        check.drop_cached(plan, passes)
        assert (plan.static, selected(plan), plan.python, plan.simulation) == expected
        assert plan.cached == 0


@replayable
@given(repositories(), st.sampled_from(('home', 'other/home')))
def test_the_sweep_runs_every_property_suite_and_the_lane(repository, home):
    """A sweep selects exactly the tests and Python suites that reach a property (a file that
    imports fast-check or Hypothesis, or the run budget) through files they run, not through
    another test named only by its folder, and the lane; it gives the lane its large budget, and
    every check it runs sees SIM_SWEEP=1; any other plan's checks see SIM_SWEEP=0."""
    text, edges, tests = repository
    files = set(text)
    graph, directories = check.build_graph(files, text.__getitem__)
    groups = check.inventory(tests)
    plan = check.sweep_plan(files, graph, directories, text.__getitem__, groups)
    marked = {path for path, body in text.items()
              if path == check.BUDGET or FAST_CHECK in body or HYPOTHESIS in body}
    run = {path: targets - set(tests) for path, targets in edges.items()}
    python = {path for path in files if path.startswith(PYTHON_SUITE + '/')}
    assert plan.sweep and plan.full and plan.static == [] and plan.browser == []
    assert selected(plan) == {test for test in tests if reach(run, test) & marked}
    assert plan.python == ([PYTHON_SUITE] if python & marked else [])
    assert plan.simulation == (['simulation'] if LANE in files else [])
    assert plan.sim_budget == check.SIM_SWEEP_BUDGET > check.SIM_BUDGET
    database = any(test.endswith('.database.test.ts') or test.startswith('tests/recovery/')
                   for test in selected(plan))
    assert plan.needs_postgres == (database or LANE in files)
    assert check.test_environment(Path(home), plan)['SIM_SWEEP'] == '1'
    push = check.full_plan('all', files, groups)
    assert check.test_environment(Path(home), push)['SIM_SWEEP'] == '0'


@replayable
@given(repositories())
def test_the_simulation_database_tests_form_their_own_group(repository):
    """Every database test under sim/ is in the sim group, whose files all run at once, and in no
    other group; every test is in exactly one group."""
    text, _, tests = repository
    groups = check.inventory(set(text))
    sim = [t for t in tests if t.startswith('sim/') and t.endswith('.database.test.ts')]
    assert groups['sim'] == sorted(sim)
    assert sorted(sum(groups.values(), [])) == sorted(tests)
