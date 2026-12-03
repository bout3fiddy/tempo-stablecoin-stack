// The wallet bundle a browser check serves, built once per content and shared between checks and
// runs. A build is keyed by its options (the deployment pin compiled in among them), the lockfile
// and its source files and directories, tracked or not (provisioned fonts
// change the bundle); a hit reuses node_modules/.cache/wallet/<key> without building. Checks that
// run at once and need the same build may each build it: each writes a private directory and
// renames it into place, so none ever reads half a bundle. A build that bundled a file from
// anywhere else fails and names it, so the key cannot miss a change.
import { createHash, randomUUID } from 'node:crypto'
import { readdir, readFile, rename, rm, stat, utimes } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, type InlineConfig } from 'vite'

const repo = fileURLToPath(new URL('../..', import.meta.url))
const cache = join(repo, 'node_modules', '.cache', 'wallet')

/** Where the wallet's own modules come from; node_modules is keyed by the lockfile. */
const sources = ['web', 'shared', join('server', 'observability'), join('server', 'admin')]
const signingFiles = [
  join('chain', 'protocol.ts'),
  join('chain', 'deploy', 'network.ts'),
  join('chain', 'recovery', 'approvals.ts'),
  join('chain', 'recovery', 'inclusion.ts'),
  join('chain', 'recovery', 'plan.ts'),
  join('chain', 'recovery', 'promotion.ts'),
  join('chain', 'recovery', 'state.ts'),
]
const generated = new Set(['node_modules', 'dist', 'test-results', 'playwright-report'])

/** What a check may vary; everything else is the wallet's own build. */
export type WalletBuild = Pick<InlineConfig, 'configFile' | 'envDir' | 'envPrefix' | 'mode'> & {
  publicDir?: false
  /** The deployment pin compiled into the bundle (import.meta.env.VITE_DEMOUSD_DEPLOYMENT). */
  pin: unknown
}

async function* walk(dir: string): AsyncGenerator<string> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])

  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (generated.has(entry.name) || entry.name === '__screenshots__') continue

    const path = join(dir, entry.name)

    if (entry.isDirectory()) yield* walk(path)
    else if (entry.isFile()) yield path
  }
}

async function key(options: WalletBuild) {
  const hash = createHash('sha256').update(JSON.stringify(options))
  hash.update(await readFile(join(repo, 'package-lock.json')))

  for (const source of sources)
    for await (const path of walk(join(repo, source)))
      hash.update(`\0${relative(repo, path)}\0`).update(await readFile(path))

  for (const file of signingFiles)
    hash.update(`\0${file}\0`).update(await readFile(join(repo, file)))

  return hash.digest('hex').slice(0, 32)
}

const bundledFrom = (id: string) =>
  id.startsWith('\0') ||
  id.includes(`${sep}node_modules${sep}`) ||
  sources.some((source) => id.startsWith(join(repo, source) + sep)) ||
  signingFiles.some((file) => id === join(repo, file))

/** The directory of the built wallet for `options`, built now unless an identical build exists. */
export async function walletDir(options: WalletBuild): Promise<string> {
  const dir = join(cache, await key(options))

  try {
    await stat(join(dir, 'index.html'))
    const now = new Date()
    await utimes(dir, now, now)
    return dir
  } catch {
    // Not built yet: build it below.
  }

  const { pin, ...config } = options
  const scratch = `${dir}.${randomUUID()}`
  const result = await build({
    ...config,
    root: join(repo, 'web'),
    logLevel: 'error',
    define: { 'import.meta.env.VITE_DEMOUSD_DEPLOYMENT': JSON.stringify(JSON.stringify(pin)) },
    build: { outDir: scratch, emptyOutDir: true, chunkSizeWarningLimit: 2048 },
  })

  try {
    const outputs = Array.isArray(result) ? result : [result]
    const outside = outputs
      .flatMap((o) => ('output' in o ? o.output : []))
      .flatMap((file) => (file as { moduleIds?: string[] }).moduleIds ?? [])
      .map((id) => id.split('?')[0]!)
      .filter((id) => !bundledFrom(id))

    if (outside.length)
      throw new Error(
        `the wallet bundled ${relative(repo, outside[0]!)}, outside the sources its cache ` +
          `key reads (web/tests/bundle.ts): include this input in the key`,
      )

    // Another check may have finished the same build first; either copy serves.
    await rename(scratch, dir).catch(() => undefined)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }

  await prune()
  return dir
}

/** The built wallet's files by URL path ('/index.html', '/assets/...'). */
export async function walletFiles(options: WalletBuild): Promise<Map<string, Buffer>> {
  const dir = await walletDir(options)
  const files = new Map<string, Buffer>()

  for await (const path of walk(dir))
    files.set('/' + relative(dir, path).split(sep).join('/'), await readFile(path))

  return files
}

/** Drops builds nobody used for a day, keeping the cache to the builds current checks serve. */
async function prune() {
  const day = Date.now() - 86_400_000

  for (const name of await readdir(cache).catch(() => [] as string[])) {
    const path = join(cache, name)
    const { mtimeMs } = await stat(path).catch(() => ({ mtimeMs: Infinity }))

    if (mtimeMs < day) await rm(path, { recursive: true, force: true })
  }
}
