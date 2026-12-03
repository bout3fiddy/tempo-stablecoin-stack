import { relative } from 'node:path'

// Node's per-file test:summary includes nested cases and setup once. Individual test names
// (and TAP diagnostics) need not identify the entry file and may contain private fixture data.
export default async function* fileTimes(events) {
  yield '<testsuite>\n'

  for await (const { type, data } of events) {
    if (type !== 'test:summary' || !data.file || !data.success) continue

    const { tests, passed } = data.counts
    const seconds = data.duration_ms / 1000
    const path = relative(process.cwd(), data.file)

    if (tests !== passed || !passed || !Number.isFinite(seconds) || seconds <= 0) continue

    // The reviewed inventory uses portable relative paths. Unknown names cannot enter XML.
    if (!/^[\w./-]+$/.test(path) || path.startsWith('../')) continue

    yield `<testcase file="${path}" name="file summary" time="${seconds}"/>\n`
  }

  yield '</testsuite>\n'
}
