import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import management from '../desktop-management.cjs'
import { openLinuxUserStartupLog } from '../linux-user-startup-log.mjs'

const options = { skip: process.platform === 'win32' || process.getuid?.() === 0 }
function fixture(t) {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'crabot-personal-diagnostic-')))
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }))
  const data = management.ensurePrivateDataRoot(path.join(parent, 'data'))
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'linux' }); t.after(() => Object.defineProperty(process, 'platform', platform))
  return { parent, data, entry: { uid: process.getuid(), data_dir: data } }
}

test('personal diagnostics stay bounded and private while the original readable data and artifacts remain in place', options, t => {
  const { data, entry } = fixture(t), file = path.join(data, 'user-sandbox/startup.log')
  fs.writeFileSync(path.join(data, 'human-artifact'), 'human-visible'); fs.chmodSync(data, 0o755)
  const sink = openLinuxUserStartupLog(entry)
  for (let n = 0; n < 300; n++) sink.write('界'.repeat(100))
  sink.write('[failure] actual final stage'); sink.close(); sink.close()
  assert.equal(fs.statSync(data).mode & 0o777, 0o755)
  assert.equal(fs.readFileSync(path.join(data, 'human-artifact'), 'utf8'), 'human-visible')
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.ok(fs.statSync(file).size <= 65536)
  assert.match(fs.readFileSync(file, 'utf8'), /diagnostic truncated[\s\S]*actual final stage$/)
  const next = openLinuxUserStartupLog(entry); next.write('explicit retry'); next.close()
  assert.match(fs.readFileSync(file, 'utf8'), /explicit retry$/)
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /actual final stage|diagnostic truncated/)
  assert.equal(fs.existsSync(path.join(data, 'system-control')), false)
})

for (const changed of ['root', 'wrong-uid', 'effective-uid', 'missing-data', 'directory-symlink', 'file-symlink', 'hard-link', 'wide-file', 'shared-data-writer']) {
  test('personal startup diagnostic refuses ' + changed + ' and preserves original files', options, t => {
    const { parent, data, entry } = fixture(t), directory = path.join(data, 'user-sandbox'), log = path.join(directory, 'startup.log')
    const retained = path.join(parent, 'retained'); fs.writeFileSync(retained, 'untouched', { mode: 0o600 })
    if (changed === 'root') { t.mock.method(process, 'getuid', () => 0); t.mock.method(process, 'geteuid', () => 0); entry.uid = 0 }
    if (changed === 'wrong-uid') entry.uid++
    if (changed === 'effective-uid') t.mock.method(process, 'geteuid', () => entry.uid + 1)
    if (changed === 'missing-data') fs.rmdirSync(data)
    if (changed === 'shared-data-writer') fs.chmodSync(data, 0o777)
    if (changed === 'directory-symlink') { fs.mkdirSync(retained + '-directory'); fs.symlinkSync(retained + '-directory', directory, 'dir') }
    if (['file-symlink', 'hard-link', 'wide-file'].includes(changed)) {
      fs.mkdirSync(directory, { mode: 0o700 })
      if (changed === 'file-symlink') fs.symlinkSync(retained, log)
      if (changed === 'hard-link') fs.linkSync(retained, log)
      if (changed === 'wide-file') { fs.writeFileSync(log, 'old startup evidence'); fs.chmodSync(log, 0o644) }
    }
    assert.throws(() => openLinuxUserStartupLog(entry))
    assert.equal(fs.readFileSync(retained, 'utf8'), 'untouched')
    if (changed === 'missing-data') assert.equal(fs.existsSync(data), false)
    if (['root', 'wrong-uid', 'effective-uid', 'shared-data-writer'].includes(changed)) assert.deepEqual(fs.readdirSync(data), [])
    if (changed === 'wide-file') assert.equal(fs.readFileSync(log, 'utf8'), 'old startup evidence')
  })
}

test('a full diagnostic filesystem stops new startup preparation and preserves the failure file', options, t => {
  const { data, entry } = fixture(t), sink = openLinuxUserStartupLog(entry)
  t.mock.method(fs, 'writeSync', () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }) })
  assert.doesNotThrow(() => sink.write('failed stage')); assert.equal(sink.available, false)
  assert.doesNotThrow(() => sink.close()); assert.equal(fs.existsSync(path.join(data, 'user-sandbox/startup.log')), true)
})
