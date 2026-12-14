import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { writeCoreRelease } from '../core-release.mjs'
import release from '../macos-vm-release.cjs'

test('CommonJS startup verifies the existing async CLI data binding and exact release bytes', { skip: process.platform !== 'darwin' }, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-mac-vm-release-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const coreRoot = path.join(root, 'core'), dataDir = path.join(root, 'data'), installRoot = path.join(root, 'install')
  for (const dir of [coreRoot, dataDir, installRoot]) fs.mkdirSync(dir, { mode: 0o700 })
  const version = '1.2.3', args = { coreRoot, dataDir, installRoot, scope: 'user' }
  for (const name of ['package.json', 'product-runtime.json']) fs.writeFileSync(path.join(coreRoot, name), JSON.stringify({ version }))
  fs.writeFileSync(path.join(coreRoot, 'cli.mjs'), '// test program')
  await writeCoreRelease(coreRoot, { schema_version: 1, version, platform: process.platform, arch: process.arch, commit: '1'.repeat(40), source_dirty: false })
  await assert.rejects(release.verifyMacUserVmRelease(args), /CLI data binding/)
  fs.writeFileSync(path.join(dataDir, 'cli-managed.json'), JSON.stringify({ schema_version: 1, install_root: installRoot, data_dir: dataDir }), { mode: 0o600 })
  assert.equal((await release.verifyMacUserVmRelease(args)).version, version)
  fs.writeFileSync(path.join(coreRoot, 'cli.mjs'), '// changed bytes')
  await assert.rejects(release.verifyMacUserVmRelease(args), { code: 'CRABOT_CORE_INTEGRITY' })
})
