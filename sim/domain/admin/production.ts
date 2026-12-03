// The operator scenario runs the service as it is deployed, with NODE_ENV=production (Dockerfile):
// React's development server renderer reads performance.now on every render (its owner-stack
// bookkeeping), which the C2 guard (sim/guard.ts) rightly refuses inside a simulated run, so the
// operator's HTML pages would fail there for a reason production never meets. An entry point
// (a property file, replay.ts) imports this module first, before anything loads react-dom/server.
// Imported for its side effect only; runOperator re-runs a seed in a production child process
// when the development renderer is already loaded (renderer.ts, operator.ts `inChild`).
process.env.NODE_ENV = 'production'
