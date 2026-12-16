import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { stageWindowsMxcPayload, verifyWindowsExecutionPrograms, verifyWindowsExecutionBindings, verifyWindowsMxcPayload } from '../windows-mxc-payload.mjs'
import { verifyCoreRelease, writeCoreRelease } from '../../lib/core-release.mjs'

const repository = fileURLToPath(new URL('../../../', import.meta.url))
const directory = 'crabot-native/vendor/mxc/1.1.0/win32-x64'
const names = ['LICENSE', 'THIRD-PARTY-NOTICES.txt', 'wxc-exec.exe']

async function temporary(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'crabot-mxc-package-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  return root
}

test('the fixed Windows x64 payload enters the ordinary sealed Core inventory', async t => {
  const output = await temporary(t)
  await stageWindowsMxcPayload(repository, output)
  await verifyWindowsMxcPayload(output)
  assert.deepEqual((await fs.readdir(path.join(output, directory))).sort(), names)
  const metadata = { schema_version: 1, version: '1.2.3', platform: 'win32', arch: 'x64', commit: 'a'.repeat(40), source_dirty: false }
  for (const name of ['package.json', 'product-runtime.json']) {
    await fs.writeFile(path.join(output, name), JSON.stringify({ version: metadata.version }))
  }
  await writeCoreRelease(output, metadata)
  await verifyCoreRelease(output, metadata)
  const inventory = JSON.parse(await fs.readFile(path.join(output, 'core-files.json'), 'utf8'))
  assert.deepEqual(names.map(name => inventory.files[directory + '/' + name].size), [1140, 492327, 12700472])
  await fs.unlink(path.join(output, directory, 'LICENSE'))
  await assert.rejects(verifyWindowsMxcPayload(output))
  await assert.rejects(verifyCoreRelease(output, metadata), { code: 'CRABOT_CORE_INTEGRITY' })
})

test('changed executable or notice fails the package check even when its size matches', async t => {
  const output = await temporary(t)
  await stageWindowsMxcPayload(repository, output)
  for (const name of ['wxc-exec.exe', 'THIRD-PARTY-NOTICES.txt', 'LICENSE']) {
    const target = path.join(output, directory, name)
    const original = await fs.readFile(target)
    const changed = Buffer.from(original)
    changed[0] ^= 1
    await fs.chmod(target, 0o600)
    await fs.writeFile(target, changed)
    await assert.rejects(verifyWindowsMxcPayload(output), /MXC/)
    await fs.writeFile(target, original)
  }
  await verifyWindowsMxcPayload(output)
})

test('an incomplete source leaves no candidate Windows payload', async t => {
  const input = await temporary(t), output = await temporary(t)
  await fs.mkdir(path.join(input, directory), { recursive: true })
  await fs.copyFile(path.join(repository, directory, 'LICENSE'), path.join(input, directory, 'LICENSE'))
  await assert.rejects(stageWindowsMxcPayload(input, output))
  await assert.rejects(fs.stat(path.join(output, directory)), { code: 'ENOENT' })
})

test('staged and unpacked Windows launchers must match the original native build receipt', async t => {
  const source = await temporary(t), output = await temporary(t)
  const release = 'crabot-native/build/Release'
  const files = {}
  const targets = ['bin/crabot.exe', release + '/crabot-user-sandbox-owner.exe', release + '/crabot-native.node']
  await fs.mkdir(path.join(source, release), { recursive: true })
  for (const target of targets) {
    const name = path.basename(target)
    const bytes = Buffer.from('test build: ' + name)
    files[name] = createHash('sha256').update(bytes).digest('hex')
    await fs.mkdir(path.dirname(path.join(output, target)), { recursive: true })
    await fs.writeFile(path.join(output, target), bytes)
  }
  await fs.writeFile(path.join(source, release, 'native-build.json'), JSON.stringify({ files }))
  await fs.writeFile(path.join(output, release, 'native-build.json'), '{}')
  await verifyWindowsExecutionPrograms(source, output)
  for (const target of targets) {
    const file = path.join(output, target), original = await fs.readFile(file)
    await fs.unlink(file)
    await assert.rejects(verifyWindowsExecutionPrograms(source, output), { code: 'ENOENT' })
    await fs.writeFile(file, Buffer.alloc(original.length))
    await assert.rejects(verifyWindowsExecutionPrograms(source, output), /Windows/)
    await fs.writeFile(file, original)
  }
  await verifyWindowsExecutionPrograms(source, output)
  const bin = path.join(output, 'bin')
  await fs.rename(bin, bin + '.other')
  await fs.symlink(bin + '.other', bin, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(verifyWindowsExecutionPrograms(source, output), /Windows/)
})

test('Windows packaging requires file, owner, Job and MXC handoff operations on the native addon and the wrapper', () => {
  const methods = ['pinDirectory', 'releaseDirectoryPin', 'isPrivateDirectory', 'isPrivateFile',
    'openWindowsSandboxSettings', 'inspectWindowsSandboxSettings', 'pinWindowsSandboxSettingHelper',
    'bindWindowsSandboxSettingHelper', 'windowsSandboxSettingLogon', 'closeWindowsSandboxSettings',
    'createPrivateDirectory', 'inspectDirectoryFileId', 'isOwnerOnlyFile',
    'openWindowsWorkJournal', 'inspectWindowsWorkJournal', 'closeWindowsWorkJournal',
    'startWindowsWorkObserver', 'readWindowsWorkObservation', 'retireWindowsWorkObservation',
    'isWindowsExecutionStandardUser', 'createWindowsExecutionScope', 'reserveWindowsExecutionWork',
    'prepareWindowsExecutionWork', 'observeWindowsExecutionWork', 'resumeWindowsExecutionWork',
    'terminateWindowsExecutionWork', 'closeWindowsExecutionWork', 'closeWindowsExecutionScope',
    'createPipeServer', 'acceptPipe', 'closePipeServer', 'inspectPeer', 'readPipe', 'writePipe',
    'prepareWindowsMxcHandoff', 'bindWindowsMxcHandoff', 'verifyWindowsMxcHandoff', 'windowsMxcLauncherExited',
    'readWindowsMxcPipe', 'writeWindowsMxcPipe', 'closeWindowsMxcPipe']
  const available = Object.fromEntries(methods.map(name => [name, () => assert.fail('Packaging must not operate on files')]))
  assert.doesNotThrow(() => verifyWindowsExecutionBindings(available, available))
  for (const name of methods) {
    const missing = { ...available }
    delete missing[name]
    assert.throws(() => verifyWindowsExecutionBindings(missing, available), { message: 'Release Windows native addon is missing ' + name })
    assert.throws(() => verifyWindowsExecutionBindings(available, missing), { message: 'Release Windows execution binding is missing ' + name })
  }
})
