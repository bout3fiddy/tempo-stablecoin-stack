import { writeFileSync } from 'node:fs'
import { deployment } from '../../web/deployment.ts'

try {
  const pin = JSON.parse(process.env.VITE_DEMOUSD_DEPLOYMENT ?? '')
  deployment(pin)
  const manifestSha256 = process.env.MANIFEST_SHA256

  if (!manifestSha256 || !/^[0-9a-f]{64}$/.test(manifestSha256)) throw new Error()

  writeFileSync('release.json', JSON.stringify({ pin, manifestSha256 }), { flag: 'wx' })
} catch {
  console.error('Build refused: expected reviewed public browser pin and manifest SHA-256')
  process.exitCode = 1
}
