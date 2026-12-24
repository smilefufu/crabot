import test from 'node:test'
import assert from 'node:assert/strict'
import { DesktopController } from '../dist/controller.js'
import identity from '../dist/bootstrap/scripts/lib/process-identity.cjs'
import { fileURLToPath } from 'node:url'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'

test('packaged Linux reconnects to the original MM and rechecks the shared instance under the stop lock', async t => {
  const coreRoot = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'personal-controller-')))
  await fs.writeFile(path.join(coreRoot, 'core-release.json'), '{}')
  const dataRoot = path.join(coreRoot, 'data')
  const controller = new DesktopController({ coreRoot, dataRoot, appVersion: 'fixture', platform: 'linux', packaged: true })
  t.after(async () => { controller.close(); await fs.rm(coreRoot, { recursive: true, force: true }) })
  const events = []
  const mm = identity.inspectProcess(process.pid)
  let observed = mm
  const runtime = {
    inspectInstance: data => {
      assert.equal(data, dataRoot); events.push('inspect')
      return { state: 'running', record: { install_root: coreRoot, mm } }
    },
    identity: { inspectProcess: pid => pid === mm.pid ? observed : null, sameProcess: identity.sameProcess },
  }
  controller.load = async file => {
    if (file.endsWith('instance-runtime.mjs')) return runtime
    if (file.endsWith('cli-lock.mjs')) return {
      acquireCliLock: async (data, operation) => { assert.equal(data, dataRoot); events.push(operation); return 'data' },
      releaseCliLock: handle => events.push('release-' + handle),
    }
    if (file.endsWith('instance-controller.mjs')) return { stopInstance: async data => { assert.equal(data, dataRoot); events.push('stop') } }
    throw new Error('Unexpected adapter: ' + file)
  }
  controller.host.reconnect = async () => { events.push('reconnect') }
  await controller.reconnect()
  assert.equal((await controller.stop()).phase, 'stopped')
  assert.deepEqual(events.splice(0), ['inspect', 'reconnect', 'desktop-stop', 'inspect', 'stop', 'release-data'])

  observed = { ...mm, started: 'replacement' }
  assert.equal((await controller.reconnect()).phase, 'stopped')
  runtime.inspectInstance = () => { events.push('unverified'); throw new Error('Unverified controller') }
  assert.equal((await controller.stop()).phase, 'error')
  assert.deepEqual(events, ['inspect', 'desktop-stop', 'unverified', 'release-data'])
})

test('a stopped GUI observes an externally started shared core without starting it itself', async t => {
  const controller = new DesktopController({ coreRoot: '/unused', dataRoot: '/unused', appVersion: 'fixture', platform: process.platform })
  t.after(() => controller.close())
  let connects = 0
  controller.current = async () => ({ mmAlive: true, record: { generation: 'external-start' } })
  controller.load = async () => { throw new Error('Observation must never load a start/stop adapter') }
  controller.host.reconnect = async () => { connects++ }
  controller.host.status('stopped')
  await controller.reconnectIfChanged()
  assert.equal(connects, 1)
})

test('restoring a stopped GUI while its core remains stopped never starts or authenticates it', async t => {
  const controller = new DesktopController({ coreRoot: '/unused', dataRoot: '/unused', appVersion: 'fixture', platform: process.platform })
  t.after(() => controller.close())
  controller.current = async () => ({ mmAlive: false, record: null })
  controller.load = async () => { throw new Error('Observation must never load a start/stop adapter') }
  controller.host.reconnect = async () => { throw new Error('No core to authenticate') }
  controller.host.status('stopped')
  await controller.reconnectIfChanged()
  assert.equal(controller.host.snapshot().phase, 'stopped')
})

test('packaged reconnect checks binding without reading the complete program inventory', async t => {
  let bindings = 0, connects = 0
  const controller = new DesktopController({ coreRoot: '/unused', dataRoot: '/unused', appVersion: '0.1.0-desktop.14',
    platform: process.platform, packaged: true, verifyBinding: () => { bindings++ } })
  t.after(() => controller.close())
  controller.current = async () => ({ state: 'running', mmAlive: true, record: { generation: 'external-start' } })
  controller.load = async () => { throw new Error('Reconnect must not load a full integrity scanner') }
  controller.host.reconnect = async () => { connects++ }
  await controller.reconnect()
  controller.host.status('stopped')
  await controller.reconnectIfChanged()
  assert.equal(bindings, 2); assert.equal(connects, 2)
})

test('invalid installation binding still blocks reconnect without falling back to another Core', async t => {
  const controller = new DesktopController({ coreRoot: '/unused', dataRoot: '/unused', appVersion: 'fixture',
    platform: process.platform, packaged: true, verifyBinding: () => { throw Object.assign(new Error('Wrong binding'), { code: 'CRABOT_DESKTOP_INSTALLATION' }) } })
  t.after(() => controller.close())
  controller.host.reconnect = async () => assert.fail('Must not connect through a bad binding')
  assert.equal((await controller.reconnect()).phase, 'error')
})

test('a completed explicit stop invalidates a watcher still verifying the installation', async t => {
  const controller = new DesktopController({ coreRoot: '/unused', dataRoot: '/unused', appVersion: 'fixture', platform: process.platform })
  t.after(() => controller.close())
  let checking, release
  const started = new Promise(resolve => { checking = resolve })
  const verification = new Promise(resolve => { release = resolve })
  controller.verifyInstallation = async () => { checking(); await verification }
  controller.current = async () => ({ mmAlive: true, record: { generation: 'external-start' } })
  controller.load = async file => {
    if (file.endsWith('cli-lock.mjs')) return { acquireCliLock: async () => 'fixture-lock', releaseCliLock: () => {} }
    if (file.endsWith('instance-controller.mjs')) return { stopInstance: async () => {} }
    throw new Error('Unexpected adapter')
  }
  let connects = 0
  controller.host.reconnect = async () => { connects++ }
  controller.host.status('stopped')
  const watching = controller.reconnectIfChanged()
  await started
  assert.equal((await controller.stop()).phase, 'stopped')
  release(); await watching
  assert.equal(controller.host.snapshot().phase, 'stopped')
  assert.equal(connects, 0)
})

test('a stopped host checks actual modules rather than the presence of recovery files', async t => {
  const controller = new DesktopController({ coreRoot: '/unused', dataRoot: '/unused', appVersion: 'fixture', platform: process.platform })
  t.after(() => controller.close())
  controller.current = async () => ({ state: 'stopped', mmAlive: false, record: null })
  let running = false
  controller.load = async () => ({ hasRunningModuleProcesses: async () => running })
  controller.host.status('stopped')
  assert.equal(await controller.updateActivity(), 'idle')
  running = true
  assert.equal(await controller.updateActivity(), 'unknown')
  controller.load = async () => { throw new Error('OS process query failed') }
  assert.equal(await controller.updateActivity(), 'unknown')
})

test('work which appears before the common update lock is acquired prevents stop, backup and installer writes', async t => {
  const controller = new DesktopController({ coreRoot: '/unused', dataRoot: '/unused', appVersion: 'fixture', platform: process.platform })
  t.after(() => controller.close())
  const calls = []
  controller.current = async () => { calls.push('inspect') }
  controller.updateActivity = async () => { calls.push('activity'); return 'active' }
  controller.load = async file => {
    if (file.endsWith('cli-lock.mjs')) return { acquireCliLock: async () => { calls.push('lock'); return 'fixture' }, releaseCliLock: () => { calls.push('unlock') } }
    const forbidden = () => { throw new Error('Must not mutate after an active/unknown check') }
    return { beginVersionMaintenance: forbidden, stopInstance: forbidden, createMaintenanceBackup: forbidden }
  }
  await assert.rejects(controller.prepareUpdate({ version: '1.2.4' }, async () => { calls.push('install') }), { code: 'CRABOT_UPDATE_BUSY' })
  assert.deepEqual(calls, ['lock', 'inspect', 'activity', 'unlock'])
  assert.equal(controller.host.snapshot().phase, 'error')
})


test('GUI recovery checks backup coverage before its ordinary startup adapter runs', async t => {
  const controller = new DesktopController({ coreRoot: '/unused', dataRoot: '/unused', appVersion: 'fixture', platform: process.platform })
  t.after(() => controller.close())
  const pending = [{ dataDir: '/unused/admin' }], calls = []
  controller.load = async file => {
    if (file.endsWith('version-maintenance.mjs')) return {
      readVersionMaintenance: () => ({}),
      recoverVersionMaintenance: async options => { calls.push('lock'); await options.verifyCompatible(); await options.run() },
    }
    if (file.endsWith('core-preparation.mjs')) return { verifyDataCompatibility: () => { calls.push('compatibility'); return pending } }
    if (file.endsWith('maintenance-backup.mjs')) return { assertLocalMigrationData: async (data, actual) => {
      calls.push('coverage'); assert.equal(data, '/unused'); assert.equal(actual, pending)
      throw Object.assign(new Error('External reference'), { code: 'CRABOT_BACKUP_SCOPE_UNVERIFIED' })
    } }
    throw new Error('Unexpected adapter')
  }
  controller.startCore = async () => { calls.push('start') }
  await assert.rejects(controller.recoverVersion(), { code: 'CRABOT_BACKUP_SCOPE_UNVERIFIED' })
  assert.deepEqual(calls, ['lock', 'compatibility', 'coverage'])
})

test('recovery serializes with GUI stop and start operations while it owns the maintenance transaction', async t => {
  const controller = new DesktopController({ coreRoot: '/unused', dataRoot: '/unused', appVersion: 'fixture', platform: process.platform })
  t.after(() => controller.close())
  const calls = []
  let begin, finish
  const begun = new Promise(resolve => { begin = resolve })
  const barrier = new Promise(resolve => { finish = resolve })
  controller.load = async file => {
    if (file.endsWith('version-maintenance.mjs')) return {
      readVersionMaintenance: () => ({}), recoverVersionMaintenance: async options => {
        calls.push('recover'); begin(); await barrier; await options.verifyCompatible(); assert.equal(await options.run(), true); calls.push('recovered')
      },
    }
    if (file.endsWith('core-preparation.mjs')) return { verifyDataCompatibility: () => [] }
    if (file.endsWith('maintenance-backup.mjs')) return { assertLocalMigrationData: async () => {} }
    if (file.endsWith('cli-lock.mjs')) return { acquireCliLock: async () => 'lock', releaseCliLock: () => {} }
    if (file.endsWith('instance-controller.mjs')) return { stopInstance: async () => { calls.push('stop') } }
    throw new Error('Unexpected adapter')
  }
  controller.current = async () => ({ state: 'stopped' })
  controller.startCore = async () => {
    calls.push('start')
    controller.host.publish({ phase: 'ready', app_version: 'fixture', platform: process.platform,
      instance_id: '1'.repeat(64), generation: '11111111-1111-4111-8111-111111111111', admin_url: 'http://127.0.0.1:3000' })
  }
  const recovery = controller.recoverVersion(); await begun
  const stopping = controller.stop()
  await new Promise(resolve => setImmediate(resolve))
  const before = [...calls]
  finish()
  await recovery; await stopping
  assert.deepEqual(before, ['recover'])
  assert.deepEqual(calls, ['recover', 'start', 'recovered', 'stop'])
  assert.equal(controller.host.snapshot().phase, 'stopped')
})

test('reopening GUI recovery never automatically replays a partially failed data migration', async t => {
  const controller = new DesktopController({ coreRoot: '/unused', dataRoot: '/unused', appVersion: 'fixture', platform: process.platform })
  t.after(() => controller.close())
  const record = { phase: 'installing' }
  let writes = 0
  controller.load = async file => {
    if (file.endsWith('version-maintenance.mjs')) return {
      readVersionMaintenance: () => ({ ...record }), recoverVersionMaintenance: async options => {
        await options.verifyCompatible(); record.phase = 'verifying'; await options.run(); await options.verifyCompatible()
      },
    }
    if (file.endsWith('core-preparation.mjs')) return { verifyDataCompatibility: () => [{ dataDir: '/unused/admin' }] }
    if (file.endsWith('maintenance-backup.mjs')) return { assertLocalMigrationData: async () => {} }
    throw new Error('Unexpected adapter')
  }
  controller.startCore = async () => { writes++; throw Object.assign(new Error('Partial data write'), { code: 'MIGRATION_FAILED' }) }
  await assert.rejects(controller.recoverVersion(), { code: 'MIGRATION_FAILED' })
  assert.equal(record.phase, 'verifying'); assert.equal(writes, 1)
  await assert.rejects(controller.recoverVersion(), { code: 'CRABOT_MIGRATION_INTERRUPTED' })
  assert.equal(writes, 1)
  assert.equal(record.phase, 'verifying')
})

for (const code of ['CRABOT_CORE_INTEGRITY', 'CRABOT_RUNTIME_INVALID']) test('damaged product files identify installer repair while preserving user data: ' + code, t => {
  const controller = new DesktopController({ coreRoot: '/unused', dataRoot: '/unused', appVersion: 'fixture', platform: process.platform })
  t.after(() => controller.close())
  controller.load = async () => assert.fail('Presenting a failure must not execute a recovery adapter')
  controller.fail(Object.assign(new Error('/private/path?api_key=must-not-display'), { code }))
  const state = controller.host.snapshot()
  assert.equal(state.phase, 'error'); assert.equal(state.code, code)
  assert.match(state.message, /内置运行文件/); assert.match(state.message, /安装包/); assert.match(state.message, /保留数据/)
  assert.doesNotMatch(state.message, /private|must-not-display/)
})
for (const code of ['CRABOT_PYTHON_ENV_INVALID', 'CRABOT_PYTHON_ENV_MIGRATION_REQUIRED', 'CRABOT_PYTHON_ENV_SELECTION_INVALID']) test('work dependencies are distinguished from product repair without executing a rebuild: ' + code, t => {
  const controller = new DesktopController({ coreRoot: '/unused', dataRoot: '/unused', appVersion: 'fixture', platform: process.platform })
  t.after(() => controller.close())
  controller.load = async () => assert.fail('Do not silently rebuild a work environment or discard its dependencies')
  controller.fail(Object.assign(new Error('private-package-list'), { code }))
  const state = controller.host.snapshot()
  assert.equal(state.phase, 'error'); assert.equal(state.code, code)
  assert.match(state.message, /工作用Python环境/); assert.match(state.message, /依赖已保留/); assert.match(state.message, /导出/)
  assert.match(state.message, /不会.*重建/); assert.doesNotMatch(state.message, /private-package/)
})
for (const code of ['CRABOT_BACKUP_SPACE', 'CRABOT_UPDATE_SPACE', 'ENOSPC']) test('insufficient space has an actionable diagnosis without exposing a local path: ' + code, t => {
  const controller = new DesktopController({ coreRoot: '/unused', dataRoot: '/unused', appVersion: 'fixture', platform: process.platform })
  t.after(() => controller.close())
  controller.fail(Object.assign(new Error('/private/full-volume'), { code }))
  const state = controller.host.snapshot()
  assert.equal(state.phase, 'error'); assert.equal(state.code, code)
  assert.match(state.message, /磁盘空间不足/); assert.match(state.message, /保留/); assert.doesNotMatch(state.message, /private/)
})

async function pairedController(t, failure, commitBarrier) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'paired-controller-')))
  const uuid = '11111111-1111-4111-8111-111111111111'
  const source = { schema_version: 1, version: '1.2.3', gui_id: uuid, core_id: 'a'.repeat(64) }
  const target = { schema_version: 1, version: '1.2.4', gui_id: '22222222-2222-4222-8222-222222222222', core_id: 'b'.repeat(64) }
  const sourceRoot = path.join(root, 'releases', source.core_id), targetRoot = path.join(root, 'releases', target.core_id), dataDir = path.join(root, 'data')
  const prepared = { installRoot: root, installation_id: uuid, source, selection: target, coreRoot: targetRoot,
    guiRoot: path.join(root, 'app/releases', target.gui_id), proof: { file: path.join(root, 'app/payloads', target.gui_id + '.json'), sha256: 'c'.repeat(64) } }
  const own = { root, coreRoot: sourceRoot, dataDir, record: { installation_id: uuid }, selection: source }
  const controller = new DesktopController({ coreRoot: sourceRoot, dataRoot: dataDir, appVersion: source.version, platform: process.platform })
  t.after(async () => { controller.close(); await fs.rm(root, { recursive: true, force: true }) })
  const calls = [], imports = []
  let verified = false, locked = false, record, converted = false, selection = source
  controller.current = async () => { calls.push('inspect'); return { state: 'stopped', mmAlive: false } }
  controller.updateActivity = async () => { calls.push('activity'); return failure === 'active' ? 'active' : failure === 'unknown' ? 'unknown' : 'idle' }
  controller.load = async (file, requestedRoot = sourceRoot) => {
    imports.push({ file, root: requestedRoot })
    if (requestedRoot === targetRoot) assert.equal(verified, true, 'target code must not execute before full proof')
    if (file.endsWith('desktop-pair-preparation.mjs')) return { verifyPreparedDesktopPair: async actual => {
      calls.push('proof'); assert.equal(actual, prepared)
      if (failure === 'proof') throw Object.assign(new Error('bad payload'), { code: 'CRABOT_CORE_INTEGRITY' })
      verified = true
      return failure === 'source-mismatch' ? { ...own, coreRoot: '/another-source' } : own
    } }
    if (file.endsWith('desktop-installation.cjs')) return { default: { readDesktopSelection: () => { calls.push('source'); return { ...own, selection } } } }
    if (file.endsWith('cli-lock.mjs')) return { acquireCliLock: async actual => {
      calls.push('lock'); assert.equal(actual, dataDir); locked = true; return 'target-data-lock'
    }, releaseCliLock: actual => { calls.push('unlock'); assert.equal(actual, 'target-data-lock'); locked = false } }
    if (file.endsWith('maintenance-backup.mjs')) return { inspectLocalMigrationData: async (actual, pending, core) => {
      calls.push('preflight'); assert.equal(locked, true); assert.equal(actual, dataDir); assert.deepEqual(pending, []); assert.equal(core, targetRoot)
      if (failure === 'preflight') throw Object.assign(new Error('uncovered data'), { code: 'CRABOT_BACKUP_SCOPE_UNVERIFIED' })
    } }
    if (file.endsWith('instance-controller.mjs')) return { stopInstance: async actual => {
      calls.push('stop'); assert.equal(locked, true); assert.equal(actual, dataDir)
      if (failure === 'stop') throw new Error('not stopped')
      if (failure === 'source-after-stop') selection = { ...source, gui_id: target.gui_id }
    } }
    if (file.endsWith('core-preparation.mjs')) return {
      verifyDataCompatibility: () => failure === 'completion' && converted ? ['not completed'] : [],
      applyStartupMigrations: async (actualRoot, actualData, env) => {
        calls.push('run'); assert.equal(locked, true); assert.equal(record.phase, 'verifying')
        assert.equal(actualRoot, targetRoot); assert.equal(actualData, dataDir)
        assert.equal(env.DATA_DIR, dataDir); assert.equal(env.CRABOT_HOME, targetRoot); assert.equal(env.CRABOT_PRODUCT_REQUIRED, '1')
        converted = true
        if (failure === 'migration') throw Object.assign(new Error('unconfirmed conversion'), { code: 'CRABOT_MIGRATION_INTERRUPTED' })
      },
    }
    if (file.endsWith('upgrade-lib/migrate.mjs')) return { previewMigrations: async () => ({ modules: [], shared: { status: 'ready' } }) }
    if (file.endsWith('version-maintenance.mjs')) return {
      readVersionMaintenance: () => record ?? null,
      beginVersionMaintenance: async (actualData, from, toVersion, fromVersion, options) => {
        calls.push('begin'); assert.equal(locked, true); assert.equal(actualData, dataDir); assert.equal(from, sourceRoot)
        assert.equal(toVersion, target.version); assert.equal(fromVersion, source.version); assert.deepEqual(options, { dataProtection: 'scoped' })
        if (record) throw Object.assign(new Error('pending maintenance'), { code: 'CRABOT_MAINTENANCE_PENDING' })
        return record = { id: uuid, phase: 'preparing' }
      }, bindVersionMaintenanceTarget: async (actual, id, core) => { calls.push('bind'); assert.equal(core, targetRoot); return record },
      prepareScopedVersionMaintenance: async () => { calls.push('prepare'); record.phase = 'prepared'; return record },
      markVersionMaintenanceInstalling: async () => { calls.push('installing'); record.phase = 'installing' },
      migrateStoppedVersionMaintenance: async options => {
        calls.push('migrate'); record.phase = 'verifying'; await options.migrate(); await options.verifyComplete(); calls.push('migrated')
      },
    }
    if (file.endsWith('desktop-pair-commit.mjs')) return { commitPreparedDesktopPair: async (actual, options) => {
      calls.push('commit'); assert.equal(locked, false, 'release data before commit acquires root then data')
      assert.equal(record.phase, 'verifying'); assert.equal(actual, prepared); assert.equal(options.maintenanceId, record.id)
      if (commitBarrier) await commitBarrier()
      if (failure === 'commit') throw new Error('pair commit not confirmed')
      assert.equal(await options.verifyData(), true); await options.replaceEntries(own, prepared)
      return { executable: path.join(prepared.guiRoot, 'fixture-never-executed'), dataDir }
    } }
    throw new Error('Unexpected adapter: ' + file)
  }
  return { controller, prepared, calls, imports, targetRoot, record: () => record,
    run: () => controller.applyPreparedPair(prepared, async () => { calls.push('entries') }) }
}
test('paired GUI update verifies before target imports and uses target locked migration without a broad backup or startup', async t => {
  const f = await pairedController(t)
  const result = await f.run()
  assert.ok(result.executable.endsWith('fixture-never-executed'))
  assert.deepEqual(f.calls, ['proof', 'lock', 'source', 'inspect', 'preflight', 'activity', 'source', 'inspect', 'begin', 'bind', 'stop', 'source', 'prepare', 'installing', 'migrate', 'run', 'migrated', 'unlock', 'commit', 'entries'])
  assert.equal(f.record().phase, 'verifying')
  assert.equal(f.controller.host.snapshot().phase, 'stopped')
  assert.equal(f.imports.find(item => item.file.endsWith('version-maintenance.mjs')).root, f.targetRoot)
  assert.equal(f.imports.find(item => item.file.endsWith('cli-lock.mjs')).root, f.targetRoot)
})
for (const failure of ['proof', 'source-mismatch', 'preflight', 'active', 'unknown', 'stop', 'source-after-stop', 'migration', 'completion', 'commit']) {
  test('paired GUI update preserves its boundary on failure: ' + failure, async t => {
    const f = await pairedController(t, failure)
    await assert.rejects(f.run())
    assert.equal(f.controller.host.snapshot().phase, 'error')
    if (['proof', 'source-mismatch', 'preflight', 'active', 'unknown'].includes(failure)) {
      assert.equal(f.calls.includes('begin'), false); assert.equal(f.calls.includes('stop'), false)
    }
    if (['proof', 'source-mismatch'].includes(failure)) assert.equal(f.imports.some(item => item.root === f.targetRoot), false)
    if (['stop', 'source-after-stop'].includes(failure)) assert.equal(f.calls.includes('migrate'), false)
    if (['migration', 'completion'].includes(failure)) {
      assert.equal(f.record().phase, 'verifying'); assert.equal(f.calls.includes('commit'), false)
      await assert.rejects(f.run()); assert.equal(f.calls.filter(item => item === 'run').length, 1)
    }
    if (failure === 'commit') { assert.equal(f.record().phase, 'verifying'); assert.equal(f.calls.includes('entries'), false) }
  })
}
test('paired commit serializes later GUI stop and keeps its watcher suspended until completion', async t => {
  let entered, release
  const begun = new Promise(resolve => { entered = resolve }), barrier = new Promise(resolve => { release = resolve })
  const f = await pairedController(t, undefined, async () => { entered(); await barrier })
  const updating = f.run(); await begun
  const stopping = f.controller.stop()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.calls.filter(item => item === 'stop').length, 1)
  assert.equal(f.controller.busy, 2)
  release(); await updating; await stopping
  assert.equal(f.calls.filter(item => item === 'stop').length, 2)
  assert.ok(f.calls.lastIndexOf('stop') > f.calls.indexOf('entries'))
})

for (const fail of [false, true]) test('bound login intent is captured before the shared service stops: ' + fail, async t => {
  const f = await pairedController(t)
  f.controller.options.loginStartup = { captureForUpdate: async () => 'off' }
  f.controller.captureLoginStartup = async (prepared, id) => {
    assert.equal(prepared, f.prepared); assert.equal(id, f.record().id)
    assert.equal(f.record().phase, 'preparing')
    assert.equal(f.calls.includes('stop'), false)
    assert.equal(f.calls.includes('unlock'), false)
    f.calls.push('login-capture')
    if (fail) throw new Error('Unknown OS entry')
  }
  if (fail) {
    await assert.rejects(f.run(), /Unknown OS entry/)
    assert.equal(f.calls.includes('stop'), false); assert.equal(f.calls.includes('migrate'), false)
    assert.equal(f.record().phase, 'preparing'); assert.equal(f.calls.at(-1), 'unlock')
  } else {
    await f.run()
    assert.ok(f.calls.indexOf('login-capture') > f.calls.indexOf('bind'))
    assert.ok(f.calls.indexOf('login-capture') < f.calls.indexOf('stop'))
  }
})

test('target login recovery stays inside compatible-data recovery before the health gate', async t => {
  const controller = new DesktopController({ coreRoot: '/unused', dataRoot: '/unused', appVersion: 'fixture', platform: process.platform,
    loginStartup: { captureForUpdate: async () => 'off', restoreForUpdate: async () => assert.fail('No OS mutation in this orchestration fixture') } })
  t.after(() => controller.close())
  const calls = []
  controller.load = async file => {
    if (file.endsWith('version-maintenance.mjs')) return {
      readVersionMaintenance: () => ({ id: 'current' }), recoverVersionMaintenance: async options => {
        calls.push('lock'); await options.verifyCompatible(); assert.equal(await options.run(), false); calls.push('health-failed')
      },
    }
    if (file.endsWith('core-preparation.mjs')) return { verifyDataCompatibility: () => { calls.push('compatibility'); return [] } }
    if (file.endsWith('maintenance-backup.mjs')) return { assertLocalMigrationData: async () => { calls.push('coverage') } }
    throw new Error('Unexpected adapter')
  }
  controller.recoverLoginStartup = async () => { calls.push('login') }
  controller.startCore = async () => { calls.push('start'); controller.host.status('error') }
  await controller.recoverVersion()
  assert.deepEqual(calls, ['lock', 'compatibility', 'coverage', 'login', 'start', 'health-failed'])
})

for (const source of [true, false]) test('source recovery and old target jobs do not create or replay login intent: ' + source, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'login-no-replay-')))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  let os = 0, notices = 0
  const controller = new DesktopController({ coreRoot: '/target', dataRoot: '/data', appVersion: '1.2.4', platform: process.platform,
    loginStartup: { captureForUpdate: async () => { os++; return 'on' }, restoreForUpdate: async () => { os++; throw new Error('No intent') } },
    loginStartupRecovered: () => { notices++ } })
  t.after(() => controller.close())
  controller.load = async file => {
    if (file.endsWith('version-maintenance.mjs')) return { readVersionMaintenance: () => ({ schema_version: 3, phase: 'verifying',
      id: '11111111-1111-4111-8111-111111111111', install_root: source ? '/target' : '/source', target_core: { root: '/target' } }) }
    if (file.endsWith('desktop-installation.cjs')) return { default: { locateDesktopCore: () => ({ root, dataDir: '/data' }) } }
    assert.fail('No old job scan, proof replay or start/stop import: ' + file)
  }
  await controller.recoverLoginStartup()
  assert.equal(os, 0); assert.equal(notices, 0); assert.deepEqual(await fs.readdir(root), [])
})

for (const health of [false, true]) for (const noticeThrows of [false, true]) test('an unconfirmed login recovery cannot clear or fake business health: ' + health + ', notice throws: ' + noticeThrows, async t => {
  const calls = [], notices = []
  const controller = new DesktopController({ coreRoot: '/target', dataRoot: '/data', appVersion: '1.2.4', platform: process.platform,
    loginStartup: { captureForUpdate: async () => assert.fail('No capture'), restoreForUpdate: async () => assert.fail('Unverified OS operation') },
    loginStartupRecovered: state => { calls.push('notice'); notices.push(state); if (noticeThrows) throw new Error('Presentation failed') } })
  t.after(() => controller.close())
  controller.load = async file => {
    if (file.endsWith('version-maintenance.mjs')) return {
      readVersionMaintenance: () => ({ schema_version: 3, phase: 'verifying', install_root: '/source', target_core: { root: '/target' } }),
      recoverVersionMaintenance: async options => {
        calls.push('lock'); await options.verifyCompatible()
        if (!await options.run()) throw Object.assign(new Error('Health unconfirmed'), { code: 'CRABOT_MAINTENANCE_PENDING' })
        await options.verifyCompatible(); calls.push('clear')
      },
    }
    if (file.endsWith('core-preparation.mjs')) return { verifyDataCompatibility: () => { calls.push('compatibility'); return [] } }
    if (file.endsWith('maintenance-backup.mjs')) return { assertLocalMigrationData: async () => { calls.push('coverage') } }
    if (file.endsWith('desktop-installation.cjs')) throw new Error('Login installation unconfirmed')
    assert.fail('Unexpected adapter: ' + file)
  }
  controller.startCore = async () => {
    calls.push('start')
    if (health) controller.host.publish({ phase: 'ready', app_version: '1.2.4', platform: process.platform,
      instance_id: '1'.repeat(64), generation: '11111111-1111-4111-8111-111111111111', admin_url: 'http://127.0.0.1:3000' })
    else controller.host.status('error')
  }
  if (health) await controller.recoverVersion()
  else await assert.rejects(controller.recoverVersion(), { code: 'CRABOT_MAINTENANCE_PENDING' })
  assert.deepEqual(notices, [null]); assert.equal(calls.includes('start'), true)
  assert.equal(calls.includes('clear'), health)
  assert.ok(calls.indexOf('notice') > calls.indexOf('start'), 'A native notice must not precede service recovery')
  if (health) assert.ok(calls.indexOf('notice') > calls.indexOf('clear'), 'A native notice must not block health finalization')
  assert.equal(calls.filter(item => item === 'compatibility').length, health ? 2 : 1)
})

for (const outcome of ['ready', 'cli-failed', 'pending-data']) test('schema4 GUI recovery uses dedicated admission and waits for CLI proof: ' + outcome, async t => {
  const calls = [], controller = new DesktopController({ coreRoot: '/target', dataRoot: '/data', appVersion: '1.2.4', platform: process.platform,
    verifyBinding: () => calls.push('binding') })
  t.after(() => controller.close())
  controller.load = async file => {
    if (file.endsWith('version-maintenance.mjs')) return {
      readVersionMaintenance: () => ({ schema_version: 4, phase: 'verifying' }),
      recoverVersionMaintenance: () => assert.fail('The ordinary updater cannot admit a legacy takeover'),
      recoverLegacyUserVersionMaintenance: async options => {
        calls.push('lock'); await options.verifyTakeover(); await options.verifyCompatible()
        if (!await options.run()) throw new Error('No health')
        await options.verifyCompatible(); calls.push('clear')
      },
    }
    if (file.endsWith('core-preparation.mjs')) return { verifyDataCompatibility: () => outcome === 'pending-data' ? ['fixture'] : [] }
    if (file.endsWith('maintenance-backup.mjs')) return { assertLocalMigrationData: async () => { calls.push('coverage') } }
    assert.fail('Unexpected adapter: ' + file)
  }
  controller.startCore = async () => {
    calls.push('start')
    controller.host.publish({ phase: 'ready', app_version: '1.2.4', platform: process.platform,
      instance_id: '1'.repeat(64), generation: '11111111-1111-4111-8111-111111111111', admin_url: 'http://127.0.0.1:3000' })
  }
  controller.verifyLegacyCli = async () => {
    calls.push('cli')
    if (outcome === 'cli-failed') throw Object.assign(new Error('CLI is unconfirmed'), { code: 'CRABOT_MAINTENANCE_PENDING' })
  }
  if (outcome === 'ready') { assert.equal(await controller.recoverVersion(), true); assert.ok(calls.indexOf('cli') < calls.indexOf('clear')) }
  else await assert.rejects(controller.recoverVersion(), { code: outcome === 'pending-data' ? 'CRABOT_MIGRATION_INTERRUPTED' : 'CRABOT_MAINTENANCE_PENDING' })
  assert.equal(calls.includes('clear'), outcome === 'ready')
  assert.equal(calls.includes('start'), outcome !== 'pending-data')
  assert.equal(calls.includes('binding'), true)
})


for (const changed of ['mm-missing', 'generation-mismatch', 'not-ready']) test('legacy CLI health never probes an unconfirmed GUI/MM context: ' + changed, async t => {
  const controller = new DesktopController({ coreRoot: '/unused', dataRoot: '/unused', appVersion: '1.2.4', platform: process.platform })
  t.after(() => controller.close())
  const generation = '11111111-1111-4111-8111-111111111111'
  if (changed !== 'not-ready') controller.host.publish({ phase: 'ready', app_version: '1.2.4', platform: process.platform,
    instance_id: '1'.repeat(64), generation, admin_url: 'http://127.0.0.1:3000' })
  controller.current = async () => ({ mmAlive: changed !== 'mm-missing', record: { generation: changed === 'generation-mismatch' ? 'another-generation' : generation } })
  controller.load = () => assert.fail('No installation lookup or CLI spawn before native GUI/MM confirmation')
  await assert.rejects(controller.verifyLegacyCli(), { code: 'CRABOT_MAINTENANCE_PENDING' })
})

test('a port conflict reports its actual port without exposing raw error text or stopping another deployment', async t => {
  const controller = new DesktopController({ coreRoot: '/unused', dataRoot: '/unused', appVersion: 'fixture', platform: process.platform })
  t.after(() => controller.close())
  controller.load = async () => { throw new Error('Conflict reporting must not load a stop adapter') }
  controller.startCore = async () => { throw Object.assign(new Error('private backend details'), { code: 'CRABOT_PORT_BUSY', port: 19000 }) }
  const state = await controller.start()
  assert.equal(state.phase, 'error'); assert.equal(state.code, 'CRABOT_PORT_BUSY')
  assert.match(state.message, /19000.*占用/); assert.equal(state.message.includes('private backend details'), false)
})


test('stop exposes a concrete native process failure instead of a generic unavailable message', async t => {
  const controller = new DesktopController({ coreRoot: '/unused', dataRoot: '/unused', appVersion: 'fixture', platform: process.platform })
  t.after(() => controller.close())
  controller.current = async () => ({ state: 'running' })
  controller.load = async file => {
    if (file.endsWith('cli-lock.mjs')) return { acquireCliLock: async () => 'fixture', releaseCliLock: () => {} }
    return { stopInstance: async () => { throw Object.assign(new Error('停止进程 PID 102 失败：Access is denied (Win32 5)'), { code: 'CRABOT_STOP_INCOMPLETE' }) } }
  }
  const state = await controller.stop()
  assert.equal(state.phase, 'error')
  assert.equal(state.code, 'CRABOT_STOP_INCOMPLETE')
  assert.match(state.message, /PID 102.*Win32 5/)
  controller.load = async file => file.endsWith('cli-lock.mjs')
    ? { acquireCliLock: async () => 'fixture', releaseCliLock: () => {} } : { stopInstance: async () => {} }
  controller.current = async () => ({ state: 'stopped' })
  assert.equal((await controller.stop()).phase, 'stopped')
})


for (const scenario of ['stopped-retained', 'live-module', 'live-core', 'other-root']) test('fixed installation recognizes only its actually stopped retained runtime: ' + scenario, async t => {
  const parent = await fs.mkdtemp(path.join(tmpdir(), 'desktop-fixed-controller-'))
  t.after(() => fs.rm(parent, { recursive: true, force: true }))
  const coreRoot = path.join(parent, 'program/core'), dataRoot = path.join(parent, 'data')
  await fs.mkdir(coreRoot, { recursive: true })
  const controller = new DesktopController({ coreRoot, dataRoot, appVersion: '1.2.3', platform: process.platform })
  t.after(() => controller.close())
  const record = { install_root: path.join(parent, scenario === 'other-root' ? 'unrelated' : 'releases', 'a'.repeat(64)), mm: null }
  controller.load = async file => {
    if (file.endsWith('instance-runtime.mjs')) return { inspectInstance: () => ({ state: scenario === 'live-core' ? 'running' : 'stopped', record }), identity: { sameProcess: () => false } }
    if (file.endsWith('desktop-installation.cjs')) return { default: { locateDesktopCore: () => ({ root: parent, record: {}, dataDir: dataRoot }), isFixedDesktopInstallation: () => true } }
    if (file.endsWith('instance-controller.mjs')) return { hasRunningModuleProcesses: async () => scenario === 'live-module' }
    throw new Error('Unexpected module ' + file)
  }
  if (scenario === 'stopped-retained') assert.equal((await controller.current()).state, 'stopped')
  else await assert.rejects(controller.current(), { code: 'CRABOT_DESKTOP_TAKEOVER_REQUIRED' })
})

for (const scenario of ['retained-module', 'other-root']) test('explicit GUI stop can settle its bound retained instance without admitting foreign roots: ' + scenario, async t => {
  const parent = await fs.mkdtemp(path.join(tmpdir(), 'desktop-fixed-stop-'))
  t.after(() => fs.rm(parent, { recursive: true, force: true }))
  const coreRoot = path.join(parent, 'program/core'), dataRoot = path.join(parent, 'data')
  await fs.mkdir(coreRoot, { recursive: true })
  const controller = new DesktopController({ coreRoot, dataRoot, appVersion: '1.2.3', platform: process.platform })
  t.after(() => controller.close())
  let stopped = 0, released = 0
  const record = { install_root: path.join(parent, scenario === 'other-root' ? 'unrelated' : 'releases', 'a'.repeat(64)), mm: null }
  controller.load = async file => {
    if (file.endsWith('cli-lock.mjs')) return { acquireCliLock: async value => { assert.equal(value, dataRoot); return 'own-lock' }, releaseCliLock: () => { released++ } }
    if (file.endsWith('instance-runtime.mjs')) return { inspectInstance: () => ({ state: 'stopped', record }), identity: { sameProcess: () => false } }
    if (file.endsWith('desktop-installation.cjs')) return { default: { locateDesktopCore: () => ({ root: parent, record: {}, dataDir: dataRoot }), isFixedDesktopInstallation: () => true } }
    if (file.endsWith('instance-controller.mjs')) return { hasRunningModuleProcesses: async () => true, stopInstance: async value => { assert.equal(value, dataRoot); stopped++ } }
    throw new Error('Unexpected module ' + file)
  }
  const result = await controller.stop()
  assert.equal(result.phase, scenario === 'other-root' ? 'migration_required' : 'stopped')
  if (scenario === 'other-root') assert.equal(result.code, 'CRABOT_DESKTOP_TAKEOVER_REQUIRED')
  assert.equal(stopped, scenario === 'other-root' ? 0 : 1)
  assert.equal(released, 1)
})

test('port EACCES, invalid port, and startup failure report clear diagnostics', async t => {
  const controller = new DesktopController({ coreRoot: '/unused', dataRoot: '/unused', appVersion: 'fixture', platform: process.platform })
  t.after(() => controller.close())

  controller.startCore = async () => { throw Object.assign(new Error('raw error'), { code: 'CRABOT_PORT_BUSY', port: 3000, reason: 'EACCES' }) }
  let state = await controller.start()
  assert.equal(state.phase, 'error')
  assert.equal(state.code, 'CRABOT_PORT_BUSY')
  assert.match(state.message, /3000.*(?:Hyper-V|系统保留)/)

  controller.startCore = async () => { throw Object.assign(new Error('raw error'), { code: 'CRABOT_PORT_INVALID' }) }
  state = await controller.start()
  assert.equal(state.phase, 'error')
  assert.equal(state.code, 'CRABOT_PORT_INVALID')
  assert.match(state.message, /CRABOT_ADMIN_WEB_PORT/)

  controller.startCore = async () => { throw Object.assign(new Error('raw error'), { code: 'CRABOT_START_FAILED' }) }
  state = await controller.start()
  assert.equal(state.phase, 'error')
  assert.equal(state.code, 'CRABOT_START_FAILED')
  assert.match(state.message, /admin-web\.log/)

  controller.startCore = async () => { throw Object.assign(new Error('安装目录（D:\\Crabot）访问权限未通过检查'), { code: 'CRABOT_DATA_NOT_PRIVATE' }) }
  state = await controller.start()
  assert.equal(state.phase, 'error')
  assert.equal(state.code, 'CRABOT_DATA_NOT_PRIVATE')
  assert.match(state.message, /访问权限/)
  assert.doesNotMatch(state.message, /接管|D:\\Crabot/)

  controller.startCore = async () => {
    throw Object.assign(new Error('启动前的孤儿进程检查未通过，原数据已保留。'), {
      code: 'CRABOT_PREFLIGHT_FAILED',
      detail: 'Cannot prove detached managed runtime exit for crabot-agent/runtime-1',
    })
  }
  state = await controller.start()
  assert.equal(state.phase, 'error')
  assert.equal(state.code, 'CRABOT_PREFLIGHT_FAILED')
  assert.match(state.message, /preflight-last-error\.log/)
  assert.match(state.message, /crabot start/)
  assert.doesNotMatch(state.message, /runtime-1|D:\\Crabot/)
})

test('current() reuses mmAlive from inspectInstance without a second inspectProcess probe', async t => {
  const coreRoot = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'desktop-mmalive-')))
  const dataRoot = path.join(coreRoot, 'data')
  const controller = new DesktopController({ coreRoot, dataRoot, appVersion: '1.0.0', platform: process.platform })
  t.after(async () => { controller.close(); await fs.rm(coreRoot, { recursive: true, force: true }) })
  let secondaryProbes = 0
  const mm = identity.inspectProcess(process.pid)
  controller.load = async file => {
    if (file.endsWith('instance-runtime.mjs')) return {
      inspectInstance: () => ({ state: 'running', record: { install_root: coreRoot, mm }, mmAlive: true }),
      identity: { inspectProcess: () => { secondaryProbes++; return mm }, sameProcess: identity.sameProcess },
    }
    throw new Error('Unexpected adapter ' + file)
  }
  const current = await controller.current()
  assert.equal(current.mmAlive, true)
  assert.equal(secondaryProbes, 0)
})

test('recoverStaleRuntime guards state, preserves record on cancel, archives and starts on confirm, and surfaces CRABOT_INSTANCE_ELEVATED', async t => {
  const controller = new DesktopController({ coreRoot: '/unused', dataRoot: '/unused/data', appVersion: '1.0.0', platform: process.platform })
  t.after(() => controller.close())
  const calls = []
  let archived = 0, started = 0
  controller.load = async file => {
    if (file.endsWith('cli-lock.mjs')) return {
      acquireCliLock: async (_data, op) => { calls.push('lock:' + op); return 'lock-handle' },
      releaseCliLock: handle => calls.push('unlock:' + handle),
    }
    if (file.endsWith('instance-runtime.mjs')) return {
      archiveUnverifiedInstanceRuntime: data => { calls.push('archive:' + data); archived++ },
    }
    throw new Error('Unexpected adapter ' + file)
  }
  controller.startCore = async () => { calls.push('start'); started++; controller.host.status('stopped', 'started') }

  // Guard: non-CRABOT_PROCESS_IDENTITY error does nothing.
  controller.host.status('error', 'elevated', 'CRABOT_INSTANCE_ELEVATED')
  let state = await controller.recoverStaleRuntime(async () => { calls.push('confirm-unexpected'); return true })
  assert.equal(state.code, 'CRABOT_INSTANCE_ELEVATED')
  assert.deepEqual(calls, [])

  // Cancel: preserves CRABOT_PROCESS_IDENTITY without touching locks or disk.
  controller.host.status('error', 'Cannot inspect PID 4944', 'CRABOT_PROCESS_IDENTITY')
  state = await controller.recoverStaleRuntime(async () => { calls.push('cancel'); return false })
  assert.equal(state.code, 'CRABOT_PROCESS_IDENTITY')
  assert.deepEqual(calls, ['cancel'])

  // Confirm: acquires lock, archives, releases lock, starts Core.
  state = await controller.recoverStaleRuntime(async () => { calls.push('confirm'); return true })
  assert.equal(archived, 1); assert.equal(started, 1)
  assert.deepEqual(calls, ['cancel', 'confirm', 'lock:desktop-recover-stale-runtime', 'archive:/unused/data', 'unlock:lock-handle', 'start'])

  // Elevated detected during locked re-check: refuses archive and reports CRABOT_INSTANCE_ELEVATED.
  controller.host.status('error', 'Cannot inspect PID 4944', 'CRABOT_PROCESS_IDENTITY')
  controller.load = async file => {
    if (file.endsWith('cli-lock.mjs')) return { acquireCliLock: async () => 'h2', releaseCliLock: () => {} }
    if (file.endsWith('instance-runtime.mjs')) return {
      archiveUnverifiedInstanceRuntime: () => { throw Object.assign(new Error('elevated'), { code: 'CRABOT_INSTANCE_ELEVATED', pid: 4944 }) },
    }
    throw new Error('Unexpected adapter')
  }
  state = await controller.recoverStaleRuntime(async () => true)
  assert.equal(state.phase, 'error')
  assert.equal(state.code, 'CRABOT_INSTANCE_ELEVATED')
  assert.match(state.message, /4944/)
})
