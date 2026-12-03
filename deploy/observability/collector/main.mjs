import { lstatSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { readDestination, writer } from './aws.mjs'
import { Pipeline } from './pipeline.mjs'
import { listen } from './socket.mjs'

// Never send exceptions (including network/credential errors) to either stream.
const stop = () => process.exit(1)
process.on('uncaughtException', stop)
process.on('unhandledRejection', stop)
process.umask(0o077)

const config = readDestination()
const pipeline = new Pipeline(writer(config))
const dir = '/tmp/demousd-diagnostics'
const path = `${dir}/events.sock`
const parent = lstatSync(dir)

if (
  !parent.isDirectory() ||
  parent.uid !== process.getuid() ||
  parent.gid !== 1000 ||
  (parent.mode & 0o7777) !== 0o710
)
  stop()

const stale = lstatSync(path, { throwIfNoEntry: false })

if (stale) {
  if (!stale.isSocket() || stale.uid !== process.getuid()) stop()

  unlinkSync(path)
}

listen(path, pipeline).on('error', stop)
setInterval(() => {
  writeFileSync('/tmp/status.new', JSON.stringify(pipeline.stats()) + '\n')
  renameSync('/tmp/status.new', '/tmp/status.json')
  void pipeline.tick()
}, 1000)
