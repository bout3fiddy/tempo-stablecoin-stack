// Which React server renderer this process loaded: the operator scenario must run the production
// one (production.ts explains why), and re-runs a seed in a production child process otherwise.
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

/** Whether this process loaded React's development server renderer. */
export const developmentReact = () =>
  Object.keys(require.cache).some((k) => /react-dom-server[^/]*\.development\.js$/.test(k))
