import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import type { ExecutionProtectionStatus } from 'crabot-shared'
import ModuleManager from './index.js'
import { LinuxUserSandboxSettingAuthority } from './user-sandbox-setting-authority.js'
import { ExecutionAgentMcpBroker } from './execution-agent-mcp-broker.js'
import { ExecutionAgentMcpRegistry } from './execution-agent-mcp-registry.js'

const status: ExecutionProtectionStatus = {
  deployment_mode: 'system', state: 'not_ready', reason_codes: ['PRIOR_RUNTIME_UNSETTLED'],
  core_version: '1.0.0', observed_at: '2026-12-03T03:00:00.000Z',
}
const fixtures: Array<{ directory: string; manager: any }> = []
afterEach(async () => {
  for (const { directory, manager } of fixtures.splice(0)) {
    manager.processes.clear()
    manager.modules.clear()
    await manager.stop()
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

function fixture(assertExecutionReady?: () => Promise<void>) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-mm-protection-status-'))
  const observe = vi.fn(async () => status)
  const manager = new ModuleManager({ port: 19999, modules: [], shutdown_timeout: 0.1 }, directory, {
    transport: 'ipc', observeExecutionProtection: observe, assertExecutionReady,
  }) as any
  fixtures.push({ directory, manager })
  const child = { pid: process.pid, exitCode: null, signalCode: null }
  const state = { child, rootPid: child.pid, moduleId: 'admin-web', runtimeId: 'original', reachedRunning: true }
  manager.modules.set('admin-web', { module_type: 'admin', status: 'running', pid: child.pid })
  manager.processes.set('admin-web', child)
  manager.childStates.set(child, state)
  const request = { target: 19999, source: 'not-used-as-identity', method: 'get_execution_protection_status', params: {} }
  return { observe, manager, child, state, request, call: () => manager.dispatchRuntimeCall(request, undefined, child) }
}

it('reports a protection failure to the original Admin while its instance is in management-only mode', async () => {
  const f = fixture()
  f.manager.managementOnly = true
  await expect(f.call()).resolves.toEqual(status)
  expect(f.observe).toHaveBeenCalledOnce()
})

it('requires the directly bound child and accepts only an empty request', async () => {
  const f = fixture()
  await expect(f.manager.dispatchRuntimeCall(f.request)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  await expect(f.manager.dispatchRuntimeCall(f.request, undefined, { ...f.child })).rejects.toMatchObject({ code: 'FORBIDDEN' })
  f.request.params = { uid: 62002 }
  await expect(f.call()).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
  expect(f.observe).not.toHaveBeenCalled()
})

it('rechecks Chat protection only for the same direct Admin child', async () => {
  const verify = vi.fn(async () => {})
  const f = fixture(verify)
  const request = { ...f.request, method: 'verify_admin_chat_execution_ready' }
  const check = () => f.manager.dispatchRuntimeCall(request, undefined, f.child)
  await expect(f.manager.dispatchRuntimeCall(request, undefined, { ...f.child })).rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(verify).not.toHaveBeenCalled()
  await expect(check()).resolves.toEqual({ ready: true })
  verify.mockRejectedValueOnce(new Error('private Root detail'))
  await expect(check()).rejects.toMatchObject({ code: 'EXECUTION_PROTECTION_UNAVAILABLE', message: expect.not.stringContaining('private Root detail') })
  let finish!: () => void
  verify.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
  const pending = check()
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  f.state.runtimeId = 'replacement'
  finish()
  await expect(pending).rejects.toHaveProperty('code', 'FORBIDDEN')
})

it('keeps Chat unavailable in management-only mode and without an installed verifier', async () => {
  const f = fixture()
  const request = { ...f.request, method: 'verify_admin_chat_execution_ready' }
  const check = () => f.manager.dispatchRuntimeCall(request, undefined, f.child)
  await expect(check()).rejects.toHaveProperty('code', 'EXECUTION_PROTECTION_UNAVAILABLE')
  f.manager.allowDevelopmentAdminChat = true
  await expect(check()).resolves.toEqual({ ready: true })
  f.manager.managementOnly = true
  await expect(check()).rejects.toHaveProperty('code', 'EXECUTION_PROTECTION_UNAVAILABLE')
  await expect(f.call()).resolves.toEqual(status)
})

it('admits desktop RPC only from the original native Admin on its direct IPC', async () => {
  const f = fixture()
  const native = require('../../scripts/lib/process-identity.cjs')
  const call = vi.fn(async () => ({ state: 'idle' }))
  f.manager.managedDesktopAdmin = { call }
  f.manager.runtimePeers.set(f.child, {})
  Object.assign(f.state, { mcpIdentity: native.inspectProcess(process.pid) })
  const request = { target: 19999, source: 'admin-web', method: 'managed_desktop',
    params: { operation: 'status', session_id: 'a'.repeat(64) } }
  await expect(f.manager.dispatchRuntimeCall(request)).rejects.toHaveProperty('code', 'FORBIDDEN')
  await expect(f.manager.dispatchRuntimeCall(request, undefined, { ...f.child })).rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(call).not.toHaveBeenCalled()
  await expect(f.manager.dispatchRuntimeCall(request, undefined, f.child)).resolves.toEqual({ state: 'idle' })
  expect(call).toHaveBeenCalledOnce()
  Object.assign(f.state, { mcpIdentity: { ...native.inspectProcess(process.pid), pid: 1 } })
  await expect(f.manager.dispatchRuntimeCall(request, undefined, f.child)).rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(call).toHaveBeenCalledOnce()
})

it.each(['child', 'generation'])('withholds the result when Admin %s changes during the root query', async (changed) => {
  const f = fixture()
  let resolve!: (value: ExecutionProtectionStatus) => void
  f.observe.mockImplementation(() => new Promise(r => { resolve = r }))
  const pending = f.call()
  await vi.waitFor(() => expect(resolve).toBeTypeOf('function'))
  if (changed === 'child') f.manager.processes.set('admin-web', { ...f.child })
  else f.state.runtimeId = 'replacement'
  resolve(status)
  await expect(pending).rejects.toMatchObject({ code: 'FORBIDDEN' })
})

it('carries protection and desktop status through the actual registered Admin child IPC', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-admin-protection-ipc-'))
  const script = path.join(directory, 'admin.mjs'), receipt = path.join(directory, 'result.json')
  const shared = pathToFileURL(require.resolve('crabot-shared')).href
  fs.writeFileSync(script, `
    import { RpcClient } from ${JSON.stringify(shared)}
    import fs from 'node:fs'
    const rpc = new RpcClient()
    const timer = setInterval(() => {},1000)
    process.on('SIGTERM', () => { clearInterval(timer);process.exit(0) })
    try {
      await rpc.callModuleManager('register', { module_id:'admin-web', module_type:'admin', version:'1.0.0',
        protocol_version:'3.4.0', port:Number(process.env.Crabot_PORT), subscriptions:[] }, 'admin-web')
      const protection = await rpc.callModuleManagerSensitive('get_execution_protection_status', {}, 'admin-web')
      const chatReady = await rpc.callModuleManagerSensitive('verify_admin_chat_execution_ready', {}, 'admin-web')
      const desktop = await rpc.callModuleManagerSensitive('managed_desktop',
        { operation: 'status', session_id: 'a'.repeat(64) }, 'admin-web')
      fs.writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ protection, desktop, chatReady }))
    } catch (error) {
      fs.writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ code:error.code ?? 'error', message:error.message }))
    }
  `)
  const observe = vi.fn(async () => status)
  const definition = {
    module_id: 'admin-web', module_type: 'admin' as const, entry: `"${process.execPath}" "${script}"`, cwd: directory,
    auto_start: false, auto_restart: false, skip_health_check: false, start_priority: 1,
  }
  const broker = new ExecutionAgentMcpBroker(new ExecutionAgentMcpRegistry(1), () => {
    throw new Error('Read-only status must not start a domain')
  }, 1, 1)
  const mm = new ModuleManager({ port: 19999, modules: [definition], shutdown_timeout: 0.1 }, directory, {
    transport: 'ipc', observeExecutionProtection: observe, agentMcpBroker: broker, assertExecutionReady: async () => {},
  }) as any
  mm.modules.set('admin-web', { ...definition, status: 'stopped', port: mm.portAllocator.allocate('admin-web') })
  try {
    await mm.startModuleProcess('admin-web')
    await vi.waitFor(() => expect(JSON.parse(fs.readFileSync(receipt, 'utf8'))).toEqual({ protection: status, desktop: { state: 'idle' }, chatReady: { ready: true } }), { timeout: 5000 })
    expect(observe).toHaveBeenCalledOnce()
  } finally {
    await mm.stop()
    fs.rmSync(directory, { recursive: true, force: true })
  }
}, 10000)

it('rejects system settings changes, missing direct Admin identity and attempts to forward the setting action', async () => {
  const f = fixture()
  const request = { ...f.request, method: 'admin_user_sandbox_setting', params: { action: 'read' } }
  for (const child of [undefined, { ...f.child }, f.child]) {
    await expect(f.manager.dispatchRuntimeCall(request, undefined, child)).rejects.toHaveProperty('code', 'FORBIDDEN')
  }
  await expect(f.manager.dispatchRuntimeCall({ ...request, target: 20002 }, undefined, f.child)).rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(f.observe).not.toHaveBeenCalled()
})

it.skipIf(process.platform === 'win32')('writes and rereads the original settings file through the registered Admin child IPC', async () => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-setting-ipc-')))
  const script = path.join(directory, 'admin.mjs'), receipt = path.join(directory, 'result.json')
  const shared = pathToFileURL(require.resolve('crabot-shared')).href
  const binding = { installation_id: 'a0000000-0000-4000-8000-000000000001', owner_uid: process.getuid!(), machine_id: 'a'.repeat(32), data_dir: directory }
  fs.writeFileSync(script, `
    import { RpcClient, getProcessRpcPeer } from ${JSON.stringify(shared)}
    import { randomUUID, createHash } from 'node:crypto'
    import fs from 'node:fs'
    const rpc = new RpcClient(), bearer = 'fixture-' + randomUUID()
    const human = createHash('sha256').update(bearer).digest('hex')
    const replies = []
    let live
    getProcessRpcPeer().handle(async ({ method, params, metadata }) => {
      if (method === 'shutdown') { setImmediate(() => process.exit(0)); return {} }
      if (method !== 'verify_user_sandbox_human' || metadata?.authorizationBearer !== bearer
        || (params.challenge_id && params.challenge_id !== live)) throw Error('unexpected verification')
      replies.push(params.challenge_id ? 'live HTTP challenge' : 'human login')
      return { verified: true, human_session: human }
    })
    process.on('SIGTERM', () => process.exit(0))
    try {
      await rpc.callModuleManager('register', { module_id:'admin-web', module_type:'admin', version:'1.0.0',
        protocol_version:'3.4.0', port:Number(process.env.Crabot_PORT), subscriptions:[] }, 'admin-web')
      const call = params => rpc.callModuleManagerSensitive('admin_user_sandbox_setting', params, 'admin-web',
        { authorizationBearer: bearer, timeoutMs: 5000 })
      const before = await call({ action:'read' })
      live = randomUUID()
      const change = { challenge_id:live, expires_at:Date.now()+5000, installation_id:before.installation_id,
        owner:before.owner, admin_runtime_id:process.env.CRABOT_MODULE_RUNTIME_ID, human_session:human, desired_policy:'disabled', expected_revision:before.settings_revision }
      const unavailable = await call({ action:'confirm_disable',change }).then(() => 'unexpected success', error => error.code)
      fs.writeFileSync(${JSON.stringify(path.join(directory, 'fixture-native-available'))}, '')
      const confirmation = await call({ action:'confirm_disable',change })
      const saved = await call({ action:'save',change,confirmation })
      live = undefined
      const current = await call({ action:'read' })
      fs.writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ before: before.settings_revision,
        saved: saved.settings_revision, running: current.running_policy, desired: current.desired_policy, unavailable,
        freshLogin: replies.includes('human login'), freshChallenge: replies.includes('live HTTP challenge') }))
    } catch (error) { fs.writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ code:error.code || 'failed' })) }
  `)
  const definition = {
    module_id: 'admin-web', module_type: 'admin' as const, entry: `"${process.execPath}" "${script}"`, cwd: directory,
    auto_start: false, auto_restart: false, skip_health_check: false, start_priority: 1,
  }
  const authenticateOwner = vi.fn(async () => {})
  const mm = new ModuleManager({ port: 19999, modules: [definition], shutdown_timeout: 0.1 }, directory, {
    transport: 'ipc', observeUserSandboxProtection: async () => ({ ...status, deployment_mode: 'user', user_sandbox: {
      platform: 'linux', desired_policy: 'enabled', running_policy: 'enabled', settings_revision: 0,
      owner_verification: fs.existsSync(path.join(directory, 'fixture-native-available')) ? 'available' : 'unavailable' } }),
    createUserSandboxSettingAuthority: requireCurrent => new LinuxUserSandboxSettingAuthority(directory, binding, 'enabled', {
      assertOwner() {}, requireCurrent, authenticateOwner,
    }),
  }) as any
  mm.modules.set('admin-web', { ...definition, status: 'stopped', port: mm.portAllocator.allocate('admin-web') })
  try {
    await mm.startModuleProcess('admin-web')
    await vi.waitFor(() => expect(fs.existsSync(receipt)).toBe(true), { timeout: 7000 })
    expect(JSON.parse(fs.readFileSync(receipt, 'utf8'))).toEqual({
      before: 0, saved: 1, running: 'enabled', desired: 'disabled', unavailable: 'NOT_READY', freshLogin: true, freshChallenge: true,
    })
    expect(authenticateOwner).toHaveBeenCalledOnce()
    expect(JSON.parse(fs.readFileSync(path.join(directory, 'user-sandbox-setting.json'), 'utf8'))).toMatchObject({
      desired_policy: 'disabled', settings_revision: 1 })
  } finally { await mm.stop(); fs.rmSync(directory, { recursive: true, force: true }) }
}, 12_000)

it.each(['admin-web', 'crabot-agent'] as const)('binds MCP status IPC to the original Admin and Agent through %s replacement', async changed => {
  const f = fixture(), adminPeer = {}, agentPeer = { call: vi.fn() }
  const agent = { pid: process.pid, exitCode: null, signalCode: null }
  f.manager.runtimePeers.set(f.child, adminPeer)
  f.manager.modules.set('crabot-agent', { module_id: 'crabot-agent', module_type: 'agent', status: 'running', port: 20001, pid: agent.pid })
  f.manager.processes.set('crabot-agent', agent)
  const state = { child: agent, rootPid: agent.pid, moduleId: 'crabot-agent', runtimeId: 'agent-original', reachedRunning: true }
  f.manager.childStates.set(agent, state)
  f.manager.runtimePeers.set(agent, agentPeer)
  const request = { target: 20001, source: 'admin-web', method: 'get_mcp_call_admission_status', params: {} }
  await expect(f.manager.dispatchRuntimeCall(request)).rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(agentPeer.call).not.toHaveBeenCalled()
  agentPeer.call.mockResolvedValueOnce({ config_revision: 7, paused_server_names: ['git'] })
  await expect(f.manager.dispatchRuntimeCall(request, undefined, f.child)).resolves.toEqual({
    config_revision: 7, paused_server_names: ['git'],
  })

  let finish!: (value: unknown) => void
  agentPeer.call.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const pending = f.manager.dispatchRuntimeCall(request, undefined, f.child)
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  f.manager.processes.set(changed, { ...f.manager.processes.get(changed) })
  finish({ config_revision: 7, paused_server_names: ['git'] })
  await expect(pending).rejects.toHaveProperty('code', 'FORBIDDEN')
})

it('only gives the verified local pipe the user-mode policy and leaves Admin IPC separate', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-local-user-sandbox-'))
  const observeSystem = vi.fn(async () => status)
  const userStatus = {
    ...status, deployment_mode: 'user', reason_codes: [],
    user_sandbox: { platform: 'darwin', desired_policy: 'enabled', running_policy: 'disabled', settings_revision: 2, owner_verification: 'available' },
  } as const
  const observeUser = vi.fn(async () => ({ ...userStatus, reason_codes: [] }))
  const manager = new ModuleManager({ port: 19999, modules: [] }, directory, {
    transport: 'ipc', observeExecutionProtection: observeSystem, observeUserSandboxProtection: observeUser,
  }) as any
  fixtures.push({ directory, manager })
  await manager.start()
  const control = require('../../scripts/lib/runtime-control.cjs')
  const request = { target: 19999, source: 'untrusted', method: 'get_local_user_sandbox_status', params: {} }
  await expect(manager.dispatchRuntimeCall(request, undefined, { pid: process.pid })).rejects.toHaveProperty('code', 'FORBIDDEN')
  await expect(control.callRuntimeControl(directory, { ...request, target: 20001 })).rejects.toHaveProperty('code', 'FORBIDDEN')
  await expect(control.callRuntimeControl(directory, { ...request, params: { uid: 1 } })).rejects.toHaveProperty('code', 'INVALID_PARAMS')
  await expect(control.callRuntimeControl(directory, { ...request, method: 'get_execution_protection_status' })).rejects.toHaveProperty('code', 'FORBIDDEN')
  await expect(control.callRuntimeControl(directory, request)).resolves.toEqual(userStatus)
  expect(observeUser).toHaveBeenCalledOnce()
  expect(observeSystem).not.toHaveBeenCalled()
}, 10_000)

it('does not consult the system backend for a local user status query', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-local-system-sandbox-'))
  const observe = vi.fn(async () => status)
  const manager = new ModuleManager({ port: 19999, modules: [] }, directory, {
    transport: 'ipc', observeExecutionProtection: observe,
  })
  fixtures.push({ directory, manager })
  await manager.start()
  const control = require('../../scripts/lib/runtime-control.cjs')
  await expect(control.callRuntimeControl(directory, {
    target: 19999, source: 'untrusted', method: 'get_local_user_sandbox_status', params: {},
  })).resolves.toBeNull()
  expect(observe).not.toHaveBeenCalled()
}, 10_000)
