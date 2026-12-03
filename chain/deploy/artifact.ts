import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { Abi, Hex } from 'viem'

// No PATH fallback or config-supplied executable. The operator provisions this trusted venv.
function runVerifier() {
  const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url))

  return spawnSync(
    path('../../.venv/bin/python'),
    ['-I', '-B', path('../../contracts/build.py'), '--verify'],
    {
      cwd: path('../../contracts/'),
      env: {},
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
      killSignal: 'SIGKILL',
      maxBuffer: 128 * 1024,
    },
  )
}

type Verification = Pick<ReturnType<typeof runVerifier>, 'error' | 'status' | 'signal' | 'stdout'>

export function verifiedController(run: () => Verification = runVerifier) {
  const result = run()

  if (result.error || result.status !== 0 || result.signal !== null) {
    throw new Error(
      'controller verification failed; run .venv/bin/python -I -B contracts/build.py --verify',
    )
  }

  const { bytecode, abi } = JSON.parse(result.stdout) as { bytecode?: unknown; abi?: unknown }

  if (
    typeof bytecode !== 'string' ||
    !/^0x(?:[0-9a-f]{2})+$/.test(bytecode) ||
    !Array.isArray(abi) ||
    !abi.length
  ) {
    throw new Error('invalid controller verifier output')
  }

  // Use the compiler result, not a second read from either verified file.
  return { bytecode: bytecode as Hex, abi: abi as Abi }
}
