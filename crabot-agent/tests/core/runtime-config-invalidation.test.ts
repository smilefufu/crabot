import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UnifiedAgent } from '../../src/unified-agent.js'
import { ConfigLoader } from '../../src/core/config-loader.js'
import { McpConnector } from '../../src/agent/mcp-connector.js'
import type { UnifiedAgentConfig } from '../../src/types.js'

function config(): UnifiedAgentConfig {
  return {
    module_id: 'crabot-agent', module_type: 'agent', version: '0.2.0', protocol_version: '3.4.0', port: 19999,
    orchestration: { front_context_recent_messages_window_hours: 1, front_context_recent_messages_max_cap: 1, front_context_short_term_memory_window_hours: 1, front_context_short_term_memory_max_cap: 1, worker_recent_messages_window_hours: 1, worker_recent_messages_max_cap: 1, worker_short_term_memory_window_hours: 1, worker_short_term_memory_max_cap: 1, worker_long_term_memory_limit: 1, front_agent_timeout: 1, session_state_ttl: 1, worker_config_refresh_interval: 1, front_agent_queue_max_length: 1, front_agent_queue_timeout: 1 },
    agent_config: { instance_id: 'crabot-agent', roles: [], system_prompt: 'old', model_config: { powerful: { endpoint: 'https://old.example', apikey: 'old', model_id: 'old', format: 'openai', provider_id: 'old' }, cost_effective: { endpoint: 'https://old.example', apikey: 'old', model_id: 'old', format: 'openai', provider_id: 'old' } } },
  }
}

describe('UnifiedAgent runtime config invalidation', () => {
  let directory: string, previousDataDir: string | undefined
  const agents: UnifiedAgent[] = []
  const boot = (cfg: UnifiedAgentConfig) => { const agent = new UnifiedAgent(cfg); agents.push(agent); return agent }
  beforeEach(async () => {
    vi.restoreAllMocks()
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'permission-config-pull-'))
    previousDataDir = process.env.DATA_DIR
    process.env.DATA_DIR = directory
  })
  afterEach(async () => {
    await Promise.all(agents.splice(0).map(agent => agent.stop().catch(() => {})))
    if (previousDataDir === undefined) delete process.env.DATA_DIR
    else process.env.DATA_DIR = previousDataDir
    await fs.rm(directory, { recursive: true, force: true })
  })

  it('subscribes to nonsecret invalidation and atomically accepts a higher pull revision', async () => {
    const agent = boot(config()) as any
    expect(agent.config.subscriptions).toContain('admin.agent_config_invalidated')
    agent.adminPort = 19998
    const next = config()
    next.agent_config!.system_prompt = 'new'
    next.agent_config!.model_config.powerful.model_id = 'new'
    vi.spyOn(ConfigLoader, 'pull').mockResolvedValue({ config: next, revision: 2 })
    await agent.onEvent({ type: 'admin.agent_config_invalidated', payload: { config_revision: 2, domains: ['models'] }, timestamp: new Date().toISOString() })
    // P6-B：apply 路径多了 activation registry 的 detect 重算（进程探测），且 revision
    // 在 registry 应用后才 accept——轮询直到两者都落定。
    const deadline = Date.now() + 10000
    while ((agent.agentConfig.system_prompt !== 'new' || agent.configRevision !== 2) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    expect(agent.agentConfig.system_prompt).toBe('new')
    expect(agent.agentConfig.model_config.powerful.model_id).toBe('new')
    expect(agent.configRevision).toBe(2)
    expect(agent.configStale).toBe(false)
  })

  it('freshly verifies Core protection using only sensitive transport metadata',async()=>{
    const agent=boot(config()) as any
    vi.spyOn(ConfigLoader,'getRuntimeBearer').mockReturnValue('exact-test-runtime')
    const read=vi.spyOn(agent.rpcClient,'callModuleManagerSensitive').mockResolvedValue({ready:true})
    await agent.assertRuntimeExecutionProtection();await agent.assertRuntimeExecutionProtection()
    expect(read).toHaveBeenCalledTimes(2)
    expect(read).toHaveBeenCalledWith('verify_execution_ready',{},'crabot-agent',{authorizationBearer:'exact-test-runtime',timeoutMs:2000})
  })

  it.each([undefined,null,{}, {ready:false},{ready:true,owner:'other'}])('refuses an unknown or malformed Core protection proof: %j',async proof=>{
    const agent=boot(config()) as any
    vi.spyOn(agent.rpcClient,'callModuleManagerSensitive').mockResolvedValue(proof)
    await expect(agent.assertRuntimeExecutionProtection()).rejects.toMatchObject({code:'SERVICE_UNAVAILABLE'})
  })

  it('preserves the independent config gate after an awaited protection read',async()=>{
    const agent=boot(config()) as any
    vi.spyOn(agent.rpcClient,'callModuleManagerSensitive').mockImplementation(async()=>{agent.configStale=true;return {ready:true}})
    await expect(agent.assertRuntimeExecutionProtection()).rejects.toThrow('AGENT_RUNTIME_CONFIG_STALE')
  })

  it('does not reconnect a service prepared under a superseded authenticated configuration', async () => {
    const cfg = config()
    const server = { name: 'target', transport: 'stdio' as const, command: 'node' }
    cfg.agent_config!.mcp_servers = [server]
    const agent = boot(cfg) as any
    agent.adminPort = 19998
    agent.configRevision = 4
    vi.spyOn(ConfigLoader, 'pull').mockResolvedValue({ config: cfg, revision: 4 })
    vi.spyOn(agent.computerUseOwner, 'prepare').mockImplementation(async () => {
      agent.configRevision = 5
      return [server]
    })
    const reconnect = vi.spyOn(agent.mcpConnector, 'reconnectOne')
    await expect(agent.handleReconnectMcpServer({ server_name: 'target' })).rejects.toMatchObject({
      code: 'AGENT_RUNTIME_CONFIG_STALE',
    })
    expect(reconnect).not.toHaveBeenCalled()
  })

  it('does not retry or expose the body of a failed protection read',async()=>{
    const agent=boot(config()) as any
    const read=vi.spyOn(agent.rpcClient,'callModuleManagerSensitive').mockRejectedValue(new Error('private platform response'))
    await expect(agent.assertRuntimeExecutionProtection()).rejects.toMatchObject({code:'SERVICE_UNAVAILABLE'})
    expect(read).toHaveBeenCalledOnce()
  })

  it('wires the fixed Agent proof through actual Manager assembly before an episode can be created',async()=>{
    const agent=boot(config()) as any
    vi.spyOn(agent.rpcClient,'callModuleManagerSensitive').mockRejectedValue(new Error('protection unavailable'))
    const create=vi.spyOn(agent.managerStack.registry,'getOrCreate')
    await expect(agent.managerStack.registry.runWake('admin-web::admin-chat',undefined)).rejects.toMatchObject({code:'SERVICE_UNAVAILABLE'})
    expect(create).not.toHaveBeenCalled()
  })

  it('bounds shutdown when an in-flight manager run never settles', async () => {
    const agent = boot(config()) as any
    agent.shutdownBudgetMs = 80
    vi.spyOn(agent.scheduleScriptRunner, 'stop').mockResolvedValue(undefined)
    const dispose = vi.spyOn(agent.managerStack, 'dispose').mockImplementation(() => new Promise<void>(() => {}))
    vi.spyOn(agent.mcpConnector, 'disconnectAll').mockResolvedValue(undefined)
    vi.spyOn(agent.computerUseOwner, 'close').mockResolvedValue(undefined)
    vi.spyOn(agent.lspManager, 'stop').mockResolvedValue(undefined)
    const flushCheckpoints = vi.fn()
    agent.agentHandler = { flushActiveCheckpoints: flushCheckpoints }
    const started = Date.now()
    await agent.onStop()
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(flushCheckpoints).toHaveBeenCalledTimes(1)
    dispose.mockRestore()
  })

  it('does not start MCP connections during onStart', async () => {
    const cfg = config()
    cfg.agent_config!.mcp_servers = [{ name: 'slow', transport: 'stdio', command: 'echo' }]
    const agent = boot(cfg) as any
    agent.importLegacyV2Tasks = vi.fn().mockResolvedValue(undefined)
    agent.managerStack.principals.init = vi.fn().mockResolvedValue(undefined)
    agent.startEventLoopWatchdog = vi.fn()
    agent.detectFeishuChannel = vi.fn().mockResolvedValue(undefined)
    agent.sessionManager.startCleanup = vi.fn()
    const prepare = vi.spyOn(McpConnector, 'prepare')

    await agent.onStart()

    expect(prepare).not.toHaveBeenCalled()
    expect(agent.mcpConnector.count).toBe(0)
  })

  it('does not run worker implementation CLI detect during onStart and runs refresh in background', async () => {
    const agent = boot(config()) as any
    agent.importLegacyV2Tasks = vi.fn().mockResolvedValue(undefined)
    agent.managerStack.principals.init = vi.fn().mockResolvedValue(undefined)
    agent.startEventLoopWatchdog = vi.fn()
    agent.detectFeishuChannel = vi.fn().mockResolvedValue(undefined)
    agent.sessionManager.startCleanup = vi.fn()
    agent.replayPendingAdminChatOutbounds = vi.fn().mockResolvedValue(undefined)
    agent.replayPendingAdminChatWakes = vi.fn().mockResolvedValue(undefined)
    agent.sweepOrphanedConnectionRuntimes = vi.fn().mockResolvedValue(undefined)

    const applySpy = vi.spyOn(agent.activationRegistry, 'applyRuntimeConfig')
    const refreshSpy = vi.spyOn(agent.activationRegistry, 'refresh')
      .mockRejectedValueOnce(new Error('detect failed'))
      .mockResolvedValueOnce(undefined)

    await agent.onStart()

    expect(applySpy).not.toHaveBeenCalled()
    expect(refreshSpy).not.toHaveBeenCalled()
    expect(agent.activationRegistry.getStatus('builtin').ready).toBe(true)

    agent.startWorkerImplementationDetection()
    await vi.waitFor(() => expect(refreshSpy).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(agent.workerImplDetectionPromise).toBeUndefined())

    agent.startWorkerImplementationDetection()
    await vi.waitFor(() => expect(refreshSpy).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(agent.workerImplDetectionPromise).toBeUndefined())
  })

  it('discards a startup MCP candidate when config advances before it is adopted', async () => {
    const cfg = config()
    cfg.agent_config!.mcp_servers = [{ name: 'slow', transport: 'stdio', command: 'echo' }]
    const agent = boot(cfg) as any
    vi.spyOn(agent.computerUseOwner, 'prepare').mockResolvedValue(cfg.agent_config!.mcp_servers)
    let release!: (candidate: any) => void
    const prepare = vi.spyOn(McpConnector, 'prepare').mockImplementation(() =>
      new Promise<any>(resolve => { release = resolve }))
    const candidate = { disconnectAll: vi.fn().mockResolvedValue(undefined) }
    const replaceWith = vi.spyOn(agent.mcpConnector, 'replaceWith').mockResolvedValue(undefined)

    agent.startMcpConnections()
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(1))
    agent.mcpConfigGeneration += 1
    release(candidate)

    await vi.waitFor(() => expect(candidate.disconnectAll).toHaveBeenCalledTimes(1))
    expect(replaceWith).not.toHaveBeenCalled()
  })

  it.each(['startup', 'config refresh'])('requests the authenticated Core MCP channel in system mode on %s', async entry => {
    vi.spyOn(require('../../../scripts/lib/system-host-execution.cjs'), 'requiresManagedWork').mockReturnValue(true)
    const cfg = config()
    cfg.agent_config!.mcp_servers = [{ name: 'protected', transport: 'stdio', command: 'node', args: ['fixture.js'] }]
    const agent = boot(cfg) as any
    vi.spyOn(agent.computerUseOwner, 'prepare').mockResolvedValue(cfg.agent_config!.mcp_servers)
    vi.spyOn(ConfigLoader, 'getRuntimeBearer').mockReturnValue('exact-test-runtime')
    const rpc = vi.spyOn(agent.rpcClient, 'callModuleManagerSensitive').mockRejectedValue(new Error('Core MCP unavailable'))

    if (entry === 'startup') {
      agent.startMcpConnections()
      await agent.mcpStartupPromise
    } else {
      await agent.applyRuntimeConfigCandidate(cfg)
    }

    expect(rpc).toHaveBeenCalledWith('agent_mcp', expect.objectContaining({
      operation: 'open', server_name: 'protected', command: 'node', args: ['fixture.js'],
    }), 'crabot-agent', { authorizationBearer: 'exact-test-runtime', timeoutMs: 95000 })
    expect(agent.mcpConnector.count).toBe(0)
  })

  it('clears stale after a successful equal-revision authenticated pull without reapplying config', async () => {
    const agent = boot(config()) as any
    agent.adminPort = 19998
    agent.configRevision = 2
    agent.configAuthenticated = true
    agent.configStale = true
    const apply = vi.spyOn(agent, 'applyRuntimeConfigCandidate')
    vi.spyOn(ConfigLoader, 'pull').mockResolvedValue({ config: config(), revision: 2 })
    await agent.pullRuntimeConfig()
    expect(agent.configStale).toBe(false)
    expect(apply).not.toHaveBeenCalled()
  })

  it('rebuilds detached runtime resources when an equal-revision pull recovers after a failure', async () => {
    const agent = boot(config()) as any
    agent.adminPort = 19998
    agent.configRevision = 2
    agent.configAuthenticated = true
    const disconnectAll = vi.spyOn(agent.mcpConnector, 'disconnectAll').mockResolvedValue(undefined)
    const pull = vi.spyOn(ConfigLoader, 'pull')
    // 第一次 pull 瞬时失败：stale + 破坏性断连。
    pull.mockRejectedValueOnce(new Error('transient'))
    await expect(agent.pullRuntimeConfig()).rejects.toThrow('transient')
    expect(agent.configStale).toBe(true)
    expect(agent.configResourcesDetached).toBe(true)
    expect(disconnectAll).toHaveBeenCalled()
    // 同 revision 恢复：不能只翻回 stale 标志，必须重建资源，否则外部 MCP 工具永久消失。
    const apply = vi.spyOn(agent, 'applyRuntimeConfigCandidate').mockResolvedValue(undefined)
    pull.mockResolvedValue({ config: config(), revision: 2 })
    await agent.pullRuntimeConfig()
    expect(apply).toHaveBeenCalledOnce()
    expect(agent.configStale).toBe(false)
    expect(agent.configAuthenticated).toBe(true)
    expect(agent.configResourcesDetached).toBe(false)
    // 再一次同 revision 成功（无断连）则不重复重建。
    await agent.pullRuntimeConfig()
    expect(apply).toHaveBeenCalledOnce()
  })

  it('cold unconfigured Agent atomically installs a handler before opening execution admission', async () => {
    const cold = config()
    cold.agent_config!.roles = ['worker']
    cold.agent_config!.model_config = {}
    const agent = boot(cold) as any
    agent.adminPort = 19998
    agent.configRevision = 1
    agent.configAuthenticated = true
    agent.configStale = true
    expect(agent.agentHandler).toBeUndefined()
    const ready = config()
    ready.agent_config!.roles = ['worker']
    vi.spyOn(ConfigLoader, 'pull').mockResolvedValue({ config: ready, revision: 2 })

    await agent.pullRuntimeConfig()
    expect(agent.agentHandler).toBeDefined()
    expect(agent.configRevision).toBe(2)
    expect(agent.configStale).toBe(false)
    expect(() => agent.assertRuntimeExecutionAdmission()).not.toThrow()
  })

  it('applies a revision change that only touches max_iterations without losing admission', async () => {
    // max_iterations 已无消费方，且协议只要求 revision 变化时原子替换；不得把这类变更
    // 打成永久 fail-closed（旧实现 throw 'controlled restart' 后退避重试永远撞同一堵墙）。
    const agent = boot(config()) as any
    agent.adminPort = 19998
    agent.configRevision = 1
    agent.configAuthenticated = true
    vi.spyOn(ConfigLoader, 'pull').mockResolvedValue({ config: { ...config(), agent_config: { ...config().agent_config!, max_iterations: 2 } }, revision: 2 })
    await agent.pullRuntimeConfig()
    expect(agent.configRevision).toBe(2)
    expect(agent.configStale).toBe(false)
    expect(agent.agentConfig.max_iterations).toBe(2)
  })

  it('rejects schedule, background maintenance, and new worker runtime resolution while stale', async () => {
    const agent = boot(config()) as any
    agent.configAuthenticated = true
    agent.configStale = true
    const routeSchedule = vi.spyOn(agent.managerStack.registry, 'routeSchedule')
    const ledgerWrite = vi.spyOn(agent.managerStack.ledger, 'upsertWorker')
    const workerSpawn = vi.spyOn(agent.managerStack.harness, 'spawnWorker')
    await expect(agent.handleTriggerSchedule({ schedule_id: 's', title: 's' })).rejects.toThrow('AGENT_RUNTIME_CONFIG_STALE')
    await expect(agent.handleTriggerSchedule({ schedule_id: 'maintenance', title: 'maintenance', task_type: 'memory_maintenance', is_builtin: true })).rejects.toThrow('AGENT_RUNTIME_CONFIG_STALE')
    await expect(agent.managerStack.harness.spawnWorker({
      managerKey: 'admin-web::admin-chat', title: 'new', prompt: 'new',
      origin: { trigger_type: 'human' }, report_to: { channel_id: 'admin-web', session_id: 'admin-chat' },
    })).rejects.toThrow('AGENT_RUNTIME_CONFIG_STALE')
    expect(routeSchedule).not.toHaveBeenCalled()
    expect(ledgerWrite).not.toHaveBeenCalled()
    expect(workerSpawn).toHaveBeenCalledOnce()
  })

  it('rejects media completion Manager wakes while runtime config is stale', async () => {
    const agent = boot(config()) as any
    agent.configAuthenticated = true
    agent.configStale = true
    const route = vi.spyOn(agent.managerStack.registry, 'routeMediaNotification')
    await expect(agent.onEvent({
      type: 'media.download_completed',
      timestamp: new Date().toISOString(),
      payload: { channel_id: 'admin-web', session_id: 'admin-chat', handle: 'fm_1', status: 'ready' },
    })).rejects.toThrow('AGENT_RUNTIME_CONFIG_STALE')
    expect(route).not.toHaveBeenCalled()
  })

  it('applies cold-start configured and unavailable image capability before first event', () => {
    const configured = config()
    configured.image_config = { endpoint: 'https://image.example', apikey: 'image-key', model_id: 'image-model', format: 'openai', provider_id: 'image' }
    configured.image_capability = { available: true }
    const ready = boot(configured) as any
    expect(ready.imageConnInfo).toMatchObject({ endpoint: 'https://image.example', model_id: 'image-model' })
    expect(ready.imageCapability).toEqual({ available: true })
    const unavailable = boot({ ...config(), image_capability: { available: false, reason: 'not_configured' } }) as any
    expect(unavailable.imageConnInfo).toBeUndefined()
    expect(unavailable.imageCapability).toEqual({ available: false, reason: 'not_configured' })
  })

  it('applies new config while degrading an unconnectable MCP server (availability never blocks config)', async () => {
    // 第三方 MCP 不可用 ≠ 配置不可信：与启动 connectAll 一样降级该 server，
    // 不得把整个 pull 打成失败（configStale + 全入口 fail closed）。
    const agent = boot(config()) as any
    agent.adminPort = 19998
    agent.configRevision = 1
    const next = config()
    next.agent_config!.system_prompt = 'new-with-bad-mcp'
    next.agent_config!.mcp_servers = [{ name: 'bad', transport: 'stdio', command: '' }]
    vi.spyOn(ConfigLoader, 'pull').mockResolvedValue({ config: next, revision: 2 })
    await agent.pullRuntimeConfig()
    expect(agent.agentConfig.system_prompt).toBe('new-with-bad-mcp')
    expect(agent.configRevision).toBe(2)
    expect(agent.configStale).toBe(false)
  })

  it('propagates extra replacement to the running worker handler on hot apply', async () => {
    // extra 是原子替换的一部分：运行中 handler 从快照读 goal_mode_enabled 等开关，
    // 热更必须同步整批 extra，否则配置已换、handler 仍按旧值判定。
    const agent = boot(config()) as any
    agent.adminPort = 19998
    agent.configRevision = 1
    agent.configAuthenticated = true
    const setExtra = vi.fn()
    agent.agentHandler = {
      setExtra,
      updateMcpConnector: vi.fn(), updateSdkEnv: vi.fn(), updateSystemPrompt: vi.fn(),
      updateSkills: vi.fn(), updateSubagents: vi.fn(), updateTmpPageBaseUrl: vi.fn(),
      updateImageConfig: vi.fn(),
    }
    const next = config()
    next.extra = { goal_mode_enabled: false }
    vi.spyOn(ConfigLoader, 'pull').mockResolvedValue({ config: next, revision: 2 })
    await agent.pullRuntimeConfig()
    expect(setExtra).toHaveBeenCalledWith({ goal_mode_enabled: false })
    expect(agent.configRevision).toBe(2)
  })

  it('closes candidate MCP connections when post-prepare validation fails (no child process leak)', async () => {
    // prepare 已拉起真实 MCP 子进程；其后校验失败必须关掉候选连接，
    // 否则退避重试每轮泄漏一批子进程。
    const agent = boot(config()) as any
    agent.adminPort = 19998
    agent.configRevision = 1
    const candidateDisconnect = vi.fn().mockResolvedValue(undefined)
    vi.spyOn(McpConnector, 'prepare').mockResolvedValue({
      disconnectAll: candidateDisconnect, clients: new Map(), cachedTools: [], toolDefaultsMap: new Map(),
    } as unknown as McpConnector)
    const broken = { ...config(), image_capability: { available: true } }
    vi.spyOn(ConfigLoader, 'pull').mockResolvedValue({ config: broken, revision: 2 })
    await expect(agent.pullRuntimeConfig()).rejects.toThrow('Image capability')
    expect(candidateDisconnect).toHaveBeenCalled()
    expect(agent.configRevision).toBe(1)
  })

  it('keeps old config and revision when image or subagent candidate validation fails', async () => {
    const agent = boot(config()) as any
    agent.adminPort = 19998
    agent.configRevision = 1
    const old = JSON.stringify(agent.agentConfig)
    const imageBroken = { ...config(), image_capability: { available: true } }
    vi.spyOn(ConfigLoader, 'pull').mockResolvedValueOnce({ config: imageBroken, revision: 2 })
    await expect(agent.pullRuntimeConfig()).rejects.toThrow('Image capability')
    expect(JSON.stringify(agent.agentConfig)).toBe(old)
    expect(agent.configRevision).toBe(1)
    const subagentBroken = config()
    subagentBroken.agent_config!.subagents = [{ id: 'same', name: 'one' } as any, { id: 'same', name: 'two' } as any]
    vi.mocked(ConfigLoader.pull).mockResolvedValueOnce({ config: subagentBroken, revision: 2 })
    await expect(agent.pullRuntimeConfig()).rejects.toThrow('Invalid runtime subagent')
    expect(JSON.stringify(agent.agentConfig)).toBe(old)
    expect(agent.configRevision).toBe(1)
  })

  it('degraded startup (unauthenticated config) schedules a backoff pull and self-heals without any event', async () => {
    const degraded = config()
    degraded.agent_config = undefined
    degraded.runtime_config_authenticated = false
    const agent = boot(degraded) as any
    agent.adminPort = 19998
    agent.configRevision = 1
    expect(agent.configAuthenticated).toBe(false)
    expect(agent.isConfigured()).toBe(false)
    // wire 面与正常启动等价：role-gated 方法不能因降级启动缺席（否则 tmp-page
    // 反馈投递 method-not-found，owner task 永远卡在 waiting_human）。
    expect(agent.methodHandlers.has('deliver_page_feedback')).toBe(true)
    const good = config()
    good.agent_config!.system_prompt = 'healed'
    // 生产 wire 必带 max_iterations（DEFAULT_AGENT_CONFIG）：降级时旧配置缺失，
    // 恢复 pull 不能把它误判成需要受控重启的配置变更。
    good.agent_config!.max_iterations = 10
    const pull = vi.spyOn(ConfigLoader, 'pull').mockResolvedValue({ config: good, revision: 2 })
    // stub 掉 onStart 的重量级副作用，只验降级自愈接线。
    agent.importLegacyV2Tasks = vi.fn().mockResolvedValue(undefined)
    agent.managerStack.principals.init = vi.fn().mockResolvedValue(undefined)
    agent.startEventLoopWatchdog = vi.fn()
    agent.detectFeishuChannel = vi.fn().mockResolvedValue(undefined)
    agent.sessionManager.startCleanup = vi.fn()
    // onStart 给降级 Agent 挂退避 pull；无需任何 invalidation 事件即可自愈。
    agent.lspManager.start = vi.fn().mockResolvedValue(undefined)
    await agent.onStart()
    await vi.waitFor(() => {
      expect(agent.configRevision).toBe(2)
      expect(agent.configAuthenticated).toBe(true)
    }, { timeout: 4000 })
    expect(pull).toHaveBeenCalled()
    expect(agent.configStale).toBe(false)
    expect(agent.agentConfig.system_prompt).toBe('healed')
    // worker 层必须真正建起来：roles 补齐、handler 安装，入口放开后不是残废状态。
    expect(agent.roles.has('worker')).toBe(true)
    expect(agent.agentHandler).toBeDefined()
  })

  it('treats a crossed older-revision response as a no-op without touching live state', async () => {
    const agent = boot(config()) as any
    agent.adminPort = 19998
    agent.configRevision = 3
    const disconnectAll = vi.spyOn(agent.mcpConnector, 'disconnectAll').mockResolvedValue(undefined)
    vi.spyOn(ConfigLoader, 'pull').mockResolvedValue({ config: config(), revision: 2 })
    await agent.pullRuntimeConfig()
    expect(agent.agentConfig.system_prompt).toBe('old')
    expect(agent.configRevision).toBe(3)
    expect(agent.configStale).toBe(false)
    expect(disconnectAll).not.toHaveBeenCalled()
  })

  it('marks failed pull stale, closes stale MCP connections, and retries with backoff', async () => {
    const agent = boot(config()) as any
    agent.adminPort = 19998
    agent.configRevision = 1
    const disconnectAll = vi.spyOn(agent.mcpConnector, 'disconnectAll').mockResolvedValue(undefined)
    const pull = vi.spyOn(ConfigLoader, 'pull').mockRejectedValue(new Error('admin unavailable'))
    await agent.onEvent({ type: 'admin.agent_config_invalidated', payload: { config_revision: 2, domains: ['models'] }, timestamp: new Date().toISOString() })
    await new Promise((resolve) => setTimeout(resolve, 70))
    expect(agent.configStale).toBe(true)
    expect(agent.isConfigured()).toBe(false)
    expect(disconnectAll).toHaveBeenCalled()
    // 失败后挂退避重试；恢复后的下一次 pull 清除 stale（无需新的 invalidation 事件）。
    const good = config()
    good.agent_config!.system_prompt = 'recovered'
    pull.mockResolvedValue({ config: good, revision: 2 })
    await vi.waitFor(() => expect(agent.configStale).toBe(false), { timeout: 10000 })
    expect(agent.agentConfig.system_prompt).toBe('recovered')
  })
})
