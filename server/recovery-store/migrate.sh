#!/bin/sh
# From the repository root: sh server/recovery-store/migrate.sh
# Provide RECOVERY_DATABASE_URL in the environment, not in command-line arguments.
set -eu
exec node --import tsx --input-type=module <<'JS'
import { system } from './shared/runtime/index.ts'
import { migrateRecovery } from './server/recovery-store/migrate.ts'

await migrateRecovery(system.env.RECOVERY_DATABASE_URL ?? '', system.files)
JS
