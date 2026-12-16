import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { SystemExecutionTurnParams, SystemExecutionTurnResult } from 'crabot-shared/dist/system-execution-turn.js'
import ModuleManager, { type ModuleManagerOptions } from './index.js'

vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), spawn: vi.fn() }))

const turn: SystemExecutionTurnParams = { action: 'request', turn_id: 'a44de1d1-ed2e-442d-b859-20bd25ddd190' }
const waiting: SystemExecutionTurnResult = { state: 'waiting', turn_id: turn.turn_id, retry_after_ms: 500 }
const directories: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function fixture(authority?: ModuleManagerOptions['systemExecutionTurn']) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-mm-turn-'))
  directories.push(dir)
  const manager = new ModuleManager({ port: 19980, modules: [] }, dir, {
    transport: 'ipc', systemExecutionTurn: authority,
  }) as any
  const child = { pid: process.pid, connected: true, exitCode: null, signalCode: null }
  const native = require('../../scripts/lib/process-identity.cjs')
  const state = { child, rootPid: child.pid, moduleId: 'admin-web', runtimeId: 'original',
    reachedRunning: true, mcpIdentity: native.inspectProcess(child.pid) }
  manager.modules.set('admin-web', { module_type: 'admin', status: 'running', pid: child.pid })
  manager.processes.set('admin-web', child)
  manager.runtimePeers.set(child, {})
  manager.childStates.set(child, state)
  const request = { target: 19980, source: 'admin-web', method: 'system_execution_turn', params: turn }
  const call = (params: unknown = turn) => manager.dispatchRuntimeCall({ ...request, params }, undefined, child)
  return { manager, child, state, request, call }
}

it('requires the original direct child, selected authority and fixed target before consulting Root', async () => {
  const authority = vi.fn(async () => waiting)
  const f = fixture(authority)
  await expect(f.manager.dispatchRuntimeCall(f.request)).rejects.toHaveProperty('code', 'FORBIDDEN')
  await expect(f.manager.dispatchRuntimeCall(f.request, undefined, { ...f.child })).rejects.toHaveProperty('code', 'FORBIDDEN')
  await expect(f.manager.dispatchRuntimeCall({ ...f.request, target: 19981 }, undefined, f.child)).rejects.toHaveProperty('code', 'FORBIDDEN')
  await expect(f.call({ ...turn, owner: 'another-account' })).rejects.toHaveProperty('code', 'INVALID_PARAMS')
  f.state.mcpIdentity = { ...f.state.mcpIdentity, started: 'a prior birth' }
  await expect(f.call()).rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(authority).not.toHaveBeenCalled()
  vi.stubEnv('CRABOT_SYSTEM_EXECUTION_TURNS', '1')
  await expect(fixture().call()).rejects.toHaveProperty('code', 'FORBIDDEN')
})

it('rechecks the exact caller, bounds concurrent turn traffic and keeps management available', async () => {
  let resolve!: (result: SystemExecutionTurnResult) => void
  const authority = vi.fn(() => new Promise<SystemExecutionTurnResult>(r => { resolve = r }))
  const f = fixture(authority)
  const request = f.call()
  await expect(f.call()).rejects.toHaveProperty('code', 'SERVICE_UNAVAILABLE')
  expect(authority).toHaveBeenCalledOnce()
  f.manager.managementOnly = true
  await expect(f.manager.dispatchRuntimeCall({ ...f.request, method: 'get_execution_protection_status', params: {} },
    undefined, f.child)).resolves.toHaveProperty('state', 'unknown')
  resolve(waiting)
  await expect(request).rejects.toHaveProperty('code', 'EXECUTION_PROTECTION_UNAVAILABLE')
  const finish = { ...turn, action: 'finish' as const }
  const finished = f.call(finish)
  resolve({ state: 'finished', turn_id: turn.turn_id })
  await expect(finished).resolves.toStrictEqual({ state: 'finished', turn_id: turn.turn_id })
  f.manager.managementOnly = false
  const late = f.call()
  f.state.runtimeId = 'another-generation'
  resolve(waiting)
  await expect(late).rejects.toHaveProperty('code', 'FORBIDDEN')
})

it('deducts elapsed monotonic time and rejects expired, altered or malformed Root answers', async () => {
  let elapsed = 100
  vi.spyOn(performance, 'now').mockImplementation(() => elapsed)
  const grant = { state: 'ready' as const, turn_id: turn.turn_id, valid_for_ms: 20 }
  const authority = vi.fn(async () => { elapsed += 5.25; return grant })
  const f = fixture(authority)
  await expect(f.call()).resolves.toStrictEqual({ ...grant, valid_for_ms: 14 })
  authority.mockImplementationOnce(async () => { elapsed += 20; return grant })
  await expect(f.call()).rejects.toHaveProperty('code', 'SERVICE_UNAVAILABLE')
  authority.mockResolvedValueOnce({ ...grant, turn_id: 'a44de1d1-ed2e-442d-b859-20bd25ddd191' })
  await expect(f.call()).rejects.toHaveProperty('code', 'SERVICE_UNAVAILABLE')
  authority.mockImplementationOnce(async () => { throw new Error('private test detail') })
  await expect(f.call()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE', message: expect.not.stringContaining('private test detail') })
  authority.mockImplementationOnce(async () => { f.child.connected = false; return grant })
  await expect(f.call()).rejects.toHaveProperty('code', 'FORBIDDEN')
})

it('derives the child flag after environment overrides only for the bound fixed Admin', async () => {
  vi.stubEnv('CRABOT_SYSTEM_EXECUTION_TURNS', 'inherited')
  const captured: (string | undefined)[] = []
  vi.mocked(spawn).mockImplementation((_command: any, _args: any, options: any) => {
    const entries = Object.entries(options.env).filter(([key]) => key.toUpperCase() === 'CRABOT_SYSTEM_EXECUTION_TURNS')
    expect(entries.length).toBeLessThanOrEqual(1)
    captured.push(entries[0]?.[1] as string | undefined)
    throw new Error('end of test at spawn')
  })
  for (const [id, type, enabled, installed] of [
    ['admin-web', 'admin', true, false], ['admin-web', 'admin', false, false],
    ['channel-probe', 'channel', true, true], ['admin-web', 'channel', true, true],
  ] as const) {
    const { manager, child } = fixture(enabled ? async () => waiting : undefined)
    const runtime = { module_id: id, module_type: type, is_installed: installed, status: 'stopped',
      entry: 'node -e 0', env: { CRABOT_SYSTEM_EXECUTION_TURNS: '1', crabot_system_execution_turns: '1' },
      port: 19981, auto_restart: false }
    if (type === 'channel') {
      const cwd = path.join(manager.logsDir, 'registered-plugin')
      Object.assign(runtime, { cwd, entry: `node "${path.join(__dirname, 'channel-host.js')}"` })
      Object.assign(runtime.env, { CRABOT_MODULE_ID: id, CRABOT_CHANNEL_IMPLEMENTATION_ID: 'channel-telegram',
        CRABOT_CHANNEL_PLUGIN_PATH: path.join(cwd, 'dist/main.js') })
      expect(() => manager.systemChannelForStart(runtime)).toThrow()
      manager.rememberSelectedChannel(runtime, runtime, { runtimeChild: child })
    }
    manager.processes.clear()
    manager.modules.set(id, runtime)
    await expect(manager.startModuleProcess(id)).rejects.toThrow('end of test at spawn')
  }
  expect(captured).toEqual(['1', undefined, undefined, undefined])
})
