// The standalone entry point (server/main/index.ts) as the operating system starts it. Whether a
// module is the process's main module (`import.meta.main`, resolved through a symlink as the
// container's entry is) and what reaches stderr and the exit status are properties of a real
// process: outside the simulation boundary, which drives the same entry steps in process
// (sim/service.ts). This is the smallest property-based check of the boundary itself: through a
// symlink of any name, importing the entry starts nothing and prints nothing, and running it with
// any unexpected arguments exits 1 with only the fixed refusal, never an error's own text.
// Mutations (documented one-off patches to server/main/index.ts, each reverted): starting the
// service when `import.meta.main` is false fails "import is inert"; printing the error itself
// instead of the fixed refusal fails the refusal.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import fc from 'fast-check'

const refusal = 'Startup or worker stopped; check deployment, ledger and configuration'
const name = fc.stringMatching(/^[a-z][a-z0-9-]{0,11}$/).map((n) => `${n}.ts`)
// Every list but the two valid shapes: none (serve) and `seed DEPOSIT_ID AMOUNT`.
const args = fc
  .array(fc.oneof(fc.constant('seed'), fc.stringMatching(/^[a-z0-9-]{1,12}$/)), {
    minLength: 1,
    maxLength: 3,
  })
  .filter((a) => !(a[0] === 'seed' && a.length === 3))

test('through a symlink, the entry is inert when imported and refuses bad arguments', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'service-entry-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const entry = new URL('../server/main/index.ts', import.meta.url)
  // Loading the whole server graph through tsx took over 20 s under the full push gate on a
  // loaded machine. The bound only catches a hang; the exit codes and output are the check.
  const run = (...argv: string[]) =>
    spawnSync(process.execPath, ['--import', 'tsx', ...argv], { encoding: 'utf8', timeout: 60000 })
  let n = 0

  await fc.assert(
    fc.asyncProperty(name, args, async (file, argv) => {
      const home = join(dir, String(n++))
      await mkdir(home)
      const link = join(home, file)
      await symlink(entry, link)
      const imported = run('--input-type=module', '-e', `await import(${JSON.stringify(link)})`)
      assert.equal(imported.status, 0, imported.stderr)
      assert.equal(imported.stderr, '')
      assert.equal(imported.stdout, '')
      const invoked = run(link, ...argv)
      assert.equal(invoked.status, 1)
      assert.equal(invoked.stderr.trim(), refusal)
    }),
    { seed: 0xe17, numRuns: 2 },
  )
})
