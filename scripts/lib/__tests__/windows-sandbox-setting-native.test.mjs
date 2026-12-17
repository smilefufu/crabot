import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const win = process.platform === 'win32' && !!require('../process-identity.cjs').openWindowsSandboxSettings

test('the original Windows addon exports settings pins and the helper only after a clean selected Core build', { skip: !win }, () => {
  const native = require('../process-identity.cjs')
  for (const name of ['openWindowsSandboxSettings', 'inspectWindowsSandboxSettings', 'pinWindowsSandboxSettingHelper',
    'bindWindowsSandboxSettingHelper', 'windowsSandboxSettingLogon', 'closeWindowsSandboxSettings']) assert.equal(typeof native[name], 'function', name)
  assert.ok(fs.statSync(path.resolve(import.meta.dirname, '../../../crabot-native/build/Release/crabot-user-sandbox-owner.exe')).isFile())
})

test('a real Windows private lock pins the exact file, excludes another writer and rejects a second hard link', { skip: !win }, () => {
  const n = require('../process-identity.cjs'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-win-setting-'))
  const control = path.join(dir, 'sandbox-settings'), shadow = path.join(control, 'other')
  let pin, lease
  try {
    n.createPrivateDirectory(control)
    pin = n.pinDirectory(control)
    lease = n.openWindowsSandboxSettings(pin)
    assert.equal(lease.fresh, true)
    assert.match(lease.file_id, /^\d+:[a-f0-9]{32}$/)
    assert.equal(n.inspectWindowsSandboxSettings(lease).owner, n.inspectProcess(process.pid).owner)
    assert.throws(() => n.openWindowsSandboxSettings(pin))
    assert.throws(() => fs.renameSync(path.join(control, 'settings.sqlite'), shadow))
    n.closeWindowsSandboxSettings(lease)
    lease = undefined
    fs.linkSync(path.join(control, 'settings.sqlite'), shadow)
    assert.throws(() => n.openWindowsSandboxSettings(pin))
    fs.unlinkSync(shadow)
    lease = n.openWindowsSandboxSettings(pin)
    assert.equal(lease.fresh, false)
    n.closeWindowsSandboxSettings(lease)
    lease = undefined
    fs.unlinkSync(path.join(control, 'settings.sqlite'))
    assert.throws(() => n.openWindowsSandboxSettings(pin))
    assert.equal(fs.existsSync(path.join(control, 'settings.sqlite')), false)
  } finally {
    if (lease) n.closeWindowsSandboxSettings(lease)
    if (pin) n.releaseDirectoryPin(pin)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
