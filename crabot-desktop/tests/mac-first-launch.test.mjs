import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import binding from '../../scripts/lib/mac-app-binding.cjs'
const require = createRequire(import.meta.url), ts = require('typescript')
const source = readFileSync(new URL('../src/mac-first-launch.ts', import.meta.url), 'utf8')
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
const exports = {}; vm.runInNewContext(compiled, { exports, require, Error })
const mac = { skip: process.platform !== 'darwin' }
function fixture(t, { response = 0, readOnly = false, chosen } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crabot-Mac-first-'))), home = join(root, 'home'), appPath = join(root, 'Crabot.app')
  const coreRoot = join(appPath, 'Contents/Resources/core'); mkdirSync(coreRoot, { recursive: true }); mkdirSync(home)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const messages = [], directories = [], stages = [], selected = []
  const accounts = []
  const options = { home, appPath, coreRoot, version: '0.1.0', onDataSelected: async data => { selected.push(data) }, dialog: {
    showMessageBox: async value => { messages.push(value); return { response } },
    showOpenDialog: async value => { directories.push(value); return chosen ? { canceled: false, filePaths: [chosen] } : { canceled: true, filePaths: [] } },
  }, load: async name => {
    if (name === 'macos-seatbelt-installation.mjs') {
      const actual = await import('../../scripts/lib/macos-seatbelt-installation.mjs')
      return { ...actual, prepareInstalledMacAccount: async options => { accounts.push(options.fresh) } }
    }
    if (name === 'core-release.mjs') return { readInstalledCoreRelease: async (root, options) => { stages.push('version-checked'); assert.equal(root, coreRoot); assert.equal(options.version, '0.1.0') } }
    if (name === 'process-identity.cjs' && readOnly) return { default: { inspectInstallFilesystem: () => ({ supported: false }) } }
    return import(new URL('../../scripts/lib/' + name, import.meta.url))
  } }
  return { root, options, home, appPath, messages, directories, stages, selected, accounts }
}
test('cancel and read-only DMG do not initialize business data or publish a locator', mac, async t => {
  for (const settings of [{ response: 2 }, { readOnly: true }, { response: 1 }]) {
    const f = fixture(t, settings)
    assert.equal(await exports.prepareMacAppData(f.options), null)
    assert.equal(existsSync(binding.bindingFile(f.home)), false)
    assert.equal(existsSync(join(f.home, 'Library/Application Support/Crabot/data')), false)
    assert.deepEqual(f.selected, [])
    if (settings.readOnly) { assert.equal(f.stages.length, 0); assert.match(f.messages[0].message, /拖到 Applications/) }
  }
})
test('default first launch creates only external data and reopen uses the same data without dialogs', mac, async t => {
  const f = fixture(t)
  const warning = t.mock.method(console, 'warn', () => {})
  const selected = await exports.prepareMacAppData(f.options)
  assert.equal(warning.mock.callCount(), 0)
  assert.equal(selected, join(f.home, 'Library/Application Support/Crabot/data'))
  assert.equal(existsSync(join(selected, 'desktop-managed.json')), true)
  assert.equal(existsSync(join(selected, 'Contents')), false)
  const count = f.messages.length
  assert.equal(await exports.prepareMacAppData(f.options), selected)
  assert.equal(f.messages.length, count)
  assert.deepEqual(f.accounts, [true])
  assert.equal(warning.mock.callCount(), 0)
  assert.equal(binding.readMacAppBinding({ home: f.home }).app_path, f.appPath)
  assert.deepEqual(f.selected, [selected, selected])
})
test('Mac App explains why reopening cannot recreate a missing first preparation record', mac, async t => {
  const f = fixture(t), load = f.options.load
  f.options.load = name => name === 'macos-seatbelt-installation.mjs'
    ? import('../../scripts/lib/macos-seatbelt-installation.mjs') : load(name)
  const warning = t.mock.method(console, 'warn', () => {})
  const selected = await exports.prepareMacAppData(f.options)
  assert.equal(await exports.prepareMacAppData(f.options), selected)
  assert.equal(existsSync(join(selected, 'macos-native-initialization.json')), false)
  assert.equal(existsSync(join(selected, 'macos-native-work')), false)
  assert.equal(warning.mock.callCount(), 1)
  assert.match(warning.mock.calls[0].arguments[0], /CONTROL_UNVERIFIED.*已保存.*重新打开原应用.*重启无法补建.*复制脱敏诊断/)
})

test('Mac App registers only genuinely new data and resumes an original pending operation under the same installation lock', mac, async t => {
  const f = fixture(t), real = f.options.load, calls = []
  const locks = await import('../../scripts/lib/cli-lock.mjs')
  f.options.load = async name => {
    if (name === 'macos-seatbelt-installation.mjs') {
      const actual = await real(name)
      return { ...actual, prepareInstalledMacAccount: async options => {
        assert.ok(locks.cliLockToken(options.lock))
        assert.equal(options.scope, 'desktop')
        assert.equal(binding.readMacAppBinding({home:f.home}).data_dir, options.dataDir)
        calls.push(options.fresh)
      } }
    }
    return real(name)
  }
  let selected = await exports.prepareMacAppData(f.options)
  assert.deepEqual(calls, [true])
  writeFileSync(join(selected, 'macos-native-initialization.json'), 'isolated unfinished job', {mode:0o600})
  assert.equal(await exports.prepareMacAppData(f.options), selected)
  assert.deepEqual(calls, [true, false])
  assert.equal(locks.cliLockToken(join(selected, 'cli.lock')), undefined)
})

test('reopening a native Mac install preserves a historical preparation record without loading a VM', mac, async t => {
  const f = fixture(t), originalLoad = f.options.load
  f.options.load = async name => {
    assert.notEqual(name, 'macos-vm-installation.mjs')
    return originalLoad(name)
  }
  const selected = await exports.prepareMacAppData(f.options)
  const retained = join(selected, 'macos-vm-initialization.json')
  writeFileSync(retained, 'original evidence')
  assert.equal(await exports.prepareMacAppData(f.options), selected)
  assert.equal(readFileSync(retained, 'utf8'), 'original evidence')
  assert.deepEqual(f.selected, [selected, selected])
  assert.equal(f.messages.length, 1)
})
test('failure to present the selected profile preserves its existing data choice for retry', mac, async t => {
  const f = fixture(t), present = f.options.onDataSelected
  f.options.onDataSelected = async () => { throw new Error('profile unavailable') }
  await assert.rejects(exports.prepareMacAppData(f.options), /profile unavailable/)
  assert.equal(binding.readMacAppBinding({ home: f.home }).data_dir, join(f.home, 'Library/Application Support/Crabot/data'))
  assert.equal(existsSync(join(f.home, 'Library/Application Support/Crabot/data/desktop-managed.json')), true)
  f.options.onDataSelected = present
  const selected = await exports.prepareMacAppData(f.options)
  assert.equal(selected, join(f.home, 'Library/Application Support/Crabot/data'))
  assert.deepEqual(f.selected, [selected])
})
test('native picker includes hidden directories and unknown source data is preserved rather than adopted', mac, async t => {
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), 'crabot-old-data-')))
  t.after(() => rmSync(temporary, { recursive: true, force: true }))
  const chosen = join(temporary, '.source-data'); mkdirSync(chosen); writeFileSync(join(chosen, 'old-history'), 'retain')
  const f = fixture(t, { response: 1, chosen })
  await assert.rejects(exports.prepareMacAppData(f.options), { code: 'CRABOT_DESKTOP_TAKEOVER_REQUIRED' })
  assert.equal(readFileSync(join(chosen, 'old-history'), 'utf8'), 'retain')
  assert.ok(f.directories[0].properties.includes('showHiddenFiles'))
  assert.equal(existsSync(binding.bindingFile(f.home)), false)
})

test('supported legacy release needs explicit consent and retains the original data instead of installing another App', mac, async t => {
  const f = fixture(t), oldRoot = join(f.root, 'old'), dataRoot = join(oldRoot, 'data')
  mkdirSync(dataRoot, { recursive: true }); writeFileSync(join(dataRoot, 'old-chat'), 'keep')
  const calls = []
  f.options.discoverLegacy = async () => ({ installation: { installRoot: oldRoot, dataRoot, version: 'v2026.10.15.1' } })
  f.options.adoptLegacy = async (root, data) => { calls.push([root, data]); assert.deepEqual(f.selected, [dataRoot]); assert.equal(binding.readMacAppBinding({ home: f.home }).data_dir, dataRoot) }
  assert.equal(await exports.prepareMacAppData(f.options), dataRoot)
  assert.equal(calls.length, 1); assert.equal(f.messages[0].title, '接入已有 Crabot')
  assert.equal(readFileSync(join(dataRoot, 'old-chat'), 'utf8'), 'keep')
  assert.equal(existsSync(join(dataRoot, 'Contents')), false)
})
test('canceling legacy admission neither binds nor converts old data', mac, async t => {
  const f = fixture(t, { response: 2 }), oldRoot = join(f.root, 'old'), dataRoot = join(oldRoot, 'data')
  mkdirSync(dataRoot, { recursive: true })
  f.options.discoverLegacy = async () => ({ installation: { installRoot: oldRoot, dataRoot, version: 'v2026.10.15.1' } })
  f.options.adoptLegacy = async () => { throw new Error('must not convert after cancellation') }
  assert.equal(await exports.prepareMacAppData(f.options), null)
  assert.equal(existsSync(binding.bindingFile(f.home)), false)
})

test('unresolved original location offers a hidden-folder picker before legacy admission', mac, async t => {
  const f = fixture(t), oldRoot = join(f.root, '.old-install'), dataRoot = join(oldRoot, 'data')
  mkdirSync(dataRoot, { recursive: true }); let discoveries = 0, adopted = 0
  f.options.discoverLegacy = async () => { if (++discoveries === 1) throw new Error('原程序位置尚未确定'); return { installation: { installRoot: oldRoot, dataRoot, version: 'v2026.10.15.1' } } }
  f.options.dialog.showMessageBox = async value => { f.messages.push(value); return { response: value.title === '核对已有数据' ? 1 : 0 } }
  f.options.dialog.showOpenDialog = async value => { f.directories.push(value); return { canceled: false, filePaths: [oldRoot] } }
  f.options.adoptLegacy = async () => { adopted++ }
  assert.equal(await exports.prepareMacAppData(f.options), dataRoot)
  assert.equal(discoveries, 2); assert.equal(adopted, 1)
  assert.ok(f.directories[0].properties.includes('showHiddenFiles'))
})
test('bound interrupted admission cannot fall back to creating independent empty data', mac, async t => {
  const f = fixture(t), dataRoot = join(f.root, 'old-data'); mkdirSync(dataRoot)
  binding.writeMacAppBinding({ home: f.home, appPath: f.appPath, dataDir: dataRoot })
  f.options.discoverLegacy = async () => { throw new Error('原维护仍需核验') }
  await assert.rejects(exports.prepareMacAppData(f.options), /原维护仍需核验/)
  assert.equal(f.messages.length, 0)
  assert.equal(binding.readMacAppBinding({ home: f.home }).data_dir, dataRoot)
})

test('Mac main-window presentation retries a failed page load without creating another window', async () => {
  const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
  const start = main.indexOf('onDataSelected: async dataDir => {')
  const callback = main.slice(start + 'onDataSelected: '.length, main.indexOf(',\n          discoverLegacy:', start))
  let windows = 0, pages = 0
  const context = {
    configureProfile: () => {}, session: { fromPartition: () => ({}) },
    createMainWindow: () => { windows++; return {} },
    showStartupPage: async () => { if (++pages === 1) throw new Error('page load failed'); return {} },
    app: { getVersion: () => '1.2.3' }, process: { argv: [] }, show: () => {},
    window: undefined, startupPage: undefined, mainSession: undefined,
  }
  const present = vm.runInNewContext('(' + callback + ')', context)
  await assert.rejects(present('/fixture/data'), /page load failed/)
  await present('/fixture/data')
  await present('/fixture/data')
  assert.equal(windows, 1)
  assert.equal(pages, 2)
})
