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
import { verifyLinuxUserExecutionInstallation } from '../linux-user-execution-installation.mjs'
import { createLinuxUserManagedCoreLauncher } from '../linux-user-managed-core.mjs'
import { bindLinuxUserController } from '../linux-user-controller.mjs'
import { verifyExecutionInstallation, verifyLinuxUserExecutionBaseInstallation } from '../root-execution-installation.mjs'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const options = { skip: process.platform === 'win32' }
async function fixture(t, scope = 'system') {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-root-installation-')))
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }))
  const install = path.join(parent, '安装'), core = path.join(install, 'releases/staging')
  fs.mkdirSync(core, { recursive: true })
  const files = { 'cli.mjs': '// CLI fixture', 'scripts/system-service.mjs': '// controller fixture', 'scripts/system-user-helper.mjs': '// UID helper fixture',
    'scripts/linux-user-service.mjs': '// personal controller fixture',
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

test('a Root-published personal payload returns only its fixed controller without creating employee registration', options, async t => {
  const f = await fixture(t, 'user')
  fs.unlinkSync(path.join(f.root, 'scripts/system-user-helper.mjs')); await f.reseal()
  const value = await verifyLinuxUserExecutionInstallation(f.root)
  assert.equal(value.core_id, f.id)
  assert.equal(value.programs.controller, path.join(f.root, 'scripts/linux-user-service.mjs'))
  assert.equal(value.programs.node, path.join(f.root, '.product-runtime/node/bin/node'))
  assert.equal(fs.existsSync(path.join(f.install, 'state')), false)
  await assert.rejects(verifySystemExecutionInstallation(f.root), { code: 'CRABOT_EXECUTION_INSTALLATION_UNVERIFIED' })
})

test('personal base verifies protected programs independently of a damaged backend', options, async t => {
  const f = await fixture(t, 'user')
  fs.mkdirSync(path.join(f.root, '.execution-images'))
  fs.writeFileSync(path.join(f.root, '.execution-images/work.tar'), 'original image')
  await f.reseal()
  fs.unlinkSync(path.join(f.root, '.execution-images/work.tar'))
  const value = await verifyLinuxUserExecutionBaseInstallation(f.root)
  assert.equal(value.core_id, f.id)
  assert.equal(value.programs.controller, path.join(f.root, 'scripts/linux-user-service.mjs'))
  assert.equal(Object.isFrozen(value), true)
  await assert.rejects(verifyLinuxUserExecutionInstallation(f.root), { code: 'CRABOT_EXECUTION_INSTALLATION_UNVERIFIED' })
})

for (const fault of ['owner', 'writable', 'controller', 'scope', 'selection', 'forced-system', 'link']) {
  test('personal base retains Root and program boundaries for ' + fault, options, async t => {
    const f = await fixture(t, fault === 'scope' ? 'system' : 'user')
    if (fault === 'owner') f.patch.set(path.join(f.root, 'node_modules/nested/code.js'), { uid: 62001 })
    if (fault === 'writable') fs.chmodSync(path.join(f.root, 'node_modules/nested/code.js'), 0o666)
    if (fault === 'controller') fs.unlinkSync(path.join(f.root, 'scripts/linux-user-service.mjs'))
    if (fault === 'selection') fs.writeFileSync(path.join(f.install, 'current-core'), 'd'.repeat(64) + '\n')
    if (fault === 'forced-system') {
      const exists = fs.existsSync
      t.mock.method(fs, 'existsSync', p => p === '/etc/crabot/cluster.version' || exists(p))
    }
    if (fault === 'link') {
      fs.mkdirSync(path.join(f.root, '.execution-runtime'))
      fs.writeFileSync(path.join(f.root, '.execution-runtime/backend.js'), '// backend fixture')
      fs.symlinkSync('../.execution-runtime/backend.js', path.join(f.root, 'node_modules/backend.js'))
      await f.reseal()
    }
    await assert.rejects(verifyLinuxUserExecutionBaseInstallation(f.root), { code: 'CRABOT_EXECUTION_INSTALLATION_UNVERIFIED' })
  })
}

for (const kind of ['scope', 'owner', 'bytes', 'controller', 'selection', 'effective-uid']) {
  test('personal payload verification refuses ' + kind + ' changes before granting fixed program references', options, async t => {
    const f = await fixture(t, kind === 'scope' ? 'system' : 'user')
    if (kind === 'owner') f.patch.set(f.root, { uid: 62001 })
    if (kind === 'bytes') fs.appendFileSync(path.join(f.root, 'node_modules/nested/code.js'), ' changed')
    if (kind === 'controller') { fs.unlinkSync(path.join(f.root, 'scripts/linux-user-service.mjs')); await f.reseal() }
    if (kind === 'selection') fs.writeFileSync(path.join(f.install, 'current-core'), 'd'.repeat(64) + '\n')
    if (kind === 'effective-uid') t.mock.method(process, 'geteuid', () => 62001)
    await assert.rejects(verifyLinuxUserExecutionInstallation(f.root), { code: 'CRABOT_EXECUTION_INSTALLATION_UNVERIFIED' })
  })
}

for (const scope of ['system', 'user']) test('the fixed Root entry selects only protected metadata mode: ' + scope, options, async t => {
  const f = await fixture(t, scope)
  const result = await verifyExecutionInstallation(f.root)
  assert.equal(result.deployment_mode, scope); assert.equal(result.core_id, f.id)
  assert.equal(result.programs.controller, path.join(f.root, scope === 'system' ? 'scripts/system-service.mjs' : 'scripts/linux-user-service.mjs'))
})

test('personal Root selection cannot bypass existing forced system mode', options, async t => {
  const f = await fixture(t, 'user'), exists = fs.existsSync
  t.mock.method(fs, 'existsSync', p => p === '/etc/crabot/cluster.version' || exists(p))
  await assert.rejects(verifyExecutionInstallation(f.root), { code: 'CRABOT_EXECUTION_INSTALLATION_UNVERIFIED' })
})

async function personalLauncher(t) {
  const f = await fixture(t, 'user'), uid = 62001, data_dir = '/srv/person data'
  const instance_id = digest(uid + '\0' + data_dir), baseline_id = 'a0000000-0000-4000-8000-000000000001'
  const record = { version: 1, installation_id: 'b0000000-0000-4000-8000-000000000001', machine_id: 'c'.repeat(32),
    account: { uid, gid: uid, user: 'person', home: '/home/person' }, data_dir, core_id: f.id, source_scope: 'user' }
  const installation = { read: () => structuredClone(record) }
  const configuration = { baseline_id, wait_ms: 1000, launch: {
    parent: { parent: 'crabot-person.slice', cgroup_path: '/crabot.slice/crabot-person.slice', memory_bytes: 134217728, pids: 32, nano_cpus: 500000000 },
    parent_identity: { boot_id: 'c0000000-0000-4000-8000-000000000001', invocation_id: 'd'.repeat(32), cgroup_inode: '101' },
    limits: { memory_bytes: 134217728, pids: 32, nano_cpus: 500000000 },
  } }
  const writes = [], journal = { initial: { version: 1, baseline_id, instance_id, uid, phase: 'idle', launch: null, birth: null }, write: record => writes.push(record) }
  let owned = true
  const dependencies = { native: { inspectProcess() {}, inspectProcessArguments() {} },
    ledger: { getBaseline() { throw new Error('capacity must not be inspected after a lost original binding') } },
    assertOwner: () => { if (!owned) throw new Error('original platform owner revoked') }, prepareParent: async () => true }
  return { ...f, record, writes, revoke: () => { owned = false },
    make: () => createLinuxUserManagedCoreLauncher({ root: f.root, installation, configuration, journal }, dependencies) }
}

test('personal Root composition binds the original registration without duplicate inventory hashing or employee provisioning', options, async t => {
  const f = await personalLauncher(t)
  t.mock.method(fs, 'createReadStream', () => assert.fail('construction cannot rehash an already Root-published payload'))
  const launcher = await f.make()
  assert.deepEqual(launcher.snapshot(), { version: 1, baseline_id: 'a0000000-0000-4000-8000-000000000001',
    instance_id: digest(f.record.account.uid + '\0' + f.record.data_dir), uid: f.record.account.uid, phase: 'idle', launch: null, birth: null })
  assert.deepEqual(f.writes, [])
  assert.equal(fs.existsSync(path.join(f.install, 'state')), false)
})

for (const kind of ['core', 'data', 'machine', 'installation', 'uid', 'gid', 'user', 'home', 'scope', 'owner']) {
  test('personal launcher refuses a changed original ' + kind + ' before capacity, intent or process creation', options, async t => {
    const f = await personalLauncher(t), launcher = await f.make()
    if (kind === 'core') f.record.core_id = 'e'.repeat(64)
    if (kind === 'data') f.record.data_dir += '-replacement'
    if (kind === 'machine') f.record.machine_id = 'e'.repeat(32)
    if (kind === 'installation') f.record.installation_id = 'e0000000-0000-4000-8000-000000000001'
    if (kind === 'uid') f.record.account.uid++
    if (kind === 'gid') f.record.account.gid++
    if (kind === 'user') f.record.account.user += '-replacement'
    if (kind === 'home') f.record.account.home += '-replacement'
    if (kind === 'scope') f.record.source_scope = 'desktop'
    if (kind === 'owner') f.revoke()
    await assert.rejects(launcher.start(), kind === 'owner' ? /original platform owner revoked/ : { code: 'NOT_READY' })
    assert.deepEqual(f.writes, []); assert.equal(launcher.snapshot().phase, 'idle')
  })
}

test('personal Root composition refuses a registration for another sealed release', options, async t => {
  const f = await personalLauncher(t); f.record.core_id = 'e'.repeat(64)
  const launcher = await f.make()
  await assert.rejects(launcher.start(), { code: 'NOT_READY' }); assert.deepEqual(f.writes, [])
})

for (const kind of ['payload', 'selection', 'binding-during-hash', 'owner-during-hash']) {
  test('personal launch refuses ' + kind + ' before Core intent or process creation', options, async t => {
    const f = await personalLauncher(t), launcher = await f.make()
    if (kind === 'payload') fs.appendFileSync(path.join(f.root, 'node_modules/nested/code.js'), 'changed after construction')
    if (kind === 'selection') fs.writeFileSync(path.join(f.install, 'current-core'), 'e'.repeat(64) + '\n')
    if (kind.endsWith('during-hash')) {
      const stream = fs.createReadStream; let changed = false
      t.mock.method(fs, 'createReadStream', (...args) => {
        if (!changed) {
          changed = true
          if (kind === 'binding-during-hash') f.record.machine_id = 'e'.repeat(32)
          else f.revoke()
        }
        return stream(...args)
      })
    }
    await assert.rejects(launcher.start(), error => {
      assert.doesNotMatch(error.message, /capacity must not be inspected/)
      return kind === 'owner-during-hash' ? /original platform owner revoked/.test(error.message)
        : kind === 'binding-during-hash' ? error.code === 'NOT_READY' : error.code === 'CRABOT_EXECUTION_INSTALLATION_UNVERIFIED'
    })
    assert.deepEqual(f.writes, []); assert.equal(launcher.snapshot().phase, 'idle')
  })
}

async function personalController(t, open) {
  const f = await fixture(t, 'user'), before = process.env
  process.env = { ...before, DATA_DIR: '/srv/person data', CRABOT_PORT_OFFSET: '0' }
  t.after(() => { process.env = before })
  t.mock.method(process, 'getuid', () => 62001); t.mock.method(process, 'geteuid', () => 62001)
  const proof = { verified: true, instance_id: digest('62001\0/srv/person data'), startup_id: 'a0000000-0000-4000-8000-000000000001' }
  const calls = [], transport = async () => ({ call: async frame => { calls.push(frame); return structuredClone(proof) }, close() {} })
  return { ...f, proof, calls, bind: () => bindLinuxUserController(f.root, { open: open ?? transport, waitMs: 1 }) }
}

test('personal controller proves its original Root startup before constructing release checks, without preparing data', options, async t => {
  const f = await personalController(t), result = await f.bind()
  assert.deepEqual(result.entry, { uid: 62001, data_dir: '/srv/person data' })
  assert.equal(result.original.startup_id, f.proof.startup_id)
  assert.equal((await result.verifyRelease(f.root)).inventory_sha256, f.id)
  assert.deepEqual(f.calls, [{ method: 'check_controller', uid: 62001 }, { method: 'check_controller', uid: 62001 }])
  assert.equal(fs.existsSync(path.join(f.install, 'data')), false)
})

for (const kind of ['scope', 'offset', 'root', 'marker', 'native-rejection', 'binding', 'unknown-outcome', 'forged-proof']) {
  test('personal controller refuses ' + kind + ' without preparing or adopting another instance', options, async t => {
    let calls = 0, closed = 0
    const f = await personalController(t, async () => ({ call: async () => {
      calls++
      if (kind === 'native-rejection' || kind === 'unknown-outcome') throw Object.assign(new Error('private transport detail'), { code: kind === 'native-rejection' ? 'UNAUTHORIZED' : 'OUTCOME_UNKNOWN' })
      return { verified: true, instance_id: kind === 'binding' ? 'f'.repeat(64) : digest('62001\0/srv/person data'),
        startup_id: kind === 'forged-proof' ? 'caller-string' : 'a0000000-0000-4000-8000-000000000001' }
    }, close: () => closed++ }))
    if (kind === 'scope') {
      const p = path.join(f.install, 'cli-installation.json'), record = JSON.parse(fs.readFileSync(p, 'utf8'))
      record.scope = 'system'; fs.writeFileSync(p, JSON.stringify(record))
    }
    if (kind === 'offset') process.env.CRABOT_PORT_OFFSET = '100'
    if (kind === 'root') { t.mock.method(process, 'getuid', () => 0); t.mock.method(process, 'geteuid', () => 0) }
    if (kind === 'marker') {
      const exists = fs.existsSync
      t.mock.method(fs, 'existsSync', file => file === '/etc/crabot/cluster.version' || exists(file))
    }
    await assert.rejects(f.bind(), error => error.code === 'CRABOT_EXECUTION_UNAVAILABLE' && !error.message.includes('private transport detail'))
    assert.equal(calls, ['scope', 'offset', 'root', 'marker'].includes(kind) ? 0 : 1)
    assert.equal(closed, calls)
    assert.equal(fs.existsSync(path.join(f.install, 'data')), false)
  })
}

for (const kind of ['startup', 'selection', 'data']) {
  test('personal release checks refuse a changed ' + kind + ' on the same controller', options, async t => {
    const f = await personalController(t), original = await f.bind()
    if (kind === 'startup') f.proof.startup_id = 'b0000000-0000-4000-8000-000000000001'
    if (kind === 'selection') fs.writeFileSync(path.join(f.install, 'current-core'), 'e'.repeat(64) + '\n')
    if (kind === 'data') process.env.DATA_DIR += '-replacement'
    await assert.rejects(original.verifyRelease(f.root))
  })
}
