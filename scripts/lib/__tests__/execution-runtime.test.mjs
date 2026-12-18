import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { readExecutionRuntime } from '../execution-runtime.mjs'

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-execution-runtime-')))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const directory = path.join(root, '.execution-runtime'), files = {}
  for (const name of ['docker', 'dockerd', 'containerd', 'containerd-shim-runc-v2', 'runc', 'docker-proxy', 'docker-init', 'slirp4netns',
    '../server/opensandbox_server/main.py', '../python/site-packages/uvicorn/__init__.py']) {
    const file = path.join(directory, 'bin', name), relative = path.relative(directory, file).split(path.sep).join('/')
    const body = 'inventory-fixture:' + relative
    await fs.mkdir(path.dirname(file), { recursive: true });await fs.writeFile(file, body, { mode: 0o755 })
    files[relative] = { size: Buffer.byteLength(body), sha256: createHash('sha256').update(body).digest('hex') }
  }
  const manifest = { schema_version: 1, platform: process.platform, arch: process.arch, versions: {}, input_fingerprint: 'a'.repeat(64), files }
  const save = () => fs.writeFile(path.join(directory, 'ready.json'), JSON.stringify(manifest))
  await save()
  return { root, directory, manifest, save }
}

test('an ordinary Core may have no backend, but a partial backend cannot pass as absent', async t => {
  const f = await fixture(t)
  await fs.rename(f.directory, f.directory + '.building-kept')
  assert.equal(await readExecutionRuntime(f.root), null)
  await assert.rejects(readExecutionRuntime(f.root, { required: true }))
  await fs.mkdir(f.directory)
  await assert.rejects(readExecutionRuntime(f.root))
})

test('all inventoried bytes survive relocation and are rechecked on each read', async t => {
  const f = await fixture(t), moved = path.join(f.root, '移动 后')
  await fs.mkdir(moved);await fs.rename(f.directory, path.join(moved, '.execution-runtime'))
  const first = await readExecutionRuntime(moved, { required: true })
  assert.equal(first.manifest.input_fingerprint, f.manifest.input_fingerprint)
  const file = path.join(first.directory, 'server/opensandbox_server/main.py'), before = await fs.readFile(file)
  await fs.writeFile(file, Buffer.alloc(before.length, 120))
  await assert.rejects(readExecutionRuntime(moved), /完整性/)
})

test('wrong architecture, missing required command, extra file and a symlink are rejected', async t => {
  const f = await fixture(t)
  f.manifest.arch = 'other';await f.save()
  await assert.rejects(readExecutionRuntime(f.root), /完整性/)
  f.manifest.arch = process.arch;delete f.manifest.files['bin/runc'];await f.save()
  await assert.rejects(readExecutionRuntime(f.root), /完整性/)
  const other = await fixture(t)
  await fs.writeFile(path.join(other.directory, 'unexpected'), 'unexpected')
  await assert.rejects(readExecutionRuntime(other.root), /完整性/)
  await fs.unlink(path.join(other.directory, 'unexpected'))
  await fs.symlink('bin/docker', path.join(other.directory, 'alias'))
  await assert.rejects(readExecutionRuntime(other.root), /完整性/)
})

test('a required binary without execute permission is not prepared', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t)
  await fs.chmod(path.join(f.directory, 'bin/dockerd'), 0o644)
  await assert.rejects(readExecutionRuntime(f.root), /完整性/)
})
