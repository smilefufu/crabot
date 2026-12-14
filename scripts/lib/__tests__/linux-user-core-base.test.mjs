import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import * as release from '../core-release.mjs'
import product from '../product-runtime.cjs'
import { preflightRestart } from '../../upgrade-lib/preflight.mjs'

async function fixture(t, links = [], extra = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'crabot-user-base-')))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  for (const [name, content] of Object.entries({
    'package.json': '{"version":"1.2.3"}', 'product-runtime.json': '{"version":"1.2.3"}',
    'cli.mjs': '// fixed CLI', 'core/main.js': '// management Core',
    '.product-runtime/node/bin/node': 'fixed runtime',
    '.execution-runtime/bin/engine': 'fixed backend', '.execution-images/work.tar': 'fixed image',
    ...extra,
  })) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true })
    await fs.writeFile(path.join(root, name), content)
  }
  for (const [target, name] of links) await fs.symlink(target, path.join(root, name))
  await release.writeCoreRelease(root, { schema_version: 1, version: '1.2.3', platform: 'linux', arch: process.arch,
    commit: '1'.repeat(40), source_dirty: false })
  return root
}
const integrity = { code: 'CRABOT_CORE_INTEGRITY' }

test('only managed personal restart can preflight with missing sandbox material', { skip: process.platform === 'win32' }, async t => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'linux' })
  t.after(() => Object.defineProperty(process, 'platform', platform))
  t.mock.method(product, 'loadProductRuntime', () => ({}))
  const root = await fixture(t, [], {
    'crabot-core/dist/main.js': 'core', 'crabot-core/dist/orphan-recovery-preflight.js': 'preflight',
    'crabot-admin/dist/main.js': 'admin', 'crabot-agent/dist/main.js': 'agent',
    'scripts/prepare-shared-requests.mjs': 'prepare', 'scripts/check-release.mjs': 'check',
  })
  const data = await fs.mkdtemp(path.join(tmpdir(), 'crabot-restart-data-'))
  t.after(() => fs.rm(data, { recursive: true, force: true }))
  const original = await preflightRestart(root, data)
  const managed = () => preflightRestart(root, data, { linuxUserBase: true })
  await fs.unlink(path.join(root, '.execution-images/work.tar'))
  await assert.rejects(preflightRestart(root, data), integrity)
  assert.deepEqual(await managed(), original)
  await fs.writeFile(path.join(root, 'crabot-core/dist/main.js'), 'bad!')
  await assert.rejects(managed(), integrity)
  await fs.unlink(path.join(root, 'scripts/check-release.mjs'))
  await assert.rejects(managed(), integrity)
  assert.deepEqual(await fs.readdir(data), [])
})

test('Linux personal base keeps the original full release identity after backend-only damage', async t => {
  const root = await fixture(t)
  const original = await release.verifyCoreRelease(root, { platform: 'linux' })
  await fs.rm(path.join(root, '.execution-runtime'), { recursive: true })
  await fs.writeFile(path.join(root, '.execution-images/work.tar'), 'broken image')
  assert.deepEqual(await release.verifyLinuxUserCoreBase(root), original)
  await assert.rejects(release.verifyCoreRelease(root, { platform: 'linux' }), integrity)
})

for (const damage of ['node', 'core', 'extra', 'lookalike', 'manifest', 'version', 'arch']) {
  test('Linux personal base refuses ' + damage + ' damage', async t => {
    const root = await fixture(t)
    if (damage === 'node') await fs.writeFile(path.join(root, '.product-runtime/node/bin/node'), 'wrong runtime')
    if (damage === 'core') await fs.writeFile(path.join(root, 'core/main.js'), '// changed program')
    if (damage === 'extra') await fs.writeFile(path.join(root, 'extra.js'), '// unlisted code')
    if (damage === 'lookalike') {
      await fs.mkdir(path.join(root, '.execution-runtime-extra'))
      await fs.writeFile(path.join(root, '.execution-runtime-extra/code.js'), '// unlisted code')
    }
    if (damage === 'manifest') await fs.appendFile(path.join(root, 'core-files.json'), ' ')
    if (damage === 'version') await fs.writeFile(path.join(root, 'product-runtime.json'), '{"version":"1.2.4"}')
    await assert.rejects(release.verifyLinuxUserCoreBase(root, damage === 'arch' ? { arch: 'wrong' } : {}), integrity)
  })
}

test('Linux personal base rejects a non-Linux release even when its files are intact', async t => {
  const root = await fixture(t)
  const file = path.join(root, 'core-release.json'), metadata = JSON.parse(await fs.readFile(file))
  await fs.writeFile(file, JSON.stringify({ ...metadata, platform: 'darwin' }))
  await assert.rejects(release.verifyLinuxUserCoreBase(root), integrity)
})

test('Linux personal base follows ordinary in-base links', { skip: process.platform === 'win32' }, async t => {
  const root = await fixture(t, [['main.js', 'core/alias.js']])
  await release.verifyLinuxUserCoreBase(root)
})

for (const target of ['../.execution-runtime/bin/engine', '../.execution-images/work.tar']) {
  test('Linux personal base rejects a sealed link into ' + target, { skip: process.platform === 'win32' }, async t => {
    const root = await fixture(t, [[target, 'core/alias.js']])
    await release.verifyCoreRelease(root, { platform: 'linux' })
    await assert.rejects(release.verifyLinuxUserCoreBase(root), integrity)
  })
}

test('Linux personal base keeps full executable permission checks', { skip: process.platform === 'win32' }, async t => {
  const root = await fixture(t)
  await fs.chmod(path.join(root, 'core/main.js'), 0o666)
  await assert.rejects(release.verifyLinuxUserCoreBase(root), integrity)
})

test('absolute links are rejected before resolving them in full and personal-base views', { skip: process.platform === 'win32' }, async t => {
  const root = await fixture(t, [['main.js', 'core/alias.js']]), alias = path.join(root, 'core/alias.js')
  await fs.unlink(alias);await fs.symlink(path.join(root, 'core/main.js'), alias)
  const original = fs.realpath
  let traversals = 0
  t.mock.method(fs, 'realpath', (file, ...args) => {
    if (String(file) === alias) traversals++
    return original(file, ...args)
  })
  await assert.rejects(release.verifyCoreRelease(root, { platform: 'linux' }), integrity)
  await assert.rejects(release.verifyLinuxUserCoreBase(root), integrity)
  assert.equal(traversals, 0, 'must reject an absolute target before traversing it')
})
