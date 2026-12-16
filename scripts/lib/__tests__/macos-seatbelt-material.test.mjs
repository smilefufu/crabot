import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { writeCoreRelease } from '../core-release.mjs'
import material from '../macos-seatbelt-material.cjs'

const repo = fileURLToPath(new URL('../../', import.meta.url))
const directory = 'crabot-native/vendor/mxc/1.2.0/darwin-arm64'
const supported = process.platform === 'darwin' && process.arch === 'arm64' && Number(os.release().split('.')[0]) >= 24
const qualified = supported ? test : test.skip

async function sample(t, include, candidate) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-native-mac-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, directory, 'mxc-exec-mac')
  const copy = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    for (const [name, mode] of [['mxc-exec-mac', 0o755], ['libmxc_ffi.dylib', 0o644]]) {
      const dest = path.join(root, directory, name)
      fs.copyFileSync(path.resolve(repo, '../', directory, name), dest, fs.constants.COPYFILE_FICLONE)
      fs.chmodSync(dest, mode)
    }
  }
  for (const name of ['package.json', 'product-runtime.json']) fs.writeFileSync(path.join(root, name), '{"version":"1.2.3"}')
  fs.writeFileSync(path.join(root, 'cli.mjs'), '// fixture')
  if (include) copy()
  const seal = async () => {
    for (const name of ['core-files.json', 'core-release.json']) fs.rmSync(path.join(root, name), { force: true })
    await writeCoreRelease(root, { schema_version: 1, version: '1.2.3', commit: 'a'.repeat(40),
      platform: 'darwin', arch: 'arm64', source_dirty: candidate?.dirty === true })
    return JSON.parse(fs.readFileSync(path.join(root, 'core-release.json'))).inventory_sha256
  }
  if (candidate) {
    const libs = path.join(root, 'scripts/lib')
    fs.mkdirSync(libs, { recursive: true })
    fs.copyFileSync(new URL('../native-build.cjs', import.meta.url), path.join(libs, 'native-build.cjs'))
    const filename = 'macos-seatbelt-material.cjs'
    const actual = fs.readFileSync(new URL('../' + filename, import.meta.url), 'utf8')
    await seal()
    const files = JSON.parse(fs.readFileSync(path.join(root, 'core-files.json'))).files
    const projection = Object.keys(files).sort().map(name => JSON.stringify([name, files[name]]) + '\n').join('')
    const payload = createHash('sha256').update(projection).digest('hex')
    const rows = candidate.rows.map(row => ({ ...row, payload_sha256: payload }))
    const start = actual.indexOf('const qualifiedMacBudgets = Object.freeze('), end = actual.indexOf('\nconst sha =', start)
    assert.ok(start >= 0 && end > start)
    // Fixture budgets apply only to these original workload bytes, with no runtime override.
    fs.writeFileSync(path.join(libs, filename), actual.slice(0, start)
      + 'const qualifiedMacBudgets = Object.freeze(' + JSON.stringify(rows) + ')' + actual.slice(end))
  }
  return { root, file, copy, id: await seal(), seal }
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

qualified('uses only the original release budgets and the measured host class, with human and fixed overhead deducted', async t => {
  const gib = 1024 ** 3, host = { arch: 'arm64', kernel: os.release(), visible_cpus: 4, memory_bytes: 8 * gib }
  t.mock.method(os, 'availableParallelism', () => host.visible_cpus)
  t.mock.method(os, 'totalmem', () => host.memory_bytes)
  const fixed = { memory_bytes: gib, pids: 12, nano_cpus: 1_000_000_000 }
  const work = { memory_bytes: 1.5 * gib, pids: 16, nano_cpus: 1_000_000_000 }
  const shell = { cpu_seconds: 3, file_bytes: 1048576, file_descriptors: 96, timeout_ms: 5000 }
  const row = { host, fixed, work, work_slots: 2, shell }
  const read = async (rows, dirty = false) => {
    const sampleRelease = await sample(t, true, { rows, dirty })
    const local = createRequire(import.meta.url)(path.join(sampleRelease.root, 'scripts/lib/macos-seatbelt-material.cjs'))
    return { sampleRelease, local, ...local.inspectMacSeatbeltInstallation(sampleRelease.root, sampleRelease.id) }
  }
  const ok = await read([{ ...row, work_slots: 3 }, row])
  assert.deepEqual(ok.budget, { fixed, work, work_slots: 2, shell, capacity: { memory_bytes: 3 * gib, pids: 32, nano_cpus: 2_000_000_000 } })
  assert.equal(ok.reason, 'CONTROL_UNVERIFIED')
  assert.equal(ok.local.inspectMacSeatbeltInstallation(ok.sampleRelease.root, 'b'.repeat(64)).budget, null)
  assert.equal(material.inspectMacSeatbeltInstallation(ok.sampleRelease.root, ok.sampleRelease.id).budget, null)
  assert.equal((await read([])).budget, null)
  assert.equal((await read([row], true)).budget, null)
  assert.equal((await read([{ ...row, fixed: { ...fixed, memory_bytes: gib + 1 } }])).budget, null)
  assert.equal((await read([{ ...row, fixed: { ...fixed, nano_cpus: fixed.nano_cpus + 1 } }])).budget, null)
  assert.equal((await read([{ ...row, host: { ...host, kernel: 'other' } }])).budget, null)
  assert.equal((await read([{ ...row, work: { ...work, pids: Number.MAX_SAFE_INTEGER } }])).budget, null)
  const { root, id, seal } = ok.sampleRelease
  const cli = path.join(root, 'cli.mjs'), originalCli = fs.readFileSync(cli)
  fs.appendFileSync(cli, '\n// different workload in a newly sealed release\n')
  assert.equal(ok.local.inspectMacSeatbeltInstallation(root, await seal()).budget, null)
  fs.writeFileSync(cli, originalCli)
  assert.equal(await seal(), id)
  fs.appendFileSync(path.join(root, 'scripts/lib/macos-seatbelt-material.cjs'), '\n// changed after publication\n')
  assert.equal(ok.local.inspectMacSeatbeltInstallation(root, id).budget, null)
  assert.equal(ok.local.inspectMacSeatbeltInstallation(root, await seal()).budget, null)
})
