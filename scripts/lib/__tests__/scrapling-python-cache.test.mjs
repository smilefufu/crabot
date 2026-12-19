import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { prepareCachedScraplingPython } from '../scrapling-python-cache.mjs'
import { runBounded } from '../run-bounded.mjs'

async function fixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'crabot-python-cache-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  await fs.mkdir(join(root, 'scripts/scrapling'), { recursive: true })
  const payload = join(root, 'payload'), cache = join(root, 'cache'), output = join(root, 'download')
  await fs.mkdir(join(payload, 'python/bin'), { recursive: true });await fs.mkdir(cache)
  await fs.writeFile(join(payload, 'python/bin/python3.12'), 'fixture interpreter bytes', { mode: 0o755 })
  const asset = { version: '3.12.12', name: 'python-fixture.tar.gz', key: 'cpython-3.12.12-linux-aarch64-gnu', sha256: '' }
  const archive = join(cache, asset.name)
  await runBounded('tar', ['-czf', archive, '-C', payload, 'python'], { timeout: 5000 })
  asset.sha256 = createHash('sha256').update(await fs.readFile(archive)).digest('hex')
  const save = () => fs.writeFile(join(root, 'scripts/scrapling/python-archives.json'), JSON.stringify({ [process.platform + '-' + process.arch]: asset }))
  await save()
  let calls = 0
  const prepare = () => prepareCachedScraplingPython(root, output, '3.12.12', cache, (...args) => { calls++;return runBounded(...args) })
  return { root, cache, output, archive, asset, save, prepare, calls: () => calls }
}

test('verified cached bytes extract the complete interpreter tree without needing the network', async t => {
  const f = await fixture(t)
  await f.prepare()
  assert.equal(await fs.readFile(join(f.output, f.asset.key, 'bin/python3.12'), 'utf8'), 'fixture interpreter bytes')
  assert.equal(f.calls(), 1)
  await assert.rejects(f.prepare(), { code: 'EEXIST' })
  assert.equal(f.calls(), 1)
})
test('checksum failure creates no interpreter and cannot execute an archive', async t => {
  const f = await fixture(t);await fs.writeFile(f.archive, 'changed archive')
  await assert.rejects(f.prepare(), /SHA-256 mismatch/)
  await assert.rejects(fs.lstat(f.output), { code: 'ENOENT' });assert.equal(f.calls(), 0)
})
test('a missing cache file fails explicitly without initialization or fallback', async t => {
  const f = await fixture(t);await fs.unlink(f.archive)
  await assert.rejects(f.prepare(), { code: 'ENOENT' });assert.equal(f.calls(), 0)
  await assert.rejects(fs.lstat(f.output), { code: 'ENOENT' })
})
test('a different locked version cannot be consumed as the requested Python', async t => {
  const f = await fixture(t);f.asset.version = '3.13.0';await f.save()
  await assert.rejects(f.prepare(), /target\/version/);assert.equal(f.calls(), 0)
})
test('a symlink cache is refused without touching its target', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t), kept = f.archive + '.kept', before = await fs.readFile(f.archive)
  await fs.rename(f.archive, kept);await fs.symlink(kept, f.archive)
  await assert.rejects(f.prepare(), /ordinary file/);assert.deepEqual(await fs.readFile(kept), before);assert.equal(f.calls(), 0)
})
test('a path-like asset key cannot escape the new download directory', async t => {
  const f = await fixture(t);f.asset.key = '../other-python';await f.save()
  await assert.rejects(f.prepare(), /target\/version/);assert.equal(f.calls(), 0)
  await assert.rejects(fs.lstat(join(f.root, 'other-python')), { code: 'ENOENT' })
})
