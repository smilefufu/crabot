import test from 'node:test'
import assert from 'node:assert/strict'
import { parseExecutionHostNamespace, verifyExecutionHostNamespaceMount } from '../execution-host-namespace.mjs'

const binding = { boot_id: 'e14c2e2e-2d3f-4316-86e5-9359e6ba4e3d', core_id: 'a'.repeat(64), profile_sha256: 'b'.repeat(64) }
const value = () => ({ version: 1, ...binding, device: '4', inode: '4026531840' })
test('retains only the closed original namespace binding as an independent snapshot', () => {
  const input = value(), result = parseExecutionHostNamespace(input, binding)
  input.inode = '42';assert.equal(result.inode, '4026531840');assert.ok(Object.isFrozen(result))
})
for (const [label, change] of Object.entries({
  version: v => { v.version = 2 }, path: v => { v.path = '/caller' }, credential: v => { v.api_key = 'caller' },
  old_boot: v => { v.boot_id = 'f14c2e2e-2d3f-4316-86e5-9359e6ba4e3d' },
  other_core: v => { v.core_id = 'c'.repeat(64) }, other_profile: v => { v.profile_sha256 = 'c'.repeat(64) },
  missing: v => { delete v.device }, numeric: v => { v.device = 4 }, zero: v => { v.device = '0' },
  overflow: v => { v.inode = '18446744073709551616' }, leading_zero: v => { v.inode = '04026531840' },
})) test('refuses metadata with ' + label, () => {
  const input = value();change(input);assert.throws(() => parseExecutionHostNamespace(input, binding))
})
const file = '/var/lib/crabot-execution/host-netns'
const mount = `403 378 0:4 net:[4026531840] ${file} ro,nosuid,nodev,noexec shared:332 master:296 - nsfs nsfs rw`
test('accepts the real readonly probe mount and independent cloned mount IDs', () => {
  verifyExecutionHostNamespaceMount(mount, file, value().inode)
  verifyExecutionHostNamespaceMount(mount.replace('403 378', '777 778'), file, value().inode)
})
for (const [label, output] of Object.entries({
  writable: mount.replace('ro,nosuid', 'rw,nosuid'), executable: mount.replace(',noexec', ''),
  suid: mount.replace(',nosuid', ''), devices: mount.replace(',nodev', ''),
  wrong_type: mount.replace('net:[', 'mnt:['), wrong_namespace: mount.replace('4026531840', '4026534099'),
  fake_file: mount.replace('- nsfs nsfs', '- tmpfs tmpfs'), duplicate: mount + '\n' + mount,
  missing: '', different_path: mount.replace(file, file + '-other'),
})) test('refuses namespace mount with ' + label, () => {
  assert.throws(() => verifyExecutionHostNamespaceMount(output, file, value().inode))
})
