import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { assertExecutionStartupAvailable } from '../system-execution-control.mjs'
const posix = { skip: process.platform === 'win32' }

// Reach the inherited FD check through a real maintenance fence. No Core is
// started and no coordinator is consulted after these original-proof failures.
function fixture(t, changedInode) {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
  t.after(() => Object.defineProperty(process, 'platform', platform))
  t.mock.method(process, 'getuid', () => 0)
  const entry = { uid: 62001, gid: 62001, user: 'employee', home: '/home/employee',
    data_dir: '/home/employee/.crabot/data-100', port_offset: 100, enabled: true, autostart: false }
  const id = 'a0000000-0000-4000-8000-000000000001'
  const permitFile = '/etc/crabot/system/permits/' + id + '.json'
  const maintenanceFile = '/etc/crabot/system/maintenance.json'
  const peer = { pid: 123, parent: 1, owner: '62001', started: 'original', executable: '/opt/crabot/node' }
  const permit = { schema_version: 1, id, entry, action: 'start', operation_id: id }
  const maintenance = { schema_version: 1, id, operation: 'start', phase: 'running', targets: [entry.uid],
    current_uid: entry.uid, boot_id: 'old-boot', unsettled: [] }
  const opened = new Set(), reads = []
  t.mock.method(fs, 'lstatSync', file => ({ uid: 0, mode: file === maintenanceFile ? 0o100644 : file.endsWith('/permits') ? 0o40700 : 0o40755,
    size: 128, isFile: () => file === maintenanceFile, isDirectory: () => file !== maintenanceFile, isSymbolicLink: () => false }))
  t.mock.method(fs, 'readlinkSync', file => { assert.equal(file, '/proc/123/fd/3');return permitFile })
  t.mock.method(fs, 'openSync', file => {
    const fd = file === '/proc/123/fd/3' ? 70 : file === permitFile ? 71 : assert.fail('unexpected open')
    opened.add(fd);return fd
  })
  t.mock.method(fs, 'fstatSync', fd => ({ dev: 1, ino: changedInode && fd === 71 ? 3 : 2,
    uid: 0, mode: 0o100600, nlink: 1, size: 128, isFile: () => true }))
  t.mock.method(fs, 'readFileSync', file => {
    reads.push(file)
    if (file === maintenanceFile) return JSON.stringify(maintenance)
    if (file === 70) return JSON.stringify(permit)
    assert.equal(file, '/proc/sys/kernel/random/boot_id');return 'current-boot\n'
  })
  t.mock.method(fs, 'closeSync', fd => { assert.equal(opened.delete(fd), true) })
  return { peer, entry, maintenance, opened, reads, options: { registry: { read: () => [entry], verifyAccount: () => entry }, inspect: () => peer } }
}

test('a replaced permit is rejected and both inherited/original descriptors close', posix, async t => {
  const f = fixture(t, true)
  await assert.rejects(assertExecutionStartupAvailable(f.peer, f.entry.uid, 'start_core', f.options), { code: 'CRABOT_EXECUTION_UNAVAILABLE' })
  assert.equal(f.opened.size, 0)
  assert.ok(!f.reads.includes(70))
})

test('an intact inherited permit reaches the original boot fence and closes both descriptors', posix, async t => {
  const f = fixture(t, false)
  await assert.rejects(assertExecutionStartupAvailable(f.peer, f.entry.uid, 'start_core', f.options), { code: 'CRABOT_EXECUTION_UNAVAILABLE' })
  assert.ok(f.reads.includes(70))
  assert.ok(f.reads.includes('/proc/sys/kernel/random/boot_id'))
  assert.equal(f.opened.size, 0)
})

test('root-only instance recovery cannot consume an otherwise matching maintenance permit', posix, async t => {
  const f = fixture(t, false);f.peer.owner = '0'
  await assert.rejects(assertExecutionStartupAvailable(f.peer, f.entry.uid, 'recover_instance', f.options), { code: 'CRABOT_EXECUTION_UNAVAILABLE' })
  assert.equal(f.opened.size, 0);assert.ok(!f.reads.includes(70))
})

test('root-only instance recovery uses the ordinary idle maintenance check without opening a permit', posix, async t => {
  const f = fixture(t, false);f.peer.owner = '0';f.maintenance.phase = 'completed';f.maintenance.unsettled = []
  await assertExecutionStartupAvailable(f.peer, f.entry.uid, 'recover_instance', f.options)
  assert.ok(f.reads.includes('/etc/crabot/system/maintenance.json'));assert.equal(f.opened.size, 0)
  f.peer.owner = '62001'
  await assert.rejects(assertExecutionStartupAvailable(f.peer, f.entry.uid, 'recover_instance', f.options), { code: 'CRABOT_EXECUTION_UNAVAILABLE' })
})
