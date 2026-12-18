import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { UnifiedAgent } from '../../src/unified-agent.js'
import { WorkerOperationStore } from '../../src/workers/operations/store.js'
import type { UnifiedAgentConfig } from '../../src/types.js'
import * as protection from '../../src/engine/execution-protection.js'

function config(): UnifiedAgentConfig {
  return {
    module_id: 'worker-install-test-agent', module_type: 'agent', version: '0.1.0', protocol_version: '3.6.0', port: 19999,
    orchestration: { front_context_recent_messages_window_hours: 1, front_context_recent_messages_max_cap: 1, front_context_short_term_memory_window_hours: 1, front_context_short_term_memory_max_cap: 1, worker_recent_messages_window_hours: 1, worker_recent_messages_max_cap: 1, worker_short_term_memory_window_hours: 1, worker_short_term_memory_max_cap: 1, worker_long_term_memory_limit: 1, front_agent_timeout: 1, session_state_ttl: 1, worker_config_refresh_interval: 1, front_agent_queue_max_length: 1, front_agent_queue_timeout: 1 },
    agent_config: { instance_id: 'worker-install-test-agent', roles: [], system_prompt: 'test', model_config: {} },
  }
}

function installParams(operationId = 'op-install', installProfile: 'latest' | 'fallback' = 'latest') {
  return {
    impl: 'codex' as const,
    operation_id: operationId,
    assertion: 'one-time-assertion',
    install_profile: installProfile,
    expected: { action: 'install', operation_id: operationId, impl: 'codex', mode: 'install', policy_revision: 1, install_profile: installProfile },
  }
}

describe('UnifiedAgent install_worker_implementation', () => {
  let dataDir: string
  let agent: any
  let operations: WorkerOperationStore

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-worker-install-operation-'))
    operations = new WorkerOperationStore(dataDir)
    await operations.load()
    agent = new UnifiedAgent(config()) as any
    agent.adminPort = 19998
    agent.workerOperationStore = operations
    agent.activationRegistry = {
      refreshImpl: vi.fn().mockResolvedValue({ installed: false }),
      refresh: vi.fn().mockResolvedValue(undefined),
    }
    agent.userLevelInstaller = {
      install: vi.fn().mockResolvedValue({ impl: 'codex', version: '0.1.2', binaryPath: '/home/test/.local/bin/codex' }),
      cancelInFlight: vi.fn(),
    }
    agent.rpcClient = { callSensitive: vi.fn().mockResolvedValue({ consumed: true }) }
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await fs.rm(dataDir, { recursive: true, force: true })
  })

  it.each(['codex', 'claude-code'] as const)('rejects system %s install and verification before authorization consumption or reservation', async impl => {
    vi.spyOn(protection, 'requiresManagedSystemExecution').mockReturnValue(true)
    const host = vi.spyOn(protection, 'assertHostExecutionAllowed').mockImplementation(() => {})
    const install = installParams()
    await expect(agent.handleInstallWorkerImplementation({ ...install, impl, expected: { ...install.expected, impl } })).rejects.toThrow(/system mode/)
    await expect(agent.handleVerifyWorkerImplementation({
      impl, operation_id: 'op-verify', assertion: 'one-time-assertion',
      expected: { action: 'verify', impl, operation_id: 'op-verify' },
    })).rejects.toThrow(/system mode/)
    expect(host).not.toHaveBeenCalled()
    expect(agent.rpcClient.callSensitive).not.toHaveBeenCalled()
    expect(agent.userLevelInstaller.install).not.toHaveBeenCalled()
    expect(operations.get('op-install')).toBeUndefined()
    expect(operations.get('op-verify')).toBeUndefined()
    expect(agent.activationRegistry.refresh).not.toHaveBeenCalled()
  })

  it.each(['system', 'unverifiable'] as const)('does not inherit historical executor qualification or run detect in %s deployment', async mode => {
    vi.spyOn(protection, 'requiresManagedSystemExecution').mockImplementation(() => {
      if (mode === 'unverifiable') throw Error('private invalid installation')
      return true
    })
    const detect = vi.fn(async () => ({ installed: true, activated: true, version: 'old-version' }))
    const original = { transaction_id: 'old-transaction', state: 'committed', observation: { codex: { installed: true, activated: true, version: 'old-version' } } }
    agent.grandfatherBootstrapStore = {
      currentTransaction: original,
      recordInspection: vi.fn(async () => original), commit: vi.fn(),
    }
    agent.managerStack = { adapters: new Map([['codex', { detect }], ['claude-code', { detect }]]) }
    expect(await agent.handleInspectWorkerBootstrap({ transaction_id: 'old-transaction' })).toEqual({ observation: {} })
    expect(agent.grandfatherBootstrapStore.recordInspection).not.toHaveBeenCalled()
    expect(detect).not.toHaveBeenCalled()
    expect(agent.grandfatherBootstrapStore.currentTransaction).toBe(original)
    agent.grandfatherBootstrapStore.currentTransaction = { ...original, state: 'inspected' }
    agent.activationRegistry.isInitialized = () => true
    agent.activationRegistry.listStatus = () => [{ policy_revision: 1 }]
    await expect(agent.handleCommitWorkerBootstrap({ transaction_id: 'old-transaction', policy_revision: 1, grandfather_impls: ['codex'] })).rejects.toThrow(/system mode|部署模式/)
    expect(agent.grandfatherBootstrapStore.commit).not.toHaveBeenCalled()
    expect(detect).not.toHaveBeenCalled()
  })

  it('核销精确 install assertion 后安装、刷新 activation registry 并收口 operation', async () => {
    await expect(agent.handleInstallWorkerImplementation(installParams())).resolves.toEqual({
      operation_id: 'op-install', state: 'completed', version: '0.1.2',
    })

    expect(agent.rpcClient.callSensitive).toHaveBeenCalledWith(
      19998,
      'consume_worker_operation_assertion',
      { assertion: 'one-time-assertion', expected: installParams().expected },
      'worker-install-test-agent',
      expect.any(Object),
    )
    expect(agent.userLevelInstaller.install).toHaveBeenCalledWith('codex', 'latest')
    expect(agent.activationRegistry.refresh).toHaveBeenCalledOnce()
    expect(operations.get('op-install')).toMatchObject({ kind: 'install', state: 'completed', impl: 'codex', install_profile: 'latest' })
  })

  it('在核销前拒绝 action、mode、revision 或 profile 绑定错误', async () => {
    const params = installParams()
    params.expected.mode = 'existing_host'
    await expect(agent.handleInstallWorkerImplementation(params)).rejects.toThrow(/assertion binding mismatch/)
    const profileMismatch = installParams()
    profileMismatch.install_profile = 'fallback'
    await expect(agent.handleInstallWorkerImplementation(profileMismatch)).rejects.toThrow(/assertion binding mismatch/)
    expect(agent.rpcClient.callSensitive).not.toHaveBeenCalled()
    expect(operations.get('op-install')).toBeUndefined()
  })

  it('在安装器运行期间保留同 implementation 的互斥', async () => {
    let releaseInstall!: () => void
    const installStarted = new Promise<void>((resolve) => {
      agent.userLevelInstaller.install.mockImplementationOnce(() => {
        resolve()
        return new Promise((done) => { releaseInstall = () => done({ impl: 'codex', version: '0.1.2', binaryPath: '/home/test/.local/bin/codex' }) })
      })
    })

    const first = agent.handleInstallWorkerImplementation(installParams('op-first'))
    await installStarted
    await expect(agent.handleInstallWorkerImplementation(installParams('op-second'))).rejects.toThrow(/another mutating operation/)
    releaseInstall()
    await expect(first).resolves.toMatchObject({ operation_id: 'op-first', state: 'completed' })
  })

  it('允许已安装 CLI 显式切换到 fallback', async () => {
    await expect(agent.handleInstallWorkerImplementation(installParams('op-fallback', 'fallback'))).resolves.toMatchObject({
      operation_id: 'op-fallback', state: 'completed', version: '0.1.2',
    })
    expect(agent.userLevelInstaller.install).toHaveBeenCalledWith('codex', 'fallback')
    expect(operations.get('op-fallback')).toMatchObject({ install_profile: 'fallback' })
  })

  it('取消在途安装后保持 cancelled，不被安装器失败改写', async () => {
    let rejectInstall!: (error: Error) => void
    const installStarted = new Promise<void>((resolve) => {
      agent.userLevelInstaller.install.mockImplementationOnce(() => new Promise((_, reject) => {
        rejectInstall = reject
        resolve()
      }))
    })
    agent.userLevelInstaller.cancelInFlight.mockImplementation(() => rejectInstall(new Error('cancelled')))

    const running = agent.handleInstallWorkerImplementation(installParams())
    await installStarted
    const cancelled = await agent.handleCancelWorkerOperation({
      operation_id: 'op-install',
      assertion: 'cancel-assertion',
      expected: { action: 'cancel', operation_id: 'op-install', impl: 'codex', mode: 'install', policy_revision: 1 },
    })

    expect(cancelled.operation).toMatchObject({ state: 'cancelled' })
    await expect(running).resolves.toMatchObject({ state: 'cancelled' })
    expect(operations.get('op-install')).toMatchObject({ state: 'cancelled' })
  })
})
