import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { isSensitiveRpcCall } from './module-base.js'
import { parseManagedDesktopRequest, parseManagedDesktopResult } from './managed-desktop.js'

const session_id = 'a'.repeat(64)
const viewer_id = 'a0000000-0000-4000-8000-000000000001'

test('managed desktop is sensitive and has no unscoped or unbounded requests', () => {
  assert.equal(isSensitiveRpcCall('managed_desktop', {}), true)
  const write = { operation: 'write_view', session_id, viewer_id, data_base64: 'eA==' }
  assert.deepEqual(parseManagedDesktopRequest(write), write)
  for (const invalid of [{ operation: 'status' }, { ...write, viewer_id: 'other' }, { ...write, data_base64: '' },
    { ...write, data_base64: Buffer.alloc(16381).toString('base64') }, { ...write, data_base64: 'eA' },
    { ...write, owner: 'other' }]) {
    assert.throws(() => parseManagedDesktopRequest(invalid), { code: 'INVALID_PARAMS' })
  }
})

test('only the original open reply can contain a VNC credential', () => {
  const open = { operation: 'open_view', session_id } as const
  const reply = { viewer_id, credential: 'Abcd2345' }
  assert.deepEqual(parseManagedDesktopResult(open, reply), reply)
  const read = { operation: 'read_view', session_id, viewer_id } as const
  assert.deepEqual(parseManagedDesktopResult(read, { data_base64: '', eof: false }), { data_base64: '', eof: false })
  assert.throws(() => parseManagedDesktopResult(read, reply), { code: 'INVALID_PARAMS' })
  assert.throws(() => parseManagedDesktopResult({ operation: 'status', session_id }, { state: 'ready', ...reply }), { code: 'INVALID_PARAMS' })
})
