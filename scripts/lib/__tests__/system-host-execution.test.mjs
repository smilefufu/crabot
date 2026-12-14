import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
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

test('source and selected user installations still use their existing host path', async t => {
  const source = await fixture(t)
  assert.doesNotThrow(() => assertHostExecutionAllowed(source.directory))
  await select(source, 'user')
  assert.doesNotThrow(() => assertHostExecutionAllowed(source.root))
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
