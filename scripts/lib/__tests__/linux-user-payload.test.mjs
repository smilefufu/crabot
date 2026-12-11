import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { publishLinuxUserExecutionPayload } from '../linux-user-payload.mjs'
import { writeCoreRelease, verifyCoreRelease } from '../core-release.mjs'
import location from '../cli-location.cjs'

async function fixture(t) {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-personal-payload-')))
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }))
  const sourceRoot = path.join(parent, 'source'), installRoot = path.join(parent, 'published')
  for (const [name, text] of Object.entries({ 'bin/crabot': 'fixture-not-executed', 'cli.mjs': '// fixture', 'node_modules/nested/file.js': '// dependency',
    'package.json': '{"version":"1.2.3"}', 'product-runtime.json': '{"version":"1.2.3"}' })) {
    const file = path.join(sourceRoot, name);fs.mkdirSync(path.dirname(file), { recursive: true });fs.writeFileSync(file, text, { mode: 0o644 })
  }
  fs.chmodSync(path.join(sourceRoot, 'bin/crabot'), 0o755)
  fs.symlinkSync('nested/file.js', path.join(sourceRoot, 'node_modules/alias.js'))
  await writeCoreRelease(sourceRoot, { schema_version: 1, platform: 'linux', arch: process.arch, version: '1.2.3', commit: '1'.repeat(40), source_dirty: false })
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'linux' });t.after(() => Object.defineProperty(process, 'platform', platform))
  t.mock.method(process, 'getuid', () => 0);t.mock.method(process, 'geteuid', () => 0)
  // Metadata ownership/Root are substitutes; all release bytes, copying, links and syncs are real.
  const lstat = fs.lstatSync, asyncLstat = fs.promises.lstat, patch = new Map()
  const stat = (file, value) => {
    const p = String(file), ancestor = p === parent || parent.startsWith(p.endsWith(path.sep) ? p : p + path.sep)
    return Object.assign(Object.create(Object.getPrototypeOf(value)), value, { uid: 0, ...(ancestor ? { mode: value.mode & ~0o7022 | 0o005 } : {}), ...patch.get(p) })
  }
  t.mock.method(fs, 'lstatSync', (file, ...args) => stat(file, lstat(file, ...args)))
  t.mock.method(fs.promises, 'lstat', async (file, ...args) => stat(file, await asyncLstat(file, ...args)))
  t.mock.method(fs.promises, 'chown', async () => {});t.mock.method(fs.promises, 'lchown', async () => {})
  let active = true
  const assertOwner = () => { if (!active) throw Object.assign(Error('original lease revoked'), { code: 'LEASE_REVOKED' }) }
  return { sourceRoot, installRoot, patch, publish: () => publishLinuxUserExecutionPayload({ sourceRoot, installRoot, assertOwner }),
    revoke() { active = false }, id: JSON.parse(fs.readFileSync(path.join(sourceRoot, 'core-release.json'))).inventory_sha256 }
}

test('publishes a fully sealed Root personal copy, preserving original data and exact-retry inode', async t => {
  const f = await fixture(t), sentinel = path.join(f.sourceRoot, '../human-data')
  fs.writeFileSync(sentinel, 'human data')
  const result = await f.publish(), before = fs.statSync(result.core_root)
  assert.equal(result.core_id, f.id); assert.equal(location.readCliMetadata(f.installRoot).scope, 'user')
  assert.equal(location.readCliSelection(f.installRoot), f.id)
  assert.equal((await verifyCoreRelease(result.core_root)).inventory_sha256, f.id)
  assert.equal(fs.readlinkSync(path.join(result.core_root, 'node_modules/alias.js')), 'nested/file.js')
  assert.equal(fs.statSync(result.core_root).mode & 0o777, 0o755)
  assert.equal(fs.statSync(path.join(f.installRoot, 'cli-installation.json')).mode & 0o777, 0o644)
  assert.equal((await f.publish()).core_root, result.core_root);assert.equal(fs.statSync(result.core_root).ino, before.ino)
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'human data')
  assert.deepEqual(fs.readdirSync(f.installRoot).sort(), ['bin', 'cli-installation.json', 'current-core', 'releases'])
})
test('desktop source shares its sealed Core without copying the unsealed desktop host descriptor', async t => {
  const f = await fixture(t);fs.writeFileSync(path.join(f.sourceRoot, 'desktop-host.json'), '{"source":"keep"}')
  const result = await f.publish();assert.equal(fs.existsSync(path.join(result.core_root, 'desktop-host.json')), false)
  assert.equal(fs.readFileSync(path.join(f.sourceRoot, 'desktop-host.json'), 'utf8'), '{"source":"keep"}')
})
for (const property of ['getuid', 'geteuid']) test('refuses a non-Root ' + property + ' before touching the destination', async t => {
  const f = await fixture(t);t.mock.method(process, property, () => 1001)
  await assert.rejects(f.publish(), { code: 'CRABOT_USER_PAYLOAD_UNVERIFIED' });assert.equal(fs.existsSync(f.installRoot), false)
})
test('refuses lost exclusive write ownership before destination creation', async t => {
  const f = await fixture(t);f.revoke();await assert.rejects(f.publish(), { code: 'LEASE_REVOKED' });assert.equal(fs.existsSync(f.installRoot), false)
})
test('detects changed source bytes during copying, leaves selection absent and cleans only its private staging', async t => {
  const f = await fixture(t), cp = fs.promises.cp
  t.mock.method(fs.promises, 'cp', async (source, target, options) => {
    await cp(source, target, options);if (String(source).endsWith('cli.mjs')) fs.appendFileSync(target, '// changed')
  })
  await assert.rejects(f.publish(), { code: 'CRABOT_CORE_INTEGRITY' })
  assert.equal(location.readCliSelection(f.installRoot), null);assert.equal(fs.existsSync(path.join(f.installRoot, '.preparing-core')), false)
})
test('lost write ownership after copying does not select or keep writing, and leaves one bounded original staging', async t => {
  const f = await fixture(t), cp = fs.promises.cp
  t.mock.method(fs.promises, 'cp', async (...args) => { await cp(...args);f.revoke() })
  await assert.rejects(f.publish(), { code: 'LEASE_REVOKED' });assert.equal(location.readCliSelection(f.installRoot), null)
  const rows = fs.readdirSync(f.installRoot).filter(name => name.startsWith('.preparing'));assert.deepEqual(rows, ['.preparing-core'])
})
for (const name of ['unrelated', '.preparing-core', 'current-core.tmp', 'cli-installation.json.tmp']) test('preserves pre-existing unknown or interrupted material ' + name, async t => {
  const f = await fixture(t);fs.mkdirSync(f.installRoot, { mode: 0o755 });fs.writeFileSync(path.join(f.installRoot, name), 'retain')
  await assert.rejects(f.publish(), { code: 'CRABOT_USER_PAYLOAD_UNVERIFIED' });assert.equal(fs.readFileSync(path.join(f.installRoot, name), 'utf8'), 'retain')
})
for (const change of ['metadata', 'selection', 'target', 'launcher']) test('refuses changed published ' + change + ' without overwriting it', async t => {
  const f = await fixture(t), result = await f.publish()
  const file = change === 'metadata' ? path.join(f.installRoot, 'cli-installation.json') : change === 'selection' ? path.join(f.installRoot, 'current-core')
    : change === 'target' ? path.join(result.core_root, 'cli.mjs') : result.command
  fs.writeFileSync(file, change === 'selection' ? 'b'.repeat(64) + '\n' : 'changed')
  const before = fs.readFileSync(file);await assert.rejects(f.publish());assert.deepEqual(fs.readFileSync(file), before)
})
test('refuses a writable published tree without adopting or changing its permissions', async t => {
  const f = await fixture(t), result = await f.publish(), file = path.join(result.core_root, 'cli.mjs')
  fs.chmodSync(file, 0o666);await assert.rejects(f.publish());assert.equal(fs.statSync(file).mode & 0o777, 0o666)
})
test('refuses a replaced original publication directory after an asynchronous copy', async t => {
  const f = await fixture(t), cp = fs.promises.cp
  t.mock.method(fs.promises, 'cp', async (...args) => {
    await cp(...args);fs.renameSync(f.installRoot, f.installRoot + '-original');fs.mkdirSync(f.installRoot, { mode: 0o755 })
  })
  await assert.rejects(f.publish(), { code: 'CRABOT_USER_PAYLOAD_UNVERIFIED' });assert.deepEqual(fs.readdirSync(f.installRoot), [])
  assert.equal(fs.existsSync(path.join(f.installRoot + '-original', '.preparing-core')), true)
})
test('closes the original descriptor when ownership is revoked during its asynchronous open', async t => {
  const f = await fixture(t), open = fs.promises.open
  let original
  t.mock.method(fs.promises, 'open', async (...args) => {
    const fd = await open(...args)
    if (String(args[0]).endsWith('cli-installation.json.tmp')) { original = fd; f.revoke() }
    return fd
  })
  await assert.rejects(f.publish(), { code: 'LEASE_REVOKED' });assert.equal(original.fd, -1)
  assert.equal(fs.existsSync(path.join(f.installRoot, 'current-core')), false)
})
test('unknown releases remain preserved and cannot accumulate another unselected payload', async t => {
  const f = await fixture(t), original = await f.publish()
  fs.unlinkSync(path.join(f.installRoot, 'current-core'));fs.appendFileSync(path.join(f.sourceRoot, 'cli.mjs'), '// new seal')
  for (const file of ['core-release.json', 'core-files.json']) fs.unlinkSync(path.join(f.sourceRoot, file))
  await writeCoreRelease(f.sourceRoot, { schema_version: 1, platform: 'linux', arch: process.arch, version: '1.2.3', commit: '1'.repeat(40), source_dirty: false })
  await assert.rejects(f.publish(), { code: 'CRABOT_USER_PAYLOAD_UNVERIFIED' })
  assert.deepEqual(fs.readdirSync(path.join(f.installRoot, 'releases')), [original.core_id])
  assert.equal(location.readCliSelection(f.installRoot), null)
})
test('refuses a non-executable original launcher without rewriting it', async t => {
  const f = await fixture(t), original = await f.publish();fs.chmodSync(original.command, 0o644)
  await assert.rejects(f.publish(), { code: 'CRABOT_USER_PAYLOAD_UNVERIFIED' });assert.equal(fs.statSync(original.command).mode & 0o777, 0o644)
})
