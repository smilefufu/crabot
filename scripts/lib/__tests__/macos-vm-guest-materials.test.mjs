import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, test } from 'node:test'
import { writeMacGuestSeed } from './macos-vm-guest-seed.fixture.mjs'
import materials from '../macos-vm-guest-materials.cjs'

const cleanup = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close() })

const macTest = process.platform === 'darwin' ? test : test.skip
test('other hosts refuse to open macOS VM material', { skip: process.platform === 'darwin' }, async () => {
  await assert.rejects(materials.openMacUserVmGuestMaterials(os.tmpdir(), 'a'.repeat(64)), { code: 'CRABOT_MAC_VM_INITIALIZATION' })
})
async function fixture(change = '') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-mac-guest-material-')))
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }))
  const core = path.join(root, 'core')
  const { dir, disk, seal } = await writeMacGuestSeed(core, change)
  async function open() {
    const source = await materials.openMacUserVmGuestMaterials(core, seal)
    cleanup.push(() => source.close())
    return source
  }
  const raw = fs.openSync(path.join(root, 'scratch.raw'), 'wx+', 0o600)
  cleanup.push(() => fs.closeSync(raw))
  return { core, dir, raw, disk, open }
}
for (const style of ['normal', 'binary', 'large']) macTest('expands only the one sealed regular file (' + style + ')', async () => {
  const f = await fixture(style), source = await f.open()
  assert.equal(source.disk.bytes, f.disk.length)
  await source.extractTo(f.raw)
  const read = Buffer.alloc(f.disk.length)
  assert.equal(fs.readSync(f.raw, read, 0, read.length, 0), read.length)
  assert.deepEqual(read, f.disk)
})
for (const mode of ['partial', 'complete', 'wrong-prefix', 'oversized']) macTest('preserves the registered disk on resume: '+mode, async () => {
  const f = await fixture(), source = await f.open()
  const initial = { partial: f.disk.subarray(0, 6), 'wrong-prefix': Buffer.from('OTHER'),
    oversized: Buffer.concat([f.disk, Buffer.from('x')]), complete: f.disk }[mode]
  fs.writeSync(f.raw, initial, 0, initial.length, 0)
  const id = fs.fstatSync(f.raw).ino
  const invalid = mode === 'wrong-prefix' || mode === 'oversized'
  if (invalid) await assert.rejects(source.extractTo(f.raw), {code: 'CRABOT_MAC_VM_INITIALIZATION'})
  else await source.extractTo(f.raw)
  const actual = Buffer.alloc(fs.fstatSync(f.raw).size)
  assert.equal(fs.readSync(f.raw, actual, 0, actual.length, 0), actual.length)
  assert.deepEqual(actual, invalid ? initial : f.disk)
  assert.equal(fs.fstatSync(f.raw).ino, id)
})
macTest('verifies the actual disk bytes after sync and keeps checking that same disk until publication', async () => {
  const f = await fixture(), source = await f.open(), sync = fs.fsyncSync
  fs.fsyncSync = fd => {
    sync(fd)
    if (fd === f.raw) fs.writeSync(fd, Buffer.from('X'), 0, 1, 0)
  }
  try { await assert.rejects(source.extractTo(f.raw), { code: 'CRABOT_MAC_VM_INITIALIZATION' }) }
  finally { fs.fsyncSync = sync }
  fs.writeSync(f.raw, f.disk, 0, f.disk.length, 0)
  const check = await source.extractTo(f.raw)
  check()
  fs.writeSync(f.raw, Buffer.from('X'), 0, 1, 0)
  assert.throws(check, { code: 'CRABOT_MAC_VM_INITIALIZATION' })
})
for (const issue of ['arch', 'source', 'dirty', 'compressed', 'raw-digest', 'symlink', 'hardlink', 'second', 'wrong-name',
  'huge-header', 'tampered', 'lost', 'alias', 'changed-after-open']) {
  macTest('rejects a guest material with ' + issue, async () => {
    const f = await fixture(issue), file = path.join(f.dir, 'guest-kernel.bin')
    if (issue === 'tampered') fs.writeFileSync(file, 'kErNel')
    if (issue === 'lost') fs.unlinkSync(file)
    if (issue === 'alias') fs.linkSync(file, file + '.extra')
    await assert.rejects(async () => {
      const source = await f.open()
      if (issue === 'changed-after-open') { fs.renameSync(file, file + '.original'); fs.writeFileSync(file, 'kernel', { mode: 0o644 }) }
      await source.extractTo(f.raw)
    }, { code: 'CRABOT_MAC_VM_INITIALIZATION' })
    assert(fs.fstatSync(f.raw).size <= f.disk.length)
  })
}
