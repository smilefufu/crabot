import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { withLinuxUserStoppedData } from '../linux-user-data-preparation.mjs'
import { acquireExistingCliLock, releaseCliLock } from '../cli-lock.mjs'
import native from '../process-identity.cjs'
import start from '../module-process-start.cjs'
import { createInstanceRuntime } from '../instance-runtime.mjs'

const boot = '00000000-0000-4000-8000-000000000001'
function fixture(t) {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' })
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-user-data-preparation-')))
  const data = path.join(root, 'data'); fs.mkdirSync(data, { mode: 0o755 })
  t.after(() => { Object.defineProperty(process, 'platform', platform); fs.rmSync(root, { recursive: true, force: true }) })
  const stat = fs.statSync(data, { bigint: true })
  const input = { uid: process.getuid(), data_dir: data, directory: { device: stat.dev.toString(), inode: stat.ino.toString() } }
  const prepare = use => withLinuxUserStoppedData(input, use)
  return { root, data, input, prepare }
}
function moduleRecord(f, overrides = {}) {
  const directory = path.join(f.data, 'module-runtime-registry'), records = path.join(directory, 'records')
  fs.mkdirSync(records, { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(directory, 'instance-id'), 'original-instance')
  const record = { schema_version: 2, instance_id: 'original-instance', runtime_id: 'original-runtime', module_id: 'crabot-agent',
    root_pid: 2147483646, process_start_identity: `linux:${boot}:1234`, module_port: 19002, rpc_transport: 'ipc', created_at: '2026-12-11T00:00:00Z', ...overrides }
  const file = path.join(records, 'original-runtime.json'); fs.writeFileSync(file, JSON.stringify(record), { mode: 0o600 })
  return file
}
function departed(t) {
  t.mock.method(start, 'probeProcessStartIdentity', async () => null)
  t.mock.method(process, 'kill', () => { throw Object.assign(new Error('departed group'), { code: 'ESRCH' }) })
}

test('captures the original CLI or desktop source only inside the owner lock', async t => {
  const f = fixture(t)
  assert.equal(await f.prepare(async (_guard, scope) => scope), 'user')
  fs.writeFileSync(path.join(f.data, 'desktop-managed.json'), JSON.stringify({ schema_version: 1, install_kind: 'desktop', admin_listen_host: '127.0.0.1' }))
  assert.equal(await f.prepare(async (_guard, scope) => scope), 'desktop')
})

test('does not reinterpret broken desktop source material as a CLI installation', async t => {
  const f = fixture(t), file = path.join(f.data, 'desktop-managed.json')
  for (const text of ['{broken', JSON.stringify({ schema_version: 2 }), 'x'.repeat(4097)]) {
    fs.writeFileSync(file, text)
    await assert.rejects(f.prepare(async () => assert.fail('must not enter')), { code: 'NOT_READY' })
    assert.equal(fs.readFileSync(file, 'utf8'), text)
  }
})

test('replaced source material cannot change the installation during preparation', async t => {
  const f = fixture(t), file = path.join(f.data, 'desktop-managed.json')
  await assert.rejects(f.prepare(async () => fs.writeFileSync(file,
    JSON.stringify({ schema_version: 1, install_kind: 'desktop', admin_listen_host: '127.0.0.1' }))), { code: 'NOT_READY' })
})

test('holds the actual existing mutex and preserves data permissions, revoking escaped observations', async t => {
  const f = fixture(t); let escaped
  fs.writeFileSync(path.join(f.data, 'human.txt'), 'keep')
  assert.equal(await f.prepare(async guard => {
    escaped = guard
    await guard()
    await assert.rejects(acquireExistingCliLock(f.data, 'other', 0), /operation is in progress/)
    return 'prepared component'
  }), 'prepared component')
  await assert.rejects(escaped(), { code: 'NOT_READY' })
  assert.equal(fs.statSync(f.data).mode & 0o777, 0o755)
  assert.equal(fs.readFileSync(path.join(f.data, 'human.txt'), 'utf8'), 'keep')
  const lock = await acquireExistingCliLock(f.data, 'after', 0); releaseCliLock(lock)
})

test('does not initialize missing or redirected data or accept another UID/inode', async t => {
  const f = fixture(t), use = t.mock.fn()
  for (const input of [{ ...f.input, data_dir: path.join(f.root, 'missing') }, { ...f.input, uid: f.input.uid + 1 },
    { ...f.input, directory: { ...f.input.directory, inode: String(BigInt(f.input.directory.inode) + 1n) } }]) {
    await assert.rejects(withLinuxUserStoppedData(input, use), { code: 'NOT_READY' })
  }
  fs.symlinkSync(f.data, path.join(f.root, 'alias'))
  await assert.rejects(withLinuxUserStoppedData({ ...f.input, data_dir: path.join(f.root, 'alias') }, use), { code: 'NOT_READY' })
  assert.equal(use.mock.callCount(), 0)
  assert.equal(fs.existsSync(path.join(f.root, 'missing')), false)
})

test('refuses root or a different effective UID before entering the body', async t => {
  const f = fixture(t), use = t.mock.fn()
  t.mock.method(process, 'geteuid', () => 0)
  await assert.rejects(f.prepare(use), { code: 'NOT_READY' })
  assert.equal(use.mock.callCount(), 0)
})

test('rejects a live original controller without modifying its record', async t => {
  const f = fixture(t)
  createInstanceRuntime({ dataDir: f.data, root: f.root, mmPort: 19000 })
  const file = path.join(f.data, 'instance-runtime.json'), before = fs.readFileSync(file)
  await assert.rejects(f.prepare(async () => assert.fail('must not enter')), { code: 'NOT_READY' })
  assert.deepEqual(fs.readFileSync(file), before)
})

for (const version of [1, 2]) test(`accepts and preserves proven departed module v${version} records`, async t => {
  const f = fixture(t); departed(t)
  const file = moduleRecord(f, { schema_version: version, ...(version === 1 ? { rpc_transport: undefined } : {}) }), before = fs.readFileSync(file)
  await f.prepare(async guard => guard())
  assert.deepEqual(fs.readFileSync(file), before)
})

for (const caseName of ['live', 'group', 'unknown', 'invalid', 'symlink', 'hardlink']) test(`retains unresolved module material: ${caseName}`, async t => {
  const f = fixture(t), file = moduleRecord(f), before = fs.readFileSync(file)
  departed(t)
  if (caseName === 'live') t.mock.method(start, 'probeProcessStartIdentity', async () => `linux:${boot}:1234`)
  if (caseName === 'group') t.mock.method(process, 'kill', () => true)
  if (caseName === 'unknown') t.mock.method(start, 'probeProcessStartIdentity', async () => { throw Error('unknown') })
  if (caseName === 'invalid') fs.writeFileSync(file, '{broken')
  if (caseName === 'symlink') { fs.renameSync(file, file + '.original'); fs.symlinkSync(file + '.original', file) }
  if (caseName === 'hardlink') fs.linkSync(file, file + '.linked')
  await assert.rejects(f.prepare(async () => assert.fail('must not enter')), { code: 'NOT_READY' })
  assert.deepEqual(fs.readFileSync(file), caseName === 'invalid' ? Buffer.from('{broken') : before)
})

test('a replaced directory after asynchronous preparation invalidates the guard and releases the old lock', async t => {
  const f = fixture(t), old = path.join(f.root, 'old')
  await assert.rejects(f.prepare(async guard => {
    fs.renameSync(f.data, old); fs.mkdirSync(f.data, { mode: 0o755 })
    await assert.rejects(guard(), { code: 'NOT_READY' })
  }), { code: 'NOT_READY' })
  assert.equal(fs.existsSync(path.join(f.data, 'cli.lock')), false)
  const lock = await acquireExistingCliLock(old, 'after', 0); releaseCliLock(lock)
})

test('callback failure releases the lock without hiding the original failure', async t => {
  const f = fixture(t), original = new Error('fixed caller failed')
  await assert.rejects(f.prepare(async () => { throw original }), error => error === original)
  const lock = await acquireExistingCliLock(f.data, 'after', 0); releaseCliLock(lock)
})

test('late permission changes invalidate the same directory without repairing its mode', async t => {
  const f = fixture(t)
  await assert.rejects(f.prepare(async () => { fs.chmodSync(f.data, 0o777) }), { code: 'NOT_READY' })
  assert.equal(fs.statSync(f.data).mode & 0o777, 0o777)
  fs.chmodSync(f.data, 0o755)
  const lock = await acquireExistingCliLock(f.data, 'after', 0); releaseCliLock(lock)
})

test('a module appearing during the body prevents successful preparation', async t => {
  const f = fixture(t)
  t.mock.method(start, 'probeProcessStartIdentity', async () => `linux:${boot}:1234`)
  await assert.rejects(f.prepare(async () => { moduleRecord(f) }), { code: 'NOT_READY' })
  assert.equal(fs.existsSync(path.join(f.data, 'module-runtime-registry/records/original-runtime.json')), true)
})

test('instance-id changing while the kernel observation waits is refused', async t => {
  const f = fixture(t); moduleRecord(f)
  t.mock.method(start, 'probeProcessStartIdentity', async () => {
    fs.writeFileSync(path.join(f.data, 'module-runtime-registry/instance-id'), 'different-instance')
    return 'linux:00000000-0000-4000-8000-000000000002:1234'
  })
  await assert.rejects(f.prepare(async () => assert.fail('must not enter')), { code: 'NOT_READY' })
})

test('an oversized module record is retained and never parsed as empty', async t => {
  const f = fixture(t), file = moduleRecord(f)
  fs.appendFileSync(file, ' '.repeat(32769))
  const before = fs.readFileSync(file)
  await assert.rejects(f.prepare(async () => assert.fail('must not enter')), { code: 'NOT_READY' })
  assert.deepEqual(fs.readFileSync(file), before)
})

test('non-record atomic temporary material is preserved without becoming an execution record', async t => {
  const f = fixture(t); departed(t)
  const file = moduleRecord(f), temporary = path.join(path.dirname(file), 'original-runtime.json.tmp')
  fs.writeFileSync(temporary, 'uncommitted material')
  await f.prepare(async guard => guard())
  assert.equal(fs.readFileSync(temporary, 'utf8'), 'uncommitted material')
})

test('a redirected registry directory is refused without touching its destination', async t => {
  const f = fixture(t), original = path.join(f.root, 'registry')
  fs.mkdirSync(original, { mode: 0o700 }); fs.symlinkSync(original, path.join(f.data, 'module-runtime-registry'))
  await assert.rejects(f.prepare(async () => assert.fail('must not enter')), { code: 'NOT_READY' })
  assert.deepEqual(fs.readdirSync(original), [])
})

test('module records exceeding the finite entry limit remain intact', async t => {
  const f = fixture(t); departed(t)
  const first = moduleRecord(f), base = JSON.parse(fs.readFileSync(first, 'utf8')), directory = path.dirname(first)
  for (let i = 0; i < 4096; i++) fs.writeFileSync(path.join(directory, `r-${i}.json`), JSON.stringify({ ...base, runtime_id: `r-${i}` }), { mode: 0o600 })
  await assert.rejects(f.prepare(async () => assert.fail('must not enter')), { code: 'NOT_READY' })
  assert.equal(fs.readdirSync(directory).length, 4097)
})

for (const file of ['workspace-control/relocation.json', 'startup-preflight.json']) test(`never bypasses existing preparation gates: ${file}`, async t => {
  const f = fixture(t), pending = path.join(f.data, file)
  fs.mkdirSync(path.dirname(pending), { recursive: true }); fs.writeFileSync(pending, 'unsettled')
  await assert.rejects(f.prepare(async () => assert.fail('must not enter')))
  assert.equal(fs.readFileSync(pending, 'utf8'), 'unsettled')
})
