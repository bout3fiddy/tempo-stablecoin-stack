// Copied to the Lambda package root, where `index.handler` resolves. The package keeps the
// repository layout, and Node 24 strips the handler's TypeScript types when it loads.
export { handler } from './deploy/pool-broker/handler.ts'
