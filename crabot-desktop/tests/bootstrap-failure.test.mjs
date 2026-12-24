import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import vm from 'node:vm'
import { tDesktop } from '../dist/i18n.js'

const currentLocale = () => 'zh-CN'
const t = (key, params) => tDesktop(currentLocale(), key, params)

const require = createRequire(import.meta.url), ts = require('typescript')
const source = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
const handler = source.slice(source.indexOf('void boot().catch')).replace('void boot()', 'boot()')
for (const code of ['CRABOT_DESKTOP_INSTALLATION', 'CRABOT_CORE_INTEGRITY', 'CRABOT_MAC_APP_BINDING', 'CRABOT_DATA_NOT_PRIVATE', 'DESKTOP_BOOT_FAILED']) {
  test('startup failure retains the actual cause and log location: ' + code, async () => {
    const error = Object.assign(new Error('specific failed operation'), { code }), messages = []
    let quit = false
    await vm.runInNewContext(handler, {
      Error, path, quitting: false, t, boot: async () => { throw error }, bootstrapStage() {}, console: { error() {} },
      app: { isPackaged: false, whenReady: async () => {}, getPath: () => '/fixture/profile', quit: () => { quit = true } },
      dialog: { showMessageBox: async value => messages.push(value) },
    })
    assert.equal(messages.length, 1)
    assert.ok(messages[0].message.includes(error.message))
    if (code === 'CRABOT_DATA_NOT_PRIVATE') assert.equal(messages[0].message.startsWith('specific failed operation'), true)
    assert.ok(messages[0].message.includes(path.join('/fixture/profile', 'bootstrap.log')))
    assert.equal(quit, true)
  })
}

test('Windows boot checks installation root before creating data profile and records dataLocationError to bootstrap log', async () => {
  const slice = source.slice(source.indexOf('  if (windowsFirstUse) {'), source.indexOf('    const { prepareWindowsFirstLaunch }')) + '\n}'
  const compiled = ts.transpileModule(slice.replaceAll('import.meta.url', "'fixture-main'"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
  const calls = [], stages = [], retries = []
  const error = Object.assign(new Error('安装目录（D:\\Crabot）访问权限未通过检查'), { code: 'CRABOT_DATA_NOT_PRIVATE' })
  await vm.runInNewContext(`(async () => {${compiled}})()`, {
    Error, windowsFirstUse: true, fixedWindows: true, windowsRoot: 'D:\\Crabot', path, t, currentLocale,
    process: { argv: [] }, quitting: false,
    existsSync: () => false,
    configureProfile: value => calls.push(['configureProfile', value]),
    claimInstance: () => true,
    showStartupPage: async () => ({ retry: async (err, log) => { retries.push([err, log]); return false } }),
    createMainWindow: () => ({}),
    show: () => calls.push(['show']),
    bootstrapErrorCode: err => err?.code,
    bootstrapStage: (phase, fields) => stages.push([phase, fields]),
    session: { fromPartition: () => ({}) },
    app: {
      whenReady: async () => {},
      setAppUserModelId() {},
      getVersion: () => '0.9.0',
      getPath: name => name === 'appData' ? 'C:\\Users\\test\\AppData\\Roaming' : 'C:\\Users\\test\\AppData\\Roaming\\Crabot\\bootstrap\\desktop-profile',
      quit: () => calls.push(['quit']),
      relaunch: () => calls.push(['relaunch']),
    },
    createRequire: () => () => ({
      requireExistingDataRoot: (dir, opts) => { calls.push(['requireExistingDataRoot', dir, opts]); throw error },
      ensurePrivateDataRoot: (dir, opts) => { calls.push(['ensurePrivateDataRoot', dir, opts]); return dir },
      readDesktopManagement: () => null,
    }),
  })
  const plain = value => JSON.parse(JSON.stringify(value))
  assert.equal(calls.some(entry => entry[0] === 'ensurePrivateDataRoot'), false, 'must not create data/desktop-profile when install root fails check')
  assert.deepEqual(plain(calls[0]), ['requireExistingDataRoot', 'D:\\Crabot', { label: '安装目录' }])
  assert.equal(calls[1][0], 'configureProfile')
  assert.ok(calls[1][1].includes('Crabot'))
  assert.deepEqual(plain(stages), [['data-preparation-failed', { code: 'CRABOT_DATA_NOT_PRIVATE', detail: error.message }]])
  assert.equal(retries.length, 1)
  assert.equal(retries[0][0], error)
  assert.match(retries[0][1], /bootstrap\.log$/)
})

test('Ubuntu first-launch failure records data-preparation-failed into bootstrap log', () => {
  const ubuntuBlock = source.slice(source.indexOf('  if (ubuntuDeb) {'), source.indexOf('  const macApp ='))
  assert.match(ubuntuBlock, /\} catch \(error\) \{\s*preparingData = false\s*bootstrapStage\('data-preparation-failed',/)
})
