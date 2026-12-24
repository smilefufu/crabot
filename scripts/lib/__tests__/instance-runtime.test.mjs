import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, copyFileSync, existsSync, realpathSync, cpSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createRequire } from 'node:module'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readInstanceRuntime, inspectInstance, clearInstanceRuntime, archiveUnverifiedInstanceRuntime, acquireInstanceLock, releaseInstanceLock, INSTANCE_CONTROLLER_LOCK, INSTANCE_MM_LOCK, identity } from '../instance-runtime.mjs'
import { acquireCliLock, releaseCliLock } from '../cli-lock.mjs'
import management from '../desktop-management.cjs'
import { stopInstance } from '../instance-controller.mjs'

const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
async function settleClose(closed, milliseconds) {
  let timer
  try { await Promise.race([closed, new Promise(resolve => { timer = setTimeout(resolve, milliseconds) })]) }
  finally { clearTimeout(timer) }
}
async function fixture(t, delay = 100, registrationDelay = 0, { forceRegistrationFailure = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crabot-instance-中文 space-')))
  const data = join(root, 'data'), marker = join(root, 'stopped'), ready = join(root, 'ready')
  mkdirSync(join(root, 'crabot-core', 'dist'), { recursive: true }); mkdirSync(data)
  copyFileSync(new URL('./fixtures/core.mjs', import.meta.url), join(root, 'crabot-core', 'dist', 'main.js'))
  // The fixture main.js is explicitly ESM even when tests use Node 22.
  writeFileSync(join(root, 'package.json'), '{"type":"module"}')
  const probe = createServer().listen(0, '127.0.0.1'); await once(probe, 'listening')
  const port = probe.address().port; await new Promise(resolve => probe.close(resolve))
  const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/managed-core.mjs', import.meta.url))], {
    env: { ...process.env, TEST_CORE_ROOT: root, TEST_DATA_DIR: data, TEST_RUNTIME_CONTROL: new URL('../runtime-control.cjs', import.meta.url).href, TEST_PORT: String(port), TEST_MARKER: marker, TEST_READY: ready, TEST_MODULES_UNAVAILABLE: join(root, 'modules-unavailable'), TEST_STOP_DELAY: String(delay), TEST_REGISTER_DELAY: String(registrationDelay), TEST_IDENTITY_REPORT: join(root, 'identity-report.json'), TEST_FORCE_REGISTRATION_FAILURE: forceRegistrationFailure ? '1' : '', TEST_CONTROLLER_LOG: join(root, 'controller.log') },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''; child.stdout.on('data', chunk => { output += chunk }); child.stderr.on('data', chunk => { output += chunk })
  const exited = once(child, 'exit'), closed = once(child, 'close').catch(() => {})
  t.after(async () => {
    // Only fixture-owned identities are eligible for cleanup; production is never addressed.
    let record
    try { record = readInstanceRuntime(data) } catch {}
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    if (record?.mm && identity.sameProcess(record.mm, identity.inspectProcess(record.mm.pid))) process.kill(record.mm.pid, 'SIGKILL')
    await exited.catch(() => {})
    await settleClose(closed, 3000)
    rmSync(root, { recursive: true, force: true })
  })
  const deadline = Date.now() + 10_000
  let record
  while (!existsSync(ready) || !(record = readInstanceRuntime(data))?.mm) {
    if (child.exitCode !== null || child.signalCode !== null || Date.now() > deadline) {
      if (child.exitCode !== null || child.signalCode !== null) await settleClose(closed, 1000)
      const read = name => { try { return JSON.parse(readFileSync(join(root, name), 'utf8')) } catch { return null } }
      const controllerLog = existsSync(join(root, 'controller.log')) ? readFileSync(join(root, 'controller.log'), 'utf8').slice(-6000) : ''
      throw new Error('Fixture failed: ' + JSON.stringify({ exit_code: child.exitCode, signal: child.signalCode, ready: existsSync(ready),
        identity: read('identity-report.json'), runtime: read('data/instance-runtime.json'), controller_log: controllerLog, output: output.slice(-6000) }))
    }
    await pause(25)
  }
  return { root, data, marker, child, exited, record, snapshot: () => {
    const observed = process => {
      try { return identity.sameProcess(process, identity.inspectProcess(process.pid)) ? 'alive' : 'gone' }
      catch { return 'unknown' }
    }
    return { shutdown_requested: existsSync(marker), controller: observed(record.controller), mm: observed(record.mm), output: output.slice(-3000) }
  } }
}

test('verified controller and MM stop gracefully; a terminal waiting process holds no lifecycle lock', async t => {
  const f = await fixture(t, 100, 250)
  assert.equal(inspectInstance(f.data).state, 'running')
  assert.equal(f.record.controller.pid, f.child.pid)
  assert.notEqual(f.record.mm.pid, f.child.pid)
  await stopInstance(f.data)
  assert.equal(readFileSync(f.marker, 'utf8'), 'graceful')
  assert.equal(readInstanceRuntime(f.data), null)
  assert.equal(inspectInstance(f.data).state, 'stopped')
  await f.exited
})

test('a reused controller PID is not adopted while its original MM is stopped', async t => {
  const f = await fixture(t)
  const file = join(f.data, 'instance-runtime.json')
  writeFileSync(file, JSON.stringify({ ...f.record, controller: { ...f.record.controller, started: 'different incarnation' } }))
  assert.equal(inspectInstance(f.data).state, 'running')
  await stopInstance(f.data)
  assert.equal(readInstanceRuntime(f.data), null)
  assert.equal(identity.sameProcess(f.record.mm, identity.inspectProcess(f.record.mm.pid)), false)
})

test('force-killed controller and MM with stale module records can stop repeatedly and restart', async t => {
  const f = await fixture(t)
  // Only this test's native launch identities are terminated.
  identity.terminateKnownProcess(f.record.mm)
  identity.terminateKnownProcess(f.record.controller)
  await f.exited
  const end = Date.now() + 5000
  while (identity.sameProcess(f.record.mm, identity.inspectProcess(f.record.mm.pid)) && Date.now() < end) await pause(25)
  mkdirSync(join(f.data, 'module-runtime-registry/records'), { recursive: true })
  writeFileSync(join(f.data, 'module-runtime-registry/instance-id'), 'fixture')
  writeFileSync(join(f.data, 'module-runtime-registry/records/departed.json'), JSON.stringify({ instance_id: 'fixture', root_pid: f.record.mm.pid, process_start_identity: 'departed' }))
  await stopInstance(f.data)
  await stopInstance(f.data)
  assert.equal(inspectInstance(f.data).state, 'stopped')
  assert.equal(readInstanceRuntime(f.data), null)
  // The stale file is retained for normal Core recovery; it cannot veto OS exit evidence.
  assert.equal(existsSync(join(f.data, 'module-runtime-registry/records/departed.json')), true)
  const { createInstanceRuntime } = await import('../instance-runtime.mjs')
  const next = createInstanceRuntime({ dataDir: f.data, root: f.root, mmPort: f.record.mm_port })
  assert.notEqual(next.generation, f.record.generation)
  clearInstanceRuntime(f.data, next.generation)
})

test('a recycled PID belongs to a different process and never blocks stopped status', async t => {
  const f = await fixture(t)
  await stopInstance(f.data)
  const self = identity.inspectProcess(process.pid)
  writeFileSync(join(f.data, 'instance-runtime.json'), JSON.stringify({ ...f.record,
    controller: { ...self, started: 'previous incarnation' }, mm: null }))
  assert.equal(inspectInstance(f.data).state, 'stopped')
  await stopInstance(f.data)
  assert.ok(identity.inspectProcess(process.pid))
  assert.equal(readInstanceRuntime(f.data), null)
})

test('late cleanup cannot remove the replacement generation or its mm.pid', async t => {
  const f = await fixture(t)
  assert.equal(clearInstanceRuntime(f.data, '00000000-0000-0000-0000-000000000000'), false)
  assert.equal(readInstanceRuntime(f.data).generation, f.record.generation)
  assert.equal(readFileSync(join(f.data, 'mm.pid'), 'utf8'), String(f.child.pid))
  await stopInstance(f.data)
})

test('a transient identity failure during stop waits for evidence instead of reporting stopped or signalling an unknown process', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t)
  const inspect = identity.inspectProcess
  let probes = 0
  try {
    await stopInstance(f.data, { log: message => {
      if (!message.startsWith('Stopping generation')) return
      identity.inspectProcess = pid => {
        if (pid === f.record.mm.pid && probes++ < 2) throw Object.assign(new Error('fixture transient identity failure'), { code: 'CRABOT_PROCESS_IDENTITY' })
        return inspect(pid)
      }
    } })
    assert.ok(probes >= 3)
    assert.equal(readFileSync(f.marker, 'utf8'), 'graceful')
    assert.equal(readInstanceRuntime(f.data), null)
  } finally { identity.inspectProcess = inspect }
})

test('status JSON uses the verified MM despite a reused controller PID and never rewrites records', async t => {
  const f = await fixture(t)
  const statusEntry = fileURLToPath(new URL('../../status.mjs', import.meta.url))
  async function status() {
    const child = spawn(process.execPath, [statusEntry, '--json'], {
      env: { ...process.env, DATA_DIR: f.data, HOME: f.root, USERPROFILE: f.root, CRABOT_PORT_OFFSET: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk }); child.stderr.on('data', chunk => { stderr += chunk })
    const [code] = await once(child, 'exit')
    assert.equal(code, 0, stderr)
    return { body: JSON.parse(stdout), stderr }
  }
  const healthy = await status()
  assert.equal(healthy.body.running, true)
  assert.equal(healthy.body.endpoints.mm.url, null)
  assert.equal(healthy.body.endpoints.mm.transport, 'pipe')
  assert.equal(healthy.body.endpoints.admin_rpc.url, null)
  assert.equal(healthy.body.endpoints.admin_rpc.transport, 'ipc')
  const file = join(f.data, 'instance-runtime.json')
  const forged = JSON.stringify({ ...f.record, controller: { ...f.record.controller, started: 'wrong incarnation' } })
  writeFileSync(file, forged)
  const unverified = await status()
  assert.equal(unverified.body.running, true)
  assert.equal(unverified.stderr, '')
  assert.equal(readFileSync(file, 'utf8'), forged)
  writeFileSync(file, JSON.stringify(f.record))
  await stopInstance(f.data)
})

test('legacy PID alone is not adopted and an MM shutdown window cannot be shortened', async t => {
  const root = mkdtempSync(join(tmpdir(), 'crabot-legacy-pid-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'mm.pid'), String(process.pid))
  assert.equal(inspectInstance(root).state, 'legacy')
  await assert.rejects(stopInstance(root), { code: 'CRABOT_LEGACY_INSTANCE' })
  await assert.rejects(stopInstance(root, { timeoutMs: 10 }), /Cannot shorten/)
})

test('shutdown keeps the full MM window, exceeding the old Unix 15 second deadline', { timeout: 30_000 }, async t => {
  const started = Date.now(), events = []
  let f, phase = 'fixture-starting'
  const report = () => {
    t.diagnostic('fixture-only shutdown timeout: ' + JSON.stringify({ phase, elapsed_ms: Date.now() - started, events, ...(f?.snapshot() ?? {}) }))
  }
  t.signal.addEventListener('abort', report, { once: true })
  try {
    f = await fixture(t, 16_000)
    phase = 'stopping'
    const start = Date.now()
    await stopInstance(f.data, { log: message => { events.push({ elapsed_ms: Date.now() - started, message }) } })
    phase = 'stopped'
    assert.ok(Date.now() - start >= 15_900)
    assert.equal(readFileSync(f.marker, 'utf8'), 'graceful')
  } finally { t.signal.removeEventListener('abort', report) }
})


test('failed startup fixture reports the exit and identity evidence before cleaning its own processes', async t => {
  await assert.rejects(fixture(t, 100, 0, { forceRegistrationFailure: true }), error => {
    assert.match(error.message, /"exit_code":1/)
    assert.match(error.message, /"forced":true/)
    const report = JSON.parse(error.message.slice('Fixture failed: '.length))
    assert.equal(report.runtime.mm, null)
    assert.match(report.controller_log, /MM registration failed.*CRABOT_INSTANCE_UNVERIFIED/)
    return true
  })
})

test('a stale creator PID cannot adopt a process born before the current controller generation', { timeout: 30000 }, async t => {
  const unrelated = spawn(process.execPath, ['-e', 'process.send("ready");setInterval(()=>{},1000)'], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  const ended = once(unrelated, 'exit')
  t.after(async () => { if (unrelated.exitCode === null && unrelated.signalCode === null) unrelated.kill('SIGKILL'); await ended })
  await once(unrelated, 'message')
  const inspect = identity.inspectProcess, list = identity.listProcessIds
  const children = identity.listChildProcessIds, original = inspect(unrelated.pid)
  await pause(25)
  const f = await fixture(t)
  let stopping = false, adopted = false, invalidBirth = false
  // The stop path asks the OS for the children of each owned process first
  // (PR #253); the forged parent only matters once the pid is observed that way.
  identity.listProcessIds = () => [unrelated.pid]
  identity.listChildProcessIds = pid => pid === f.record.controller.pid ? [unrelated.pid] : []
  identity.inspectProcess = pid => {
    if (pid !== unrelated.pid) return inspect(pid)
    if (stopping) { adopted = true; throw new Error('unrelated older process was adopted into the stop set') }
    const actual = inspect(pid)
    return actual ? { ...actual, parent: f.record.controller.pid, ...(invalidBirth ? { started: 'unverifiable kernel birth' } : {}) } : actual
  }
  try {
    invalidBirth = true
    await assert.rejects(stopInstance(f.data), { code: 'CRABOT_STOP_UNKNOWN' })
    assert.equal(existsSync(f.marker), false)
    assert.equal(readInstanceRuntime(f.data).generation, f.record.generation)
    assert.equal(identity.sameProcess(f.record.controller, inspect(f.child.pid)), true)
    invalidBirth = false
    await stopInstance(f.data, { log: message => { if (message.startsWith('Stopping generation')) stopping = true } })
    assert.equal(adopted, false)
    assert.equal(identity.sameProcess(original, inspect(unrelated.pid)), true)
    assert.equal(readInstanceRuntime(f.data), null)
    assert.equal(readFileSync(f.marker, 'utf8'), 'graceful')
  } finally { identity.inspectProcess = inspect; identity.listProcessIds = list; identity.listChildProcessIds = children }
})

for (let iteration = 0; iteration < 8; iteration++) test('Windows repeated Unicode-path registration retains exact parent identity through delayed startup: ' + (iteration + 1), { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
  const began = Date.now(); let phase = 'ready', f
  const diagnostic = () => t.diagnostic(JSON.stringify({ iteration: iteration + 1, phase, elapsed_ms: Date.now() - began, ...(f ? f.snapshot() : {}) }))
  t.signal.addEventListener('abort', diagnostic, { once: true })
  try {
    f = await fixture(t, 100, 250)
    t.diagnostic('ready_ms=' + (Date.now() - began))
    assert.equal(inspectInstance(f.data).state, 'running')
    phase = 'stop'
    const stopping = Date.now()
    await stopInstance(f.data)
    t.diagnostic('stop_ms=' + (Date.now() - stopping))
    assert.equal(readFileSync(f.marker, 'utf8'), 'graceful')
    assert.equal(readInstanceRuntime(f.data), null)
    await f.exited
  } catch (error) { diagnostic(); throw error }
  finally { t.signal.removeEventListener('abort', diagnostic) }
})


test('independent common stop settles its exact fixture generation without any Core package', { timeout: 80000 }, async t => {
  const f = await fixture(t), host = join(f.root, 'independent-maintenance')
  cpSync(new URL('../', import.meta.url), join(host, 'scripts/lib'), { recursive: true,
    filter: file => !file.split(/[\\/]/).some(part => ['__tests__', 'node_modules'].includes(part)) })
  mkdirSync(join(host, 'crabot-native/build/Release'), { recursive: true })
  copyFileSync(new URL('../../../crabot-native/build/Release/crabot-native.node', import.meta.url), join(host, 'crabot-native/build/Release/crabot-native.node'))
  const { buildRuntimeControl } = await import('../../desktop/build-runtime-control.mjs')
  const { build } = createRequire(new URL('../../../crabot-desktop/package.json', import.meta.url))('esbuild')
  await buildRuntimeControl(build, fileURLToPath(new URL('../../../', import.meta.url)), join(host, 'scripts/lib/runtime-control.cjs'))
  const entry = join(host, 'scripts/lib/instance-controller.mjs')
  const source = `const {stopInstance}=await import(process.env.CRABOT_FIXTURE_STOP_ENTRY);await stopInstance(process.env.CRABOT_FIXTURE_STOP_DATA)`
  const stopper = spawn(process.execPath, ['--input-type=module', '-e', source], { env: { ...process.env,
    CRABOT_FIXTURE_STOP_ENTRY: pathToFileURL(entry).href, CRABOT_FIXTURE_STOP_DATA: f.data }, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''; stopper.stdout.on('data', bytes => { output += bytes }); stopper.stderr.on('data', bytes => { output += bytes })
  const done = once(stopper, 'exit')
  t.after(() => { if (stopper.exitCode === null && stopper.signalCode === null) stopper.kill('SIGKILL') })
  const [code] = await done
  assert.equal(code, 0, output)
  await f.exited
  assert.equal(readFileSync(f.marker, 'utf8'), 'graceful')
  assert.equal(readInstanceRuntime(f.data), null)
  assert.equal(inspectInstance(f.data).state, 'stopped')
  assert.equal(existsSync(join(host, 'crabot-core')), false)
})
test('shared module-start probe preserves the existing Core producer identity for the current process', async () => {
  const { probeProcessStartIdentity } = await import('../module-process-start.cjs')
  const core = await import('../../../crabot-core/dist/module-runtime-registry.js')
  const expected = await core.probeProcessStartIdentity(process.pid)
  assert.equal(typeof expected, 'string')
  assert.equal(await probeProcessStartIdentity(process.pid), expected)
  assert.equal(await probeProcessStartIdentity(2_147_483_647), null)
})

test('status preserves verified running state when the module RPC is unavailable, without trusting a forged identity', async t => {
  const f = await fixture(t), entry = fileURLToPath(new URL('../../status.mjs', import.meta.url))
  const status = async () => {
    const child = spawn(process.execPath, [entry, '--json'], {
      env: { ...process.env, DATA_DIR: f.data, HOME: f.root, USERPROFILE: f.root, CRABOT_PORT_OFFSET: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = '', stderr = ''
    child.stdout.on('data', bytes => { stdout += bytes }); child.stderr.on('data', bytes => { stderr += bytes })
    const [code] = await once(child, 'exit'); assert.equal(code, 0, stderr)
    return { body: JSON.parse(stdout), stderr }
  }
  writeFileSync(join(f.root, 'modules-unavailable'), 'fixture RPC unavailable')
  const recordFile = join(f.data, 'instance-runtime.json'), original = readFileSync(recordFile, 'utf8')
  const unavailable = await status()
  assert.equal(unavailable.body.running, true)
  assert.equal(unavailable.body.modules, null); assert.equal(unavailable.body.endpoints.mm.healthy, false)
  assert.equal(readFileSync(recordFile, 'utf8'), original); assert.equal(existsSync(f.marker), false)
  writeFileSync(recordFile, JSON.stringify({ ...f.record, controller: { ...f.record.controller, started: 'wrong incarnation' }, mm: { ...f.record.mm, started: 'wrong MM incarnation' } }))
  const forged = readFileSync(recordFile, 'utf8'), unknown = await status()
  assert.equal(unknown.body.running, false); assert.equal(unknown.body.modules, null)
  assert.equal(unknown.stderr, '')
  assert.equal(readFileSync(recordFile, 'utf8'), forged)
  writeFileSync(recordFile, original)
  await stopInstance(f.data)
})


test('Windows native stop terminates its exact processes after a lost shutdown RPC and the full grace window', { skip: process.platform !== 'win32', timeout: 90000 }, async t => {
  const f = await fixture(t)
  const { renameSync } = await import('node:fs')
  renameSync(join(f.data, 'runtime-control.json'), join(f.data, 'runtime-control-unavailable.json'))
  const started = Date.now()
  await stopInstance(f.data)
  assert.ok(Date.now() - started >= 70000)
  assert.equal(identity.sameProcess(f.record.mm, identity.inspectProcess(f.record.mm.pid)), false)
  assert.equal(identity.sameProcess(f.record.controller, identity.inspectProcess(f.record.controller.pid)), false)
  assert.equal(readInstanceRuntime(f.data), null)
})


test('a changed image in the same launch generation is not misreported as an exited controller', async t => {
  const f = await fixture(t), file = join(f.data, 'instance-runtime.json')
  writeFileSync(file, JSON.stringify({ ...f.record, controller: { ...f.record.controller, executable: '/unexpected-image' } }))
  assert.throws(() => inspectInstance(f.data), { code: 'CRABOT_INSTANCE_UNVERIFIED' })
  writeFileSync(file, JSON.stringify(f.record))
  await stopInstance(f.data)
})

test('live instance locks prove stopped after exit even when OS process inspection is denied', async t => {
  const f = await fixture(t)
  assert.equal(identity.isFileLockHeld(join(f.data, INSTANCE_CONTROLLER_LOCK)), true)
  assert.equal(identity.isFileLockHeld(join(f.data, INSTANCE_MM_LOCK)), true)
  identity.terminateKnownProcess(f.record.mm)
  identity.terminateKnownProcess(f.record.controller)
  await f.exited
  const deadline = Date.now() + 5000
  while ((identity.isFileLockHeld(join(f.data, INSTANCE_CONTROLLER_LOCK)) || identity.isFileLockHeld(join(f.data, INSTANCE_MM_LOCK))) && Date.now() < deadline) {
    await pause(25)
  }
  assert.equal(identity.isFileLockHeld(join(f.data, INSTANCE_CONTROLLER_LOCK)), false)
  assert.equal(identity.isFileLockHeld(join(f.data, INSTANCE_MM_LOCK)), false)

  const self = identity.inspectProcess(process.pid)
  const inspect = identity.inspectProcess, birth = identity.inspectProcessBirth
  identity.inspectProcess = pid => pid === process.pid ? self : (() => { throw Object.assign(new Error('denied'), { code: 'CRABOT_PROCESS_IDENTITY' }) })()
  identity.inspectProcessBirth = () => { throw Object.assign(new Error('denied'), { code: 'CRABOT_PROCESS_IDENTITY' }) }
  try {
    assert.equal(inspectInstance(f.data).state, 'stopped')
  } finally {
    identity.inspectProcess = inspect
    identity.inspectProcessBirth = birth
  }
})

test('legacy runtime record distinguishes reused, pre-boot, elevated, and double-probe-failed PIDs', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'crabot-legacy-unreadable-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const self = identity.inspectProcess(process.pid)
  const record = {
    schema_version: 2,
    instance_id: 'a'.repeat(64),
    generation: '11111111-1111-4111-8111-111111111111',
    data_dir: dir,
    install_root: dir,
    controller: { pid: 4944, parent: 1, owner: self.owner, started: '134100000000000000', executable: self.executable },
    mm: null,
    mm_port: 19000,
    control_transport: 'pipe',
  }
  writeFileSync(join(dir, 'instance-runtime.json'), JSON.stringify(record))

  const inspect = identity.inspectProcess, birth = identity.inspectProcessBirth, boot = identity.getSystemBootIdentity
  t.after(() => {
    identity.inspectProcess = inspect
    identity.inspectProcessBirth = birth
    identity.getSystemBootIdentity = boot
    releaseInstanceLock(join(dir, INSTANCE_CONTROLLER_LOCK))
  })
  const denied = Object.assign(new Error('Cannot inspect process identity (Windows error 5, pid 4944)'), { code: 'CRABOT_PROCESS_IDENTITY' })
  identity.inspectProcess = pid => pid === process.pid ? self : (() => { throw denied })()

  // 1. Reused PID (birth mismatch) -> stopped
  identity.inspectProcessBirth = () => ({ pid: 4944, owner: self.owner, started: '134199999999999999' })
  assert.equal(inspectInstance(dir).state, 'stopped')

  // 2. Both inspectProcess and inspectProcessBirth fail, but boot identity proves pre-boot -> stopped
  identity.inspectProcessBirth = () => { throw Object.assign(new Error('blocked'), { code: 'CRABOT_PROCESS_IDENTITY' }) }
  if (process.platform === 'linux') {
    writeFileSync(join(dir, 'instance-runtime.json'), JSON.stringify({
      ...record,
      controller: { ...record.controller, started: '00000000-0000-0000-0000-000000000000\n:42' },
    }))
    identity.getSystemBootIdentity = () => '11111111-1111-1111-1111-111111111111'
  } else if (process.platform === 'darwin') {
    writeFileSync(join(dir, 'instance-runtime.json'), JSON.stringify({
      ...record,
      controller: { ...record.controller, started: '100:0' },
    }))
    identity.getSystemBootIdentity = () => '200:0'
  } else {
    identity.getSystemBootIdentity = () => '134200000000000000'
  }
  assert.equal(inspectInstance(dir).state, 'stopped')

  // Restore original started for same-boot checks.
  writeFileSync(join(dir, 'instance-runtime.json'), JSON.stringify(record))
  identity.getSystemBootIdentity = () => process.platform === 'darwin' ? '100:0' : process.platform === 'linux' ? '11111111-1111-1111-1111-111111111111' : '134000000000000000'

  // 3. Same-generation elevated process via birth -> CRABOT_INSTANCE_ELEVATED
  identity.inspectProcessBirth = () => ({ pid: 4944, owner: self.owner, started: record.controller.started })
  assert.throws(() => inspectInstance(dir), { code: 'CRABOT_INSTANCE_ELEVATED', pid: 4944 })

  // 4. Both probes fail -> CRABOT_PROCESS_IDENTITY
  identity.inspectProcessBirth = () => { throw Object.assign(new Error('blocked'), { code: 'CRABOT_PROCESS_IDENTITY' }) }
  assert.throws(() => inspectInstance(dir), { code: 'CRABOT_PROCESS_IDENTITY', pid: 4944 })

  // 5. Held live lock + access-denied inspect -> CRABOT_INSTANCE_ELEVATED even if birth probe fails
  const lock = acquireInstanceLock(dir, 'controller', record.generation)
  assert.throws(() => inspectInstance(dir), { code: 'CRABOT_INSTANCE_ELEVATED', pid: 4944 })
  releaseInstanceLock(lock)
})

test('archiveUnverifiedInstanceRuntime enforces cli.lock, rejects active/elevated instances, and archives only runtime metadata', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'crabot-archive-stale-')))
  t.after(() => {
    releaseInstanceLock(join(dir, INSTANCE_CONTROLLER_LOCK))
    releaseCliLock(join(dir, 'cli.lock'))
    rmSync(dir, { recursive: true, force: true })
  })
  const self = identity.inspectProcess(process.pid)
  const record = {
    schema_version: 2,
    instance_id: 'b'.repeat(64),
    generation: '22222222-2222-4222-8222-222222222222',
    data_dir: dir,
    install_root: dir,
    controller: { pid: 4944, parent: 1, owner: self.owner, started: '134100000000000000', executable: self.executable },
    mm: null,
    mm_port: 19000,
    control_transport: 'pipe',
  }
  writeFileSync(join(dir, 'instance-runtime.json'), JSON.stringify(record))
  writeFileSync(join(dir, 'mm.pid'), '4944')
  writeFileSync(join(dir, 'business-data.json'), '{"keep":true}')

  assert.throws(() => archiveUnverifiedInstanceRuntime(dir), { code: 'CRABOT_INSTANCE_UNVERIFIED' })
  const cliLock = await acquireCliLock(dir, 'test-archive')

  const inspect = identity.inspectProcess, birth = identity.inspectProcessBirth, boot = identity.getSystemBootIdentity
  t.after(() => {
    identity.inspectProcess = inspect
    identity.inspectProcessBirth = birth
    identity.getSystemBootIdentity = boot
  })
  const denied = Object.assign(new Error('Cannot inspect process identity (Windows error 5, pid 4944)'), { code: 'CRABOT_PROCESS_IDENTITY' })
  identity.inspectProcess = pid => pid === process.pid ? self : (() => { throw denied })()
  identity.inspectProcessBirth = () => ({ pid: 4944, owner: self.owner, started: record.controller.started })
  identity.getSystemBootIdentity = () => process.platform === 'darwin' ? '100:0' : '134000000000000000'
  assert.throws(() => archiveUnverifiedInstanceRuntime(dir), { code: 'CRABOT_INSTANCE_ELEVATED' })
  assert.equal(existsSync(join(dir, 'instance-runtime.json')), true)

  identity.inspectProcessBirth = () => { throw Object.assign(new Error('blocked'), { code: 'CRABOT_PROCESS_IDENTITY' }) }
  identity.getSystemBootIdentity = () => { throw Object.assign(new Error('blocked'), { code: 'CRABOT_PROCESS_IDENTITY' }) }
  const held = acquireInstanceLock(dir, 'controller', record.generation)
  assert.throws(() => archiveUnverifiedInstanceRuntime(dir), { code: 'CRABOT_INSTANCE_ELEVATED' })
  releaseInstanceLock(held)
  rmSync(join(dir, INSTANCE_CONTROLLER_LOCK))

  const result = archiveUnverifiedInstanceRuntime(dir)
  assert.equal(result.archived, true)
  assert.equal(existsSync(result.archivePath), true)
  assert.equal(existsSync(join(dir, 'instance-runtime.json')), false)
  assert.equal(existsSync(join(dir, 'mm.pid')), false)
  assert.equal(readFileSync(join(dir, 'business-data.json'), 'utf8'), '{"keep":true}')
  releaseCliLock(cliLock)
})

test('crabot start handles stale mm.pid reuse, CRABOT_INSTANCE_ELEVATED, and --ignore-stale-runtime', { timeout: 20_000 }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crabot-start-recovery-')))
  const data = join(root, 'data')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(data, { recursive: true })
  management.initializeDesktopManagement(data)
  mkdirSync(join(data, 'admin'), { recursive: true })
  writeFileSync(join(data, 'admin', 'mcp-servers.json'), JSON.stringify([
    { name: 'scrapling', is_builtin: true, transport: 'stdio', command: 'scrapling', args: ['mcp'], enabled: false },
  ]))
  const startScript = fileURLToPath(new URL('../../start.mjs', import.meta.url))
  const self = identity.inspectProcess(process.pid)
  const runStart = (scriptArgs, nodeArgs = []) => promisify(execFile)(
    process.execPath,
    [...nodeArgs, startScript, ...scriptArgs],
    {
      env: { ...process.env, HOME: root, USERPROFILE: root, DATA_DIR: data, CRABOT_PORT_OFFSET: '0', CRABOT_ADMIN_WEB_PORT: 'invalid' },
      timeout: 15_000,
    },
  ).then(
    out => ({ code: 0, stdout: out.stdout, stderr: out.stderr }),
    error => ({ code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }),
  )

  if (process.platform === 'darwin') {
    // Stale runtime + stale mm.pid pointing at PID 1 (kill(1,0) => EPERM, inspectProcess(1) => EPERM, birth != record)
    const staleRecord = {
      schema_version: 2,
      instance_id: 'c'.repeat(64),
      generation: '33333333-3333-4333-8333-333333333333',
      data_dir: data,
      install_root: root,
      controller: { pid: 1, parent: 0, owner: self.owner, started: '0:0', executable: self.executable },
      mm: null,
      mm_port: 19000,
      control_transport: 'pipe',
    }
    writeFileSync(join(data, 'instance-runtime.json'), JSON.stringify(staleRecord))
    writeFileSync(join(data, 'mm.pid'), '1')
    const pastSingleInstance = await runStart([])
    assert.notEqual(pastSingleInstance.code, 0)
    assert.doesNotMatch(pastSingleInstance.stderr, /already running/)
    assert.match(pastSingleInstance.stderr, /CRABOT_ADMIN_WEB_PORT|Invalid web port|port/i)
  }

  // Same-generation elevated PID 4944 -> CRABOT_INSTANCE_ELEVATED without ignore hint even with --ignore-stale-runtime
  const elevatedRecord = {
    schema_version: 2,
    instance_id: 'e'.repeat(64),
    generation: '55555555-5555-4555-8555-555555555555',
    data_dir: data,
    install_root: root,
    controller: { pid: 4944, parent: 1, owner: self.owner, started: 'elevated-gen-1', executable: self.executable },
    mm: null,
    mm_port: 19000,
    control_transport: 'pipe',
  }
  writeFileSync(join(data, 'instance-runtime.json'), JSON.stringify(elevatedRecord))
  const elevatedPreload = join(root, 'mock-elevated.cjs')
  writeFileSync(elevatedPreload, `
    const id = require(${JSON.stringify(fileURLToPath(new URL('../process-identity.cjs', import.meta.url)))});
    const orig = id.inspectProcess, origBirth = id.inspectProcessBirth;
    id.inspectProcess = pid => pid === 4944 ? (() => { throw Object.assign(new Error('Cannot inspect process identity (Windows error 5, pid 4944)'), { code: 'CRABOT_PROCESS_IDENTITY' }) })() : orig(pid);
    id.inspectProcessBirth = pid => pid === 4944 ? { pid: 4944, owner: ${JSON.stringify(self.owner)}, started: 'elevated-gen-1' } : origBirth(pid);
  `)
  const elevated = await runStart(['--ignore-stale-runtime'], ['--import', pathToFileURL(elevatedPreload).href])
  assert.notEqual(elevated.code, 0)
  assert.match(elevated.stderr, /高权限/)
  assert.doesNotMatch(elevated.stderr, /--ignore-stale-runtime/)
  assert.equal(existsSync(join(data, 'instance-runtime.json')), true)

  // Unreadable PID with double-probe failure -> hints --ignore-stale-runtime, and --ignore-stale-runtime archives it
  const unverifiedRecord = {
    schema_version: 2,
    instance_id: 'd'.repeat(64),
    generation: '44444444-4444-4444-8444-444444444444',
    data_dir: data,
    install_root: root,
    controller: { pid: 4944, parent: 1, owner: self.owner, started: 'unverifiable', executable: self.executable },
    mm: null,
    mm_port: 19000,
    control_transport: 'pipe',
  }
  writeFileSync(join(data, 'instance-runtime.json'), JSON.stringify(unverifiedRecord))
  writeFileSync(join(data, 'mm.pid'), '4944')
  const preload = join(root, 'mock-unreadable.cjs')
  writeFileSync(preload, `
    const id = require(${JSON.stringify(fileURLToPath(new URL('../process-identity.cjs', import.meta.url)))});
    const orig = id.inspectProcess;
    id.inspectProcess = pid => pid === 4944 ? (() => { throw Object.assign(new Error('denied'), { code: 'CRABOT_PROCESS_IDENTITY' }) })() : orig(pid);
    id.inspectProcessBirth = () => { throw Object.assign(new Error('blocked'), { code: 'CRABOT_PROCESS_IDENTITY' }) };
    id.getSystemBootIdentity = () => { throw Object.assign(new Error('blocked'), { code: 'CRABOT_PROCESS_IDENTITY' }) };
  `)
  const blocked = await runStart([], ['--import', pathToFileURL(preload).href])
  assert.notEqual(blocked.code, 0)
  assert.match(blocked.stderr, /--ignore-stale-runtime/)
  assert.equal(existsSync(join(data, 'instance-runtime.json')), true)

  const recovered = await runStart(['--ignore-stale-runtime'], ['--import', pathToFileURL(preload).href])
  assert.notEqual(recovered.code, 0) // stops at invalid CRABOT_ADMIN_WEB_PORT after recovery
  assert.match(recovered.stdout, /Archived unverified runtime record/)
  assert.equal(existsSync(join(data, 'instance-runtime.json')), false)
  assert.equal(existsSync(join(data, 'mm.pid')), false)
})
