"""Check this repository's reviewed Docker recipe, not arbitrary Docker syntax."""

from argparse import ArgumentParser
from pathlib import Path
import re

CONTEXT = """
**
!package.json
!package-lock.json
!tsconfig.json
!db/index.ts
!db/migrations/*.sql
!chain/protocol.ts
!chain/recovery/*.ts
!server/recovery-service/operations.sql
!server/recovery-store/001-journal.sql
!server/recovery-promotion/journal.sql
!server/recovery-promotion/timing.sql
!server/recovery-store/intent-lapse.sql
!server/recovery-store/intent-veto.sql
!server/recovery-service/operation-lapse.sql
!server/recovery-service/outflow-lane.sql
!server/recovery-promotion/promotion-lapse.sql
!chain/deploy/network.ts
!chain/deploy/plans.ts
!chain/deploy/preflight.ts
!chain/deploy/roleHistory.ts
!shared/**/*.ts
!server/**/*.ts
!web/**/*.ts
!web/**/*.tsx
!web/**/*.css
!web/design/fonts/*.woff2
!web/design/fonts/licensed/*.otf
!web/index.html
!web/favicon.svg
!web/package.json
!web/tsconfig.json
!deploy/runtime/*.ts
!deploy/runtime/*.sql
!deploy/pool-broker/client.ts
!deploy/prepare-upgrade.ts
!deploy/start
**/*.test.ts
**/*.test-support.ts
**/tests/**
**/node_modules/**
**/dist/**
**/secrets/**
**/private/**
""".split()

BUILD = [
    'WORKDIR /app',
    'COPY package*.json ./',
    'RUN npm ci --no-audit --no-fund',
    'COPY . .',
    'ARG VITE_DEMOUSD_DEPLOYMENT',
    'ARG MANIFEST_SHA256',
    'RUN node --import tsx deploy/runtime/build-pin.ts && npm exec -- vite build web',
]

RUNTIME = [
    'WORKDIR /app',
    'COPY --from=build /app/node_modules ./node_modules',
    'COPY --from=build /app/package.json /app/tsconfig.json /app/release.json ./',
    *(f'COPY --from=build /app/{d} ./{d}' for d in ('web', 'server', 'shared', 'db',
                                                      'chain', 'deploy')),
    'RUN --network=none node --import tsx --input-type=module -e '
    '"await import(\'./server/main/index.ts\'); await import(\'./server/main/protected.ts\');"',
    'ENV NODE_ENV=production npm_config_offline=true npm_config_cache=/tmp/npm',
    'ENTRYPOINT ["/bin/sh", "deploy/start"]',
]


def check(source, ignore):
    rules = [line.strip() for line in ignore.splitlines() if line.strip() and
             not line.startswith('#')]

    if rules != CONTEXT:
        raise ValueError('Context must match the reviewed inclusions and trailing exclusions')

    if re.search(r'^\s*#\s*(syntax|escape|check)\s*=', source, re.I | re.M):
        raise ValueError('Unreviewed Dockerfile parser directive')

    if any(line.lstrip().startswith('#') and line.rstrip().endswith('\\')
           for line in source.splitlines()):
        raise ValueError('Refusing an ambiguous comment continuation')

    joined = re.sub(r' *\\\n *', ' ', source)
    lines = [line.strip() for line in joined.splitlines() if line.strip() and
             not line.lstrip().startswith('#')]
    base = re.fullmatch(r'FROM (node:\d+\.\d+\.\d+-bookworm-slim) AS build',
                        next(iter(lines), ''))

    if not base or lines[1:] != [*BUILD, f'FROM {base[1]}', *RUNTIME]:
        raise ValueError('Expected pinned matching stages and only reviewed build/runtime steps')


def self_test(source, ignore):
    cases = [(name, source, ignore + '\n' + name) for name in ('!**', '!.env')]
    cases.extend([
        ('missing deny', source, ignore.replace('**/private/**', '')),

        # The app image carries the relay client only, never the relay or the Lambda handler.
        ('whole pool broker', source,
         ignore.replace('!deploy/pool-broker/client.ts', '!deploy/pool-broker/*.ts')),
        ('unlocked install', source.replace('npm ci', 'npm install'), ignore),
    ])

    for extra in ('COPY --from=build /app .', 'RUN --mount=type=secret,id=key true',
                  'ENV SECRET=fixture', 'USER root'):
        cases.append((extra, source.replace('ENTRYPOINT ', extra + '\nENTRYPOINT '), ignore))

    for name, dockerfile, context in cases:
        try:
            check(dockerfile, context)
        except ValueError:
            continue

        raise RuntimeError(f'Negative control unexpectedly passed: {name}')

    print(f'Rejected all {len(cases)} unsafe mutations')


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('--self-test', action='store_true')
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[2]

    if (root / 'Dockerfile.dockerignore').exists():
        raise SystemExit('Refusing a Dockerfile-specific context override')

    source = (root / 'Dockerfile').read_text()
    ignore = (root / '.dockerignore').read_text()

    try:
        check(source, ignore)
    except ValueError as error:
        raise SystemExit(str(error)) from error

    print('Container stage and context policy OK')

    if args.self_test:
        self_test(source, ignore)


if __name__ == '__main__':
    main()
