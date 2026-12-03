// Copies a licensed Berkeley Mono package into web/design/fonts/licensed/ (git-ignored) and writes
// its @font-face rules. web/main.tsx imports that stylesheet only when it exists, so builds without
// the licensed files fall back to the committed Geist Mono.
//
//   node --import tsx web/design/fonts/provision.ts <dir containing BerkeleyMono-*.otf>
import { copyFile, mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const faces = [
  ['BerkeleyMono-Regular.otf', 400, 'normal'],
  ['BerkeleyMono-Bold.otf', 700, 'normal'],
  ['BerkeleyMono-Oblique.otf', 400, 'italic'],
  ['BerkeleyMono-Bold-Oblique.otf', 700, 'italic'],
] as const

const source = process.argv[2]

if (!source) throw new Error('Usage: provision.ts <dir containing BerkeleyMono-*.otf>')

const found = new Set(await readdir(source))
const missing = faces.filter(([file]) => !found.has(file)).map(([file]) => file)

if (missing.length) throw new Error(`Missing from ${source}: ${missing.join(', ')}`)

const target = fileURLToPath(new URL('./licensed/', import.meta.url))
await mkdir(target, { recursive: true })

for (const [file] of faces) await copyFile(join(source, file), join(target, file))

const css = faces
  .map(
    ([file, weight, style]) => `@font-face {
  font-family: 'Berkeley Mono';
  src: url('./${file}') format('opentype');
  font-weight: ${weight};
  font-style: ${style};
  font-display: swap;
}
`,
  )
  .join('\n')
await writeFile(join(target, 'berkeley-mono.css'), `/* Licensed: do not commit. */\n${css}`)
console.log(`Berkeley Mono provisioned in ${target}`)
