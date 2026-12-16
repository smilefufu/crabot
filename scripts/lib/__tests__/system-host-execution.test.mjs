import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import fs from 'node:fs'
import location from '../cli-location.cjs'
import host from '../system-host-execution.cjs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assertHostExecutionAllowed, selectedHostInstallation } from '../system-host-execution.cjs'

const coreId = 'a'.repeat(64)

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'crabot-host-execution-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const root = path.join(directory, 'releases', coreId)
  await mkdir(root, { recursive: true })
  return { directory, root }
}

async function select({ directory, root }, scope, selected = coreId) {
  await writeFile(path.join(directory, 'cli-installation.json'), JSON.stringify({
    schema_version: 1, scope, launcher_sha256: 'b'.repeat(64),
  }))
  await writeFile(path.join(directory, 'current-core'), selected + '\n')
  await writeFile(path.join(root, 'core-release.json'), JSON.stringify({ inventory_sha256: coreId }))
}

test('selected system releases refuse the host execution path', async t => {
  const source = await fixture(t)
  await select(source, 'system')
  assert.throws(() => assertHostExecutionAllowed(source.root), { code: 'CRABOT_EXECUTION_UNAVAILABLE' })
})

test('source remains on its development path and only managed personal releases require the protected broker', async t => {
  const source = await fixture(t)
  assert.doesNotThrow(() => assertHostExecutionAllowed(source.directory))
  assert.equal(host.requiresManagedWork(source.directory), false)
  await select(source, 'user')
  if (process.platform === 'darwin' || process.platform === 'win32') {
    assert.throws(() => assertHostExecutionAllowed(source.root), { code: 'CRABOT_EXECUTION_UNAVAILABLE' })
    assert.equal(host.requiresManagedWork(source.root), true)
  } else {
    assert.doesNotThrow(() => assertHostExecutionAllowed(source.root))
    assert.equal(host.requiresManagedWork(source.root), false)
  }
})

test('Windows personal installs require managed work even when no execution backend is ready', async t => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { ...original, value: 'win32' })
  t.after(() => Object.defineProperty(process, 'platform', original))
  const f = await fixture(t)
  assert.equal(host.requiresManagedWork(f.directory), false)
  assert.doesNotThrow(() => assertHostExecutionAllowed(f.directory))
  await select(f, 'user')
  assert.equal(host.requiresManagedWork(f.root), true)
  assert.throws(() => assertHostExecutionAllowed(f.root), { code: 'CRABOT_EXECUTION_UNAVAILABLE', message: /Windows/ })
  await select(f, 'user', 'c'.repeat(64))
  assert.throws(() => host.requiresManagedWork(f.root), { code: 'CRABOT_CLI_INSTALLATION' })

  const core = path.join(f.directory, 'program', 'core')
  await mkdir(core, { recursive: true })
  await writeFile(path.join(core, 'core-files.json'), '{}')
  const current = t.mock.method(location, 'assertSelectedCli', () => ({ scope: 'desktop', selected: true, coreRoot: core }))
  assert.equal(host.requiresManagedWork(core), true)
  assert.throws(() => assertHostExecutionAllowed(core), { code: 'CRABOT_EXECUTION_UNAVAILABLE', message: /Windows/ })
  current.mock.mockImplementation(() => null)
  assert.throws(() => host.requiresManagedWork(core), { code: 'CRABOT_EXECUTION_UNAVAILABLE' })
  assert.throws(() => assertHostExecutionAllowed(core), { code: 'CRABOT_EXECUTION_UNAVAILABLE' })
})

test('Darwin routes both intact and damaged App layouts to management and refuses an orphan CLI release', { skip: process.platform !== 'darwin' }, async t => {
  const f = await fixture(t)
  const core = path.join(f.directory, 'Crabot.app/Contents/Resources/core')
  await mkdir(core, { recursive: true })
  for (const intact of [false, true]) {
    if (intact) await writeFile(path.join(core, 'desktop-host.json'), JSON.stringify({ schema_version: 1, platform: 'darwin' }))
    assert.equal(host.requiresManagedWork(core), true)
    assert.throws(() => assertHostExecutionAllowed(core), { code: 'CRABOT_EXECUTION_UNAVAILABLE' })
  }
  assert.throws(() => host.requiresManagedWork(f.root), { code: 'CRABOT_EXECUTION_UNAVAILABLE' })
  await select(f, 'user', 'c'.repeat(64))
  assert.throws(() => host.requiresManagedWork(f.root), { code: 'CRABOT_CLI_INSTALLATION' })
})

test('a sealed program without a current verified installation cannot use the host path', async t => {
  const source = await fixture(t)
  assert.throws(() => assertHostExecutionAllowed(source.root), { code: 'CRABOT_EXECUTION_UNAVAILABLE' })
  await select(source, 'user', 'c'.repeat(64))
  assert.throws(() => assertHostExecutionAllowed(source.root), { code: 'CRABOT_CLI_INSTALLATION' })
})

test('personal external worker admission distinguishes the selected installation from source and unverified releases', async t => {
  const source = await fixture(t)
  assert.equal(selectedHostInstallation(source.directory), null)
  assert.throws(() => selectedHostInstallation(source.root), { code: 'CRABOT_EXECUTION_UNAVAILABLE' })
  await select(source, 'user')
  assert.equal(selectedHostInstallation(source.root)?.scope, 'user')
  await select(source, 'user', 'c'.repeat(64))
  assert.throws(() => selectedHostInstallation(source.root), { code: 'CRABOT_CLI_INSTALLATION' })
})

test('the fixed Linux personal release selects managed work without granting system or host access', async t => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'linux' })
  t.after(() => Object.defineProperty(process, 'platform', originalPlatform))
  const root = '/opt/crabot-user-sandbox', coreRoot = path.join(root, 'releases', coreId)
  const selected = { root, coreRoot, id: coreId, scope: 'user', selected: true }
  const exists = fs.existsSync
  t.mock.method(fs, 'existsSync', file => String(file).startsWith('/etc/crabot/') ? false : exists(file))
  const resolve = t.mock.method(location, 'assertSelectedCli', () => selected)
  assert.equal(host.requiresManagedWork(coreRoot), true)
  assert.equal(host.requiresManagedSystemExecution(selected), false)
  assert.equal(host.selectedHostInstallation(coreRoot), selected)
  assert.throws(() => host.assertHostExecutionAllowed(coreRoot), { code: 'CRABOT_EXECUTION_UNAVAILABLE' })
  resolve.mock.mockImplementation(() => null)
  assert.throws(() => host.requiresManagedWork(coreRoot), { code: 'CRABOT_EXECUTION_UNAVAILABLE' })
  assert.throws(() => host.assertHostExecutionAllowed(coreRoot), { code: 'CRABOT_EXECUTION_UNAVAILABLE' })
})
