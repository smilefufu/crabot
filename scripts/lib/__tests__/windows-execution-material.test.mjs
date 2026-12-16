import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import native from '../process-identity.cjs'
import cli from '../cli-location.cjs'
import desktop from '../desktop-installation.cjs'
import management from '../desktop-management.cjs'
import { writeCoreRelease } from '../core-release.mjs'
import { readWindowsWorkInstallation } from '../windows-execution-material.cjs'

const mxc = 'crabot-native/vendor/mxc/1.1.0/win32-x64/wxc-exec.exe'
const digest = value => createHash('sha256').update(value).digest('hex')

async function fixture(t, scope = 'user') {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-win-install-')))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const stage = path.join(root, 'stage'), dataDir = path.join(root, 'data')
  const file = async (relative, body) => {
    const target = path.join(stage, relative)
    await fs.mkdir(path.dirname(target), {recursive: true})
    await fs.writeFile(target, body)
  }
  const version = '1.2.3'
  for (const name of ['package.json', 'product-runtime.json']) await file(name, JSON.stringify({version}))
  for (const name of ['cli.mjs', 'bin/crabot.exe', '.product-runtime/node/node.exe', '.product-runtime/git/bin/bash.exe',
    '.product-runtime/git/cmd/git.exe', 'crabot-mcp-tools/dist/lsp/main.js']) await file(name, name)
  await file(mxc, await fs.readFile(fileURLToPath(new URL('../../../' + mxc, import.meta.url))))
  await writeCoreRelease(stage, { schema_version: 1, platform: 'win32', arch: 'x64', commit: '1'.repeat(40), source_dirty: false, version })
  const id = digest(await fs.readFile(path.join(stage, 'core-files.json')))
  const coreRoot = scope === 'user' ? path.join(root, 'releases', id) : path.join(root, 'program', 'core')
  await fs.mkdir(path.dirname(coreRoot))
  await fs.rename(stage, coreRoot)
  await fs.mkdir(dataDir)
  const owner = 'S-1-5-21-1-2-3-1000'
  const record = {installation_id: randomUUID(), owner}
  if (scope === 'user') {
    await fs.writeFile(path.join(root, 'cli-installation.json'), JSON.stringify({schema_version: 1, scope, launcher_sha256: digest('bin/crabot.exe')}))
    await fs.writeFile(path.join(root, 'current-core'), id + '\n')
    await fs.writeFile(path.join(dataDir, 'cli-managed.json'), JSON.stringify({schema_version: 1, install_root: root, data_dir: dataDir}))
  } else {
    t.mock.method(desktop, 'locateDesktopCore', () => ({root, coreRoot, dataDir, record: {...record}, selection: {core_id: id}}))
  }
  const generation = randomUUID(), mm = {owner, started: '7', pid: process.pid, executable: path.join(coreRoot, '.product-runtime/node/node.exe')}
  const runtime = {schema_version: 2, control_transport: 'pipe', data_dir: dataDir, install_root: coreRoot,
    instance_id: digest(owner + '\0' + dataDir), generation, mm, mm_port: 3010, controller: {...mm, pid: 73}}
  const publish = changes => fs.writeFile(path.join(dataDir, 'instance-runtime.json'), JSON.stringify({...runtime, ...changes}))
  await publish({})
  // Stand in only for the platform, OS credentials and directory identity.
  const replace = (object, key, value) => {
    const original = Object.getOwnPropertyDescriptor(object, key)
    Object.defineProperty(object, key, {configurable:true, value})
    t.after(() => original ? Object.defineProperty(object, key, original) : delete object[key])
  }
  replace(process, 'platform', 'win32')
  replace(process, 'arch', 'x64')
  replace(native, 'inspectProcess', () => ({...mm}))
  replace(native, 'isWindowsExecutionStandardUser', () => true)
  const identities = new Map([[dataDir, 'data-1'], [coreRoot, 'core-1']])
  replace(native, 'inspectDirectoryFileId', directory => identities.get(directory))
  replace(native, 'isPrivateFile', () => true)
  replace(native, 'isOwnedDirectory', () => true)
  replace(management, 'requireExistingDataRoot', () => dataDir)
  const installation = cli.assertSelectedCli(coreRoot)
  return {root, coreRoot, dataDir, mm, publish, record, identities,
    read: () => readWindowsWorkInstallation({coreRoot, dataDir, installation, generation})}
}

test('selected CLI checks the actual fixed payload and refuses a changed Core, program or data binding', async t => {
  const f = await fixture(t)
  const material = await f.read(), signal = new AbortController().signal
  assert.equal(material.launcher.path, path.join(f.coreRoot, 'bin/crabot.exe'))
  assert.equal(material.launcher.sha256, digest('bin/crabot.exe'))
  assert.equal(material.executable.path, path.join(f.coreRoot, mxc))
  const { lspServer } = await material.readTools('lsp', signal)
  assert.equal(lspServer.path, path.join(f.coreRoot, 'crabot-mcp-tools/dist/lsp/main.js'))
  await material.requireCurrent(signal)
  await f.publish({generation: randomUUID()})
  await assert.rejects(material.requireCurrent(signal))
  await assert.rejects(material.readTools('bash', signal))
  await f.publish({mm: {...f.mm, started: '8'}})
  await assert.rejects(f.read())
  await f.publish({})
  f.identities.set(f.dataDir, 'data-2')
  await assert.rejects(material.requireCurrent(signal))
  f.identities.set(f.dataDir, 'data-1')
  await fs.writeFile(material.launcher.path, 'Bin/crabot.exe')
  await assert.rejects(f.read())
  await fs.writeFile(material.launcher.path, 'bin/crabot.exe')
  await f.read()
  await fs.writeFile(path.join(f.dataDir, 'cli-managed.json'), '{}')
  await assert.rejects(material.requireCurrent(signal))
})

test('Git CLI is checked independently of the Node language server', async t => {
  const f = await fixture(t)
  const material = await f.read(), signal = new AbortController().signal
  const tools = await material.readTools('git', signal)
  assert.deepEqual(Object.keys(tools), ['git'])
  await fs.writeFile(tools.git.path, 'modified')
  await assert.rejects(material.readTools('git', signal))
  assert.deepEqual(Object.keys(await material.readTools('lsp', signal)), ['node', 'lspServer'])
})

test('a changed LSP program blocks only LSP and is detected again before the next use', async t => {
  const f = await fixture(t)
  const original = await f.read(), signal = new AbortController().signal
  const server = path.join(f.coreRoot, 'crabot-mcp-tools/dist/lsp/main.js')
  await fs.writeFile(server, 'Crabot-mcp-tools/dist/lsp/main.js')
  const reopened = await f.read()
  for (const material of [original, reopened]) {
    await assert.rejects(material.readTools('lsp', signal))
    const { git } = await material.readTools('git', signal)
    assert.equal(git.sha256, digest('.product-runtime/git/cmd/git.exe'))
    const { bash } = await material.readTools('bash', signal)
    assert.equal(bash.sha256, digest('.product-runtime/git/bin/bash.exe'))
    await assert.rejects(material.readTools('other', signal))
    await assert.rejects(material.readTools('bash', AbortSignal.abort()))
  }
})

test('desktop checks original installation and account even with the same path and release', async t => {
  const f = await fixture(t, 'desktop'), material = await f.read(), signal = new AbortController().signal
  const original = {...f.record}
  f.record.installation_id = randomUUID()
  await assert.rejects(material.requireCurrent(signal))
  Object.assign(f.record, original, {owner:'S-1-5-21-1-2-3-1001'})
  await assert.rejects(f.read())
  Object.assign(f.record, original)
  await material.requireCurrent(signal)
  await fs.writeFile(material.executable.path, Buffer.alloc(12700472))
  await assert.rejects(f.read())
  await assert.rejects(material.requireCurrent(AbortSignal.abort()))
})
