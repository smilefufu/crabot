import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { writeCoreRelease } from '../core-release.mjs'
import location from '../cli-location.cjs'
import { executionBootDiagnostic } from '../execution-install-diagnostics.mjs'
import { verifySystemExecutionInstallation } from '../system-execution-installation.mjs'
import { verifyExecutionInstallation, verifyRootExecutionInstallation } from '../root-execution-installation.mjs'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const options = { skip: process.platform === 'win32' }
async function fixture(t, scope = 'system') {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-root-installation-')))
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }))
  const install = path.join(parent, '安装'), core = path.join(install, 'releases/staging')
  fs.mkdirSync(core, { recursive: true })
  const files = { 'cli.mjs': '// CLI fixture', 'scripts/system-service.mjs': '// controller fixture', 'scripts/system-user-helper.mjs': '// UID helper fixture',
    'crabot-core/dist/main.js': '// Core fixture', 'crabot-core/dist/execution-linux-resource-helper-main.js': '// helper fixture',
    'node_modules/nested/code.js': '// indirect imported code', '.product-runtime/node/bin/node': 'unit-fixture-not-a-real-runtime',
    'package.json': JSON.stringify({ version: '1.2.3' }) }
  for (const [name, bytes] of Object.entries(files)) {
    const file = path.join(core, name);fs.mkdirSync(path.dirname(file), { recursive: true });fs.writeFileSync(file, bytes, { mode: 0o644 })
  }
  const node = '.product-runtime/node/bin/node';fs.chmodSync(path.join(core, node), 0o755)
  fs.writeFileSync(path.join(core, 'product-runtime.json'), JSON.stringify({ schema_version: 1, version: '1.2.3', platform: 'linux', arch: process.arch,
    versions: { node: '22.22.3', python: '3.12.12' }, executables: Object.fromEntries(['node','python','uv','bash','git','rg'].map(name => [name, node])),
    path_entries: ['.product-runtime/node/bin'], python_home: '.product-runtime/node', memory_packages: 'node_modules', seed_wheels: [],
    files: { [node]: { size: Buffer.byteLength(files[node]), sha256: digest(files[node]) } } }))
  // Only an internal relative link; no dummy program is executed or qualified as a real platform.
  fs.symlinkSync('nested/code.js', path.join(core, 'node_modules/alias.js'))
  await writeCoreRelease(core, { schema_version: 1, version: '1.2.3', platform: 'linux', arch: process.arch, commit: '1'.repeat(40), source_dirty: false })
  const id = JSON.parse(fs.readFileSync(path.join(core, 'core-release.json'), 'utf8')).inventory_sha256
  const root = path.join(install, 'releases', id);fs.renameSync(core, root)
  fs.mkdirSync(path.join(install, 'bin'));fs.writeFileSync(path.join(install, 'bin/crabot'), 'unit-launcher', { mode: 0o755 })
  fs.writeFileSync(path.join(install, 'cli-installation.json'), JSON.stringify({ schema_version: 1, scope, launcher_sha256: digest('unit-launcher') }))
  fs.writeFileSync(path.join(install, 'current-core'), id + '\n')
  // Simulate root ownership for metadata tests; filesystem integrity checks use real fixture bytes.
  const lstat = fs.lstatSync, patch = new Map()
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    const info = lstat(file, ...args), p = String(file)
    const ancestor = p === parent || parent.startsWith(p.endsWith(path.sep) ? p : p + path.sep)
    return Object.assign(Object.create(Object.getPrototypeOf(info)), info, { uid: args[0]?.bigint ? 0n : 0,
      ...(ancestor ? { mode: info.mode & ~0o7022 | 0o005 } : {}), ...patch.get(p) })
  })
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'linux' });t.after(() => Object.defineProperty(process, 'platform', platform))
  t.mock.method(process, 'getuid', () => 0)
  t.mock.method(process, 'geteuid', () => 0)
  const result = { install, root, id, patch }
  result.reseal = async () => {
    for (const name of ['core-release.json', 'core-files.json']) fs.unlinkSync(path.join(result.root, name))
    await writeCoreRelease(result.root, { schema_version: 1, version: '1.2.3', platform: 'linux', arch: process.arch, commit: '1'.repeat(40), source_dirty: false })
    result.id = JSON.parse(fs.readFileSync(path.join(result.root, 'core-release.json'), 'utf8')).inventory_sha256
    const moved = path.join(install, 'releases', result.id);fs.renameSync(result.root, moved);result.root = moved
    fs.writeFileSync(path.join(install, 'current-core'), result.id + '\n')
  }
  return result
}

test('returns only fixed current system program references after complete installation checks', options, async t => {
  const f = await fixture(t), result = await verifySystemExecutionInstallation(f.root)
  assert.deepEqual(result, { install_root: f.install, core_id: f.id, programs: { node: path.join(f.root, '.product-runtime/node/bin/node'),
    controller: path.join(f.root, 'scripts/system-service.mjs'), core: path.join(f.root, 'crabot-core/dist/main.js'),
    helper: path.join(f.root, 'crabot-core/dist/execution-linux-resource-helper-main.js') } })
  assert.equal(Object.isFrozen(result), true);assert.equal(Object.isFrozen(result.programs), true)
  assert.equal(fs.existsSync(path.join(f.install, 'state')), false)
})

test('boot repair classifies a changed sealed image as an installation verification failure', options, async t => {
  const f = await fixture(t)
  fs.mkdirSync(path.join(f.root, '.execution-images'))
  fs.writeFileSync(path.join(f.root, '.execution-images/work.tar'), 'sealed-test-material')
  await f.reseal()
  fs.writeFileSync(path.join(f.root, '.execution-images/work.tar'), 'changed-test-material')
  await assert.rejects(verifySystemExecutionInstallation(f.root), error => {
    const diagnostic = executionBootDiagnostic(error)
    assert.match(diagnostic, /当前选中的 system 发行未通过完整性或归属核验/)
    assert.match(diagnostic, /匹配的完整安装包/)
    assert.match(diagnostic, /sudo systemctl start crabot-execution-boot.service/)
    assert.ok(!diagnostic.includes(f.root))
    assert.doesNotMatch(diagnostic, /changed-test-material/)
    return true
  })
})

for (const damaged of ['writable-import', 'foreign-owner-import', 'writable-directory', 'foreign-ancestor', 'unsearchable-ancestor', 'writable-ancestor', 'foreign-link', 'outside-link', 'changed-bytes', 'missing-controller', 'missing-uid-helper', 'changed-launcher', 'selector-symlink', 'non-system', 'not-selected', 'runtime-node-alias']) {
  test('rejects the untrusted installation before returning executable paths: ' + damaged, options, async t => {
    const f = await fixture(t), code = path.join(f.root, 'node_modules/nested/code.js')
    if (damaged === 'writable-import') fs.chmodSync(code, 0o666)
    if (damaged === 'foreign-owner-import') f.patch.set(code, { uid: 62001 })
    if (damaged === 'writable-directory') fs.chmodSync(path.dirname(code), 0o777)
    if (damaged === 'foreign-ancestor') f.patch.set(f.install, { uid: 62001 })
    if (damaged === 'unsearchable-ancestor') f.patch.set(f.install, { mode: fs.statSync(f.install).mode & ~0o777 | 0o700 })
    if (damaged === 'writable-ancestor') f.patch.set(f.install, { mode: fs.statSync(f.install).mode & ~0o777 | 0o733 })
    if (damaged === 'foreign-link') f.patch.set(path.join(f.root, 'node_modules/alias.js'), { uid: 62001 })
    if (damaged === 'outside-link') { fs.unlinkSync(path.join(f.root, 'node_modules/alias.js'));fs.symlinkSync('../../../outside', path.join(f.root, 'node_modules/alias.js'));fs.writeFileSync(path.join(f.install, 'outside'), 'untouched') }
    if (damaged === 'changed-bytes') fs.appendFileSync(code, ' changed')
    if (damaged === 'missing-controller') fs.unlinkSync(path.join(f.root, 'scripts/system-service.mjs'))
    if (damaged === 'missing-uid-helper') fs.unlinkSync(path.join(f.root, 'scripts/system-user-helper.mjs'))
    if (damaged === 'changed-launcher') fs.appendFileSync(path.join(f.install, 'bin/crabot'), ' changed')
    if (damaged === 'selector-symlink') { fs.renameSync(path.join(f.install, 'current-core'), path.join(f.install, 'retained-selector'));fs.symlinkSync('retained-selector', path.join(f.install, 'current-core')) }
    if (damaged === 'non-system') { const p = path.join(f.install, 'cli-installation.json'), v = JSON.parse(fs.readFileSync(p, 'utf8'));v.scope = 'user';fs.writeFileSync(p, JSON.stringify(v)) }
    if (damaged === 'not-selected') fs.writeFileSync(path.join(f.install, 'current-core'), 'a'.repeat(64) + '\n')
    if (damaged === 'runtime-node-alias') {
      const p = path.join(f.root, 'product-runtime.json'), v = JSON.parse(fs.readFileSync(p, 'utf8'));v.executables.node = 'node_modules/alias.js'
      fs.chmodSync(code, 0o755);v.files['node_modules/alias.js'] = { size: fs.statSync(code).size, sha256: digest(fs.readFileSync(code)) };fs.writeFileSync(p, JSON.stringify(v))
    }
    if (['missing-controller','missing-uid-helper','runtime-node-alias'].includes(damaged)) await f.reseal()
    await assert.rejects(verifySystemExecutionInstallation(f.root), error => {
      assert.equal(error.code, 'CRABOT_EXECUTION_INSTALLATION_UNVERIFIED')
      if (damaged === 'writable-directory') assert.ok(error.message.includes(path.dirname(code)))
      return true
    })
    if (damaged === 'outside-link') assert.equal(fs.readFileSync(path.join(f.install, 'outside'), 'utf8'), 'untouched')
    if (damaged === 'writable-import') assert.equal(fs.statSync(code).mode & 0o777, 0o666)
  })
}

test('sealed relative dependency links may cross directories inside the same immutable payload', options, async t => {
  const f = await fixture(t)
  fs.symlinkSync('../scripts/system-service.mjs', path.join(f.root, 'node_modules/controller-link.mjs'))
  await f.reseal()
  assert.equal((await verifySystemExecutionInstallation(f.root)).core_id, f.id)
})

test('an administrator-owned non-listable ancestor still permits known immutable program traversal', options, async t => {
  const f = await fixture(t)
  f.patch.set(f.install, { mode: fs.statSync(f.install).mode & ~0o777 | 0o711 })
  assert.equal((await verifySystemExecutionInstallation(f.root)).core_id, f.id)
})

test('a special payload file is refused without opening its byte stream or repairing permissions', options, async t => {
  const f = await fixture(t), file = path.join(f.root, 'fifo')
  execFileSync('/usr/bin/mkfifo', [file], { timeout: 1000 })
  const read = t.mock.method(fs, 'createReadStream', () => assert.fail('must not read payload bytes'))
  const select = t.mock.method(location, 'assertSelectedCli', () => assert.fail('unsafe tree must fail before selection parsing'))
  await assert.rejects(verifySystemExecutionInstallation(f.root))
  assert.equal(read.mock.callCount(), 0);assert.equal(select.mock.callCount(), 0)
  assert.equal(fs.statSync(file).isFIFO(), true)
})

test('rechecks selected installation after asynchronous full-inventory verification', options, async t => {
  const f = await fixture(t), original = location.assertSelectedCli, seen = []
  t.mock.method(location, 'assertSelectedCli', root => {
    seen.push(root)
    const result = original(root)
    return seen.length === 1 ? result : { ...result, id: 'b'.repeat(64) }
  })
  await assert.rejects(verifySystemExecutionInstallation(f.root))
  assert.equal(seen.length, 2)
})

test('a non-root caller is refused without inspecting any selected installation', options, async t => {
  t.mock.method(process, 'getuid', () => 62001)
  const read = t.mock.method(location, 'assertSelectedCli', () => assert.fail('must not inspect'))
  await assert.rejects(verifySystemExecutionInstallation('/opt/crabot/releases/' + 'a'.repeat(64)))
  assert.equal(read.mock.callCount(), 0)
})

test('the fixed Root entry accepts only system metadata mode and refuses non-system scopes', options, async t => {
  const sys = await fixture(t, 'system')
  const result = await verifyExecutionInstallation(sys.root)
  assert.equal(result.deployment_mode, 'system'); assert.equal(result.core_id, sys.id)
  assert.equal(result.programs.controller, path.join(sys.root, 'scripts/system-service.mjs'))

  const user = await fixture(t, 'user')
  await assert.rejects(verifyExecutionInstallation(user.root), { code: 'CRABOT_EXECUTION_INSTALLATION_UNVERIFIED' })
  await assert.rejects(verifyRootExecutionInstallation(user.root, 'user'), { code: 'CRABOT_EXECUTION_INSTALLATION_UNVERIFIED' })
})
