import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { test as nodeTest } from 'node:test'
import fs, { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const test = process.platform === 'win32' ? nodeTest.skip : nodeTest

// Use the production selection, readiness and generation checks with synthetic OS and Root observations.
async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'crabot-personal-command-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const lib = join(dir, 'scripts/lib')
  mkdirSync(lib, { recursive: true })
  mkdirSync(join(dir, 'crabot-core/dist'), { recursive: true })
  const uid = 1010, data = '/home/test/data', id = 'e'.repeat(64)
  const instance = createHash('sha256').update(uid + '\0' + data).digest('hex')
  const payload = '/opt/crabot-user-sandbox', core = payload + '/releases/' + id
  const source = join(dir, 'app/releases', id)
  const controller = { pid: 15, parent: 1, owner: String(uid), started: 'a', executable: core + '/.product-runtime/node/bin/node' }
  const mm = { ...controller, pid: 16, parent: 15, started: 'b' }
  const idle = { uid, instance_id: instance, phase: 'idle', work_settled: true, startup_id: null, controller: null }
  const record = { schema_version: 2, control_transport: 'pipe', controller, mm, mm_port: 19000, web_port: 3010,
    generation: randomUUID(), instance_id: instance, data_dir: data, install_root: core }
  const state = { source, core, id, data, calls: [], record, running: false, remote: idle, processes: { 15: controller, 16: mm }, closed: 0,
    binding: data, selected: id, probe: null, isSystem: false, rootChecks: [] }
  state.activate = () => {
    state.running = true
    state.remote = { ...idle, phase: 'running', controller, startup_id: randomUUID() }
    return state.remote
  }
  state.call = async cmd => {
    state.calls.push(cmd)
    if (cmd.method === 'get_core') return state.remote
    if (cmd.method === 'start_core') {
      state.activate()
      if (state.drop) throw Object.assign(new Error('sensitive content'), { code: 'OUTCOME_UNKNOWN' })
      return state.remote
    }
    assert.equal(cmd.method, 'stop_core')
    if (state.running) assert.equal(cmd.startup_id, state.remote.startup_id)
    state.remote = idle; state.running = false
    return idle
  }
  t.mock.method(process, 'getuid', () => uid)
  t.mock.method(process, 'geteuid', () => uid)
  const saved = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'linux' })
  t.after(() => Object.defineProperty(process, 'platform', saved))
  const previousOffset = process.env.CRABOT_PORT_OFFSET
  process.env.CRABOT_PORT_OFFSET = '0'
  t.after(() => { if (previousOffset === undefined) delete process.env.CRABOT_PORT_OFFSET; else process.env.CRABOT_PORT_OFFSET = previousOffset })
  globalThis.personalFixture = state
  t.after(() => { delete globalThis.personalFixture })
  const write = (file, src) => writeFileSync(join(lib, file), 'const f=globalThis.personalFixture;\n' + src)
  copyFileSync(new URL('../linux-user-lifecycle.mjs', import.meta.url), join(lib, 'linux-user-lifecycle.mjs'))
  write('cli-location.cjs', `module.exports={assertSelectedCli:root=>root===f.source
    ? {root:'/home/test/app',coreRoot:root,id:f.id,scope:'user'}
    : {root:'/opt/crabot-user-sandbox',coreRoot:root,id:f.selected,scope:'user'}}`)
  write('system-host-execution.cjs', 'module.exports={requiresManagedSystemExecution:()=>f.isSystem}')
  write('ubuntu-app-binding.cjs', 'module.exports={ubuntuAppForCore:()=>null}')
  write('desktop-management.cjs', `module.exports={requireExistingDataRoot:x=>x,ensurePrivateDataRoot:x=>x,readDesktopManagement:()=>null,
    initializeDesktopManagement:()=>{ f.initializedWithLock=f.writer }}`)
  write('core-release.mjs', 'export const readInstalledCoreRelease=async()=>({inventory_sha256:f.id})')
  write('root-protected-path.mjs', 'export const verifyRootOwnedPath=name=>{f.rootChecks.push(name);f.checkRoot?.(name)}')
  write('standalone-cli-install.mjs', 'export const readStandaloneCliBinding=async()=>({data_dir:f.binding})')
  write('instance-runtime.mjs', `export const inspectInstance=()=>f.running ? {state:'running',record:f.record}:{state:'stopped',record:null}
    export const identity={inspectProcess:pid=>f.processes[pid],sameProcess:(a,b)=>!!b&&a.pid===b.pid&&a.started===b.started}`)
  write('mm-probe.mjs', 'export const probeHealthStatus=async(port,_,opts)=>{f.probe={port,...opts};return "healthy"}')
  write('cli-lock.mjs', `export const acquireCliLock=async dir=>{f.locked=dir;return dir},hasInheritedCliLock=()=>false,
    cliLockToken=()=>undefined,
    acquireStartupLock=async()=>{f.writer='writer';return f.writer},
    releaseCliLock=key=>{if(key===f.locked) f.locked=null; if(key===f.writer) f.writer=null}`)
  write('../../crabot-core/dist/execution-startup-client.js', `export const connectExecutionStartup=async()=>({call:f.call,close:()=>f.closed++})`)
  writeFileSync(join(dir,'package.json'), '{"type":"module"}')
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:3010/api/auth/me')
    assert.equal(options.redirect, 'error')
    state.duringProbe?.()
    return { status: 401, json: async () => ({ error: 'Unauthorized' }) }
  })
  const { linuxUserLifecycle } = await import(pathToFileURL(join(lib, 'linux-user-lifecycle.mjs')))
  state.open = () => linuxUserLifecycle(source, data)
  state.prepareReadback = async () => {
    const lstat = fs.lstatSync
    t.mock.method(fs, 'lstatSync', (file, ...args) => file === payload ? {} : lstat(file, ...args))
    copyFileSync(new URL('../user-sandbox-readback.mjs', import.meta.url), join(lib, 'user-sandbox-readback.mjs'))
    mkdirSync(join(dir, 'crabot-shared/dist'), { recursive: true })
    write('../../crabot-shared/dist/execution-protection-status.js', 'export const isExecutionProtectionStatus=()=>true')
    write('runtime-control.cjs', `module.exports={openRuntimeControl:async()=>({
      call:async()=>{f.reads++;f.duringRead?.();return {deployment_mode:'user'}},close(){} })}`)
    const { readLocalUserSandboxStatus } = await import(pathToFileURL(join(lib, 'user-sandbox-readback.mjs')))
    return () => readLocalUserSandboxStatus(data, record.generation, source)
  }
  state.desktop = async () => {
    const desktop = join(dir, 'scripts/desktop')
    mkdirSync(desktop)
    mkdirSync(source, { recursive: true })
    writeFileSync(join(source, 'core-release.json'), '{}')
    copyFileSync(new URL('../../desktop/start-core.mjs', import.meta.url), join(desktop, 'start-core.mjs'))
    write('mode.mjs', 'export const detectMode=()=>"user"')
    write('version-maintenance.mjs', 'export const assertVersionMaintenanceAllowsStart=()=>{}')
    mkdirSync(join(source, 'crabot-core/dist'), { recursive: true })
    for (const entry of ['orphan-recovery-preflight.js', 'main.js']) writeFileSync(join(source, 'crabot-core/dist', entry), '')
    write('core-preparation.mjs', `export const prepareCoreEnvironment=opts=>{
      f.prepared=opts;return {env:{},runtime:{executables:{node:process.execPath}},managed:true}
    },applyStartupMigrations=()=>f.steps.push('migrate')`)
    write('web-port.mjs', 'export const resolveWebPort=({defaultPort})=>({port:defaultPort}),isLoopbackListenHost=()=>true')
    write('core-preflight.mjs', 'export const runCorePreflight=()=>{f.steps.push("preflight");return {exitCode:0}}')
    write('background-core.mjs', `export const launchBackgroundCore=opts=>{
      f.steps.push('launch'); f.launched={...opts,lock:f.writer}; return {ready:true}
    }`)
    const { startDesktopCore } = await import(pathToFileURL(join(desktop, 'start-core.mjs')))
    return startDesktopCore({ root: source, dataDir: data, source: {} })
  }
  return state
}

test('the sandbox indicator follows the selected Root copy only, without an extra service request', async t => {
  const f = await fixture(t)
  await (await f.open()).start()
  const read = await f.prepareReadback()
  const calls = f.calls.length
  f.reads = 0
  assert.deepEqual(await read(), { deployment_mode: 'user' })
  f.record.install_root = f.source
  assert.equal(await read(), null)
  f.record.install_root = f.core
  f.selected = 'a'.repeat(64)
  assert.equal(await read(), null)
  assert.equal(f.reads, 1)
  f.selected = f.id
  f.duringRead = () => { f.record = { ...f.record, install_root: f.source } }
  assert.equal(await read(), null)
  assert.equal(f.reads, 2)
  assert.equal(f.calls.length, calls)
})

test('personal start waits for the real MM and web and stops only the acknowledged startup', async t => {
  const f = await fixture(t), client = await f.open()
  const started = await client.start()
  assert.equal(started.record.generation, f.record.generation)
  assert.notEqual(started.startupId, f.record.generation)
  assert.deepEqual(f.probe, { port: 19000, dataDir: f.data, expectedServer: f.record.mm })
  assert.equal((await client.current()).startupId, started.startupId)
  await client.stop(started.startupId)
  assert.equal(f.running, false)
  assert.deepEqual(f.calls.filter(c=>c.method!=='get_core'), [
    {method:'start_core',uid:1010}, {method:'stop_core',uid:1010,startup_id:started.startupId}])
  assert.ok(f.rootChecks.includes(f.core))
  assert.ok(f.closed > 0)
})

test('a management-only startup checks the original web session without claiming work settlement', async t => {
  const f = await fixture(t), client = await f.open()
  f.remote.work_settled = false
  const started = await client.start()
  assert.equal(started.state, 'running')
  assert.equal(f.remote.work_settled, false)
  assert.deepEqual(f.probe, { port: 19000, dataDir: f.data, expectedServer: f.record.mm })
  assert.deepEqual(f.calls.filter(c => c.method !== 'get_core'), [{ method: 'start_core', uid: 1010 }])
})

test('foreground stop after restart cannot stop the replacement', async t => {
  const f = await fixture(t), client = await f.open()
  const old = f.activate()
  f.activate()
  await assert.rejects(client.stop(old.startup_id), { code: 'CRABOT_INSTANCE_CHANGED' })
  assert.deepEqual(f.calls.map(c=>c.method), ['get_core'])
  assert.equal(f.running, true)
})

test('a lost start reply never falls back to direct launch, resubmits or leaks transport text', async t => {
  const f = await fixture(t), client = await f.open()
  f.drop = true
  await assert.rejects(client.start(), error => error.message.includes('crabot status') && !error.message.includes('sensitive'))
  assert.deepEqual(f.calls.map(c=>c.method), ['get_core','start_core'])
  assert.equal(f.running, true)
})

test('a missing protected release explains the repair before contacting Root and preserves the OS error', async t => {
  const f = await fixture(t)
  const missing = join(f.source, 'core-release.json')
  f.checkRoot = name => {
    if (name === join(f.core, 'core-release.json')) fs.lstatSync(missing)
  }
  await assert.rejects(f.open(), {
    code: 'ENOENT', path: missing, message: /个人沙盒.*管理员.*同版本.*crabot status/,
  })
  assert.deepEqual(f.calls, [])
  f.checkRoot = undefined
  const client = await f.open()
  assert.equal((await client.current()).state, 'stopped')
  assert.deepEqual(f.calls.map(call => call.method), ['get_core'])
})

test('wrong data binding, protected selection or effective identity fails before contacting Root', async t => {
  const f = await fixture(t)
  f.binding = '/other'
  await assert.rejects(f.open())
  f.binding = f.data; f.selected = 'f'.repeat(64)
  await assert.rejects(f.open())
  f.selected = f.id
  const client = await f.open()
  process.geteuid.mock.mockImplementation(() => 1011)
  await assert.rejects(client.start())
  assert.equal(f.calls.length, 0)
})

test('wrong Root identity or occupied instance rejects before start', async t => {
  const f = await fixture(t), client = await f.open()
  f.remote = { ...f.remote, instance_id: '0'.repeat(64) }
  await assert.rejects(client.start())
  f.activate()
  await assert.rejects(client.start())
  assert.ok(f.calls.every(c=>c.method==='get_core'))
})

test('failed readiness proof on a changed child or new Root generation leaves the replacement alone', async t => {
  const f = await fixture(t), client = await f.open()
  f.duringProbe = () => f.activate()
  await assert.rejects(client.start())
  assert.equal(f.running, true)
  f.processes[16] = { ...f.record.mm, started:'other' }
  await assert.rejects(client.current())
  assert.ok(!f.calls.some(c=>c.method==='stop_core'))
})

test('local runtime from another installation is not accepted as a managed Core', async t => {
  const f = await fixture(t), client = await f.open()
  f.activate()
  f.record.install_root = f.source
  await assert.rejects(client.current())
  await assert.rejects(client.stop())
  assert.ok(f.calls.every(c=>c.method==='get_core'))
})

test('a terminal interrupt releases the operation lock and targets its original startup', async t => {
  const f = await fixture(t), client = await f.open()
  const original = process.listeners('SIGINT')
  let generation
  await client.foreground(await client.lock('start'), async record => {
    assert.equal(f.locked, null)
    assert.equal(record.generation, f.record.generation)
    generation = f.remote.startup_id
    process.listeners('SIGINT').find(fn => !original.includes(fn))()
  })
  assert.equal(f.locked, null)
  assert.equal(f.running, false)
  assert.equal(f.calls.find(c => c.method === 'stop_core').startup_id, generation)
  assert.deepEqual(process.listeners('SIGINT'), original)
})

test('an interrupt during dispatch only cleans the acknowledged original and never submits twice', async t => {
  const f = await fixture(t), client = await f.open(), dispatch = f.call
  const original = process.listeners('SIGTERM')
  f.call = async cmd => {
    if (cmd.method === 'start_core') process.listeners('SIGTERM').find(fn => !original.includes(fn))()
    return dispatch(cmd)
  }
  await client.foreground(await client.lock('start'), () => assert.fail('not ready'))
  assert.deepEqual(f.calls.map(c => c.method), ['get_core', 'start_core', 'get_core', 'stop_core'])
  assert.equal(f.running, false)
  assert.equal(f.locked, null)
  assert.deepEqual(process.listeners('SIGTERM'), original)
})

test('an old foreground terminal closing after a replacement never submits a stop for it', async t => {
  const f = await fixture(t), client = await f.open()
  const original = process.listeners('SIGINT')
  await assert.rejects(client.foreground(await client.lock('start'), () => {
    f.activate()
    process.listeners('SIGINT').find(fn => !original.includes(fn))()
  }), { code: 'CRABOT_INSTANCE_CHANGED' })
  assert.equal(f.running, true)
  assert.ok(!f.calls.some(c => c.method === 'stop_core'))
  assert.equal(f.locked, null)
})

test('an unsettled idle owner uses an exact idle cleanup without claiming a replacement', async t => {
  const f = await fixture(t), client = await f.open()
  f.remote = { ...f.remote, work_settled: false }
  await client.stop()
  assert.deepEqual(f.calls.map(c => c.method), ['get_core', 'stop_core'])
  assert.match(f.calls[1].startup_id, /^[0-9a-f-]{36}$/)
})

test('an idle desktop observation never authorizes stopping a later start', async t => {
  const f = await fixture(t), client = await f.open()
  const original = await client.current()
  f.activate()
  await assert.rejects(client.stop(original.startupId), { code: 'CRABOT_INSTANCE_CHANGED' })
  assert.equal(f.running, true)
  assert.ok(f.calls.every(c => c.method === 'get_core'))
})

test('personal desktop starts the selected local Core under the data lock without a Root request', async t => {
  const f = await fixture(t)
  f.steps = []
  assert.deepEqual(await f.desktop(), { ready: true })
  assert.equal(f.initializedWithLock, 'writer')
  assert.equal(f.prepared.source.CRABOT_PRODUCT_REQUIRED, '1')
  assert.deepEqual(f.steps, ['preflight', 'migrate', 'launch'])
  assert.equal(f.launched.root, f.source)
  assert.equal(f.launched.dataDir, f.data)
  assert.equal(f.launched.webPort, 3000)
  assert.equal(f.launched.lock, 'writer')
  assert.equal(f.writer, null)
  assert.deepEqual(f.calls, [])
})
