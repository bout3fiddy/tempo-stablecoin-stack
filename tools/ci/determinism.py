"""Determinism lint: service code reaches nondeterminism only through the runtime seam.

S1. Time, timers, entropy, files, configuration, process
exit and child processes reach service code only through `Runtime` (shared/runtime), so a seeded
simulator can supply all of them and a run replays exactly. The push check (check.py) runs this
beside lint and caches its pass by content.

    python3 -I -B tools/ci/determinism.py            every tracked service file
    python3 -I -B tools/ci/determinism.py PATH...    only these repository paths

Sockets are the same: requests enter a service through `Service.fetch` (server/main/lifecycle.ts),
so a simulator can deliver them; only the listener adapter opens a port (S2).

Scope: TypeScript and JavaScript sources under server/, db/, shared/ and deploy/runtime/.
Exempt: shared/runtime/ (the seam itself), the entry points in ENTRIES (they default to `system`
and construct clients and adapters), and test files: a name with a `.test.` or `.test-support.`
part, a name starting with `test-`, or a file under a `tests/` directory. ADAPTERS lists the real
I/O adapters that entry points construct and a simulation replaces; each may break only the
rules named for it.

Comments are blanked before matching and never count. String, template and regular-expression
literal text is matched like code: a banned module named in any string (static or dynamic
import, require, getBuiltinModule) is caught, and so is banned text inside a string, which is
the conservative choice. A file the lexer cannot read to the end (an unterminated string,
template, comment or regular expression) is itself a violation, so lexing never hides code.
Each violation prints as `path:line:col: rule: message (text)`; any violation exits 1.
"""

import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ('.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs')
SERVICE = ('server/', 'db/', 'shared/', 'deploy/runtime/')
SEAM = 'shared/runtime/'
ENTRIES = frozenset({
    'server/main/index.ts',
    'server/main/protected.ts',
    'deploy/runtime/build-pin.ts',
    'deploy/runtime/catch-up.ts',
    'deploy/runtime/check.ts',
    'deploy/runtime/first-run.ts',
    'deploy/runtime/health.ts',
    'deploy/runtime/recover.ts',
    'deploy/runtime/serve.ts',
})

# Real I/O adapters: path -> (rules it may break, why). Entry points construct them.
ADAPTERS = {
    'server/main/listener.ts': (
        frozenset({'socket'}),
        'the production node:http listener; entry points construct it, a simulation calls '
        'Service.fetch',
    ),
    'server/recovery-bridge/https-client.ts': (
        frozenset({'socket'}),
        'pinned mTLS client; ledgerBindings takes its call port from the authority entry',
    ),
    'server/recovery-bridge/https-intake.ts': (
        frozenset({'socket'}),
        'pinned mTLS listener; ledger dispatch receives requests through Service.fetch',
    ),
    'server/recovery-runtime/unix-intake.ts': (
        frozenset({'fs', 'socket'}),
        'private Unix listener checks its directory and sets socket permissions before readiness',
    ),

    # Actual executables need only the system choice, not the broader ENTRIES exemption.
    'server/recovery-runtime/main.ts': (
        frozenset({'system'}),
        'Dockerfile.recovery bundles this composition root as the authority executable',
    ),
    'server/observability/sinks.ts': (
        frozenset({'fs', 'timer', 'socket'}),
        'diagnostic sinks write fd 1 or a Unix socket with its idle timeout; a simulation '
        'passes its own Sink',
    ),
    'server/admin/amm-journal.ts': (
        frozenset({'fs'}),
        'the Fee AMM SQLite journal; entry points pass `open` to runtimeOperations',
    ),
    'deploy/runtime/config.ts': (
        frozenset({'system'}),
        'the reviewed deploy/compose reader calls databaseConfig(role) as its own entry',
    ),
}

MODULE = r'''(['"`])(?:node:)?{}\1'''
# Socket modules are named only where they are loaded: a bare 'http' is also a diagnostic event.
SOCKETS = r'(?:http|https|http2|tls|dgram)'
SOCKET_ADVICE = 'requests enter through Service.fetch; only the listener adapter opens a port'
RULES = [
    ('clock', re.compile(r'\bDate\s*\.\s*now\b'), 'use runtime.clock.now()'),
    ('clock', re.compile(r'(?<![\w$.])Date\s*\(\s*\)'), 'use new Date(runtime.clock.now())'),
    ('clock', re.compile(r'\bnew\s+Date\b(?!\s*\()'), 'use new Date(runtime.clock.now())'),
    ('clock', re.compile(r'\bperformance\s*\.\s*now\b'), 'use runtime.clock.monotonic()'),
    ('timer', re.compile(r'\b(?:setTimeout|setInterval|setImmediate|queueMicrotask)\b'),
     'use runtime.scheduler'),
    ('timer', re.compile(r'\bAbortSignal\s*\.\s*timeout\b'), 'use runtime.scheduler.timeout()'),
    ('timer', re.compile(MODULE.format(r'timers(?:/promises)?')), 'use runtime.scheduler'),
    ('entropy', re.compile(
        r'\b(?:randomBytes|randomUUID|getRandomValues|randomInt|randomFill(?:Sync)?|'
        r'generatePrivateKey)\b'), 'use runtime.entropy'),
    ('entropy', re.compile(r'\bMath\s*\.\s*random\b'), 'use runtime.entropy'),
    ('exit', re.compile(r'\bprocess\s*\.\s*(?:exit|abort|reallyExit)\b'), 'use runtime.halt()'),
    ('env', re.compile(r'''\bprocess\s*(?:\.\s*env\b|\[\s*['"`]env['"`]\s*\])'''),
     'use runtime.env'),
    ('fs', re.compile(MODULE.format(r'(?:fs(?:/promises)?|sqlite)')),
     'read files through runtime.files'),
    ('process', re.compile(MODULE.format(r'child_process')), 'no child processes in a service'),
    ('socket', re.compile(r'''(['"`])node:''' + SOCKETS + r'''\1'''), SOCKET_ADVICE),
    ('socket', re.compile(r'''\b(?:from|import|require|getBuiltinModule)\s*\(?\s*(['"`])'''
                          + SOCKETS + r'''\1'''), SOCKET_ADVICE),
    ('socket', re.compile(r'''(['"`])@hono/node-server\1'''), SOCKET_ADVICE),
    ('socket', re.compile(r'\b(?:createServer|createConnection)\b'), SOCKET_ADVICE),
]
# `system` is the production runtime: only entry points (and tests) may choose it, import it or
# pass it on (a re-export counts).
SYSTEM_IMPORT = re.compile(
    r'''\b(?:import|export)\s+(?:type\s+)?(\{[^}]*\}|\*(?:\s*as\s+[\w$]+)?)\s*from\s*'''
    r'''(['"])[^'"]*'''
    r'''shared/runtime(?:/index(?:\.[cm]?[jt]s)?)?/?\2''')
SYSTEM_NAME = re.compile(r'(?<![\w$])system(?![\w$])')

KEYWORDS = frozenset({'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void',
                      'throw', 'case', 'do', 'else', 'yield', 'await', 'extends'})
REGEX_AFTER = frozenset('(,=:[!&|?{};+-*%<>~^')
WORD = re.compile(r'[\w$]+')


class LexError(Exception):
    def __init__(self, offset, message):
        super().__init__(message)
        self.offset = offset


def _regex_end(text, i):
    """End of a regular-expression literal starting at text[i] == '/', or None."""
    j, klass = i + 1, False

    while j < len(text):
        c = text[j]

        if c == '\n':
            return None

        if c == '\\':
            j += 2
            continue

        if klass:
            klass = c != ']'
        elif c == '[':
            klass = True
        elif c == '/':
            j += 1

            while j < len(text) and (text[j].isalnum() or text[j] in '_$'):
                j += 1

            return j

        j += 1

    return None


def _blank_range(out, start, end):
    for idx in range(start, end):
        if out[idx] != '\n':
            out[idx] = ' '


def _scan_string(text, start, quote):
    end = start + 1
    limit = len(text)

    while end < limit and text[end] != quote:
        if text[end] == '\n':
            raise LexError(start, 'unterminated string')

        end += 2 if text[end] == '\\' else 1

    if end >= limit:
        raise LexError(start, 'unterminated string')

    return end + 1


def _scan_template(text, start, depth, templates):
    """Scan template text from `start` to its closing backtick or the next `${`."""
    idx = start
    limit = len(text)

    while idx < limit:
        ch = text[idx]

        if ch == '\\':
            idx += 2
        elif ch == '`':
            return idx + 1, depth
        elif text.startswith('${', idx):
            templates.append((depth, idx))
            return idx + 2, depth + 1
        else:
            idx += 1

    raise LexError(start - 1, 'unterminated template literal')


def blank_comments(text):
    """`text` with every comment replaced by spaces (newlines kept), so offsets map to lines."""
    out = list(text)
    limit = len(text)
    i, depth, prev = 0, 0, ''
    templates = []  # (brace depth outside, offset) of each open `${`

    while i < limit:
        c = text[i]

        if c in ' \t\r\n':
            i += 1
        elif text.startswith('//', i):
            j = text.find('\n', i)
            j = limit if j < 0 else j
            _blank_range(out, i, j)
            i = j
        elif text.startswith('/*', i):
            j = text.find('*/', i + 2)

            if j < 0:
                raise LexError(i, 'unterminated comment')

            _blank_range(out, i, j + 2)
            i = j + 2
        elif c in '\'"':
            i, prev = _scan_string(text, i, c), 'literal'
        elif c == '`':
            i, depth = _scan_template(text, i + 1, depth, templates)
            prev = 'literal'
        elif c == '{':
            depth += 1
            i, prev = i + 1, '{'
        elif c == '}':
            depth -= 1

            if templates and depth == templates[-1][0]:
                templates.pop()
                i, depth = _scan_template(text, i + 1, depth, templates)
                prev = 'literal'
            else:
                i, prev = i + 1, '}'
        elif c == '/' and (prev == '' or prev in REGEX_AFTER or prev in KEYWORDS or prev == '}'):
            j = _regex_end(text, i)

            if j is None:
                raise LexError(i, 'unterminated regular expression')

            i, prev = j, 'literal'
        elif c.isalnum() or c in '_$':
            m = WORD.match(text, i)
            i, prev = m.end(), m.group(0)
        else:
            i, prev = i + 1, c

    if templates:
        raise LexError(templates[-1][1], 'unterminated template expression')

    return ''.join(out)


def test_file(path):
    name = path.rsplit('/', 1)[-1]
    return ('.test.' in name or '.test-support.' in name or name.startswith('test-')
            or '/tests/' in '/' + path)


def in_scope(path):
    """Whether `path` is service code the lint checks (before adapter allowances)."""
    return (path.endswith(SOURCE) and path.startswith(SERVICE) and not path.startswith(SEAM)
            and path not in ENTRIES and not test_file(path))


def _position(text, offset):
    line = text.count('\n', 0, offset) + 1
    return line, offset - (text.rfind('\n', 0, offset) + 1) + 1


def violations(path, text):
    """[(line, col, rule, message, matched text)] for one file; [] outside the scope."""
    if not in_scope(path):
        return []

    allowed = ADAPTERS.get(path, (frozenset(), ''))[0]

    try:
        code = blank_comments(text)
    except LexError as error:
        line, col = _position(text, error.offset)
        return [(line, col, 'syntax', f'{error}; the lint cannot read past it', '')]

    found = []

    for rule, pattern, advice in RULES:
        if rule in allowed:
            continue

        for m in pattern.finditer(code):
            found.append((*_position(code, m.start()), rule, advice, m.group(0)))

    if 'system' not in allowed:
        for m in SYSTEM_IMPORT.finditer(code):
            if m.group(1).startswith('*') or SYSTEM_NAME.search(m.group(1)):
                found.append((*_position(code, m.start()), 'system',
                              'only entry points choose `system`; take a Runtime', 'system'))

    return sorted(found)


def tracked():
    listing = subprocess.run(['git', 'ls-files', '-z'], cwd=ROOT, check=True,
                             capture_output=True, text=True).stdout
    return sorted(path for path in listing.split('\0') if path)


def main(argv=None):
    paths = sys.argv[1:] if argv is None else argv
    paths = sorted(paths) if paths else tracked()
    checked = [path for path in paths if in_scope(path)]
    total = 0

    for path in checked:
        text = (ROOT / path).read_text(encoding='utf-8', errors='replace')

        for line, col, rule, advice, matched in violations(path, text):
            total += 1
            shown = f' ({matched})' if matched else ''
            print(f'{path}:{line}:{col}: {rule}: {advice}{shown}')

    if total:
        print(f'determinism: {total} violation(s); see tools/ci/determinism.py', flush=True)
        return 1

    print(f'determinism: ok ({len(checked)} service file(s))', flush=True)
    return 0


if __name__ == '__main__':
    sys.exit(main())
