"""Fast local gate run by the pre-push hook: only the checks a change can affect.

Compares the branch (and uncommitted tracked edits) with its merge base on origin/main, follows
imports and quoted repository paths from every test and browser entry point, and runs only the
affected checks. The simulation runs alone; at most two other lanes share the machine afterward.
A gate owns the shared cache until its workers stop. If it is busy, wait for that run and retry.
The static checks are lint, the determinism lint (determinism.py:
service code reaches time, timers, entropy and files only through shared/runtime) and the
typechecks. Database and recovery tests get a throwaway postgres:18.7-trixie container (the
production image), and so does the simulation lane (sim/lane.ts): it replays every seed in
sim/regressions.json, then runs new seeds for a time budget, drawn from the content hash of its
inputs so that a pass caches and any failure replays from the seed it prints. The recovery
rehearsal (ops/s3-recovery/rehearse.py) backs up and restores a ledger built from the release's
own migrations, with the real pg_dump and pg_restore, between throwaway clusters of that image
that it starts and removes itself. The deployment lanes (DEPLOY) build the shipped images
without exporting them, run the deploy scripts' offline checks and the Terraform tests; shell
scripts are followed like modules. A change to what every check reads (SHARED: root config,
lockfiles, tools/ci, migrations) runs everything. A deleted file selects what still names it.
A changed file that no check reads fails the push as UNTESTED before anything runs, unless
tools/ci/untested.json says why no local check can run it; the gate then lists it as not tested
on every push that changes it. Mixed Node entries run only their classified cases, each file with
its own exact name filter (cases.mjs). Unknown registrations fail planning. Python collection
enforces the same policy before any case runs (pytest_policy.py). Unread Markdown needs no tests.
Pass rules match tools/ci/gate.py: zero failed, skipped or todo tests.

The simulation properties (every test under sim/) run a push budget: a few seeds of each property
plus every pinned witness (sim/witnesses.json) and saved regression seed; the database ones run
as a group with bounded file concurrency. A sweep runs every property suite at sweep counts:
each test, step or Python suite that reaches a file importing fast-check or
Hypothesis, or the run budget sim/budget.ts. It searches for witnesses afresh and gives the lane a
large budget of new seeds (Decision 4). Every test sees
SIM_SWEEP=1 in a sweep and SIM_SWEEP=0 otherwise (sim/budget.ts, or runs() in a Python suite),
and the mode is part of every pass-cache key, so a push pass never stands in for a sweep pass.

    npm run check                    affected checks
    npm run check -- --all           everything
    npm run check -- --dry-run       show the selection only
    npm run check -- --no-cache      rerun checks that already passed on identical inputs
    npm run check -- --sim-budget S  give the simulation lane S seconds of new seeds (default 5,
                                     or SIM_BUDGET_SECONDS; 300 in a sweep)
    npm run check -- --sweep         every property suite at sweep counts, and the lane
                                     (npm run sim:sweep; also SIM_SWEEP=1)
    npm run typecheck                every TypeScript project the gate typechecks, one at a time

A check that passed before is skipped when every file it imports or references, the shared
inputs, the Node version, the database image and the sweep mode are byte-identical to that pass.
The last line says how many checks ran and how many were skipped that way, and says "nothing
run" when none ran.
"""

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import contextlib
import errno
import fcntl
import functools
import hashlib
from dataclasses import dataclass, field
import json
import os
from pathlib import Path
import posixpath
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

sys.path.insert(0, str(Path(__file__).resolve().parent))
import gate  # noqa: E402  (shared pass rules: check_tap, check_pytest, environment)

ROOT = gate.ROOT
IMAGE = 'postgres:18.7-trixie'
CACHE = ROOT / 'node_modules/.cache/demousd-check'
SCANNED = ('.ts', '.tsx', '.mts', '.mjs', '.js', '.cjs', '.sh', '.py', '.css', '.html')

# What lint and the typechecks read: a change to anything else cannot change their result.
SOURCES = SCANNED + ('.json', '.jsonc', '.d.ts')
RESOLVE = ('', '.ts', '.tsx', '.mts', '.mjs', '.js', '/index.ts', '/index.tsx', '/index.mjs')

# Module specifiers, quoted strings that look like repository paths ('./x', 'db/sql/'), and bare
# quoted names, which count only when they name a sibling (join(here, 'terraform')).
SPECIFIER = re.compile(r'''(?:\bfrom|\bimport|\brequire)\s*\(?\s*(['"])([^'"\s]+)\1''')
PATHLIKE = re.compile(r'''(['"`])((?:\.{1,2}/|[\w@.-]+/)[\w@./-]*)\1''')
SIBLING = re.compile(r'''(['"`])([\w@][\w@.-]*)\1''')

# Shell scripts, with or without a .sh name (deploy/start, deploy/test-volume), and the paths they
# name unquoted: from the repository root (`bash deploy/compose`, `-f compose.yaml`) or beside
# the script (`source "$(dirname "$0")/volume-metadata"`). A bare name counts as a root file only
# when one exists by that name, quoted or not: infra/container/lint.py reads root / 'Dockerfile'.
SHEBANG = re.compile(r'#!\s*/(?:usr/)?bin/(?:env\s+)?(?:ba)?sh\b')
SHELL_PATH = re.compile(r'''(?<![\w$@./}-])((?:\.{1,2}/)*[\w@.-]+(?:/[\w@.-]+)+)''')
SHELL_HERE = re.compile(r'''\$\(dirname\s+"?\$\{?(?:0|BASH_SOURCE(?:\[0\])?)\}?"?\)/([\w@./-]+)''')
SHELL_WORD = re.compile(r'''(?<![\w$@./}-])([\w@.-]+)(?![\w@/-])''')
# `cd "$(dirname "$0")/REL"`: later relative paths and $PWD/ name files from there. A file sourced
# from $REPO/ (the repository root, as deploy.sh sets it) is part of the script that sources it;
# a script it merely names under $REPO/ may run only on a host, so that is not an edge.
SHELL_CD = re.compile(r'''\bcd\s+"?\$\(dirname\s+"?\$\{?(?:0|BASH_SOURCE(?:\[0\])?)\}?"?\)/?([\w@./-]*)''')
SHELL_HERE_PWD = re.compile(r'''\$\{?PWD\}?/([\w@.-]+(?:/[\w@.-]+)*)''')
SHELL_SOURCED = re.compile(r'''(?:^|[;&|(]|\s)(?:source|\.)\s+"?\$\{?REPO\}?/([\w@./-]+)''', re.M)

# What every check reads: the root configuration and lockfiles, the attributes git applies on
# checkout, the checker itself, and the migrations db/index.ts names by bare file name, out of the
# graph's sight. A change to one runs everything. Any other root file is an input only of the
# checks that read it: the Dockerfile builds an image, it does not rerun the browser suites.
SHARED = ('package.json', 'package-lock.json', 'tsconfig.json', 'pyproject.toml', 'uv.lock',
          '.gitattributes')
SHARED_PREFIXES = ('tools/ci/', 'db/migrations/')

# Changed files no local check can run, each with the reason. They never fail the push; the gate
# lists them as not tested on every push that changes them.
UNTESTED = Path(__file__).resolve().parent / 'untested.json'

# The production wallet bundle's entry points; following their graph reaches every shipped web
# and shared source, CSS stylesheet and font without hiding orphaned specs under web/tests/.
WEB_APP_ROOTS = (
    'web/vite.config.ts',
    'web/index.html',
    'web/main.tsx',
    'web/favicon.svg',
    'web/env.d.ts',
    'web/package.json',
)

# The wallet UI specs a phone runs: the others behave the same on every viewport, and desktop
# Chromium runs all of them.
PHONE_SPECS = ('frontend.spec.ts', 'layout.spec.ts', 'navigation.spec.ts', 'activity.spec.ts',
               'visual.spec.ts', 'model.spec.ts')

# Steps that are not *.test.* files. Each depends on its own explicit entry files (and its own
# Playwright testDir when it runs every spec there), never coarse 'web/' or 'shared/' prefixes.
BROWSER = {
    'web build': WEB_APP_ROOTS,
    'history browser': ('web/tests/history.chromium.ts', *WEB_APP_ROOTS),
    'block poll browser': ('web/tests/blockPoll.chromium.ts', *WEB_APP_ROOTS),

    # The wallet UI suite (web/tests/ui) over the preview mock: every spec on desktop Chromium
    # (behaviour, accessibility, layout, passkey signing and pixel baselines), and on a phone the
    # specs whose behaviour or geometry differs there. WebKit, iPhone and Firefox stay a manual
    # run (cd web && npm run test:ui): they double the time and the gate runs on every push.
    'wallet ui': (*WEB_APP_ROOTS, 'web/tests/ui/playwright.config.ts', 'web/tests/ui/server.ts',
                  'web/tests/ui/'),
    'wallet ui phone': (*WEB_APP_ROOTS, 'web/tests/ui/playwright.config.ts',
                        'web/tests/ui/server.ts',
                        'web/tests/ui/__screenshots__/darwin/phone-chromium/',
                        *(f'web/tests/ui/{spec}' for spec in PHONE_SPECS)),

    # Wallet redesign journeys (web/tests/design-e2e) over the preview mock on desktop and phone.
    'wallet redesign': (*WEB_APP_ROOTS, 'web/tests/design-e2e/playwright.config.ts',
                        'web/tests/design-e2e/redesign.spec.ts', 'web/tests/ui/server.ts'),

    # The live-status and panel journeys over the same mock, and the admin dashboard's suite.
    'wallet journeys': (*WEB_APP_ROOTS, 'web/live-status/playwright.config.ts',
                        'web/live-status/liveStatus.spec.ts',
                        'web/navigation/playwright.config.ts', 'web/navigation/panels.spec.ts',
                        'web/tests/ui/server.ts'),
    'admin ui': ('web/tests/admin-design-e2e/playwright.config.ts',
                 'web/tests/admin-design-e2e/server.ts', 'web/tests/admin-design-e2e/'),

    # Journeys over the real app, database, outbox and scanner: the fee-payment journeys with a
    # virtual passkey, and the anonymous dashboard's top-ups on the hosted origin.
    'fee journeys': ('sim/sponsored/fee-payment.chromium.ts', *WEB_APP_ROOTS),
    'dashboard journeys': ('integration/demo-management/dashboard.chromium.ts', *WEB_APP_ROOTS),
    'fee browser': ('tools/fee-amm/browser/run.sh', *WEB_APP_ROOTS),
    'passkey browser': ('tools/passkey-browser/run.mjs', *WEB_APP_ROOTS),

    # Renders the release's compose.yaml with and without the observability overlay. The
    # collector's code and the Terraform beside it are other checks' inputs, not this one's.
    'compose contract': ('deploy/observability/tests/compose.py',
                         'deploy/observability/compose.yaml', 'compose.yaml'),
}

PORT_VARIABLES = {
    'admin ui': 'ADMIN_DESIGN_PORT',
    'wallet redesign': 'DESIGN_PORT',
}

# Lanes that need Playwright's Chromium, and the longest a browser lane may take outside a sweep:
# the wallet UI suite runs about 870 cases on desktop Chromium.
CHROMIUM = set(BROWSER) - {'web build', 'compose contract'}
BROWSER_DEADLINE = 600
PYTHON = {
    'contracts/tests': ('contracts/',),
    'tools/ci': ('tools/ci/',),
}

# The gate's own suite names repository paths as data: the typecheck projects, browser entries
# and lanes above, and the paths its plans assert on. A change to one selects it, but naming a
# file is not running it, so it covers no file outside tools/ci.
MENTIONS = ('tools/ci',)

# deploy.sh, and the operator it sources, name host steps as data: a script in a command they send
# over SSM runs on a host, not here. What reads one reads it and the files it sources, not every
# script it names, so those keep their own checks or excuses. A change to a named script still
# selects every check that reads the hub.
HUBS = ('deploy.sh', 'deploy/recovery/operator')

# The recovery rehearsal. Its inputs are its own files, every file its Python names (read as
# text, so their imports are not inputs: first-run.ts imports half the server, the rehearsal none
# of it), the ledger's storage modules, and migrateService's module with what that imports, where
# it finds each migration's SQL. It checks and removes only the containers labelled with the token
# the gate hands it, on the daemon the recovery tooling pins (ops/s3-recovery/common.py).
REHEARSAL = {'recovery rehearsal': dict(entry='ops/s3-recovery/rehearse.py',
                                        reads=('ops/s3-recovery/', 'server/storage/'),
                                        imports=('server/storage/migration.ts',))}
REHEARSAL_DOCKER = ['docker', '--host', 'unix:///var/run/docker.sock']

# Deployment lanes: the recipe, scripts and configuration the release ships, run offline here.
# Docker and Terraform are their only prerequisites; nothing reaches AWS, a host or a service.
# Each runs when its entry (the first root) exists, and reads its roots and everything they name.
# An image also reads its ignore file and every tracked file of its build context; it builds
# every stage and exports nothing. The terraform lanes copy the module's tracked files, then
# init without a backend, validate and run its mock-provider tests (tools/ci/terraform.py).
DEPLOY = {
    'image app': ('Dockerfile',),
    'image local': ('local/Dockerfile',),
    'first-run package': ('deploy/test-first-run-package',),
    'volume records': ('deploy/test-volume',),
    'proxy config': ('deploy/proxy.conf', 'compose.yaml'),
    'local compose': ('local/compose.yaml',),
    'terraform staging': ('infra/hosted-staging/terraform/',),
    'terraform pool broker': ('infra/hosted-staging/pool-broker/',),
    'terraform observability': ('deploy/observability/terraform/',),

    # Wallet recovery's authority image and its rollout, each by its own offline test (usage in
    # each script's header). The bridge image journey runs the production authority image with
    # Chromium, both PostgreSQL clusters and the wallet ledger, with AWS and Moderato simulated.
    'image recovery': ('Dockerfile.recovery',),
    'recovery proxy': ('deploy/recovery/tests/proxy',),
    'recovery private proxy': ('deploy/recovery/tests/private-proxy',),
    'recovery render': ('deploy/recovery/tests/render',),
    'recovery wallet start': ('deploy/recovery/tests/wallet-start',),
    'recovery key': ('deploy/recovery/tests/key',),
    'recovery deploy': ('deploy/recovery/tests/deploy',),
    'recovery journal': ('deploy/recovery/tests/journal',),
    'recovery plan': ('deploy/recovery/tests/plan',),
    'recovery bridge return': ('deploy/recovery/tests/bridge-return',),
    'recovery bridge image': ('integration/recovery-bridge/image',),
}

# Each image's build context and build arguments. The app's browser pin and manifest digest are
# web/preview/mock.ts's synthetic public values: build-pin.ts refuses an image without them.
PIN = ('{"chainId":42431,"decimals":6,"token":"0x2000000000000000000000000000000000000001",'
       '"controller":"0x2000000000000000000000000000000000000002",'
       '"sponsor":"0x2000000000000000000000000000000000000003",'
       '"explorer":"https://explore.testnet.tempo.xyz","maxFeeUnits":"100000"}')
IMAGES = {
    'image app': ('.', {'VITE_DEMOUSD_DEPLOYMENT': PIN, 'MANIFEST_SHA256': 'c' * 64}),
    'image local': ('.', {}),
    'image recovery': ('.', {}),
}

# The engine and CLI the deployment lanes use: the rehearsal's engine. The private CLI
# configuration loads plugins (Buildx, Compose) only from these install directories, as
# deploy/test-first-run-package does: Docker Desktop's bundle on macOS, Homebrew, and the Linux
# package locations. ~/.docker is never read.
DOCKER = REHEARSAL_DOCKER
DOCKER_PLUGINS = ('/Applications/Docker.app/Contents/Resources/cli-plugins',
                  '/opt/homebrew/lib/docker/cli-plugins', '/usr/local/lib/docker/cli-plugins',
                  '/usr/local/libexec/docker/cli-plugins', '/usr/lib/docker/cli-plugins',
                  '/usr/libexec/docker/cli-plugins')

# Providers download once into this cache, shared by every checkout of this machine.
TERRAFORM_PLUGINS = Path.home() / '.cache/demousd/terraform-plugins'

# Formal TLA+ model checks (tla/run.py) and real-DST trace validation (tla/trace_validate.py).
# Trace validation runs seeded DST workloads against PostgreSQL and validates emitted traces with
# stock tla2tools.jar against tla/trace/MintRedemptionAccountingTrace.tla.
TLA = {
    'tla models': ('tla/run.py', 'tla/'),
    'tla trace validation': (
        'tla/trace_validate.py',
        'tla/trace/',
        'tla/accounting/MintRedemptionAccounting.tla',
        'sim/trace/emit.ts',
        'db/migrations/',
    ),
}
TLA_NEEDS_POSTGRES = frozenset({'tla trace validation'})
TLA_TOOLS = Path.home() / '.cache/demousd/tla-tools'

# The deterministic simulation lane: its entry file, then what else it reads. It migrates its
# template from db/migrations, which db/index.ts names by bare file name, out of the graph's sight.
SIMULATION = {'simulation': ('sim/lane.ts', 'db/migrations/')}
SIM_BUDGET = 5.0

# A sweep's lane budget, and the deadline of a sweep's test lanes: its searches run for minutes.
SIM_SWEEP_BUDGET = 300.0
SWEEP_DEADLINE = 3600

# What makes a file a property: it imports fast-check or Hypothesis, or it is the run budget
# (sim/budget.ts) that sizes them. A sweep runs every check that reaches one, at sweep counts.
PROPERTY = re.compile(r'''(['"])fast-check\1|^[ \t]*(?:from|import)[ \t]+hypothesis\b''', re.M)
BUDGET = 'sim/budget.ts'

# Static checks over every source file, each cached like a test. determinism.py is the seam lint.
STATIC = ('lint', 'determinism')
TYPECHECKS = {name: [] if project == '.' else ['-p', project]
              for name, project in gate.TYPESCRIPT_PROJECTS.items()}


FREE_PORT_ATTEMPTS = 16


def free_port():
    """A port nothing listens on now, so a leftover server never fails or feeds a browser lane.

    Browsers and Playwright resolve `localhost` to ::1 as well as 127.0.0.1, and macOS lets an
    IPv4 bind succeed while another process listens on the same IPv6 port. Hold the IPv4 port
    and require the IPv6 loopback bind too, unless this host has no IPv6 loopback at all.
    """

    for _ in range(FREE_PORT_ATTEMPTS):
        with socket.socket() as ipv4:
            ipv4.bind(('127.0.0.1', 0))
            port = ipv4.getsockname()[1]
            assert 0 < port < 65536, port

            try:
                with socket.socket(socket.AF_INET6) as ipv6:
                    ipv6.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
                    ipv6.bind(('::1', port))
            except OSError as error:
                if error.errno in (errno.EADDRNOTAVAIL, errno.EAFNOSUPPORT):
                    return port

                if error.errno != errno.EADDRINUSE:
                    raise

                continue

            return port

    raise RuntimeError(f'no loopback port free on IPv4 and IPv6 after {FREE_PORT_ATTEMPTS} tries')


def git(*args):
    return subprocess.run(['git', *args], cwd=ROOT, check=True, capture_output=True,
                          text=True).stdout


def shared_input(path):
    """Whether every check reads `path` (SHARED), so that every pass-cache key includes it."""
    return path in SHARED or path.startswith(SHARED_PREFIXES)


def everything_reason(path):
    """Changes that can alter any result regardless of the import graph."""

    if path in SHARED:
        return f'root file {path}'

    for prefix in SHARED_PREFIXES:
        if path.startswith(prefix):
            return f'{prefix} changed'

    return None


def excuses():
    """Path -> why no local check can run it (tools/ci/untested.json)."""
    reasons = json.loads(UNTESTED.read_text())
    assert all(isinstance(reason, str) and reason for reason in reasons.values()), UNTESTED
    return reasons


# ---------------------------------------------------------------- dependency graph

def resolve(candidate, origin, files, directories):
    """Repository paths a specifier or quoted string in `origin` refers to (may be several)."""

    if candidate.startswith(('./', '../')):
        base = posixpath.normpath(posixpath.join(posixpath.dirname(origin), candidate))
    else:
        base = posixpath.normpath(candidate)

    if base.startswith('../') or base == '..':
        return ()

    stem = base[:-3] if base.endswith('.js') else None

    for suffix in RESOLVE:
        if base + suffix in files:
            return (base + suffix,)

        if stem and stem + suffix in files:
            return (stem + suffix,)

    # A directory reference (fixture folders, migrations read with readdir) depends on its files.
    return directories.get(base.rstrip('/'), ())


def build_graph(files, read):
    """Edges from each scanned file to the repository files it imports or names."""
    directories = {}

    for path in files:
        parts = path.split('/')

        for depth in range(1, len(parts)):
            directories.setdefault('/'.join(parts[:depth]), []).append(path)

    graph = {}
    roots = {path for path in files if '/' not in path and not path.endswith('.md')}

    for path in files:
        named = path.endswith(SCANNED)

        # An extensionless file is read only to find a shell script's interpreter line.
        if not named and '.' in posixpath.basename(path):
            continue

        text = read(path)
        script = path.endswith('.sh') or bool(SHEBANG.match(text))

        if not (named or script):
            continue

        edges = set()

        for pattern in (SPECIFIER, PATHLIKE):
            for match in pattern.finditer(text):
                edges.update(resolve(match[2], path, files, directories))

        for match in SIBLING.finditer(text):
            edges.update(resolve('./' + match[2], path, files, directories))
            edges.update({match[2]} & roots)

        if script:
            # Stand-ins for a file in each directory the script changes to, to resolve against.
            here = [posixpath.join(posixpath.normpath(posixpath.join(posixpath.dirname(path),
                                                                     match[1] or '.')), 'script')
                    for match in SHELL_CD.finditer(text)]
            here = [origin for origin in here if not origin.startswith('../')]

            # From a directory it changed to, only an exact file counts: inline Dockerfiles and
            # bind mounts name directories (`COPY ... ./deploy`, `$PWD/deploy/$f`) as data.
            for match in SHELL_PATH.finditer(text):
                edges.update(resolve(match[1], path, files, directories))

                for origin in here:
                    edges.update(resolve(match[1], origin, files, {}))

            for match in SHELL_HERE_PWD.finditer(text):
                for origin in here:
                    edges.update(resolve('./' + match[1], origin, files, {}))

            for match in SHELL_SOURCED.finditer(text):
                edges.update(resolve('./' + match[1], 'script', files, directories))

            for match in SHELL_HERE.finditer(text):
                edges.update(resolve('./' + match[1], path, files, directories))

            edges.update(set(SHELL_WORD.findall(text)) & roots)

        edges.discard(path)
        graph[path] = edges

    return graph, directories


def ignore_rules(text):
    """A .dockerignore as (pattern, re-include) pairs, in order (moby/patternmatcher)."""
    rules = []

    for line in text.splitlines():
        line = line.strip()

        if not line or line.startswith('#'):
            continue

        include = line.startswith('!')
        pattern = posixpath.normpath(line.lstrip('!').strip()).lstrip('/')
        parts = []
        index = 0

        while index < len(pattern):
            if pattern.startswith('**/', index):
                parts.append('(?:.*/)?')
                index += 3
            elif pattern.startswith('/**', index) and index + 3 == len(pattern):
                parts.append('(?:/.*)?')
                index += 3
            elif pattern.startswith('**', index):
                parts.append('.*')
                index += 2
            elif pattern[index] == '*':
                parts.append('[^/]*')
                index += 1
            elif pattern[index] == '?':
                parts.append('[^/]')
                index += 1
            else:
                assert pattern[index] not in '[\\', f'unsupported ignore pattern {line}'
                parts.append(re.escape(pattern[index]))
                index += 1

        rules.append((re.compile(''.join(parts)), include))

    return rules


def in_context(path, rules):
    """Whether Docker sends `path` (relative to the context): the last rule that matches it or
    one of its parent directories decides."""
    parents = ['/'.join(path.split('/')[:depth]) for depth in range(1, path.count('/') + 1)]
    ignored = False

    for pattern, include in rules:
        if any(pattern.fullmatch(candidate) for candidate in (path, *parents)):
            ignored = not include

    return not ignored


def image_inputs(name, files, read):
    """An image's Dockerfile, its ignore file (`<Dockerfile>.dockerignore` before the context's
    .dockerignore, as BuildKit chooses) and every tracked file of its build context."""
    dockerfile = DEPLOY[name][0]
    context, _ = IMAGES[name]
    prefix = '' if context == '.' else context.rstrip('/') + '/'
    ignore = next((path for path in (dockerfile + '.dockerignore', prefix + '.dockerignore')
                   if path in files), None)
    rules = ignore_rules(read(ignore)) if ignore else []
    sent = {path for path in files
            if path.startswith(prefix) and in_context(path.removeprefix(prefix), rules)}
    return sent | {dockerfile} | ({ignore} if ignore else set())


def closure(starts, graph):
    seen = set()
    stack = list(starts)

    while stack:
        path = stack.pop()

        if path not in seen:
            seen.add(path)
            stack.extend(graph.get(path, ()))

    return seen


# ---------------------------------------------------------------- selection

@dataclass
class Plan:
    reason: str
    full: bool = False
    node: dict = field(default_factory=dict)  # group -> files
    cases: dict = field(default_factory=dict)  # file -> permitted cases (None: whole suite)
    browser: list = field(default_factory=list)
    python: list = field(default_factory=list)
    simulation: list = field(default_factory=list)
    rehearsal: list = field(default_factory=list)
    deploy: list = field(default_factory=list)
    tla: list = field(default_factory=list)
    sim_budget: float = SIM_BUDGET  # seconds of new seeds; part of the lane's key
    sweep: bool = False  # simulation at sweep counts (SIM_SWEEP=1); part of every key
    static: list = field(default_factory=lambda: [*STATIC, *TYPECHECKS])
    keys: dict = field(default_factory=dict)  # (kind, name) -> content key of a passing run
    cached: int = 0
    untested: list = field(default_factory=list)  # (changed path, why) that no check reads
    excused: list = field(default_factory=list)  # (changed path, reason) from untested.json

    @property
    def needs_postgres(self):
        return bool(self.node.get('database') or self.node.get('sim') or self.node.get('recovery')
                    or self.simulation or any(name in TLA_NEEDS_POSTGRES for name in self.tla))

    def size(self):
        """Checks this plan runs, the static ones included."""
        return (len(self.static) + sum(map(len, self.node.values())) + len(self.browser)
                + len(self.python) + len(self.simulation) + len(self.rehearsal)
                + len(self.deploy) + len(self.tla))


def inventory(files):
    tests = [f for f in files if f.endswith(('.test.ts', '.test.mjs'))]
    database = [f for f in tests if f.endswith('.database.test.ts')]

    # Simulation property files each clone their own databases from a private template and wait
    # mostly on PostgreSQL round trips, so they form a group with concurrent file slots.
    sim = [f for f in database if f.startswith('sim/')]
    recovery = [f for f in tests if f.startswith('tests/recovery/')]
    other = sorted(set(tests) - set(database) - set(recovery))
    return dict(database=sorted(set(database) - set(sim)), sim=sorted(sim),
                recovery=sorted(recovery), other=other)


def expand(roots, files, directories):
    starts = set()

    for root in roots:

        # A directory root means the code a step builds or serves, not unit tests beside it.
        # Only explicit web/tests/<suite>/ roots include *.spec.ts files beneath web/tests/.
        if root.endswith('/'):
            in_web_tests = root.startswith('web/tests/')
            starts.update(path for path in directories.get(root.rstrip('/'), ())
                          if not path.endswith(('.test.ts', '.test.mjs'))
                          and (in_web_tests or not path.startswith('web/tests/')))
        elif root in files:
            starts.add(root)

    return starts


def present(suite, files):
    return any(f == suite or f.startswith(suite.rstrip('/') + '/') for f in files)


def simulation_lanes(files):
    """Simulation lanes whose entry file exists, with their roots."""
    return {name: roots for name, roots in SIMULATION.items() if roots[0] in files}


def tla_lanes(files):
    """Formal TLA+ model-checking lanes whose runner exists, with their roots."""
    return {name: roots for name, roots in TLA.items() if roots[0] in files}


def rehearsal_lanes(files):
    """Rehearsals whose entry file exists."""
    return [name for name, spec in REHEARSAL.items() if spec['entry'] in files]


def rehearsal_inputs(name, files, graph, directories):
    """What a rehearsal reads: its files and every file their Python names (followed only out of
    Python), and the import closure of its `imports` roots."""
    spec = REHEARSAL[name]
    seen = set()
    stack = list(expand(spec['reads'], files, directories))

    while stack:
        path = stack.pop()

        if path not in seen:
            seen.add(path)

            if path.endswith('.py'):
                stack.extend(graph.get(path, ()))

    return seen | closure(expand(spec['imports'], files, directories), graph)


def deploy_lanes(files):
    """Deployment lanes whose entry (a file, or a directory with files) exists."""
    return [name for name, roots in DEPLOY.items() if present(roots[0], files)]


def deploy_inputs(name, files, graph, directories, read):
    """What a deployment lane reads: its roots and their closure, and an image's context."""
    seen = closure(expand(DEPLOY[name], files, directories), graph)
    return seen | (image_inputs(name, files, read) if name in IMAGES else set())


def full_plan(reason, files, groups):

    # Only suites that exist: deleting one must never break the gate. An empty group would run
    # node --test without files, which discovers every test (tests/recovery is gone: sim/).
    node = {group: tests for group, tests in groups.items() if tests}
    return Plan(reason, full=True, node=node, browser=list(BROWSER),
                python=[suite for suite in PYTHON if present(suite, files)],
                simulation=list(simulation_lanes(files)), rehearsal=rehearsal_lanes(files),
                deploy=deploy_lanes(files), tla=list(tla_lanes(files)))


def properties(files, read):
    """Files that define or size a property (PROPERTY)."""
    return {path for path in files
            if path == BUDGET or (path.endswith(SCANNED) and PROPERTY.search(read(path)))}


def sweep_plan(files, graph, directories, read, groups):
    """Every property suite in the repository at sweep counts: each test, step and Python suite
    that reaches a property file, and the simulation lane with its large budget. A test file runs
    only as its own entry, so a step that merely names its directory (web/) does not run it."""
    marked = properties(files, read)
    entries = {path for path in files if path.endswith(('.test.ts', '.test.mjs'))}
    pruned = {path: edges - entries for path, edges in graph.items()}
    reaches = lambda starts: bool(closure(starts, pruned) & marked)  # noqa: E731
    node = {group: kept for group, tests in groups.items()
            if (kept := [test for test in tests if reaches({test})])}
    browser = [name for name, roots in BROWSER.items()
               if reaches(expand(roots, files, directories))]
    python = [suite for suite, roots in PYTHON.items()
              if present(suite, files) and reaches(expand(roots, files, directories))]
    return Plan('sweep', full=True, node=node, browser=browser, python=python,
                simulation=list(simulation_lanes(files)), static=[], sim_budget=SIM_SWEEP_BUDGET,
                sweep=True)


def test_environment(home, plan):
    """The environment of every check: gate.py's, plus the simulation mode."""
    return dict(gate.environment(home), SIM_SWEEP='1' if plan.sweep else '0')


def select(changed, files, graph, directories, groups, read=None):
    """Plan for `changed` paths against the tracked `files` and their reference graph. push_plan
    builds the graph over deleted paths too, so what still names a deleted file is selected."""

    if not changed:
        return Plan('no changes against the merge base', static=[])

    read = read or (lambda path: (ROOT / path).read_text(errors='replace'))
    reason = next(filter(None, map(everything_reason, sorted(changed))), None)

    # A full plan still maps every change: a file no check reads is untested in any plan.
    plan = full_plan(reason, files, groups) if reason else Plan(f'{len(changed)} changed file(s)')
    reached = {path for path in changed if shared_input(path)}
    covering = coverage_graph(graph, files, directories, read)

    # `reads` gives a check's inputs over a graph: all of them select it; those reached past a
    # hub only through what it sources count as read.
    def visit(target, name, reads):
        nonlocal reached
        seen = reads(graph)

        if seen & changed and not plan.full:
            target.append(name)

        if name not in MENTIONS:
            reached |= reads(covering) if seen.intersection(HUBS) else seen

    for name, tests in groups.items():
        selected = []

        for test in tests:
            visit(selected, test, lambda g, t=test: closure({t}, g))

        if selected:
            plan.node[name] = selected

    for steps, target in ((BROWSER, plan.browser), (PYTHON, plan.python),
                          (simulation_lanes(files), plan.simulation),
                          (tla_lanes(files), plan.tla)):
        for name, roots in steps.items():
            visit(target, name, lambda g, r=roots: closure(expand(r, files, directories), g))

    for name in rehearsal_lanes(files):
        visit(plan.rehearsal, name, lambda g, n=name: rehearsal_inputs(n, files, g, directories))

    for name in deploy_lanes(files):
        visit(plan.deploy, name, lambda g, n=name: deploy_inputs(n, files, g, directories, read))

    # The typechecks read their project files; any other static result is no test of a file.
    reached |= {(args[1] if args[1].endswith('.json') else args[1] + '/tsconfig.json')
                for args in TYPECHECKS.values() if args}
    account(plan, changed, reached, files, graph)

    # Docs or data alone need no lint or typecheck (and so no installed dependencies).
    if not plan.full and not any(path.endswith(SOURCES) for path in changed):
        plan.static = []

    return plan


def coverage_graph(graph, files, directories, read):
    """`graph` with each hub's edges cut down to the files it sources."""
    covering = dict(graph)

    for hub in HUBS:
        if hub in graph:
            covering[hub] = {target for match in SHELL_SOURCED.finditer(read(hub))
                             for target in resolve('./' + match[1], 'script', files, directories)}

    return covering


def account(plan, changed, reached, files, graph):
    """Record each changed file no check reads as untested, or as excused with its reason. A
    deleted one counts only through the files that still name it and no check reads."""
    reasons = excuses()
    found = {}

    for path in sorted(changed - reached):
        if path in files:
            found.setdefault(path, 'no check reads it')
            continue

        for referrer, edges in sorted(graph.items()):
            if (path in edges and referrer in files and referrer not in reached
                    and not shared_input(referrer)):
                found.setdefault(referrer, f'names deleted {path}')

    for path, why in sorted(found.items()):
        if path.endswith('.md'):
            continue

        if path in reasons:
            plan.excused.append((path, reasons[path]))
        else:
            plan.untested.append((path, why))


def changed_files(base_ref):
    try:
        base = git('merge-base', base_ref, 'HEAD').strip()
    except subprocess.CalledProcessError:
        return None, None

    committed = git('diff', '--name-only', '--no-renames', '-z', base, 'HEAD').split('\0')
    uncommitted = git('diff', '--name-only', '--no-renames', '-z', 'HEAD').split('\0')
    return base, {path for path in (*committed, *uncommitted) if path}


# ---------------------------------------------------------------- pass cache

def digest(paths, memo):
    total = hashlib.sha256()

    for path in sorted(paths):
        if path not in memo:
            try:
                memo[path] = hashlib.sha256((ROOT / path).read_bytes()).hexdigest()
            except OSError:
                memo[path] = 'missing'

        total.update(f'{path}\0{memo[path]}\n'.encode())

    return total.hexdigest()


def environment_key(files, memo):
    """Inputs every check shares: SHARED files, runtimes, the database image."""
    return digest([f for f in files if shared_input(f)], memo) + node_version() + IMAGE + sys.platform


@functools.cache
def node_version():
    return subprocess.run(['node', '--version'], capture_output=True, text=True).stdout.strip()


def attach_keys(plan, files, graph, directories, read=None):
    memo = {}
    read = read or (lambda path: (ROOT / path).read_text(errors='replace'))

    # The mode changes what every simulation property runs, so no pass stands in for the other.
    shared = environment_key(files, memo) + ('|sweep' if plan.sweep else '|push')
    key = lambda kind, name, starts: hashlib.sha256(  # noqa: E731
        f'{shared}|{kind}|{name}|{digest(closure(starts, graph), memo)}'.encode()).hexdigest()

    sources = {f for f in files if f.endswith(SOURCES)}

    for name in plan.static:
        plan.keys['static', name] = key('static', name, sources)

    for tests in plan.node.values():
        for test in tests:
            plan.keys['node', test] = key('node', test, {test})

    for kind, steps, names in (('browser', BROWSER, plan.browser),
                               ('python', PYTHON, plan.python),
                               ('tla', TLA, plan.tla)):
        for name in names:
            plan.keys[kind, name] = key(kind, name, expand(steps[name], files, directories))

    for name in plan.rehearsal:
        inputs = rehearsal_inputs(name, files, graph, directories)
        plan.keys['rehearsal', name] = hashlib.sha256(
            f'{shared}|rehearsal|{name}|{digest(inputs, memo)}'.encode()).hexdigest()

    for name in plan.deploy:
        inputs = deploy_inputs(name, files, graph, directories, read)
        plan.keys['deploy', name] = hashlib.sha256(
            f'{shared}|deploy|{name}|{digest(inputs, memo)}'.encode()).hexdigest()

    # The budget is an input: the lane's new seeds are drawn from this key.
    for name in plan.simulation:
        plan.keys['simulation', name] = key('simulation', f'{name} {plan.sim_budget:g}s',
                                            expand(SIMULATION[name], files, directories))


def load_passes():
    try:
        return set(json.loads((CACHE / 'passed.json').read_text()))
    except (OSError, ValueError, TypeError):
        return set()


def save_passes(passes):
    CACHE.mkdir(parents=True, exist_ok=True)
    scratch = CACHE / f'passed.{os.getpid()}.json'
    scratch.write_text(json.dumps(sorted(passes)[-20000:]))
    scratch.replace(CACHE / 'passed.json')


def drop_cached(plan, passes):
    """Remove checks whose exact inputs already passed."""
    fresh = lambda kind, name: plan.keys.get((kind, name)) not in passes  # noqa: E731
    before = plan.size()
    plan.static = [name for name in plan.static if fresh('static', name)]
    plan.node = {group: kept for group, tests in plan.node.items()
                 if (kept := [t for t in tests if fresh('node', t)])}
    plan.browser = [name for name in plan.browser if fresh('browser', name)]
    plan.python = [name for name in plan.python if fresh('python', name)]
    plan.simulation = [name for name in plan.simulation if fresh('simulation', name)]
    plan.rehearsal = [name for name in plan.rehearsal if fresh('rehearsal', name)]
    plan.deploy = [name for name in plan.deploy if fresh('deploy', name)]
    plan.tla = [name for name in plan.tla if fresh('tla', name)]
    plan.cached = before - plan.size()


# ---------------------------------------------------------------- environment checks

def stale_packages():
    lock = json.loads((ROOT / 'package-lock.json').read_text())['packages']

    try:
        installed = json.loads((ROOT / 'node_modules/.package-lock.json').read_text())['packages']
    except (OSError, ValueError, KeyError):
        return ['node_modules']

    return sorted(path.removeprefix('node_modules/') for path, meta in lock.items()
                  if path and not meta.get('optional')
                  and installed.get(path, {}).get('version') != meta.get('version'))


@contextlib.contextmanager
def postgres():
    """A throwaway production-image PostgreSQL on a random loopback port."""

    if not shutil.which('docker'):
        raise gate.SafeRefusal('Docker is required for the selected database tests')

    password = secrets.token_hex(24)
    env = dict(os.environ, POSTGRES_PASSWORD=password)
    run = lambda *args: subprocess.run(['docker', *args], env=env, check=True,  # noqa: E731
                                       capture_output=True, text=True).stdout.strip()

    try:
        container = run('run', '-d', '--rm', '--tmpfs', '/var/lib/postgresql',
                        '-e', 'POSTGRES_PASSWORD', '-p', '127.0.0.1::5432', IMAGE,

                        # Concurrent database tests each open their own pools.
                        '-c', 'max_connections=500')
    except subprocess.CalledProcessError as error:
        raise gate.SafeRefusal(f'could not start {IMAGE}: {error.stderr.strip()[-200:]}') from None

    try:
        for _ in range(300):
            ready = subprocess.run(['docker', 'exec', container, 'pg_isready', '-qh', '127.0.0.1',
                                    '-U', 'postgres'], capture_output=True)

            if ready.returncode == 0:
                break

            time.sleep(0.1)
        else:
            raise gate.SafeRefusal(f'{IMAGE} did not become ready within 30 seconds')

        psql = ('exec', container, 'psql', '-qtAU', 'postgres', '-c')

        if run(*psql, 'SHOW server_version_num') != '180007':
            raise gate.SafeRefusal(f'{IMAGE} is not PostgreSQL 18.7')

        run(*psql, 'CREATE DATABASE demousd_test')
        run(*psql, 'CREATE DATABASE demousd_recovery')
        port = run('port', container, '5432/tcp').splitlines()[0].rsplit(':', 1)[1]
        base = f'postgresql://postgres:{password}@127.0.0.1:{port}/'
        yield dict(DATABASE_URL=base + 'demousd_test', RECOVERY_DATABASE_URL=base + 'demousd_recovery')
    finally:
        subprocess.run(['docker', 'rm', '-f', container], capture_output=True)


# ---------------------------------------------------------------- execution

abort = threading.Event()
children = set()
children_lock = threading.Lock()


def execute(argv, env, log, seconds):
    if abort.is_set():
        raise gate.SafeRefusal('cancelled')

    child = subprocess.Popen(argv, cwd=ROOT, env=env, stdin=subprocess.DEVNULL, stdout=log,
                             stderr=subprocess.STDOUT, start_new_session=True)

    with children_lock:
        children.add(child)

    deadline = time.monotonic() + seconds

    try:
        while child.poll() is None:
            if abort.is_set() or time.monotonic() > deadline:
                kill(child)
                child.wait()
                raise gate.SafeRefusal('cancelled' if abort.is_set() else f'deadline {seconds}s')

            time.sleep(0.05)
    finally:
        with children_lock:
            children.discard(child)

    if child.returncode:
        raise gate.SafeRefusal(f'exit {child.returncode}')


def kill(child):
    """Kill a lane and every process below it, whichever group or session each has moved to.

    Playwright starts its web servers and browsers detached, as leaders of new sessions, so killing
    the lane's group alone left them running after every aborted lane. A killed parent's children
    move to launchd and can no longer be found, so the whole tree is stopped first, down to the
    last process it forked meanwhile, and only then killed. A stopped process keeps its PID, so no
    PID is reused before its kill.
    """
    signals = contextlib.suppress(ProcessLookupError, PermissionError)

    with signals:
        os.killpg(child.pid, signal.SIGSTOP)

    stopped = set()

    while fresh := descendants(child.pid) - stopped:
        for pid in fresh:
            with signals:
                os.kill(pid, signal.SIGSTOP)

        stopped |= fresh

    with signals:
        os.killpg(child.pid, signal.SIGKILL)

    for pid in stopped:
        with signals:
            os.kill(pid, signal.SIGKILL)


def descendants(root):
    """The PIDs of every live process below `root`."""
    table = subprocess.run(['ps', '-A', '-o', 'pid=,ppid='], capture_output=True, text=True,
                           check=True).stdout
    below = {}

    for line in table.splitlines():
        pid, parent = map(int, line.split())
        below.setdefault(parent, []).append(pid)

    found = set()
    frontier = [root]

    while frontier:
        for pid in below.get(frontier.pop(), ()):
            if pid not in found:
                found.add(pid)
                frontier.append(pid)

    return found


@dataclass
class Lane:
    name: str
    steps: list  # (argv, env overrides, seconds, verify or None)
    proves: list = field(default_factory=list)  # pass-cache keys recorded when the lane passes
    cleanup: object = None  # called once every lane has stopped, whatever happened
    port_variable: str = ''  # Playwright's server port is assigned at admission, not in the queue


def worker_limits():

    # Node file processes and Chromium workers are memory-heavy. Even on large machines keep
    # at most two concurrent lanes, each with at most eight managed child workers.
    cpus = getattr(os, 'process_cpu_count', os.cpu_count)() or 1
    lanes = min(2, cpus)
    slots = min(8, cpus // lanes)
    return lanes, slots, min(slots, max(1, cpus // 3))


def _static_lanes(plan, file_slots):
    lanes = []

    if 'lint' in plan.static:
        argv = ['npm', 'run', '--silent', 'lint', '--', f'--threads={file_slots}']
        lanes.append(Lane('lint', [(argv, {}, 120, None)],
                          [plan.keys.get(('static', 'lint'))]))

    if 'determinism' in plan.static:
        argv = [sys.executable, '-I', '-B', 'tools/ci/determinism.py']
        lanes.append(Lane('determinism', [(argv, {}, 120, None)],
                          [plan.keys.get(('static', 'determinism'))]))

    for name, args in TYPECHECKS.items():
        if name not in plan.static:
            continue

        argv = ['node_modules/.bin/tsc', *args, '--noEmit', '--incremental',
                '--tsBuildInfoFile', str(CACHE / f'{name}.tsbuildinfo')]
        lanes.append(Lane(f'types {name}', [(argv, {}, 300, None)],
                          [plan.keys.get(('static', name))]))

    return lanes


def _node_lanes(plan, home, urls, file_slots, deadline):
    lanes = []
    slots = dict(database=file_slots, sim=file_slots, other=file_slots, recovery=1)
    env_for = dict(database=dict(DATABASE_URL=urls.get('DATABASE_URL')),
                   sim=dict(DATABASE_URL=urls.get('DATABASE_URL')),
                   recovery=dict(RECOVERY_DATABASE_URL=urls.get('RECOVERY_DATABASE_URL')),
                   other={})

    for group, files in plan.node.items():
        steps, sockets = [], []

        for index, (batch, names) in enumerate(gate.case_batches(files, plan.cases)):
            private = home / f'{group}-{index}'
            private.mkdir(mode=0o700)
            report = private / 'results.tap'
            argv = ['node', '--import', 'tsx', '--test', f'--test-concurrency={slots[group]}',
                    *gate.case_args(names), '--test-reporter=spec',
                    '--test-reporter-destination=stdout', '--test-reporter=tap',
                    f'--test-reporter-destination={report}', *batch]
            sockets.append(short_tmpdir())
            overrides = dict(env_for[group], HOME=str(private), TMPDIR=sockets[-1])
            verify = lambda r=report, n=names: gate.check_tap(r, n)  # noqa: E731
            steps.append((argv, overrides, deadline, verify))

        lanes.append(Lane(f'node {group} ({len(files)} files)', steps,
                          [plan.keys['node', path] for path in files],
                          functools.partial(remove_trees, sockets)))

    return lanes


def _browser_lanes(plan, browser_workers, deadline):
    def playwright(config, *args):
        return ['node_modules/.bin/playwright', 'test', '-c', config, '--reporter=line',
                f'--workers={browser_workers}', *args]

    wallet = 'web/tests/ui/playwright.config.ts'
    commands = {
        'web build': [['npm', 'run', '--silent', 'build']],
        'history browser': [['node', '--import', 'tsx', 'web/tests/history.chromium.ts']],
        'block poll browser': [['node', '--import', 'tsx', 'web/tests/blockPoll.chromium.ts']],
        'wallet ui': [playwright(wallet, '--project=chromium')],
        'wallet ui phone': [playwright(wallet, '--project=phone-chromium', *PHONE_SPECS)],
        'wallet redesign': [playwright('web/tests/design-e2e/playwright.config.ts',
                                       '--project=desktop', '--project=phone')],
        'wallet journeys': [
            playwright('web/live-status/playwright.config.ts', '--project=chromium',
                       '--project=phone-chromium'),
            playwright('web/navigation/playwright.config.ts'),
        ],
        'admin ui': [playwright('web/tests/admin-design-e2e/playwright.config.ts',
                                '--project=desktop', '--project=phone')],
        'fee journeys': [['node', '--import', 'tsx', 'sim/sponsored/fee-payment.chromium.ts']],
        'dashboard journeys': [['node', '--import', 'tsx', '--test',
                                'integration/demo-management/dashboard.chromium.ts']],
        'fee browser': [['sh', 'tools/fee-amm/browser/run.sh']],
        'passkey browser': [['node', 'tools/passkey-browser/run.mjs']],
        'compose contract': [['.venv/bin/python', '-I', 'deploy/observability/tests/compose.py',
                              'docker-compose']],
    }
    lanes = []

    for name in plan.browser:
        seconds = deadline if plan.sweep else BROWSER_DEADLINE
        port_variable = (PORT_VARIABLES.get(name, 'UI_PORT')
                         if commands[name][0][0] == 'node_modules/.bin/playwright' else '')
        lanes.append(Lane(name, [(argv, {}, seconds, None) for argv in commands[name]],
                          [plan.keys.get(('browser', name))], port_variable=port_variable))

    return lanes


def _extra_lanes(plan, home, urls, file_slots, deadline):
    lanes = []

    for name in plan.simulation:
        key = plan.keys.get(('simulation', name)) or '0'
        argv = ['node', '--import', 'tsx', 'sim/lane.ts', '--key', key,
                '--budget', f'{plan.sim_budget:g}']
        private = home / name
        private.mkdir(mode=0o700)
        overrides = dict(DATABASE_URL=urls.get('DATABASE_URL'), HOME=str(private),
                         TMPDIR=str(private))
        lanes.append(Lane(name, [(argv, overrides, 240 + 2 * plan.sim_budget, None)],
                          [plan.keys.get(('simulation', name))]))

    for suite in plan.python:
        report = home / (Path(suite).stem + '.xml')
        argv = ['.venv/bin/python', '-m', 'pytest', '-p', 'tools.ci.pytest_policy', '-q', '-ra',
                '--strict-markers', '-o', 'xfail_strict=1', f'--junitxml={report}', suite]
        verify = (lambda r=report, s=suite: gate.check_pytest(r, s == 'contracts/tests'))
        lanes.append(Lane(f'python {suite}', [(argv, {}, deadline, verify)],
                          [plan.keys.get(('python', suite))]))

    for name in plan.rehearsal:
        private = home / 'rehearsal'
        private.mkdir(mode=0o700)
        token = secrets.token_hex(16)
        argv = ['.venv/bin/python', '-B', REHEARSAL[name]['entry'], '--scratch', str(private),
                '--approve-fenced-fixture-sql', '--shared-docker', token]
        overrides = dict(HOME=str(private), TMPDIR=str(private))
        lanes.append(Lane(name, [(argv, overrides, deadline, None)],
                          [plan.keys.get(('rehearsal', name))],
                          functools.partial(remove_labelled, f'demousd.s3-run={token}')))

    for name in plan.deploy:
        private = home / re.sub(r'\W+', '-', name)
        private.mkdir(mode=0o700)
        sockets = short_tmpdir()
        overrides = dict(HOME=str(private), TMPDIR=sockets,
                         DOCKER_CONFIG=docker_config(private), DOCKER_HOST=DOCKER[2],
                         TF_PLUGIN_CACHE_DIR=str(TERRAFORM_PLUGINS))
        lanes.append(Lane(name, [(deploy_command(name, private), overrides, deadline, None)],
                          [plan.keys.get(('deploy', name))],
                          functools.partial(remove_trees, [sockets])))

    for name in plan.tla:
        overrides = {'TLA_CACHE_DIR': str(TLA_TOOLS)}

        for var in ('TLA2TOOLS_JAR', 'TLA2TOOLS', 'JAVA', 'JAVA_HOME'):
            if value := os.environ.get(var):
                overrides[var] = value

        if name in TLA_NEEDS_POSTGRES:
            overrides['DATABASE_URL'] = urls.get('DATABASE_URL')
            argv = [sys.executable, '-I', '-B', TLA[name][0]]
            lane_deadline = max(deadline, 480)
        else:
            argv = [sys.executable, '-I', '-B', TLA[name][0], '--workers', str(min(4, file_slots))]
            lane_deadline = deadline

        lanes.append(Lane(name, [(argv, overrides, lane_deadline, None)],
                          [plan.keys.get(('tla', name))]))

    return lanes


def lanes_for(plan, home, urls):
    _, file_slots, browser_workers = worker_limits()
    deadline = SWEEP_DEADLINE if plan.sweep else 600
    CACHE.mkdir(parents=True, exist_ok=True)
    return [
        *_static_lanes(plan, file_slots),
        *_node_lanes(plan, home, urls, file_slots, deadline),
        *_browser_lanes(plan, browser_workers, deadline),
        *_extra_lanes(plan, home, urls, file_slots, deadline),
    ]


def short_tmpdir():
    """A private TMPDIR for a lane's processes. Tests and tools bind Unix sockets there (the
    recovery listener, Terraform's providers), macOS refuses a socket path over 104 bytes, and the
    gate's own directories are too deep for one. A directory takes its parent's group on macOS
    (wheel, for /tmp), and the recovery listener refuses a directory in another group than the
    process's own."""
    path = tempfile.mkdtemp(prefix='demousd-', dir='/tmp')
    os.chown(path, -1, os.getgid())
    return path


def remove_trees(paths):
    for path in paths:
        shutil.rmtree(path, ignore_errors=True)


def docker_config(private):
    """A private Docker CLI configuration that names only the reviewed plugin directories."""
    config = private / 'docker-config'
    config.mkdir(mode=0o700)
    plugins = [directory for directory in DOCKER_PLUGINS if Path(directory).is_dir()]
    (config / 'config.json').write_text(json.dumps({'cliPluginsExtraDirs': plugins}))
    return str(config)


def deploy_command(name, private):
    """The argv of a deployment lane (DEPLOY), run from the repository root."""

    if name in IMAGES:
        context, args = IMAGES[name]
        build_args = [arg for key, value in args.items()
                      for arg in ('--build-arg', f'{key}={value}')]
        return [*DOCKER, 'buildx', 'build', '--progress=plain', '--output', 'type=cacheonly',
                '-f', DEPLOY[name][0], *build_args, context]

    if name.startswith('terraform '):
        return [sys.executable, '-I', '-B', 'tools/ci/terraform.py', DEPLOY[name][0],
                str(private / 'module')]

    if name == 'proxy config':

        # The production Caddy image (compose.yaml's proxy) validates the real Caddyfile offline.
        caddy = re.search(r'^\s*image:\s*(caddy:\S+)\s*$', (ROOT / 'compose.yaml').read_text(),
                          re.M)
        assert caddy, 'compose.yaml names no caddy image'
        return [*DOCKER, 'run', '--rm', '--network', 'none', '--read-only',
                '--tmpfs', '/config', '--tmpfs', '/data', '-e', 'RP_ID=wallet.example.test',
                '-v', f'{ROOT / "deploy/proxy.conf"}:/etc/caddy/Caddyfile:ro', caddy[1],
                'caddy', 'validate', '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile']

    if name == 'local compose':
        return [*DOCKER, 'compose', '-f', 'local/compose.yaml', 'config', '--quiet']

    return SCRIPT_LANES[name]


# Deploy scripts run in their own offline mode: bash and the host's tools. The recovery tests
# that start containers use only images already on this machine (each header names its own).
SCRIPT_LANES = {'first-run package': ['bash', 'deploy/test-first-run-package', '--static'],
                'volume records': ['bash', 'deploy/test-volume'],
                **{name: ['bash', roots[0]] for name, roots in DEPLOY.items()
                   if name.startswith('recovery ') and name != 'recovery plan'},
                'recovery plan': [sys.executable, '-I', '-B', 'tools/ci/terraform.py', '--script',
                                  'deploy/recovery/tests/plan']}


def remove_labelled(label):
    """Remove the containers carrying `label`, which holds a token this gate chose."""
    listed = subprocess.run([*REHEARSAL_DOCKER, 'ps', '-aq', '--no-trunc', '--filter',
                             f'label={label}'], capture_output=True, text=True)
    ids = listed.stdout.split()

    if ids:
        subprocess.run([*REHEARSAL_DOCKER, 'rm', '-fv', *ids], capture_output=True)


def run_lane(lane, env, home):
    log_path = home / (re.sub(r'[^\w.-]+', '-', lane.name) + '.log')
    start = time.monotonic()

    with log_path.open('w') as log:
        for argv, overrides, seconds, verify in lane.steps:
            if lane.port_variable:
                overrides = {**overrides, lane.port_variable: str(free_port())}

            # On a deadline the simulator may not have printed a seed yet. Preserve its exact
            # public command, never the environment (which contains the database credential).
            if argv[:4] == ['node', '--import', 'tsx', 'sim/lane.ts']:
                print('command:', *argv, file=log, flush=True)

            execute(argv, dict(env, **overrides), log, seconds)

            if verify:
                verify()

    return time.monotonic() - start


def run_lanes(lanes, exclusive, env, home, passes, failures):
    limit, file_slots, browser_workers = worker_limits()
    print(f'check workers: lanes <= {limit}, node files <= {file_slots}, '
          f'Playwright <= {browser_workers}, simulation exclusive', flush=True)

    # The simulation CLI fans out internally (corpus replay and paired fresh processes).
    # Give it the whole gate without changing its corpus, seed budget or deadline.
    batches = [[lane] for lane in lanes if lane.name in exclusive]
    batches.append([lane for lane in lanes if lane.name not in exclusive])

    with ThreadPoolExecutor(max_workers=limit) as pool:
        try:
            for batch in batches:
                futures = {pool.submit(run_lane, lane, env, home): lane for lane in batch}

                for future in as_completed(futures):
                    lane = futures[future]

                    try:
                        seconds = future.result()
                    except Exception as error:  # noqa: BLE001 (preserve the original lane failure)
                        if not abort.is_set():
                            failures.append(lane)
                            print(f'  FAIL  {lane.name}: {gate.public_reason(error)}', flush=True)

                        abort.set()
                    else:
                        passes.update(key for key in lane.proves if key)
                        print(f'  ok    {lane.name} {seconds:.1f}s', flush=True)

                if failures:
                    break
        except KeyboardInterrupt:

            # Cancel running children before the executor joins them.
            abort.set()
            failures.append(Lane('interrupted', []))


def prepare(plan):
    stale = stale_packages()

    if stale:
        raise gate.SafeRefusal(f'node_modules is out of date with package-lock.json '
                               f'({len(stale)} package(s), e.g. {stale[0]}): run `npm ci`')

    if plan.python or plan.rehearsal or 'compose contract' in plan.browser:
        subprocess.run(['uv', 'sync', '--locked', '--quiet', '--python', 'python3.12'], cwd=ROOT,
                       check=True)

    # The rehearsal never pulls its image (a recovery host must not fetch one mid-incident), so
    # the gate loads it first.
    if plan.rehearsal:
        if not shutil.which('docker'):
            raise gate.SafeRefusal('Docker is required for the recovery rehearsal')

        inspect = [*REHEARSAL_DOCKER, 'image', 'inspect', '--format', '{{.Id}}', IMAGE]

        if subprocess.run(inspect, capture_output=True).returncode:
            try:
                subprocess.run([*REHEARSAL_DOCKER, 'pull', '--quiet', IMAGE], check=True,
                               capture_output=True, text=True)
            except subprocess.CalledProcessError as error:
                raise gate.SafeRefusal(f'could not pull {IMAGE}: '
                                       f'{error.stderr.strip()[-200:]}') from None

    if CHROMIUM & set(plan.browser):
        subprocess.run(['node_modules/.bin/playwright', 'install', 'chromium'], cwd=ROOT,
                       check=True, capture_output=True,
                       env=dict(os.environ, PLAYWRIGHT_BROWSERS_PATH='0'))

    # A deployment lane that cannot start is not run, and a check not run never passes.
    terraform = [name for name in plan.deploy if name.startswith('terraform ')]
    docker = sorted(set(plan.deploy) - set(terraform) - set(SCRIPT_LANES))

    for names, tool in ((docker, 'docker'), (terraform, 'terraform')):
        if names and not shutil.which(tool):
            raise gate.SafeRefusal(f'not run: {", ".join(names)} need {tool}')

    if docker and not Path(DOCKER[2].removeprefix('unix://')).exists():
        raise gate.SafeRefusal(f'not run: {", ".join(docker)} need the engine at {DOCKER[2]}')

    if terraform:
        TERRAFORM_PLUGINS.mkdir(parents=True, exist_ok=True)


def describe(plan):
    parts = [f'{group} {len(files)}' for group, files in plan.node.items()]
    parts += plan.browser + [f'python {suite}' for suite in plan.python]
    parts += [f'{name} ({plan.sim_budget:g}s of new seeds)' for name in plan.simulation]
    parts += plan.rehearsal + plan.deploy + plan.tla
    cached = f' ({plan.cached} unchanged since they passed)' if plan.cached else ''
    sweep = ' at sweep counts' if plan.sweep else ''
    return (', '.join(parts) or 'no tests') + sweep + cached


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    parser.add_argument('--all', action='store_true', help='run every check')
    parser.add_argument('--dry-run', action='store_true', help='print the selection and exit')
    parser.add_argument('--base', default='origin/main', help='compare against this ref')
    parser.add_argument('--no-cache', action='store_true',
                        help='rerun checks that already passed on identical inputs')
    parser.add_argument('--sim-budget', type=float, default=os.environ.get('SIM_BUDGET_SECONDS'),
                        help='seconds of new simulation seeds (default 5; 300 in a sweep)')
    parser.add_argument('--sweep', action='store_true', default=os.environ.get('SIM_SWEEP') == '1',
                        help='every property suite at sweep counts (default: SIM_SWEEP=1)')
    parser.add_argument('--typecheck', action='store_true',
                        help='typecheck every project, one at a time, and run nothing else')
    args = parser.parse_args(argv)

    if args.typecheck:
        return typecheck()

    files = set(git('ls-files', '-z').split('\0')) - {''}

    # An unstaged deletion still has an index entry. Keep it in the diff, not in the source
    # inventory the graph and classifier must read.
    files.difference_update(git('ls-files', '--deleted', '-z').split('\0'))
    untyped = gate.untyped_projects(files)

    # Planning cannot select a typecheck nobody registered: refuse before any lane starts.
    if untyped:
        print('check FAILED: unregistered TypeScript project(s), add each to '
              'TYPESCRIPT_PROJECTS in tools/ci/gate.py: ' + ', '.join(untyped), flush=True)
        return 1

    base, changed = changed_files(args.base)
    plan = push_plan(files, changed, args.all, args.sweep, args.base, args.sim_budget)
    return run_plan(plan, base, args)


def typecheck():
    """Every project the gate typechecks (npm run typecheck), uncached and one at a time."""
    failed = []

    for name, args in TYPECHECKS.items():
        result = subprocess.run(['node_modules/.bin/tsc', *args, '--noEmit'], cwd=ROOT)
        print(f'  {"ok  " if result.returncode == 0 else "FAIL"}  types {name}', flush=True)

        if result.returncode:
            failed.append(name)

    print(f'typecheck {"FAILED: " + ", ".join(failed) if failed else "passed"}: '
          f'{len(TYPECHECKS)} projects', flush=True)
    return 1 if failed else 0


def push_plan(files, changed, all_checks=False, sweep=False, base_ref='origin/main', budget=None):

    # Deleted paths are graph nodes with no content: what still names one reaches it.
    deleted = {path for path in changed or () if path not in files}

    def read(path):
        return '' if path in deleted else (ROOT / path).read_text(errors='replace')

    graph, directories = build_graph(files | deleted, read)

    def choose(groups):
        if sweep:
            return sweep_plan(files, graph, directories, read, groups)

        if all_checks or changed is None:
            reason = '--all' if all_checks else f'no merge base with {base_ref}'
            return full_plan(reason, files, groups)

        return select(changed, files, graph, directories, groups, read)

    groups = inventory(files)
    plan = choose(groups)

    # No selected Node entries (e.g. unread Markdown): no installed TS parser is needed.
    if plan.node:
        cases = gate.case_inventory(files)

        if any(names == [] for names in cases.values()):

            # Recompute reachability: an excluded entry cannot cover an otherwise unmapped edit.
            plan = choose(inventory(path for path, names in cases.items() if names != []))

        plan.cases = cases

    if budget is not None:
        plan.sim_budget = max(0.0, float(budget))

    attach_keys(plan, files, graph, directories, read)
    return plan


def run_plan(plan, base, args):
    if args.dry_run:
        return run_selection(plan, base, args)

    # Hold one lease across cache read, incremental typechecks, PostgreSQL and cache replace.
    # Independent worktrees backed by the same node_modules must not race any of those stages.
    # Never unlink the lock: contenders must lock the same inode, even after a crash.
    CACHE.mkdir(parents=True, exist_ok=True)

    with (CACHE / 'gate.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print('check busy: another gate owns the shared cache; wait for it and retry',
                  flush=True)
            return 1

        return run_selection(plan, base, args)


def _print_plan_summary(plan, base, args):
    types = [name for name in plan.static if name in TYPECHECKS]
    static = [name for name in STATIC if name in plan.static] + (
        ['types'] if len(types) == len(TYPECHECKS) else
        [f'types ({", ".join(types)})'] if types else [])
    since = f' since {base[:8]}' if base and not (args.all or args.sweep) else ''
    print(f'check: {plan.reason}{since} -> ' + ', '.join([*static, describe(plan)]), flush=True)

    for path, reason in plan.excused:
        print(f'  not tested here: {path} ({reason})', flush=True)

    for path, why in plan.untested:
        print(f'  UNTESTED  {path}: {why}', flush=True)


def _print_dry_run(plan):
    for group, tests in plan.node.items():
        print(f'  {group}: ' + ' '.join(tests))

        for test in tests:
            if plan.cases[test]:
                print(f'    {test} only: ' + ', '.join(plan.cases[test]))


def _report_outcome(home, failures, elapsed, ran, plan):
    if failures:
        for lane in failures:
            log = home / (re.sub(r'[^\w.-]+', '-', lane.name) + '.log')

            if log.exists():
                print(f'\n--- {lane.name} (last 40 lines; full log {log})')
                print('\n'.join(log.read_text(errors='replace').splitlines()[-40:]))

        print(f'\ncheck FAILED in {elapsed:.1f}s', flush=True)
        return 1

    shutil.rmtree(home, ignore_errors=True)
    print(f'check passed in {elapsed:.1f}s{revision()}: ran {ran}, '
          f'{plan.cached} unchanged since they passed', flush=True)
    return 0


def run_selection(plan, base, args):
    passes = load_passes()

    if not (args.all or args.no_cache):
        drop_cached(plan, passes)

    _print_plan_summary(plan, base, args)

    if args.dry_run:
        _print_dry_run(plan)
        return 0

    if plan.untested:
        print(f'check FAILED: {len(plan.untested)} changed file(s) no check reads. Add a check '
              'that runs each (tools/ci/check.py), or say in tools/ci/untested.json why none can '
              'run here.', flush=True)
        return 1

    if (args.all or args.no_cache) and not passes.isdisjoint(plan.keys.values()):
        passes.difference_update(plan.keys.values())
        save_passes(passes)

    started = time.monotonic()
    ran = plan.size()

    if not ran:
        what = (f'all {plan.cached} selected checks passed before on these exact inputs'
                if plan.cached else
                'every changed file is one no local check can run' if plan.excused else
                plan.reason if plan.reason.startswith('no changes') else
                'no check reads what changed')
        print(f'check passed{revision()}, nothing run: {what}', flush=True)
        return 0

    home = Path(tempfile.mkdtemp(prefix='demousd-check-')).resolve()
    failures, lanes = [], []

    try:
        prepare(plan)

        with postgres() if plan.needs_postgres else contextlib.nullcontext({}) as urls:
            lanes = lanes_for(plan, home, urls)
            run_lanes(lanes, plan.simulation, test_environment(home, plan), home, passes, failures)
    except (gate.SafeRefusal, subprocess.CalledProcessError) as error:
        failures.append(Lane('setup', []))
        print(f'  FAIL  setup: {error}', flush=True)
    finally:
        with children_lock:
            for child in list(children):
                kill(child)

        for lane in lanes:
            if lane.cleanup:
                with contextlib.suppress(OSError, subprocess.SubprocessError):
                    lane.cleanup()

        with contextlib.suppress(OSError):
            save_passes(passes)

    return _report_outcome(home, failures, time.monotonic() - started, ran, plan)


def revision():
    """The commit a result describes, and whether tracked edits sit on top of it."""
    try:
        head = git('rev-parse', '--short=12', 'HEAD').strip()
        edits = git('status', '--porcelain', '--untracked-files=no').strip()
    except (OSError, subprocess.CalledProcessError):
        return ' outside a commit'

    return f' at {head}' + (' with uncommitted edits' if edits else '')


if __name__ == '__main__':
    sys.exit(main())
