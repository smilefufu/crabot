import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ModuleManager from './index.js'
import { ExecutionAgentMcpRegistry } from './execution-agent-mcp-registry.js'

// These tests verify real MM finalize ordering; process-tree proof and domain backends are explicit doubles.
const fixtures: Array<{ mm: any; directory: string }> = []
afterEach(async () => {
  for (const f of fixtures.splice(0)) { f.mm.processes.clear();f.mm.modules.clear();await f.mm.stop();fs.rmSync(f.directory, { recursive: true, force: true }) }
  vi.restoreAllMocks()
})
function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-mm-mcp-owner-')), registry = new ExecutionAgentMcpRegistry(4)
  const mm = new ModuleManager({ modules: [], shutdown_timeout: 0.1 }, directory, { agentMcpDomains: registry }) as any
  fixtures.push({ mm, directory })
  const state: any = { moduleId: 'crabot-agent', runtimeId: 'original-child', child: {}, reachedRunning: true,
    rootExited: false, logStream: { end: vi.fn() }, resolveFinalized: vi.fn() }
  state.finalized = new Promise<void>(resolve => { state.resolveFinalized = resolve })
  const runtime = { module_id: 'crabot-agent', module_type: 'agent', status: 'running', auto_restart: true }
  mm.processes.set('crabot-agent', state.child);mm.modules.set('crabot-agent', runtime)
  mm.runtimeBearers.set('crabot-agent', { child: state.child, token: 'private-original-bearer', revoked: false })
  mm.publishEvent = vi.fn(async () => {});mm.scheduleAutomaticRestart = vi.fn(async () => {})
  mm.runtimeRegistry.removeRuntime = vi.fn(async () => {})
  const original = { revokeInput: vi.fn(), assertCurrent: vi.fn(async () => {}), stop: vi.fn(async () => {}), observeStopped: vi.fn(async () => false) }
  registry.register(state, 'default/local-service', original, () => {})
  return { mm, state, registry, original, runtime }
}

describe('MM original-Agent MCP lifecycle hooks', () => {
  it('revokes original input before awaiting Agent exit, stops only after exit proof, and restarts despite unknown MCP cleanup', async () => {
    const f = fixture();let exited!: () => void, stopSettled!: () => void
    f.mm.ensureChildTreeTerminated = vi.fn(() => new Promise<void>(resolve => { exited = resolve }))
    f.original.stop.mockImplementationOnce(() => new Promise<void>(resolve => { stopSettled = resolve }))
    const finalizing = f.mm.beginChildFinalize(f.state, 1, null)
    expect(f.mm.runtimeBearers.get('crabot-agent').revoked).toBe(true)
    expect(f.original.revokeInput).toHaveBeenCalledOnce();expect(f.original.stop).not.toHaveBeenCalled()
    expect(f.mm.scheduleAutomaticRestart).not.toHaveBeenCalled()
    exited();await finalizing
    expect(f.original.stop).toHaveBeenCalledOnce()
    expect(f.mm.scheduleAutomaticRestart).toHaveBeenCalledWith(f.runtime)
    expect(f.mm.runtimeRegistry.removeRuntime).toHaveBeenCalledWith('original-child')
    expect(() => f.registry.register({}, 'default/local-service', f.original, () => {})).toThrow()
    const independent = { ...f.original, stop: vi.fn(async () => {}) }
    f.registry.register({}, 'default/healthy-independent', independent, () => {})
    expect(independent.stop).not.toHaveBeenCalled()
    stopSettled();await f.registry.drain();expect(f.registry.size).toBe(2)
  })

  it('does not treat an unconfirmed Agent tree as exited or stop its domains', async () => {
    const f = fixture();f.mm.ensureChildTreeTerminated = vi.fn(async () => { throw new Error('original Agent tree unknown') })
    await expect(f.mm.beginChildFinalize(f.state, null, null)).rejects.toThrow('original Agent tree unknown')
    expect(f.original.revokeInput).toHaveBeenCalledOnce();expect(f.original.stop).not.toHaveBeenCalled()
    expect(f.mm.scheduleAutomaticRestart).not.toHaveBeenCalled();expect(f.registry.size).toBe(1)
    expect(f.mm.runtimeRegistry.removeRuntime).not.toHaveBeenCalled()
  })

  it('does not retire Agent-owned domains when an independent module exits', async () => {
    const f = fixture(), agent = f.state
    const state = { ...agent, moduleId: 'admin-web', runtimeId: 'admin-child', child: {}, reachedRunning: false, resolveFinalized: vi.fn() }
    f.mm.processes.set('admin-web', state.child);f.mm.modules.set('admin-web', { module_id: 'admin-web', module_type: 'admin', status: 'running' })
    f.mm.ensureChildTreeTerminated = vi.fn(async () => {})
    await f.mm.beginChildFinalize(state, 0, null)
    expect(f.original.revokeInput).not.toHaveBeenCalled();expect(f.original.stop).not.toHaveBeenCalled()
    expect(f.registry.size).toBe(1)
  })

  it('drains existing bounded MCP stop attempts on full MM shutdown without calling them stopped', async () => {
    const f = fixture();let stopSettled!: () => void
    f.original.stop.mockImplementationOnce(() => new Promise<void>(resolve => { stopSettled = resolve }))
    f.mm.ensureChildTreeTerminated = vi.fn(async () => {})
    await f.mm.beginChildFinalize(f.state, 0, null)
    let done = false
    const closing = f.mm.stop().then(() => { done = true })
    for (let n = 0; n < 10; n++) await Promise.resolve()
    expect(done).toBe(false);expect(f.original.stop).toHaveBeenCalledOnce()
    stopSettled();await closing
    expect(f.registry.size).toBe(1);expect(f.original.observeStopped).toHaveBeenCalledOnce()
  })
})
