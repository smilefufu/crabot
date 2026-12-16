import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'
import ModuleManager from './index.js'

// Real MM spawn, IPC and native child identity. The domain broker is an explicit double.
it.each([
  { method: 'agent_mcp', brokerOption: 'agentMcpBroker',
    params: { operation: 'cancel', preparation_id: 'a0000000-0000-4000-8000-000000000001' }, result: { cancelled: true } },
  { method: 'agent_worker_terminal', brokerOption: 'agentWorkerTerminalBroker',
    params: { operation: 'close', terminal_id: 'a0000000-0000-4000-8000-000000000001' }, result: { stopped: true } },
  { method: 'agent_user_external_worker', brokerOption: 'agentUserExternalWorker',
    params: { operation: 'close', session_id: 'a0000000-0000-4000-8000-000000000001' }, result: { stopped: true } },
  { method: 'agent_user_external_worker', brokerOption: 'agentUserExternalWorker', scenario: 'system',
    params: { operation: 'close', session_id: 'a0000000-0000-4000-8000-000000000001' }, result: { failed: true, code: 'FORBIDDEN' } },
  { method: 'agent_user_external_worker', brokerOption: 'agentUserExternalWorker', scenario: 'no-native-facility',
    params: { operation: 'close', session_id: 'a0000000-0000-4000-8000-000000000001' },
    result: { failed: true, code: 'NOT_READY', message: expect.stringContaining('进程树资源保护和退出回收。请查看管理后台的执行保护状态。') } },
  { method: 'agent_user_external_worker', brokerOption: 'agentUserExternalWorker', scenario: 'new-handle',
    params: { operation: 'open', worker_id: 'original-worker', incarnation_id: 'b0000000-0000-4000-8000-000000000001', impl: 'codex', source: { kind: 'spawn' } },
    result: { session_ref: 'fixed-provider-ref' } },
  { method: 'agent_user_external_worker', brokerOption: 'agentUserExternalWorker', scenario: 'wrong-handle',
    params: { operation: 'open', worker_id: 'original-worker', incarnation_id: 'b0000000-0000-4000-8000-000000000001', impl: 'codex', source: { kind: 'spawn' } },
    result: { failed: true, code: 'OUTCOME_UNKNOWN' } },
  { method: 'agent_managed_codex_session', brokerOption: 'agentManagedCodexBroker',
    params: { operation: 'close', session_id: 'a0000000-0000-4000-8000-000000000001' }, result: { stopped: true } },
])('binds $method to the original native Agent child and rejects old authorization after stop', async exchange => {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-real-mcp-ipc-'))
  const childEntry = path.join(data, 'fixture.mjs'), receipt = path.join(data, 'receipt.json')
  const shared = pathToFileURL(require.resolve('crabot-shared')).href
  await fs.writeFile(childEntry, `
    import { RpcClient } from ${JSON.stringify(shared)}
    import fs from 'node:fs'
    const timer=setInterval(()=>{},1000)
    try {
      const result=await new RpcClient().callSensitive(Number(process.env.CRABOT_MM_PORT),${JSON.stringify(exchange.method)},
        ${JSON.stringify(exchange.params)},'claimed-source-ignored',
        {authorizationBearer:process.env.CRABOT_CORE_AGENT_RUNTIME_BEARER,timeoutMs:3000})
      fs.writeFileSync(${JSON.stringify(receipt)},JSON.stringify(result))
    } catch(error) { fs.writeFileSync(${JSON.stringify(receipt)},JSON.stringify({failed:true,code:String(error.code??'unknown'),
      ...(${exchange.scenario === 'no-native-facility'} ? {message:error.message} : {})})) }
    process.on('SIGTERM',()=>{clearInterval(timer);process.exit(0)})
  `)
  let guard: (() => void) | undefined, owner: unknown, issuedSessionId: string | undefined
  const broker = { call: vi.fn(async (original: object, params: unknown, current: () => void, work: () => void, id?: string) => {
    owner = original;guard = current;current();work()
    expect(params).toEqual(exchange.params)
    if (exchange.scenario === 'new-handle' || exchange.scenario === 'wrong-handle') {
      expect(id).toMatch(/^[a-f0-9-]{36}$/);issuedSessionId = id
      return { session_id: exchange.scenario === 'new-handle' ? id : 'c0000000-0000-4000-8000-000000000001',
        session_ref: 'fixed-provider-ref' }
    }
    return exchange.result
  }), revokeDesktopPreparation: vi.fn(), revokeOwner: vi.fn(), drain: vi.fn(async () => {}) }
  const mm = new ModuleManager({ port: 19999, modules: [], shutdown_timeout: 0.2 }, data,
    { transport: 'ipc', [exchange.brokerOption]: exchange.scenario === 'no-native-facility' ? undefined : broker,
      ...(exchange.scenario === 'system' ? { observeExecutionProtection: vi.fn(), agentWorkerTerminalBroker: broker }
        : exchange.method === 'agent_user_external_worker' ? { observeUserSandboxProtection: vi.fn() } : {}) }) as any
  mm.modules.set('crabot-agent', { module_id: 'crabot-agent', module_type: 'agent',
    entry: `"${process.execPath}" "${childEntry}"`, cwd: data, env: {}, port: 19998,
    auto_start: false, auto_restart: false, skip_health_check: false, start_priority: 1, status: 'stopped' })
  try {
    await expect(mm.dispatchRuntimeCall({ target: 19999, method: exchange.method, params: exchange.params }))
      .rejects.toHaveProperty('code', 'FORBIDDEN')
    await mm.startModuleProcess('crabot-agent')
    await vi.waitFor(async () => {
      const message = JSON.parse(await fs.readFile(receipt, 'utf8'))
      expect(message).toEqual(exchange.scenario === 'new-handle' ? { ...exchange.result, session_id: issuedSessionId } : exchange.result)
    }, { timeout: 5000 })
    const child = mm.processes.get('crabot-agent'), state = mm.childStates.get(child)
    expect(state.mcpIdentity).toMatchObject({ pid: child.pid, parent: process.pid, executable: process.execPath })
    if (exchange.scenario === 'system' || exchange.scenario === 'no-native-facility') {
      expect(broker.call).not.toHaveBeenCalled()
      return
    }
    expect(owner).toBe(state);expect(broker.call).toHaveBeenCalledOnce();expect(() => guard!()).not.toThrow()
    if (exchange.scenario === 'new-handle') {
      const detached = new Promise<void>(resolve => child.once('disconnect', resolve))
      child.disconnect()
      await detached
      expect(child.exitCode).toBeNull()
      expect(child.signalCode).toBeNull()
      expect(state.finalizeStarted).toBe(false)
      expect(broker.revokeOwner).toHaveBeenCalledWith(state)
      expect(() => guard!()).toThrow()
    }
    await mm.stopModuleProcess('crabot-agent', 'shutdown')
    expect(() => guard!()).toThrow()
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
  } finally {
    await mm.stop();await fs.rm(data, { recursive: true, force: true })
  }
}, 10000)

it('keeps the personal external Worker control private to the original personal Core even with a facility injected', async () => {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-personal-control-mode-'))
  const facility = { call: vi.fn(), revokeOwner: vi.fn(), drain: vi.fn(async () => {}) }
  try {
    for (const observeExecutionProtection of [undefined, vi.fn()]) {
      const mm = new ModuleManager({ port: 19999, modules: [], shutdown_timeout: 0.2 }, data,
        { transport: 'ipc', agentUserExternalWorker: facility, observeUserSandboxProtection: vi.fn(), observeExecutionProtection }) as any
      try {
        const params = { operation: 'observe', session_id: 'a0000000-0000-4000-8000-000000000001' }
        await expect(mm.dispatchRuntimeCall({ target: 20001, method: 'agent_user_external_worker', source: 'crabot-agent', params }))
          .rejects.toHaveProperty('code', 'FORBIDDEN')
        await expect(mm.dispatchRuntimeCall({ target: 20001, method: 'verify_user_external_worker_source', source: 'module-manager', params: {} }))
          .rejects.toHaveProperty('code', 'FORBIDDEN')
        const fake = { moduleId: 'crabot-agent', pid: process.pid }
        await expect(mm.dispatchRuntimeCall({ target: 19999, method: 'agent_user_external_worker', source: 'crabot-agent',
          metadata: { authorizationBearer: 'test-only' }, params }, undefined, fake)).rejects.toHaveProperty('code', 'FORBIDDEN')
        expect(facility.call).not.toHaveBeenCalled()
      } finally { await mm.stop() }
    }
  } finally { await fs.rm(data, { recursive: true, force: true }) }
})
