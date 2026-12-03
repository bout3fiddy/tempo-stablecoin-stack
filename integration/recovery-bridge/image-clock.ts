import assert from 'node:assert/strict'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { system } from '../../shared/runtime/index.ts'

// Driver side of the mounted test clock that image-transport.mjs installs in every fixture
// process. Move time forward only, atomically, by whole milliseconds. The authority mounts the
// directory read-only; it observes the new offset on its next Date.now() call.
const directory = '/run/fixture-clock'
const maxOffsetMs = 30 * 86_400_000

export function fixtureClock() {
  const read = () => Number(readFileSync(directory + '/offset-ms', 'utf8'))
  assert.ok(Number.isSafeInteger(read()) && read() >= 0, 'fixture clock not mounted')

  function set(offset: number) {
    assert.ok(Number.isSafeInteger(offset) && offset >= read() && offset <= maxOffsetMs)
    writeFileSync(directory + '/offset-ms.next', String(offset), { mode: 0o644 })
    renameSync(directory + '/offset-ms.next', directory + '/offset-ms')
    assert.equal(read(), offset)
  }

  return {
    offsetMs: read,

    // Jump to an absolute wall time (fixture milliseconds). Never backwards.
    at(targetMs: number) {
      const delta = targetMs - system.clock.now()
      assert.ok(Number.isSafeInteger(delta) && delta >= 0, 'fixture clock cannot move back')
      set(read() + delta)
    },
    advance(ms: number) {
      assert.ok(Number.isSafeInteger(ms) && ms > 0)
      set(read() + ms)
    },
  }
}

export type FixtureClock = ReturnType<typeof fixtureClock>
