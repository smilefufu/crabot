import test from 'node:test'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { writeCoreRelease, verifyCoreRelease, readInstalledCoreRelease } from '../core-release.mjs'

async function fixture(t) {
  const parent = await fs.mkdtemp(path.join(tmpdir(), 'crabot-core-integrity-'))
  t.after(() => fs.rm(parent, { recursive: true, force: true }))
  const root = path.join(parent, '中文 核心'); await fs.mkdir(root)
  await fs.mkdir(path.join(root, 'bin'))
  await fs.writeFile(path.join(root, 'bin/node'), 'standalone-node', { mode: 0o755 })
  for (const file of ['package.json', 'product-runtime.json']) await fs.writeFile(path.join(root, file), JSON.stringify({ version: '1.2.3' }))
  return { parent, root, release: { schema_version: 1, version: '1.2.3', platform: process.platform, arch: process.arch,
    commit: '1'.repeat(40), source_dirty: false } }
}

test('ordinary installed checks validate version and CLI without scanning unrelated payload', async t => {
  const f = await fixture(t)
  await fs.writeFile(path.join(f.root, 'cli.mjs'), '// fixed entry')
  await writeCoreRelease(f.root, f.release)
  await fs.writeFile(path.join(f.root, 'bin/node'), 'different-runtime')
  assert.equal((await readInstalledCoreRelease(f.root, { version: '1.2.3' })).version, '1.2.3')
  await assert.rejects(verifyCoreRelease(f.root), { code: 'CRABOT_CORE_INTEGRITY' })
  await assert.rejects(readInstalledCoreRelease(f.root, { version: '1.2.4' }), { code: 'CRABOT_CORE_INTEGRITY' })
  await fs.writeFile(path.join(f.root, 'cli.mjs'), '// changed entry')
  await assert.rejects(readInstalledCoreRelease(f.root), { code: 'CRABOT_CORE_INTEGRITY' })
})

test('new sealed metadata remains employee-readable under a private build umask', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t), previous = process.umask(0o077)
  try { await writeCoreRelease(f.root, f.release) } finally { process.umask(previous) }
  for (const name of ['core-files.json', 'core-release.json']) assert.equal((await fs.stat(path.join(f.root, name))).mode & 0o777, 0o644)
  await verifyCoreRelease(f.root)
})

test('the complete core survives relocation and rejects version/platform mixing', async t => {
  const f = await fixture(t)
  const size = await writeCoreRelease(f.root, f.release)
  assert.equal(size.files, 3); assert.ok(size.bytes > 0)
  const moved = path.join(f.parent, '移动 后'); await fs.rename(f.root, moved)
  assert.equal((await verifyCoreRelease(moved, { version: '1.2.3' })).commit, f.release.commit)
  await assert.rejects(verifyCoreRelease(moved, { version: '1.2.4' }), { code: 'CRABOT_CORE_INTEGRITY' })
  await assert.rejects(verifyCoreRelease(moved, { arch: 'wrong' }), { code: 'CRABOT_CORE_INTEGRITY' })
})

for (const mutation of ['missing', 'changed', 'extra', 'inventory', 'metadata']) test('core verification rejects ' + mutation + ' payloads', async t => {
  const f = await fixture(t); await writeCoreRelease(f.root, f.release)
  if (mutation === 'missing') await fs.rm(path.join(f.root, 'bin/node'))
  if (mutation === 'changed') await fs.writeFile(path.join(f.root, 'bin/node'), 'different-runtime')
  if (mutation === 'extra') await fs.writeFile(path.join(f.root, 'unexpected-private-data'), 'must not ship')
  if (mutation === 'inventory') await fs.appendFile(path.join(f.root, 'core-files.json'), ' ')
  if (mutation === 'metadata') await fs.writeFile(path.join(f.root, 'core-release.json'), JSON.stringify({ ...f.release, version: '1.2.4' }))
  await assert.rejects(verifyCoreRelease(f.root), { code: 'CRABOT_CORE_INTEGRITY' })
})

test('symlink aliases stay inside the payload and executable permissions are checked', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t)
  await fs.symlink('node', path.join(f.root, 'bin/node-alias'))
  await writeCoreRelease(f.root, f.release); await verifyCoreRelease(f.root)
  await fs.chmod(path.join(f.root, 'bin/node'), 0o644)
  await assert.rejects(verifyCoreRelease(f.root), { code: 'CRABOT_CORE_INTEGRITY' })
  await fs.chmod(path.join(f.root, 'bin/node'), 0o755)
  await fs.rm(path.join(f.root, 'bin/node-alias')); await fs.symlink('../../outside', path.join(f.root, 'bin/node-alias'))
  await fs.writeFile(path.join(f.parent, 'outside'), 'outside')
  await assert.rejects(verifyCoreRelease(f.root), { code: 'CRABOT_CORE_INTEGRITY' })
})

test('inventory stays byte-compatible with sorted depth-first manifests across many asynchronous reads', async t => {
  const f = await fixture(t)
  const expected = new Map()
  for (const directory of ['a', 'a/nested', '中文 空格', 'z']) {
    await fs.mkdir(path.join(f.root, directory), { recursive: true })
    for (let i = 0; i < 19; i++) {
      const name = path.join(directory, `file-${i}.txt`)
      const contents = Buffer.alloc(i * 103 + 1, i)
      await fs.writeFile(path.join(f.root, name), contents)
      expected.set(name.split(path.sep).join('/'), contents)
    }
  }
  await writeCoreRelease(f.root, f.release)
  const first = await fs.readFile(path.join(f.root, 'core-files.json'), 'utf8')
  const manifest = JSON.parse(first)
  const depthFirst = async directory => {
    const files = []
    for (const name of (await fs.readdir(directory)).sort()) {
      const full = path.join(directory, name)
      if (['core-files.json', 'core-release.json'].includes(name) && directory === f.root) continue
      if ((await fs.lstat(full)).isDirectory()) files.push(...await depthFirst(full))
      else files.push(path.relative(f.root, full).split(path.sep).join('/'))
    }
    return files
  }
  assert.deepEqual(Object.keys(manifest.files), await depthFirst(f.root))
  for (const [name, bytes] of expected) {
    assert.equal(manifest.files[name].size, bytes.length)
    assert.equal(manifest.files[name].sha256, createHash('sha256').update(bytes).digest('hex'))
  }
  await verifyCoreRelease(f.root)
  await fs.rm(path.join(f.root, 'core-files.json')); await fs.rm(path.join(f.root, 'core-release.json'))
  await writeCoreRelease(f.root, f.release)
  assert.equal(await fs.readFile(path.join(f.root, 'core-files.json'), 'utf8'), first)
  await fs.writeFile(path.join(f.root, '中文 空格/file-18.txt'), Buffer.alloc(18 * 103 + 1, 99))
  await assert.rejects(verifyCoreRelease(f.root), { code: 'CRABOT_CORE_INTEGRITY' })
})

test('inventory hashes complete files across short, empty and multi-block reads without reusing a result', async t => {
  const f = await fixture(t)
  const sizes = [0, 1, 262143, 262144, 262145, 786495, 2, 786432, 3, 1, 7, 0]
  const expected = []
  for (const [i, size] of sizes.entries()) {
    const bytes = Buffer.alloc(size, i)
    await fs.writeFile(path.join(f.root, 'payload-' + i), bytes)
    expected.push(createHash('sha256').update(bytes).digest('hex'))
  }
  await writeCoreRelease(f.root, f.release)
  const { files } = JSON.parse(await fs.readFile(path.join(f.root, 'core-files.json'), 'utf8'))
  assert.deepEqual(expected.map((_, i) => files['payload-' + i].sha256), expected)
  await verifyCoreRelease(f.root)
  const handle = await fs.open(path.join(f.root, 'payload-5'), 'r+')
  try { await handle.write(Buffer.from([99]), 0, 1, 262144) }
  finally { await handle.close() }
  await assert.rejects(verifyCoreRelease(f.root), { code: 'CRABOT_CORE_INTEGRITY' })
})

for (const damage of ['extra-name', 'changed-size']) test('known invalid inventory metadata is rejected before reading payload bytes: ' + damage, async t => {
  const f = await fixture(t)
  await writeCoreRelease(f.root, f.release)
  if (damage === 'extra-name') await fs.writeFile(path.join(f.root, 'extra'), 'not indexed')
  else await fs.appendFile(path.join(f.root, 'bin/node'), 'changed size')
  const reader = t.mock.method(fs, 'open', () => { throw new Error('Unnecessary payload read') })
  await assert.rejects(verifyCoreRelease(f.root), { code: 'CRABOT_CORE_INTEGRITY' })
  assert.equal(reader.mock.callCount(), 0)
})
