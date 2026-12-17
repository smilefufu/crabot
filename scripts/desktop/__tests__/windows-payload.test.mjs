import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { writeCoreRelease, verifyCoreRelease } from '../../lib/core-release.mjs'
import { stageWindowsNativePrograms, verifyWindowsExecutionBindings, verifyWindowsExecutionPrograms } from '../windows-payload.mjs'
import desktop from '../../lib/desktop-installation.cjs'
import management from '../../lib/desktop-management.cjs'
import native from '../../lib/process-identity.cjs'
import { bindFirstLaunchData, readFirstLaunchPrograms } from '../../lib/desktop-first-launch.mjs'

const release = 'crabot-native/build/Release'
const programs = ['crabot-native.node', 'crabot.exe', 'crabot-copy-cleanup.exe', 'crabot-install-directory.exe', 'crabot-hidden-console.exe']
const digest = value => createHash('sha256').update(value).digest('hex')

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'crabot-win-payload-')))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const source = path.join(root, release), output = path.join(root, 'out')
  await fs.mkdir(source, { recursive: true })
  const files = {}
  for (const name of programs) {
    await fs.writeFile(path.join(source, name), name)
    files[name] = digest(name)
  }
  await fs.writeFile(path.join(source, 'native-build.json'), JSON.stringify({ files }))
  await fs.mkdir(path.join(output, 'bin'), { recursive: true })
  await fs.copyFile(path.join(source, 'crabot.exe'), path.join(output, 'bin/crabot.exe'))
  return { root, source, output, staged: path.join(output, release) }
}

test('Windows desktop stages only verified native programs and verifies the ordinary launcher', async t => {
  const { root, source, output, staged } = await fixture(t)
  await fs.writeFile(path.join(source, 'unrelated-helper.exe'), 'stale')
  await stageWindowsNativePrograms(root, output)
  assert.deepEqual((await fs.readdir(staged)).sort(), [...programs, 'native-build.json'].sort())
  await verifyWindowsExecutionPrograms(root, output)
  const metadata = { schema_version: 1, version: '1.2.3', platform: 'win32', arch: 'x64', commit: 'a'.repeat(40), source_dirty: false }
  for (const name of ['package.json', 'product-runtime.json']) await fs.writeFile(path.join(output, name), JSON.stringify({ version: metadata.version }))
  await writeCoreRelease(output, metadata)
  await verifyCoreRelease(output, metadata)
  await fs.writeFile(path.join(output, 'bin/crabot.exe'), 'Crabot.exe')
  await assert.rejects(verifyCoreRelease(output, metadata), { code: 'CRABOT_CORE_INTEGRITY' })
  await assert.rejects(verifyWindowsExecutionPrograms(root, output), /crabot\.exe/)
})

test('Windows desktop refuses a changed installer helper before producing a release', async t => {
  const { root, source, output } = await fixture(t)
  await fs.writeFile(path.join(source, 'crabot-install-directory.exe'), 'replaced')
  await assert.rejects(stageWindowsNativePrograms(root, output), /crabot-install-directory\.exe/)
})

test('Windows CLI checks its compact native runtime against the build host, including the hidden console', async t => {
  const { root, source, output, staged } = await fixture(t)
  await fs.mkdir(staged, { recursive: true })
  for (const name of ['crabot-native.node', 'crabot-hidden-console.exe']) await fs.copyFile(path.join(source, name), path.join(staged, name))
  await verifyWindowsExecutionPrograms(root, output)
  await fs.writeFile(path.join(staged, 'crabot-hidden-console.exe'), 'replacement')
  await fs.writeFile(path.join(staged, 'native-build.json'), JSON.stringify({ files: { 'crabot-hidden-console.exe': digest('replacement') } }))
  await assert.rejects(verifyWindowsExecutionPrograms(root, output), /crabot-hidden-console\.exe/)
})

test('Windows verifies both native exports and the loaded runtime bindings', () => {
  const complete = new Proxy({}, { get: () => () => {} })
  verifyWindowsExecutionBindings(complete, complete)
  const missing = new Proxy({}, { get: (_, key) => key === 'inspectProcess' ? undefined : complete[key] })
  assert.throws(() => verifyWindowsExecutionBindings(missing, complete), /inspectProcess/)
  assert.throws(() => verifyWindowsExecutionBindings(complete, missing), /inspectProcess/)
})

async function fixedDesktopFixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'crabot-win-fixed-')))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const stage = path.join(root, 'stage'), dataDir = path.join(root, 'data'), coreRoot = path.join(root, 'program/core')
  const write = async (relative, body) => {
    const target = path.join(stage, relative)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, body)
  }
  const version = '1.2.3'
  for (const name of ['package.json', 'product-runtime.json']) await write(name, JSON.stringify({ version }))
  for (const name of ['cli.mjs', 'bin/crabot.exe', '.product-runtime/node/node.exe']) await write(name, name)
  await writeCoreRelease(stage, { schema_version: 1, platform: 'win32', arch: 'x64', commit: '1'.repeat(40), source_dirty: false, version })
  const id = digest(await fs.readFile(path.join(stage, 'core-files.json')))
  await fs.mkdir(path.dirname(coreRoot), { recursive: true })
  await fs.rename(stage, coreRoot)
  await fs.mkdir(dataDir)
  const owner = 'S-1-5-21-1-2-3-1000'
  const replace = (object, key, value) => {
    const original = Object.getOwnPropertyDescriptor(object, key)
    Object.defineProperty(object, key, { configurable: true, value })
    t.after(() => original ? Object.defineProperty(object, key, original) : delete object[key])
  }
  replace(process, 'platform', 'win32')
  replace(process, 'arch', 'x64')
  replace(native, 'inspectProcess', () => ({ owner, started: '7', pid: process.pid, executable: path.join(coreRoot, '.product-runtime/node/node.exe') }))
  replace(native, 'isWindowsExecutionStandardUser', () => true)
  const identities = new Map([[dataDir, 'data-1'], [coreRoot, 'core-1']])
  replace(native, 'inspectDirectoryFileId', directory => identities.get(directory))
  replace(native, 'isPrivateFile', () => true)
  replace(native, 'isOwnedDirectory', () => true)
  replace(native, 'isOwnedFile', () => true)
  replace(native, 'isExistingDataDirectory', () => true)
  replace(native, 'writePrivateFile', (file, data) => fsSync.writeFileSync(file, data, { flag: 'wx', mode: 0o600 }))
  replace(management, 'requireExistingDataRoot', dir => dir)
  replace(management, 'ensurePrivateDataRoot', dir => { fsSync.mkdirSync(dir, { recursive: true, mode: 0o700 }); return dir })
  const guiRoot = path.join(root, 'program/gui')
  const selection = { schema_version: 1, version, gui_id: randomUUID(), core_id: id }
  const payload = { selection }, payloadFile = path.join(root, 'program/desktop-payload.json')
  const payloadText = JSON.stringify(payload) + '\n'
  await fs.mkdir(path.join(guiRoot, 'resources'), { recursive: true })
  await fs.writeFile(payloadFile, payloadText)
  await fs.writeFile(path.join(guiRoot, 'Crabot.exe'), 'gui')
  await fs.writeFile(path.join(guiRoot, 'resources/desktop-release.json'), JSON.stringify(selection))
  const firstLaunch = () => bindFirstLaunchData({ installRoot: root, fixed: true, coreRoot, guiRoot, selection, payload, payloadText, payloadFile }, dataDir)
  await firstLaunch()
  return { root, coreRoot, dataDir, owner, firstLaunch }
}

test('the fixed Windows desktop binds its own data and CLI without requiring extra work materials', async t => {
  const f = await fixedDesktopFixture(t)
  const first = desktop.readDesktopInstallation(f.root)
  assert.equal(first.record.owner, f.owner)
  assert.equal(first.dataDir, f.dataDir)
  assert.equal(await fs.readFile(path.join(f.root, 'bin/crabot.exe'), 'utf8'), 'bin/crabot.exe')
  assert.deepEqual((await f.firstLaunch()).record, first.record)
  const metadata = path.join(f.root, 'desktop-installation.json')
  await fs.writeFile(metadata, JSON.stringify({ ...first.record, owner: 'S-1-5-21-1-2-3-1001' }))
  await assert.rejects(f.firstLaunch(), { code: 'CRABOT_DESKTOP_INSTALLATION' })
})

test('a managed Windows desktop reopens the pinned Core and leaves unrelated app records untouched', async t => {
  const f = await fixedDesktopFixture(t)
  const resources = path.join(f.root, 'program/gui/resources')
  const pinText = JSON.stringify(JSON.parse(await fs.readFile(path.join(resources, 'desktop-release.json'), 'utf8'))) + '\n'
  await fs.writeFile(path.join(f.dataDir, 'desktop-managed.json'), JSON.stringify({
    schema_version: 1, install_kind: 'desktop', admin_listen_host: '127.0.0.1'
  }))
  const appPendingDir = path.join(f.root, 'app')
  await fs.mkdir(appPendingDir, { recursive: true })
  const pending = path.join(appPendingDir, 'pending-state.json')
  await fs.writeFile(pending, 'unpublished')
  const reopened = await readFirstLaunchPrograms({ resources, pinText })
  assert.equal(reopened.initialized, true)
  assert.equal(reopened.coreRoot, f.coreRoot)
  assert.equal(reopened.dataDir, f.dataDir)
  assert.equal(await fs.readFile(pending, 'utf8'), 'unpublished')
})
