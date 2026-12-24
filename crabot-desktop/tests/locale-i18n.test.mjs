import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { DesktopLocaleStore } from '../dist/locale-store.js'
import { tDesktop, DESKTOP_MESSAGES } from '../dist/i18n.js'
import { registerDesktopIpc } from '../dist/desktop-ipc.js'
import { UpdateDialog } from '../dist/update-dialog.js'
import { DesktopController } from '../dist/controller.js'

test('DesktopLocaleStore persists preference, resolves auto, and falls back on corruption', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'crabot-locale-'))
  try {
    const store = new DesktopLocaleStore(dir, () => 'en-US')
    assert.equal(store.getPreference(), 'auto')
    assert.equal(store.getEffectiveLocale(), 'en')

    assert.equal(store.setPreference('zh-CN'), 'zh-CN')
    assert.equal(store.getEffectiveLocale(), 'zh-CN')
    const raw = JSON.parse(readFileSync(path.join(dir, 'locale.json'), 'utf-8'))
    assert.equal(raw.preference, 'zh-CN')

    const reloaded = new DesktopLocaleStore(dir, () => 'en-US')
    assert.equal(reloaded.getPreference(), 'zh-CN')
    assert.equal(reloaded.getEffectiveLocale(), 'zh-CN')

    assert.throws(() => store.setPreference('fr'))

    writeFileSync(path.join(dir, 'locale.json'), '{broken json')
    const corrupted = new DesktopLocaleStore(dir, () => 'zh-CN')
    assert.equal(corrupted.getPreference(), 'auto')
    assert.equal(corrupted.getEffectiveLocale(), 'zh-CN')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('desktop:get-locale and desktop:set-locale enforce schema and sender verification', () => {
  const handlers = new Map()
  const frame = { parent: null, origin: 'app://crabot', url: 'app://crabot/', processId: 1, routingId: 2 }
  const contents = { id: 1, mainFrame: frame, isDestroyed: () => false }
  const event = { sender: { id: 1 }, senderFrame: frame }
  let stored = 'auto'
  const remove = registerDesktopIpc({
    ipc: { handle: (name, run) => handlers.set(name, run), removeHandler: name => handlers.delete(name) },
    contents: () => contents,
    controller: { host: { snapshot: () => ({}) } },
    getLocale: () => stored,
    setLocale: value => { stored = value; return stored },
  })
  try {
    assert.equal(handlers.get('desktop:get-locale')(event), 'auto')
    assert.throws(() => handlers.get('desktop:get-locale')(event, 'unexpected'))
    assert.throws(() => handlers.get('desktop:get-locale')({ ...event, sender: { id: 99 } }))
    assert.equal(handlers.get('desktop:set-locale')(event, 'en'), 'en')
    assert.equal(stored, 'en')
    assert.throws(() => handlers.get('desktop:set-locale')(event, 'de'))
  } finally {
    remove()
  }
})

test('tDesktop renders Chinese and English with interpolation and matching keys', () => {
  const zhKeys = Object.keys(DESKTOP_MESSAGES['zh-CN']).sort()
  const enKeys = Object.keys(DESKTOP_MESSAGES.en).sort()
  assert.deepEqual(enKeys, zhKeys)
  assert.equal(tDesktop('en', 'startup.version', { version: '1.2.3' }), 'Version 1.2.3')
  assert.equal(tDesktop('zh-CN', 'startup.version', { version: '1.2.3' }), '版本 1.2.3')
  assert.equal(tDesktop('en', 'common.quitCrabot'), 'Quit CRABOT')
  assert.equal(tDesktop('en', 'menu.startService'), 'Start Service')
})

test('UpdateDialog and DesktopController emit English messages when locale is en', async () => {
  let seenOptions
  const dialog = new UpdateDialog({
    version: '0.9.0',
    driver: null,
    getLocale: () => 'en',
    show: async options => { seenOptions = options; return { response: 0, checkboxChecked: false } },
    activity: async () => 'idle',
    prepareInstall: async () => {},
  })
  await dialog.open()
  assert.equal(seenOptions.title, 'CRABOT Updates')
  assert.match(seenOptions.message, /not enabled/i)

  const controller = new DesktopController({
    coreRoot: tmpdir(),
    dataRoot: tmpdir(),
    appVersion: '0.9.0',
    platform: 'darwin',
    getLocale: () => 'en',
  })
  controller.fail(Object.assign(new Error('boom'), { code: 'CRABOT_PORT_BUSY', port: 3000 }))
  const state = controller.host.snapshot()
  assert.equal(state.phase, 'error')
  assert.match(state.message, /Local port 3000/)

  controller.fail(Object.assign(new Error('elevated'), { code: 'CRABOT_INSTANCE_ELEVATED', pid: 4944 }))
  const elevated = controller.host.snapshot()
  assert.equal(elevated.phase, 'error')
  assert.equal(elevated.code, 'CRABOT_INSTANCE_ELEVATED')
  assert.match(elevated.message, /PID 4944/)
  controller.close()
})
