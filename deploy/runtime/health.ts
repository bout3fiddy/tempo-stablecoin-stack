import { system } from '../../shared/runtime/index.ts'

// A 200 from the SPA fallback must not count as readiness. Do not print the response.
try {
  const r = await fetch('http://127.0.0.1:3000/health/ready', {
    redirect: 'error',
    signal: system.scheduler.timeout(3000),
  })

  if (r.status !== 204) process.exitCode = 1
} catch {
  process.exitCode = 1
}
