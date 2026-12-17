import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { writeCoreRelease, verifyCoreRelease } from '../../lib/core-release.mjs'
import { stageWindowsNativePrograms, verifyWindowsExecutionBindings, verifyWindowsExecutionPrograms } from '../windows-payload.mjs'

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
  await fs.writeFile(path.join(source, 'crabot-user-sandbox-owner.exe'), 'stale')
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
