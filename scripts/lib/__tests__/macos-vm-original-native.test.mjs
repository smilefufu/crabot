import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import build from '../native-build.cjs'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const binary = () => build.resolveNative(root)
const require = createRequire(import.meta.url)
const mac = { skip: process.platform !== 'darwin' }
function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'crabot-mac-vm-original-')))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const open = (file, flags, mode = 0o600) => {
    const fd = fs.openSync(file, flags, mode)
    t.after(() => fs.closeSync(fd))
    return fd
  }
  return { dir, file: path.join(dir, 'original'), open }
}
test('the open original survives a rename and differs from a replacement at the old name', mac, t => {
  const native = require(binary()), { dir, file, open } = fixture(t)
  const fd = open(file, 'wx+'), directory = open(dir, 'r')
  const first = native.inspectMacVmOriginal(fd)
  const stat = fs.fstatSync(fd, { bigint: true })
  assert.equal(first.device, String(stat.dev)); assert.equal(first.inode, String(stat.ino))
  // The schema can represent other local filesystems with same-boot identity only.
  if (fs.statfsSync(dir).type === 0x1a) {
    assert.match(first.persistent.volume_uuid, /^[a-f0-9-]{36}$/)
    assert.match(first.persistent.link_id, /^[1-9][0-9]*$/)
    assert.equal(BigInt(first.persistent.birth_seconds) * 1000000000n + BigInt(first.persistent.birth_nanoseconds), stat.birthtimeNs)
    assert.equal(native.inspectMacVmOriginal(directory).persistent.volume_uuid, first.persistent.volume_uuid)
  }
  assert.notDeepEqual(native.inspectMacVmOriginal(directory), first)
  fs.renameSync(file, path.join(dir, 'moved'))
  const replacement = open(file, 'wx+')
  assert.deepEqual(native.inspectMacVmOriginal(fd), first)
  assert.notDeepEqual(native.inspectMacVmOriginal(replacement), first)
  fs.linkSync(file, path.join(dir, 'unexpected-link'))
  assert.throws(() => native.inspectMacVmOriginal(replacement))
  assert.throws(() => native.inspectMacVmOriginal(-1))
})
test('the writer locks the pinned private FD and its bytes survive contention and release', mac, t => {
  const native = require(binary()), { file, open } = fixture(t)
  const fd = fs.openSync(file, 'wx+', 0o600)
  fs.writeSync(fd, 'original')
  const probe = () => {
    const check = spawnSync(process.execPath, ['-e', `const n = require(process.argv[1]), fs = require('node:fs');
      const fd = fs.openSync(process.argv[2], 'r+'); process.stdout.write(String(n.lockMacVmWriter(fd))); fs.closeSync(fd)`, binary(), file],
    { encoding: 'utf8', timeout: 5000 })
    assert.equal(check.status, 0, check.stderr)
    return check.stdout
  }
  try {
    assert.equal(native.lockMacVmWriter(fd), true)
    assert.equal(probe(), 'false')
  } finally { fs.closeSync(fd) }
  assert.equal(probe(), 'true')
  assert.equal(fs.readFileSync(file, 'utf8'), 'original')
  assert.throws(() => native.lockMacVmWriter(open(file, 'r')))
  fs.chmodSync(file, 0o640)
  assert.throws(() => native.lockMacVmWriter(open(file, 'r+')))
})
test('the machine binding exposes only a stable installation-scoped digest', mac, () => {
  const native = require(binary()), installation = randomUUID()
  const digest = native.macVmMachineBinding(installation)
  assert.match(digest, /^[a-f0-9]{64}$/)
  assert.equal(native.macVmMachineBinding(installation), digest)
  assert.notEqual(native.macVmMachineBinding(randomUUID()), digest)
  assert.throws(() => native.macVmMachineBinding(''))
  assert.throws(() => native.macVmMachineBinding('00000000-0000-0000-0000-000000000000'))
})

test('native work recognizes the same private file, writer and machine as the original Darwin observations', mac, t => {
  const native = require(binary()), { file, open } = fixture(t)
  const original = open(file, 'wx+'), contender = open(file, 'r+'), id = randomUUID()
  assert.deepEqual(native.inspectMacOriginalFile(original), native.inspectMacVmOriginal(original))
  assert.equal(native.macOriginalMachineBinding(id), native.macVmMachineBinding(id))
  assert.equal(native.lockMacOriginalWriter(original), true)
  assert.equal(native.lockMacVmWriter(contender), false)
  fs.renameSync(file, file + '.original')
  const replacement = open(file, 'wx+')
  assert.notDeepEqual(native.inspectMacOriginalFile(original), native.inspectMacOriginalFile(replacement))
})
