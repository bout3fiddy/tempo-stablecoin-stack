"""Properties of the determinism lint (tools/ci/determinism.py) over generated source files.

Banned text at any code position in a service file is reported on its own line and nowhere
else; the same text in the seam, an entry point, a test file or any path outside the service is
never reported; comments never count, while string, template and regular-expression text is
matched like code; adapters break only their named rules; a file the lexer cannot read to the
end is reported rather than skipped. Derandomized, like test_check.py, so the gate replays.
"""

import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from hypothesis import assume, given, settings, strategies as st

sys.path.insert(0, str(Path(__file__).resolve().parent))
import determinism  # noqa: E402


def runs(push, sweep):
    """Examples of a property: `push` on the push path, `sweep` in a sweep (sim/budget.ts)."""
    return sweep if os.environ.get('SIM_SWEEP') == '1' else push


replayable = settings(derandomize=True, database=None, deadline=None, max_examples=runs(200, 2000))

# Realistic statements, each free of violations: regular expressions and strings holding `//`,
# `/*` and quotes, nested templates, divisions, and near misses of every rule.
CLEAN = [
    'const total = a / b / 2',
    "const pattern = /^https?:\\/\\/[^/*'\"`]+\\/\\*$/g",
    "const text = 'a // not a comment /* nor this */'",
    'const other = "it\'s fine \\" still one string"',
    'const url = `https://${host}/p?q=${encode(`x/${y}`)}` // trailing comment',
    'const at = new Date(runtime.clock.now())',
    'const ms = runtime.clock.monotonic() - start',
    'const timer = runtime.scheduler.after(5000, () => controller.abort())',
    'await runtime.scheduler.sleep(1000, signal)',
    'const id = runtime.entropy.uuid()',
    'const bytes = runtime.files.read(path, 4096)',
    "const port = runtime.env.PORT ?? '3000'",
    'process.exitCode = 1',
    'const epoch = Date.UTC(2026, 0, 1)',
    'const parsed = new Date(row.created_at)',
    'timer.cancel()',
    'const timeoutMs = 5000',
    'const randomness = entropy.bytes(32)',
    'export function setTimeoutLike(ms: number) {\n  return ms\n}',
    'if (ok) {\n  return { value: x / 2 }\n}',
    'const ratio = (a + b) / (c - d) / e',
    'const re = x ? /a\\/b/ : /c[/]d/i',
    '/* a block\n   comment over lines */',
    "// a line comment with 'quotes' and `ticks`",
    "type Wall = Pick<Clock, 'now'>",
    "import type { Runtime } from '../../shared/runtime/index.ts'",
    "export type { Clock, Scheduler } from '../../shared/runtime/index.ts'",
    "import { createHash } from 'node:crypto'",
    "import { isIP } from 'node:net'",
    "const event = 'http'",
    "const secure = url.protocol === 'https:' ? 'https' : 'http'",
    "import { serveStatic } from '@hono/node-server/serve-static'",
    'const app = createApplication(handlers)',
    "const fsLike = 'fsx'",
    "const label = 'performance'",
    'const sql = `SELECT now(), clock_timestamp() FROM t WHERE a/2 > 1`',
]

# (rule, snippet): expressions that fit any code position.
EXPRESSIONS = [
    ('clock', 'Date.now()'),
    ('clock', 'Date.now'),
    ('clock', 'new Date()'),
    ('clock', 'Date()'),
    ('clock', 'new Date'),
    ('clock', 'performance.now()'),
    ('timer', 'setTimeout(run, 10)'),
    ('timer', 'setInterval(run, 10)'),
    ('timer', 'setImmediate(run)'),
    ('timer', 'queueMicrotask(run)'),
    ('timer', 'AbortSignal.timeout(10)'),
    ('timer', "import('node:timers/promises')"),
    ('entropy', 'randomBytes(8)'),
    ('entropy', 'randomUUID()'),
    ('entropy', 'crypto.randomUUID()'),
    ('entropy', 'crypto.getRandomValues(buf)'),
    ('entropy', 'Math.random()'),
    ('entropy', 'randomInt(6)'),
    ('exit', 'process.exit(1)'),
    ('exit', 'process.abort()'),
    ('env', 'process.env.PORT'),
    ('env', "process['env']"),
    ('fs', "import('node:fs')"),
    ('fs', "require('fs')"),
    ('fs', "import('fs/promises')"),
    ('fs', "process.getBuiltinModule('node:sqlite')"),
    ('process', "require('node:child_process')"),
    ('process', "import('child_process')"),
    ('socket', "import('node:http')"),
    ('socket', "require('https')"),
    ('socket', "process.getBuiltinModule('node:tls')"),
    ('socket', "import('@hono/node-server')"),
    ('socket', 'createServer(handler)'),
    ('socket', 'net.createConnection(path)'),
]
# (rule, snippet): statements that only fit a statement position.
STATEMENTS = [
    ('timer', "import { setTimeout as sleep } from 'node:timers/promises'"),
    ('fs', "import { readFileSync } from 'node:fs'"),
    ('process', "import { spawn } from 'child_process'"),
    ('socket', "import { createServer } from 'node:http'"),
    ('socket', "import { request } from 'http2'"),
    ('socket', "import { getRequestListener } from '@hono/node-server'"),
    ('system', "import { system } from '../../shared/runtime/index.ts'"),
    ('system', "import { system, type Runtime } from '../shared/runtime/index.ts'"),
    ('system', "import * as runtime from '../../shared/runtime'"),
    ('system', "export { system } from '../shared/runtime/index.ts'"),
    ('system', "export * from '../../shared/runtime/index.ts'"),
]
# Code positions for an expression: `@` is the snippet. Template expressions are code too.
CODE = [
    '@',
    'const value = @',
    'call(first, @)',
    'const t = `text ${@} more`',
    'const t = `a ${`b ${@}`} c`',
    'const f = () => @',
    'if (ready) {\n  use(@)\n}',
    "const r = /a\\/\\/b/; use(@)",
    "const s = 'x // y /* z'; use(@)",
    'const q = a / b; use(@)',
    '/* a comment */ use(@)',
]
COMMENTS = [
    '// @',
    '/* @ */',
    '/**\n * @\n */',
    'const ok = 1 // @',
    'call(/* @ */ first)',
]
# Unterminated forms, and the text that would close each one (excluded after it).
BROKEN = {
    "const s = 'open": None,
    'const r = /open': None,
    '/* never closed': '*/',
    'const t = `open': '`',
    'const t = `${open': None,
}
SERVICE_ROOTS = ('server/', 'db/', 'shared/', 'deploy/runtime/')
FOLDERS = ('', 'main/', 'admin/', 'workers/', 'a/b/')
EXTENSIONS = ('.ts', '.tsx', '.mts', '.mjs', '.js', '.cjs')


@st.composite
def service_paths(draw):
    """A path the lint checks with no allowance at all."""
    path = (draw(st.sampled_from(SERVICE_ROOTS)) + draw(st.sampled_from(FOLDERS))
            + draw(st.from_regex(r'[a-z][a-z0-9_-]{0,11}', fullmatch=True))
            + draw(st.sampled_from(EXTENSIONS)))
    assume(determinism.in_scope(path) and path not in determinism.ADAPTERS)
    return path


@st.composite
def exempt_paths(draw):
    """One exemption, chosen first so each is exercised: the seam, an entry point, a test file
    by name or by directory, another tree, or a file that is not source."""
    name = draw(st.from_regex(r'[a-z][a-z0-9_-]{0,11}', fullmatch=True))
    root = draw(st.sampled_from(SERVICE_ROOTS)) + draw(st.sampled_from(FOLDERS))
    ext = draw(st.sampled_from(EXTENSIONS))
    return draw(st.one_of(
        st.sampled_from([f'shared/runtime/{name}{ext}', f'shared/runtime/{name}/index{ext}']),
        st.sampled_from(sorted(determinism.ENTRIES)),
        st.sampled_from([f'{root}{name}.test{ext}', f'{root}{name}.database.test{ext}',
                         f'{root}{name}.test-support{ext}', f'{root}test-{name}{ext}']),
        st.just(f'{root}tests/{name}{ext}'),
        st.sampled_from([f'{top}/{name}{ext}' for top in
                         ('web', 'chain/deploy', 'tools/ci', 'integration', 'tests/recovery',
                          'infra', 'contracts')]),
        st.sampled_from([f'{root}{name}{suffix}' for suffix in ('.sql', '.md', '.json', '.d')]),
    ))


def quoted(snippet, quote):
    """The snippet as a string or template literal that needs no escaping."""
    if quote in snippet:
        quote = next(q for q in '"\'`' if q not in snippet)

    return f'{quote}{snippet}{quote}'


@st.composite
def files(draw, placements, banned=EXPRESSIONS + STATEMENTS):
    """(text, rule, start, end): clean statements with one banned snippet at a random place.
    `placements` maps (rule, snippet, kind) to the text placed there."""
    body = draw(st.lists(st.sampled_from(CLEAN), max_size=8))
    rule, snippet = draw(st.sampled_from(banned))
    kind = 'statement' if (rule, snippet) in STATEMENTS else 'expression'
    piece = draw(placements(snippet, kind))
    at = draw(st.integers(0, len(body)))
    before = '\n'.join(body[:at]) + ('\n' if at else '')
    text = before + piece + '\n' + '\n'.join(body[at:]) + '\n'
    start = len(before) + piece.index(snippet)
    return text, rule, start, start + len(snippet)


def in_code(snippet, kind):
    return st.just(snippet) if kind == 'statement' else st.sampled_from(CODE).map(
        lambda form: form.replace('@', snippet))


def in_comment(snippet, kind):
    return st.sampled_from(COMMENTS).map(lambda form: form.replace('@', snippet))


def in_string(snippet, kind):
    return st.sampled_from('\'"`').map(lambda q: f'const text = {quoted(snippet, q)}')




def offset(text, line, col):
    lines = text.split('\n')
    return sum(len(lines[i]) + 1 for i in range(line - 1)) + col - 1


@replayable
@given(service_paths(), files(in_code))
def test_banned_code_is_reported_exactly_where_it_is(path, generated):
    text, rule, start, end = generated
    found = determinism.violations(path, text)
    assert found, (path, text)

    for line, col, kind, _, _ in found:
        assert kind == rule
        assert start <= offset(text, line, col) < end


@replayable
@given(exempt_paths(), files(lambda snippet, kind: st.one_of(in_code(snippet, kind),
                                                            in_string(snippet, kind))))
def test_exempt_paths_are_never_reported(path, generated):
    assert determinism.violations(path, generated[0]) == []


@replayable
@given(service_paths(), files(in_comment))
def test_comments_never_count(path, generated):
    assert determinism.violations(path, generated[0]) == []


@replayable
@given(service_paths(), files(in_comment), files(in_code))
def test_a_comment_does_not_hide_or_shift_later_code(path, commented, coded):
    text = commented[0] + coded[0]
    shift = len(commented[0])
    found = determinism.violations(path, text)
    assert found

    for line, col, kind, _, _ in found:
        assert kind == coded[1]
        assert coded[2] + shift <= offset(text, line, col) < coded[3] + shift


@replayable
@given(service_paths(), files(in_string, banned=EXPRESSIONS + STATEMENTS))
def test_string_and_template_text_is_matched_like_code(path, generated):
    text, rule, start, end = generated
    found = determinism.violations(path, text)
    assert found and {kind for _, _, kind, _, _ in found} == {rule}

    for line, col, _, _, _ in found:
        assert start <= offset(text, line, col) < end


@replayable
@given(service_paths(), st.lists(st.sampled_from(CLEAN), max_size=12))
def test_clean_files_are_never_reported(path, body):
    assert determinism.violations(path, '\n'.join(body) + '\n') == []


@replayable
@given(st.sampled_from(sorted(determinism.ADAPTERS)), files(in_code))
def test_adapters_break_only_their_named_rules(path, generated):
    text, rule, _, _ = generated
    allowed = determinism.ADAPTERS[path][0]
    found = {kind for _, _, kind, _, _ in determinism.violations(path, text)}
    assert found == (set() if rule in allowed else {rule})


# Exercise the production CLI with real recovery sources. Independent of ADAPTERS: adding a
# directory exemption, or giving an adapter unrelated privileges, must not make these pass.
RECOVERY_MUTATIONS = (
    ('server/recovery-bridge/cosigner.ts', 'socket', "import 'node:https'"),
    ('server/recovery-bridge/client.ts', 'socket', "import 'node:tls'"),
    ('server/recovery-bridge/listener.ts', 'socket', "import 'node:http'"),
    ('server/recovery-bridge/https-intake.ts', 'fs', "import 'node:fs'"),
    ('server/recovery-bridge/https-client.ts', 'timer', 'setTimeout(f, 1)'),
    ('server/recovery-runtime/signing.ts', 'fs', "import 'node:fs/promises'"),
    ('server/recovery-runtime/unix-intake.ts', 'clock', 'Date.now()'),
    ('server/recovery-runtime/main.ts', 'socket', "import 'node:tls'"),
)


@replayable
@given(st.sampled_from(RECOVERY_MUTATIONS))
def test_recovery_boundary_in_production_scanner(mutation):
    path, rule, statement = mutation
    root = Path(__file__).resolve().parents[2]
    cli = Path('tools/ci/determinism.py')

    with tempfile.TemporaryDirectory() as directory:
        copy = Path(directory)
        (copy / cli).parent.mkdir(parents=True)
        shutil.copyfile(root / cli, copy / cli)
        target = copy / path
        target.parent.mkdir(parents=True)
        shutil.copyfile(root / path, target)
        command = [sys.executable, '-I', '-B', str(cli), path]
        subprocess.run(command, cwd=copy, check=True, capture_output=True, timeout=5)

        with target.open('a', encoding='utf-8') as source:
            source.write('\n' + statement + '\n')

        result = subprocess.run(command, cwd=copy, capture_output=True, text=True, timeout=5)
        assert result.returncode == 1 and result.stdout.startswith(path + ':')
        assert f': {rule}: ' in result.stdout and '1 violation(s)' in result.stdout


@replayable
@given(service_paths(), st.lists(st.sampled_from(CLEAN), max_size=8), st.data())
def test_an_unreadable_file_is_reported_not_skipped(path, body, data):
    broken = data.draw(st.sampled_from(sorted(BROKEN)))
    closer = BROKEN[broken]
    at = data.draw(st.integers(0, len(body)))
    after = [line for line in body[at:] if not closer or closer not in line]
    tail = data.draw(st.sampled_from(['', 'use(Date.now())', '// fine']))
    text = '\n'.join(body[:at] + [broken] + after + [tail])
    found = determinism.violations(path, text)
    assert [kind for _, _, kind, _, _ in found] == ['syntax']
    assert found[0][0] == '\n'.join(body[:at] + [broken]).count('\n') + 1


@replayable
@given(service_paths(), files(in_code), st.integers(0, 3))
def test_line_endings_and_indentation_do_not_matter(path, generated, depth):
    text, rule, _, _ = generated
    indented = '\n'.join(('  ' * depth + line) if line else line for line in text.split('\n'))
    plain = determinism.violations(path, text)
    windows = determinism.violations(path, indented.replace('\n', '\r\n'))
    assert [(line, kind) for line, _, kind, _, _ in windows] == [
        (line, kind) for line, _, kind, _, _ in plain]
