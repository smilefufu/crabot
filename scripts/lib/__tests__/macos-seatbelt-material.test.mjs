import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeCoreRelease } from '../core-release.mjs'
import material from '../macos-seatbelt-material.cjs'

const repo = fileURLToPath(new URL('../../', import.meta.url))
const directory = 'crabot-native/vendor/mxc/1.2.0/darwin-arm64'
const supported = process.platform === 'darwin' && process.arch === 'arm64' && Number(os.release().split('.')[0]) >= 24
const qualified = supported ? test : test.skip

async function sample(t, include) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-native-mac-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, directory, 'mxc-exec-mac')
  const copy = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    for (const [name, mode] of [['mxc-exec-mac', 0o755], ['libmxc_ffi.dylib', 0o644]]) {
      const dest = path.join(root, directory, name)
      fs.copyFileSync(path.resolve(repo, '../', directory, name), dest)
      fs.chmodSync(dest, mode)
    }
  }
  for (const name of ['package.json', 'product-runtime.json']) fs.writeFileSync(path.join(root, name), '{"version":"1.2.3"}')
  fs.writeFileSync(path.join(root, 'cli.mjs'), '// fixture')
  if (include) copy()
  await writeCoreRelease(root, { schema_version: 1, version: '1.2.3', commit: 'a'.repeat(40),
    platform: 'darwin', arch: 'arm64', source_dirty: false })
  return { root, file, copy, id: JSON.parse(fs.readFileSync(path.join(root, 'core-release.json'))).inventory_sha256 }
}

qualified('reports the original signed Microsoft input only when the selected release actually sealed it', async t => {
  const yes = await sample(t, true)
  assert.equal(material.unpreparedMacReason(yes.root, yes.id), 'RESOURCE_UNVERIFIED')
  assert.equal(material.unpreparedMacReason(yes.root, 'b'.repeat(64)), 'BACKEND_UNAVAILABLE')
  const notDeclared = await sample(t, false)
  notDeclared.copy()
  assert.equal(material.unpreparedMacReason(notDeclared.root, notDeclared.id), 'BACKEND_UNAVAILABLE')
  const fd = fs.openSync(yes.file, 'r+')
  try { fs.writeSync(fd, Buffer.alloc(8), 0, 8, 0) } finally { fs.closeSync(fd) }
  assert.equal(material.unpreparedMacReason(yes.root, yes.id), 'BACKEND_UNAVAILABLE')
})

qualified('missing, linked and writable executors never qualify for the local native runtime', async t => {
  const s = await sample(t, true)
  fs.chmodSync(s.file, 0o777)
  assert.equal(material.unpreparedMacReason(s.root, s.id), 'BACKEND_UNAVAILABLE')
  fs.chmodSync(s.file, 0o755)
  fs.renameSync(s.file, s.file + '.kept')
  assert.equal(material.unpreparedMacReason(s.root, s.id), 'BACKEND_UNAVAILABLE')
  fs.symlinkSync(s.file + '.kept', s.file)
  assert.equal(material.unpreparedMacReason(s.root, s.id), 'BACKEND_UNAVAILABLE')
})

qualified('detects when only the process-owner library is missing or changed in the installed release', async t => {
  const s = await sample(t, true)
  const library = path.join(s.root, directory, 'libmxc_ffi.dylib')
  const fd = fs.openSync(library, 'r+')
  try { fs.writeSync(fd, Buffer.alloc(8), 0, 8, 0) } finally { fs.closeSync(fd) }
  assert.equal(material.unpreparedMacReason(s.root, s.id), 'BACKEND_UNAVAILABLE')
  fs.unlinkSync(library)
  assert.equal(material.unpreparedMacReason(s.root, s.id), 'BACKEND_UNAVAILABLE')
})

test('an unsupported system or CPU is diagnosed even when no material is present', t => {
  if (!supported) {
    assert.equal(material.unpreparedMacReason('/nonexistent'), 'PROFILE_UNQUALIFIED')
    return
  }
  t.mock.method(os, 'release', () => '23.6.0')
  assert.equal(material.unpreparedMacReason('/nonexistent'), 'PROFILE_UNQUALIFIED')
})
