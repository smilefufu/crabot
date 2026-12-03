import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import type { ExecutionProtectionStatus } from 'crabot-shared'
import ModuleManager from './index.js'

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

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-mm-protection-status-'))
  const observe = vi.fn(async () => status)
  const manager = new ModuleManager({ port: 19999, modules: [], shutdown_timeout: 0.1 }, directory, {
    transport: 'ipc', observeExecutionProtection: observe,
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

it('carries a protection observation through the actual registered Admin child IPC', async () => {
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
      const result = await rpc.callModuleManagerSensitive('get_execution_protection_status', {}, 'admin-web')
      fs.writeFileSync(${JSON.stringify(receipt)}, JSON.stringify(result))
    } catch (error) {
      fs.writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ code:error.code ?? 'error', message:error.message }))
    }
  `)
  const observe = vi.fn(async () => status)
  const definition = {
    module_id: 'admin-web', module_type: 'admin' as const, entry: `"${process.execPath}" "${script}"`, cwd: directory,
    auto_start: false, auto_restart: false, skip_health_check: false, start_priority: 1,
  }
  const mm = new ModuleManager({ port: 19999, modules: [definition], shutdown_timeout: 0.1 }, directory, {
    transport: 'ipc', observeExecutionProtection: observe,
  }) as any
  mm.modules.set('admin-web', { ...definition, status: 'stopped', port: mm.portAllocator.allocate('admin-web') })
  try {
    await mm.startModuleProcess('admin-web')
    await vi.waitFor(() => expect(JSON.parse(fs.readFileSync(receipt, 'utf8'))).toEqual(status), { timeout: 5000 })
    expect(observe).toHaveBeenCalledOnce()
  } finally {
    await mm.stop()
    fs.rmSync(directory, { recursive: true, force: true })
  }
}, 10000)
