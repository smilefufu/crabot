import { ConversationRequestAuthority } from '../../src/manager/conversation-request-authority.js'
/**
 * builtin worker 的**生产装配**（PR F 第 2 步）——spec
 * `2026-08-01-builtin-worker-injection-design.md`。
 *
 * 第 1 步（`builtin-injection.test.ts`）用测试自己造的 fake 工厂验管道；本文件反过来：走
 * **真实 `UnifiedAgent` 构造函数装配出的 manager 栈**（真实 harness + 真实
 * `BuiltinWorkerAdapter` + 真实注入工厂 `buildBuiltinWorkerRuntime` + 真实工具/prompt 组装），
 * 只把 LLM 换成脚本化 mock（`adapterFromSdkEnv` 是整条链路上唯一的 LLM 入口）。
 *
 * 覆盖 spec 验收：
 *   1. manager 侧不传 `builtin` → 真的拉起一个能干活的 builtin worker（真的执行工具调用）；
 *   2. 进程重启（换一个 UnifiedAgent 实例，内存态全丢）后 revive 仍可用；
 *   3. 改 model slot 后起的新化身用新配置，已经起好的化身不受影响；
 *   4. worker 工具集不含 messaging / `set_cwd` / goal 相关（逐项断言）；
 *   5. 工作目录 = `spec.workspace`，且没有任何切换工作目录的工具；
 *   6. `hookRegistry` 生效——Bash 里跑受禁 `crabot` 命令被拦。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

import * as catalogue from '../../src/agent/builtin-mcp-catalog.js'
import type { McpConnector } from '../../src/agent/mcp-connector.js'
import { UnifiedAgent } from '../../src/unified-agent.js'
import { ConfigLoader } from '../../src/core/config-loader.js'
import * as agentHandlerModule from '../../src/agent/agent-handler.js'
import * as engineModule from '../../src/engine/query-loop.js'
import type { ManagerKey } from '../../src/workers/harness/ledger-types.js'
import { reconcileManagerStack, type ManagerStack } from '../../src/manager/bootstrap.js'
import type { ManagerRegistryDeps } from '../../src/manager/registry.js'
import { createManagerToolFaceState } from '../../src/manager/tools/tool-catalog.js'
import { buildWorkerTools } from '../../src/manager/tools/worker-tools.js'
import type { LLMAdapter, ToolDefinition } from '../../src/engine/index.js'
import { chunksFromContent } from '../engine/helpers/mock-stream.js'
import type {
  UnifiedAgentConfig,
  OrchestrationConfig,
  LLMConnectionInfo,
  ModuleId,
  SkillConfig,
  Friend,
  ResolvedPermissions,
  BuiltinToolConfig,
  SubAgentConfig,
} from '../../src/types.js'
import { BUILTIN_WORKER_PERMISSIONS, type BuiltinRuntimeContext } from '../../src/workers/builtin/runtime.js'
import { CLI_DOMAINS } from '../../src/types.js'
import type { SpawnSpec } from '../../src/workers/types.js'

// ============================================================================
// helpers
// ============================================================================

const ORCHESTRATION: OrchestrationConfig = {
  front_context_recent_messages_window_hours: 24,
  front_context_recent_messages_max_cap: 50,
  front_context_short_term_memory_window_hours: 24,
  front_context_short_term_memory_max_cap: 20,
  worker_recent_messages_window_hours: 24,
  worker_recent_messages_max_cap: 50,
  worker_short_term_memory_window_hours: 24,
  worker_short_term_memory_max_cap: 20,
  worker_long_term_memory_limit: 10,
  front_agent_timeout: 60,
  session_state_ttl: 3600,
  worker_config_refresh_interval: 300,
  front_agent_queue_max_length: 10,
  front_agent_queue_timeout: 60,
}

const REQUIRED_MAINLINE_SKILLS: SkillConfig[] = [
  // 与 capability-policy.ts 的 REQUIRED_MAINLINE_WORKER_SKILL_NAMES 对齐（#247 新增前三项时漏更本 fixture）。
  { id: 'browser-interaction-test-check', name: 'browser-interaction-test-check', description: '浏览器交互测试检查', skill_dir: '/tmp/skills/browser-interaction-test-check' },
  { id: 'web-page-visual-check', name: 'web-page-visual-check', description: '网页视觉检查', skill_dir: '/tmp/skills/web-page-visual-check' },
  { id: 'pptx-source-to-delivery', name: 'pptx-source-to-delivery', description: 'PPTX 模板交付', skill_dir: '/tmp/skills/pptx-source-to-delivery' },
  { id: 'tmp-page', name: 'tmp-page', description: '临时页面', skill_dir: '/tmp/skills/tmp-page' },
]

/** 生产权威配置变更路径：invalidation 后的 authenticated pull（update_config 已退役）。 */
async function applyConfigViaPull(internals: any, modelConfig: Record<string, LLMConnectionInfo>): Promise<void> {
  const nextUnified = {
    ...internals.config,
    agent_config: { ...internals.agentConfig, model_config: { ...internals.agentConfig.model_config, ...modelConfig } },
    runtime_config_authenticated: true,
  }
  internals.adminPort = internals.adminPort ?? 39999
  vi.spyOn(ConfigLoader, 'pull').mockResolvedValueOnce({ config: nextUnified, revision: (internals.configRevision ?? 1) + 1 })
  await internals.pullRuntimeConfig()
}

function testPrincipal(): ResolvedPermissions {
  return { ...BUILTIN_WORKER_PERMISSIONS, tool_access: { ...BUILTIN_WORKER_PERMISSIONS.tool_access, desktop: true }, storage: { workspace_path: '/', access: 'readwrite' } }
}

function connInfo(modelId: string): LLMConnectionInfo {
  return { endpoint: 'https://example.invalid', apikey: 'k', model_id: modelId, format: 'anthropic' }
}

/**
 * builtin worker 的后台 shell 依赖 AgentHandler 持有的持久 registry；生产实例必须声明
 * worker role。这里也按生产装配运行，防止 runtime 在缺 registry 时静默退回 120 秒同步 Bash。
 */
function makeConfig(p: {
  modelConfig?: Record<string, LLMConnectionInfo>
  systemPrompt?: string
  skills?: SkillConfig[]
  tmpPageBaseUrl?: string
  imageConfig?: LLMConnectionInfo
  builtinToolConfig?: BuiltinToolConfig
  subagents?: SubAgentConfig[]
}): UnifiedAgentConfig {
  return {
    module_id: 'p7f-runtime-agent' as ModuleId,
    module_type: 'agent',
    version: '0.0.0-test',
    protocol_version: '1.0',
    port: 19998,
    orchestration: ORCHESTRATION,
    agent_config: {
      instance_id: 'p7f',
      roles: ['worker'],
      system_prompt: p.systemPrompt ?? '你是测试用 Crabot',
      model_config: p.modelConfig ?? { powerful: connInfo('model-A'), cost_effective: connInfo('model-A') },
      skills: p.skills ?? REQUIRED_MAINLINE_SKILLS,
      ...(p.tmpPageBaseUrl ? { tmp_page_base_url: p.tmpPageBaseUrl } : {}),
      ...(p.builtinToolConfig ? { builtin_tool_config: p.builtinToolConfig } : {}),
      ...(p.subagents ? { subagents: p.subagents } : {}),
    },
    ...(p.imageConfig ? { image_config: p.imageConfig } : {}),
  }
}

interface Turn {
  readonly text?: string
  readonly toolCalls?: ReadonlyArray<{ name: string; id: string; input: Record<string, unknown> }>
  readonly stopReason: 'end_turn' | 'tool_use'
}

const FINISH: Turn = {
  toolCalls: [{ name: 'finish_task', id: 'fin', input: { outcome: 'completed', summary: '完事' } }],
  stopReason: 'tool_use',
}

/**
 * 队列驱动的 mock LLM：整条生产链路上唯一被替换的件。
 *
 * **按实际工具面分流**：harness 的事件会经 `onEvent` 唤醒真实的 manager loop（生产接线，
 * 不该为了测试拆掉），而 manager 与 builtin worker 走的是同一个 `adapterFromSdkEnv` 出口。
 * Manager 提示词也会提及 finish_task，但只有 Worker 拥有该工具；不能靠提示词提及判断角色。
 * Manager 一律一句话收工，不干扰任何断言。
 */
function makeScriptedLLM(): { adapter: LLMAdapter; queue: Turn[] } {
  const queue: Turn[] = []
  const adapter = {
    stream: vi.fn(async function* (params: { systemPrompt: string; tools: ToolDefinition[] }) {
      const isWorker = params.tools.some((tool) => tool.name === 'finish_task')
      const r = isWorker
        ? queue.shift() ?? { text: '(没有脚本了)', stopReason: 'end_turn' as const }
        : { text: '(manager 收到，无动作)', stopReason: 'end_turn' as const }
      const content: unknown[] = []
      if (r.text) content.push({ type: 'text', text: r.text })
      for (const tc of r.toolCalls ?? []) content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input })
      yield* chunksFromContent(content, r.stopReason, { inputTokens: 10, outputTokens: 5 })
    }),
    updateConfig: () => {},
  } as unknown as LLMAdapter
  return { adapter, queue }
}

/** builtin worker 那一轮 burst 的 runEngine 调用（manager loop 的调用不带固定权限档位）。 */
function workerBurstModels(spy: { mock: { calls: Array<[{ options: { model: string; resolvedPermissions?: unknown } }]> } }): string[] {
  return spy.mock.calls
    .filter((c) => c[0].options.resolvedPermissions !== undefined)
    .map((c) => c[0].options.model)
}

async function waitUntil(cond: () => boolean | Promise<boolean>, timeoutMs = 8000, intervalMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await cond()) return
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error('waitUntil timed out')
}

/** UnifiedAgent 私有件在测试里的视图（TS 私有性只在编译期）。 */
interface AgentInternals {
  managerStack?: ManagerStack
  rpcClient: {
    call: (...args: unknown[]) => Promise<unknown>
    callModuleManagerSensitive: (method: string, params: unknown, moduleId: string, metadata: unknown) => Promise<unknown>
  }
  methodHandlers: Map<string, (params: unknown) => unknown>
  adminPort?: number
  buildBuiltinWorkerRuntime(ctx: BuiltinRuntimeContext): SpawnSpec['builtin']
}

function resolveTools(builtin: NonNullable<SpawnSpec['builtin']>): ReadonlyArray<ToolDefinition> {
  const t = builtin.tools
  return typeof t === 'function' ? t() : t
}

function resolvePrompt(builtin: NonNullable<SpawnSpec['builtin']>): string {
  const p = builtin.systemPrompt
  return typeof p === 'function' ? p() : p
}

// ============================================================================

describe('builtin worker 生产装配（PR F 第 2 步）', () => {
  let tmpRoot: string
  let prevDataDir: string | undefined
  let prevAgentDataDir: string | undefined
  let llm: ReturnType<typeof makeScriptedLLM>
  const agents = new Set<UnifiedAgent>()

  function boot(config: UnifiedAgentConfig = makeConfig({})): { agent: UnifiedAgent; internals: AgentInternals } {
    const agent = new UnifiedAgent(config)
    agents.add(agent)
    const internals = agent as unknown as AgentInternals
    internals.adminPort = 1
    vi.spyOn(internals.rpcClient, 'callModuleManagerSensitive').mockImplementation(async method => {
      if (method === 'verify_execution_ready') return { ready: true }
      throw new Error(`unexpected sensitive fixture MM RPC: ${method}`)
    })
    // This fixture supplies the trusted Admin permission response; tools and filesystem execution remain real.
    vi.spyOn(internals.rpcClient, 'call').mockImplementation(async (_port, method) => {
      if (method === 'resolve_principal_permissions') return { resolved: testPrincipal(), sources: {} }
      if (method === 'get_friend') return { friend: { id: 'friend-f1', display_name: 'Fixture', permission: 'normal', channel_identities: [], created_at: 't', updated_at: 't' } }
      return {}
    })
    vi.spyOn((internals as any).rpcClient, 'callSensitive').mockImplementation(async (_port: unknown, method: string) => {
      if (method === 'issue_agent_cli_credential') return { token: 'fixture-cli-token' }
      throw new Error(`unexpected sensitive fixture RPC: ${method}`)
    })
    return { agent, internals }
  }

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(join(tmpdir(), 'p7f-runtime-'))
    prevDataDir = process.env.DATA_DIR
    prevAgentDataDir = process.env.CRABOT_AGENT_DATA_DIR
    delete process.env.CRABOT_AGENT_DATA_DIR
    process.env.DATA_DIR = join(tmpRoot, 'data')
    llm = makeScriptedLLM()
    vi.spyOn(ConfigLoader, 'getRuntimeBearer').mockReturnValue('fixture-runtime-bearer')
    // 生产链路上唯一被替换的件：`adapterFromSdkEnv` 是 unified-agent 把 model slot 变成
    // 真会发 HTTP 的 adapter 的唯一出口（manager 与 builtin worker 共用它）。
    vi.spyOn(agentHandlerModule, 'adapterFromSdkEnv').mockReturnValue(llm.adapter as never)
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    await Promise.all([...agents].map((agent) => agent.stop().catch(() => undefined)))
    agents.clear()
    vi.restoreAllMocks()
    if (prevDataDir === undefined) delete process.env.DATA_DIR
    else process.env.DATA_DIR = prevDataDir
    if (prevAgentDataDir === undefined) delete process.env.CRABOT_AGENT_DATA_DIR
    else process.env.CRABOT_AGENT_DATA_DIR = prevAgentDataDir
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
  })

  async function spawnBuiltin(
    internals: AgentInternals,
    managerKey: ManagerKey,
    prompt = '把活干完',
  ): Promise<{ workerId: string; workspace: string }> {
    const harness = internals.managerStack!.harness
    // 关键：**不传 `builtin`** —— manager 的 `spawn_worker` 工具就是这么调 harness 的。
    const worker = await harness.spawnWorker({
      managerKey,
      title: '干活',
      prompt,
      origin: { spawned_by_episode: 'wechat::sess-1', trigger_type: 'message', creator_friend_id: 'friend-f1' },
      report_to: { channel_id: 'wechat' as ModuleId, session_id: 'sess-1' },
      target_session: { channel_id: managerKey.split('::')[0], session_id: managerKey.split('::')[1], type: 'private' },
      impl: 'builtin',
      principal_permissions: testPrincipal(),
    })
    return { workerId: worker.worker_id, workspace: worker.incarnations[0].workspace }
  }

  it('refuses production Harness spawn when the current Core proof is unavailable', async () => {
    const { internals } = boot(), harness = internals.managerStack!.harness
    vi.mocked(internals.rpcClient.callModuleManagerSensitive).mockRejectedValue(new Error('Core protection unavailable'))
    await expect(spawnBuiltin(internals, 'wechat::refused')).rejects.toThrow('执行保护不可用')
    expect(await harness.listWorkers('wechat::refused')).toHaveLength(0)
    expect(llm.adapter.stream).not.toHaveBeenCalled()
  })

  it('refuses a stale catalogue for the installed LSP without treating custom servers as builtins', async () => {
    const tool = { name: 'document_symbols', inputSchema: { type: 'object' } }
    const lsp = { name: 'lsp', transport: 'stdio' as const, command: 'node',
      args: [join(tmpRoot, 'crabot-mcp-tools', 'dist', 'lsp', 'main.js')] }
    const read = catalogue.createBuiltinMcpCatalogue(tmpRoot, tmpRoot)
    expect(read({ ...lsp, args: [join(tmpRoot, 'custom.js')] })).toBeUndefined()
    expect(read({ ...lsp, env: { EXTRA: '1' } })).toBeUndefined()
    for (const servers of [{ git: [tool], lsp: [tool], scrapling: [tool] }, { lsp: [], scrapling: [tool] }]) {
      await fs.writeFile(join(tmpRoot, 'builtin-mcp-catalog.json'), JSON.stringify({ schema_version: 1, servers }), { mode: 0o600 })
      expect(() => read(lsp)).toThrow('MCP_CATALOG_UNAVAILABLE')
    }
  })

  it.each(['user', 'system'])('routes %s files, Git and Shell by installation and lists LSP without launching it', async scope => {
    const tool = { name: 'document_symbols', inputSchema: { type: 'object', properties: {} } }
    await fs.writeFile(join(tmpRoot, 'builtin-mcp-catalog.json'), JSON.stringify({
      schema_version: 1, servers: { lsp: [tool], scrapling: [tool] },
    }), { mode: 0o600 })
    if (scope === 'user') {
      const version = '1.0.0'
      for (const name of ['package.json', 'product-runtime.json']) await fs.writeFile(join(tmpRoot, name), JSON.stringify({ version }))
      await fs.writeFile(join(tmpRoot, 'cli.mjs'), '// fixture')
      await require('../../../scripts/lib/core-release.mjs').writeCoreRelease(tmpRoot,
        { schema_version: 1, version, platform: process.platform, arch: process.arch, commit: 'a'.repeat(40), source_dirty: false })
    }
    const originalCatalogue = catalogue.createBuiltinMcpCatalogue
    const readCatalogue = originalCatalogue(tmpRoot, tmpRoot)
    expect(readCatalogue({ name: 'git', transport: 'stdio', command: 'node',
      args: [join(tmpRoot, 'crabot-mcp-tools', 'dist', 'git', 'main.js')] })).toBeUndefined()
    vi.spyOn(catalogue, 'createBuiltinMcpCatalogue').mockImplementation((_root, data) => originalCatalogue(tmpRoot, data))
    const location = require('../../../scripts/lib/cli-location.cjs')
    if (scope === 'system') vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }))
    vi.spyOn(location, 'assertSelectedCli').mockReturnValue({ scope, selected: true, root: tmpRoot, coreRoot: tmpRoot })
    const { internals } = boot()
    const agent = internals as unknown as {
      mcpConnector: McpConnector
      builtinBgRegistry: { managedShellRpc(): unknown }
      scheduleScriptRunner: { deps: { managedScript(): unknown } }
    }
    const worker_id = 'w-a62baa53-e24a-4967-a022-51334dfd6a13'
    const incarnation_id = 'f0a9a03f-eef0-4414-8829-05ff0287d7bd'
    const workspace_root = join(tmpRoot, 'data', 'workspaces', 'default', 'tasks', worker_id)
    await fs.mkdir(workspace_root, { recursive: true })
    const principal = testPrincipal()
    const runtime = internals.buildBuiltinWorkerRuntime({ worker_id, workspace: { root: workspace_root },
      workspace_git: { worker_id, incarnation_id, workspace_root },
      principal_permissions: { ...principal, tool_access: { ...principal.tool_access, shell: false } } })!
    const files = resolveTools(runtime).filter(tool => ['Read','Write','Edit','Glob','Grep'].includes(tool.name))
    expect(files.map(tool => tool.name).sort()).toEqual(['Edit','Glob','Grep','Read','Write'])
    const system = scope === 'system'
    expect(files.every(tool => !!tool.traceMetadata?.managed_file_tool === system)).toBe(true)
    expect(typeof agent.builtinBgRegistry.managedShellRpc()).toBe(system ? 'function' : 'undefined')
    expect(typeof agent.scheduleScriptRunner.deps.managedScript()).toBe(system ? 'function' : 'undefined')
    const git = resolveTools(runtime).find(tool => tool.name === 'inspect_workspace_git')!
    const calls = vi.mocked(internals.rpcClient.callModuleManagerSensitive)
    const result = await git.call({}, {})
    const received = JSON.parse(String(result.output))
    if (system) {
      // This fixture has no Core. A missing domain must never fall back to a local Git process.
      expect(received.git.current.state.status).toBe('error')
      expect(calls.mock.calls.find(([method]) => method === 'agent_builtin_file')?.[1])
        .toMatchObject({ operation: 'prepare', inspection: 'workspace_git', task_workspace: { worker_id } })
    } else {
      expect(received.git.current.state.status).toBe('not_repository')
      expect(calls.mock.calls.some(([method]) => method === 'agent_builtin_file')).toBe(false)
    }
    await agent.mcpConnector.connectAll([{ name: 'lsp', transport: 'stdio', command: 'node',
      args: [join(tmpRoot, 'crabot-mcp-tools', 'dist', 'lsp', 'main.js')] }])
    expect(agent.mcpConnector.getAllTools().map(available => available.name)).toContain('mcp__lsp__document_symbols')
    expect(vi.mocked(internals.rpcClient.callModuleManagerSensitive).mock.calls.some(([method]) => method === 'agent_mcp')).toBe(false)
  })

  it('injects the current Core proof into the production builtin runtime, without caching readiness', async () => {
    const { internals } = boot()
    const runtime = internals.buildBuiltinWorkerRuntime({ worker_id: 'original', workspace: { root: tmpRoot }, principal_permissions: testPrincipal() })!
    await runtime.assertExecutionProtectionReady!()
    const lostProof = new Error('Core protection lost')
    vi.mocked(internals.rpcClient.callModuleManagerSensitive).mockRejectedValueOnce(lostProof)
    await expect(runtime.assertExecutionProtectionReady!()).rejects.toMatchObject({
      name: 'ExecutionProtectionError', code: 'SERVICE_UNAVAILABLE', cause: lostProof,
    })
    expect(internals.rpcClient.callModuleManagerSensitive).toHaveBeenCalledTimes(2)
    for (const call of [1, 2]) {
      expect(internals.rpcClient.callModuleManagerSensitive).toHaveBeenNthCalledWith(call,
        'verify_execution_ready', {}, 'p7f-runtime-agent', { authorizationBearer: 'fixture-runtime-bearer', timeoutMs: 2000 })
    }
  })

  it('runs a real production Write through Harness and builtin Engine with current Core proof', async () => {
    const skills: SkillConfig[] = ['browser-interaction-test-check', 'web-page-visual-check', 'pptx-source-to-delivery', 'tmp-page']
      .map(name => ({ id: name, name, description: name, skill_dir: join(tmpRoot, 'skills', name) }))
    const { internals } = boot(makeConfig({ skills })), file = join(tmpRoot, 'protected-worker-result.txt')
    const { registry, harness } = internals.managerStack!
    const route = vi.spyOn(registry, 'routeWorkerEvent')
    const rpc = vi.mocked(internals.rpcClient.call), existing = rpc.getMockImplementation()!
    rpc.mockImplementation(async (port, method, params, source) => {
      if (method === 'resolve' && (params as { module_id: string }).module_id === 'wechat') return { modules: [{ port: 2 }] }
      if (port === 2 && method === 'get_session') return { session: { id: 'protected-production', channel_id: 'wechat', type: 'private' } }
      return existing(port, method, params, source)
    })
    llm.queue.push({ toolCalls: [{ name: 'Write', id: 'protected-write', input: { file_path: file, content: 'protected worker result' } }], stopReason: 'tool_use' }, FINISH)
    const { workerId } = await spawnBuiltin(internals, 'wechat::protected-production')
    await waitUntil(async () => (await internals.managerStack!.harness.listWorkers('wechat::protected-production'))
      .some(worker => worker.worker_id === workerId && worker.task.status === 'halted' && worker.incarnations[0].ended_reason === 'completed'))
    expect(await fs.readFile(file, 'utf8')).toBe('protected worker result')
    // The ledger changes before the Manager has acknowledged the completion.
    await (harness as unknown as { stateChangeTails: Map<string, Promise<void>> }).stateChangeTails.get(`${workerId}#builtin#1`)
    expect(route.mock.calls[0][0].worker_id).toBe(workerId)
    expect(await route.mock.results[0].value).toMatchObject({ outcome: 'completed', consumedEvents: true })
    expect(rpc).toHaveBeenCalledWith(2, 'get_session',
      { session_id: 'protected-production' }, 'p7f-runtime-agent')
    expect(internals.rpcClient.callModuleManagerSensitive).toHaveBeenCalledWith('verify_execution_ready', {}, 'p7f-runtime-agent',
      { authorizationBearer: 'fixture-runtime-bearer', timeoutMs: 2000 })
  })

  it('request-bound production factory verifies the real ledger and runs a live guarded Write through the Engine', async () => {
    const { internals } = boot(), stack = internals.managerStack!, runtime = internals as any
    // This acceptance isolates Worker execution; request event routing is outside this test.
    const harnessInternal = stack.harness as any
    harnessInternal.deps.onEvent = async () => ({ consumed: true })
    harnessInternal.deps.onOperationNotification = async () => ({ consumed: true })
    vi.spyOn(ConfigLoader, 'getRuntimeBearer').mockReturnValue('fixture-runtime-bearer')
    const key = 'wechat::request-production' as ManagerKey, workspace = join(tmpRoot, 'request-workspace')
    await fs.mkdir(workspace)
    const now = new Date().toISOString()
    const friend = { id: 'owner', display_name: 'Owner', permission: 'master', created_at: now, updated_at: now,
      channel_identities: [{ channel_id: 'wechat', platform_user_id: 'owner-platform' }] }
    const group = { kind: 'group', subject_id: key, is_master: false, resolved: testPrincipal() } as any
    group.resolved = structuredClone(group.resolved); group.resolved.tool_access.file_io = false; group.resolved.tool_access.shell = false; group.resolved.storage = null
    const owner = { kind: 'friend', subject_id: 'owner', is_master: true, resolved: { ...testPrincipal(), storage: { workspace_path: workspace, access: 'readwrite' } } } as any
    const rpc = vi.spyOn(runtime.rpcClient, 'call').mockImplementation(async (_port, method) => {
      if (method === 'resolve_friend') return { friend }
      throw new Error('unexpected fixture RPC')
    })
    vi.spyOn(runtime.rpcClient, 'callSensitive').mockImplementation(async (_port, method, params: any) => {
      if (method === 'issue_agent_cli_credential') return { token: 'fixture-cli-token', expires_at: new Date(Date.now() + 60000).toISOString() }
      if (method === 'resolve_request_permission_sources') return structuredClone({ group, friend: owner })
      if (method === 'resolve_request_permission_source') return { source: structuredClone(params.kind === 'group' ? group : owner) }
      throw new Error('unexpected sensitive fixture RPC')
    })
    const [source] = await stack.trustedHumanInputs.capture(key, [{ platform_message_id: 'original-request', session: { channel_id: 'wechat', session_id: 'request-production', type: 'group' },
      sender: { platform_user_id: 'owner-platform', platform_display_name: 'Owner' }, content: { type: 'text', text: 'Write the result in my authorized workspace' }, features: { is_mention_crab: true }, platform_timestamp: now }])
    const request = await stack.conversationRequests.forInputs(key, [source]).create({ source_id: source.source_id, delivery: 'origin' })
    const authority = new ConversationRequestAuthority(stack.conversationRequests, key, request.request_id, 'request', async kind => structuredClone(kind === 'group' ? group : owner))
    llm.queue.push({ toolCalls: [{ name: 'Write', id: 'request-write', input: { file_path: join(workspace, 'result.txt'), content: 'guarded Engine result' } }], stopReason: 'tool_use' }, { text: 'done', stopReason: 'end_turn' })
    const { worker } = await stack.harness.spawnRequestWorker({ managerKey: key, title: 'guarded request', prompt: 'Write result', workspace, impl: 'builtin', origin: { trigger_type: 'message' }, report_to: { channel_id: 'wechat', session_id: 'request-production' } }, authority)
    await waitUntil(async () => (await stack.harness.findWorker(worker.worker_id))?.worker.incarnations[0].state === 'idle')
    expect(await fs.readFile(join(workspace, 'result.txt'), 'utf8')).toBe('guarded Engine result')
    expect((await stack.requestGuard.load(worker.worker_id))!.request.request_id).toBe(request.request_id)
    const stored = JSON.parse(await fs.readFile(join(stack.builtinDataDir, worker.worker_id, 'context.json'), 'utf8'))
    expect(stored.request_runtime).toBeUndefined()
    expect(stored.origin.request).toMatchObject({ request_id: request.request_id, execution_scope: 'request' })
    expect(rpc).toHaveBeenCalled()
    await stack.adapters.get('builtin')!.dispose()
  })

  async function verifyPermissionRefresh(kind: 'group' | 'friend', connection?: LLMConnectionInfo): Promise<void> {
    let modelRequests = llm.adapter.stream as ReturnType<typeof vi.fn>
    if (connection) {
      const { createAdapter } = await import('../../src/engine/llm-adapter.js')
      const actual = createAdapter({ endpoint: connection.endpoint, apikey: connection.apikey, format: connection.format })
      modelRequests = vi.spyOn(actual, 'stream') as unknown as ReturnType<typeof vi.fn>
      vi.mocked(agentHandlerModule.adapterFromSdkEnv).mockReturnValue(actual as never)
    }
    const timeout = connection ? 90000 : 8000
    const { agent, internals } = boot(connection ? makeConfig({ modelConfig: { powerful: connection, cost_effective: connection } }) : undefined), stack = internals.managerStack!, runtime = internals as any
    // This acceptance isolates Worker execution; request event routing is outside this test.
    const harnessInternal = stack.harness as any
    harnessInternal.deps.onEvent = async () => ({ consumed: true })
    harnessInternal.deps.onOperationNotification = async () => ({ consumed: true })
    vi.spyOn(ConfigLoader, 'getRuntimeBearer').mockReturnValue('fixture-runtime-bearer')
    const key = 'wechat::request-production' as ManagerKey, workspace = join(tmpRoot, 'request-workspace')
    await fs.mkdir(workspace)
    const now = new Date().toISOString()
    const friend = { id: 'owner', display_name: 'Owner', permission: 'master', created_at: now, updated_at: now,
      channel_identities: [{ channel_id: 'wechat', platform_user_id: 'owner-platform' }] }
    const group = { kind: 'group', subject_id: key, is_master: false, resolved: testPrincipal() } as any
    group.resolved = structuredClone(group.resolved); group.resolved.tool_access.file_io = false; group.resolved.tool_access.shell = false; group.resolved.storage = null
    const owner = { kind: 'friend', subject_id: 'owner', is_master: true, resolved: { ...structuredClone(testPrincipal()), storage: null } } as any
    owner.resolved.tool_access.shell = false; owner.resolved.tool_access.file_io = false
    const rpc = vi.spyOn(runtime.rpcClient, 'call').mockImplementation(async (_port, method) => {
      if (method === 'resolve_friend') return { friend }
      throw new Error('unexpected fixture RPC')
    })
    vi.spyOn(runtime.rpcClient, 'callSensitive').mockImplementation(async (_port, method, params: any) => {
      if (method === 'issue_agent_cli_credential') return { token: 'fixture-cli-token', expires_at: new Date(Date.now() + 60000).toISOString() }
      if (method === 'resolve_request_permission_sources') return structuredClone({ group, friend: owner })
      if (method === 'resolve_request_permission_source') return { source: structuredClone(params.kind === 'group' ? group : owner) }
      throw new Error('unexpected sensitive fixture RPC')
    })
    const [source] = await stack.trustedHumanInputs.capture(key, [{ platform_message_id: 'original-request', session: { channel_id: 'wechat', session_id: 'request-production', type: 'group' },
      sender: { platform_user_id: 'owner-platform', platform_display_name: 'Owner' }, content: { type: 'text', text: 'Write the result in my authorized workspace' }, features: { is_mention_crab: true }, platform_timestamp: now }])
    const request = await stack.conversationRequests.forInputs(key, [source]).create({ source_id: source.source_id, delivery: 'origin' })
    const authority = new ConversationRequestAuthority(stack.conversationRequests, key, request.request_id, 'request', async kind => structuredClone(kind === 'group' ? group : owner))
    const publicAuthority = new ConversationRequestAuthority(stack.conversationRequests, key, request.request_id, 'group', async () => structuredClone(group))
    if (!connection) llm.queue.push({ text: '等待 shell 权限', stopReason: 'end_turn' })
    const { worker } = await stack.harness.spawnRequestWorker({ managerKey: key, title: 'permission update', prompt: 'Create live.txt in your working directory with text live, using Bash. If Bash is absent, reply waiting and end this turn. Keep this task open: do not call finish_task while waiting. After a host permission update, inspect your current tools and complete the original write; do not ask for another human message.', impl: 'builtin',
      origin: { trigger_type: 'message' }, report_to: { channel_id: 'wechat', session_id: 'request-production' } }, kind === 'group' ? publicAuthority : authority)
    const originalIncarnation = worker.incarnations[0]
    await waitUntil(async () => (await stack.harness.findWorker(worker.worker_id))?.worker.incarnations[0].state === 'idle', timeout)
    const workerTurns = () => modelRequests.mock.calls.map(([params]) => params as Parameters<LLMAdapter['stream']>[0])
      .filter(params => params.tools.some(tool => tool.name === 'finish_task'))
    const [firstRequest] = workerTurns()
    expect(firstRequest.systemPrompt).toContain('只暂停这一步')
    expect(firstRequest.tools.some(tool => tool.name === 'Bash')).toBe(false)
    const beforeRefresh = workerTurns().length
    const changed = kind === 'group' ? group : owner
    changed.resolved.tool_access.shell = true
    changed.resolved.tool_access.file_io = true
    if (!connection) llm.queue.push({ toolCalls: [{ name: 'Bash', id: 'newly-granted-shell', input: { command: 'printf live > live.txt' } }], stopReason: 'tool_use' },
      { text: '完成', stopReason: 'end_turn' })
    vi.spyOn(ConfigLoader, 'pull').mockResolvedValueOnce({ config: { ...runtime.config, agent_config: runtime.agentConfig, runtime_config_authenticated: true }, revision: (runtime.configRevision ?? 0) + 1 })
    await runtime.onEvent({ type: 'admin.agent_config_invalidated', payload: { config_revision: (runtime.configRevision ?? 0) + 1, domains: ['permissions'] } })
    // The Manager is scripted to stay silent. A permission refresh alone must not dispatch another builtin turn.
    expect(workerTurns()).toHaveLength(beforeRefresh)
    await expect(fs.stat(join(originalIncarnation.workspace, 'live.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    const tools = buildWorkerTools({
      harness: stack.harness, requestGuard: stack.requestGuard,
      requestControl: { scope: kind === 'group' ? 'shared' : 'request', authority: async () => kind === 'group' ? publicAuthority : authority },
      context: () => ({ managerKey: key, episodeId: 'permission-update', creatorFriendId: friend.id,
        reportTo: { channel_id: 'wechat', session_id: 'request-production' } }),
    })
    const continuation = await tools.find(tool => tool.name === 'send_to_worker')!.call({
      worker_id: worker.worker_id, text: 'Continue the original write using the current tools.',
    }, {})
    expect(continuation.isError).toBe(false)
    expect(JSON.parse(continuation.output)).toMatchObject({ status: 'delivered', worker_id: worker.worker_id })
    await waitUntil(async () => (await fs.readFile(join(originalIncarnation.workspace, 'live.txt'), 'utf8').catch(() => '')).trim() === 'live', timeout)
    expect(workerTurns()[beforeRefresh].tools.some(tool => tool.name === 'Bash')).toBe(true)
    expect((await stack.requestGuard.load(worker.worker_id))!.request.request_id).toBe(request.request_id)
    expect((await stack.harness.findWorker(worker.worker_id))!.worker.incarnations).toHaveLength(1)
    expect((await stack.conversationRequests.get(key, request.request_id))!.record.worker_ids).toEqual([worker.worker_id])
    await waitUntil(async () => ['idle', 'exited'].includes((await stack.harness.findWorker(worker.worker_id))?.worker.incarnations[0].state ?? ''), timeout)
    const turns = modelRequests.mock.calls.length
    await stack.harness.refreshPermissions()
    expect(modelRequests.mock.calls.length).toBe(turns)
    const ordinaryRpc = vi.mocked(runtime.rpcClient.call).getMockImplementation()!
    const sensitiveRpc = vi.mocked(runtime.rpcClient.callSensitive).getMockImplementation()!
    await agent.stop()
    agents.delete(agent)
    const restarted = boot(connection ? makeConfig({ modelConfig: { powerful: connection, cost_effective: connection } }) : undefined)
    const restored = restarted.internals as any
    vi.mocked(restored.rpcClient.call).mockImplementation(ordinaryRpc)
    vi.mocked(restored.rpcClient.callSensitive).mockImplementation(sensitiveRpc)
    const restoredStack = restored.managerStack as ManagerStack
    ;(restoredStack.harness as any).deps.onEvent = async () => ({ consumed: true })
    ;(restoredStack.harness as any).deps.onOperationNotification = async () => ({ consumed: true })
    await restoredStack.harness.refreshPermissions()
    await restoredStack.harness.refreshPermissions()
    expect(modelRequests.mock.calls.length).toBe(turns)
    expect((await restoredStack.harness.findWorker(worker.worker_id))!.worker.incarnations).toHaveLength(1)
    await restarted.agent.stop()
    agents.delete(restarted.agent)
  }

  it.each(['group', 'friend'] as const)('applies a %s permission change on the next authorized turn of the same Worker without another human message', kind => verifyPermissionRefresh(kind))

  it.skipIf(!process.env.CRABOT_ACCEPTANCE_PROVIDER_DIR)('real model continues the same waiting Worker on the next authorized turn after a permission change', async () => {
    const { ModelProviderManager } = await import('../../../crabot-admin/src/model-provider-manager.js')
    const manager = new ModelProviderManager(process.env.CRABOT_ACCEPTANCE_PROVIDER_DIR!)
    // Load-only: do not initialize, seed, or mutate the live provider store.
    await (manager as any).loadData()
    const global = manager.getGlobalConfig()
    const providerId = process.env.CRABOT_ACCEPTANCE_PROVIDER_ID
    const modelId = process.env.CRABOT_ACCEPTANCE_MODEL_ID
    if (Boolean(providerId) !== Boolean(modelId)) throw new Error('Acceptance provider and model overrides must be supplied together')
    const connection = await manager.buildConnectionInfo(providerId ?? global.default_llm_provider_id!, modelId ?? global.default_llm_model_id!)
    await verifyPermissionRefresh('group', connection)
  }, 180000)

  it('query_worker 返回的化身 ID 可直接读取真实分支活动，不会读到主线', async () => {
    const { internals } = boot()
    const runtime = internals as any
    const harness = internals.managerStack!.harness
    const managerKey = 'wechat::branch-observation' as ManagerKey
    llm.queue.push({ text: '主线独有的正文', stopReason: 'end_turn' })
    const { workerId, workspace } = await spawnBuiltin(internals, managerKey)
    await waitUntil(async () => (await harness.findWorker(workerId))?.worker.incarnations[0].state === 'idle')
    const tools = buildWorkerTools({
      harness,
      context: () => ({ managerKey, episodeId: 'branch-observation', creatorFriendId: 'friend-f1',
        reportTo: { channel_id: 'wechat', session_id: 'branch-observation' } }),
      readWorkerActivity: (params) => runtime.readWorkerActivity(params),
    })
    llm.queue.push(
      { toolCalls: [{ name: 'Bash', id: 'branch-observation-shell', input: {
        command: 'printf 42 > branch-observation.txt',
      } }], stopReason: 'tool_use' },
      { text: '分支独有的计算结果：42', stopReason: 'end_turn' },
    )
    const result = await tools.find(tool => tool.name === 'query_worker')!.call({
      worker_id: workerId, question: '执行独立计算并写出结果',
    }, {})
    expect(result.isError).toBe(false)
    const query = JSON.parse(result.output)
    expect(query.fork_incarnation_id).toEqual(expect.any(String))
    await waitUntil(async () => (await harness.findWorker(workerId))!.worker.incarnations
      .some(item => item.incarnation_id === query.fork_incarnation_id && item.state === 'exited'))
    const activity = await tools.find(tool => tool.name === 'get_worker_activity')!.call({
      worker_id: workerId, incarnation_id: query.fork_incarnation_id, view: 'all',
    }, {})
    expect(activity.isError).toBe(false)
    expect(JSON.parse(activity.output).incarnation_id).toBe(query.fork_incarnation_id)
    expect(activity.output).toContain('分支独有的计算结果：42')
    expect(activity.output).toContain('branch-observation-shell')
    expect(activity.output).not.toContain('主线独有的正文')
    expect(await fs.readFile(join(workspace, 'branch-observation.txt'), 'utf8')).toBe('42')
  })

  it('主线 LLM 硬失败后后台 Shell 保活，真实结果通过新化身接续消费', async () => {
    const { internals } = boot()
    const runtime = internals as any
    await runtime.agentHandler.releaseRecoveredWorkerEntityExits()
    const harness = internals.managerStack!.harness
    const stream = vi.mocked(llm.adapter.stream)
    const originalStream = stream.getMockImplementation()!
    let workerCalls = 0
    stream.mockImplementation(async function* (params) {
      if (params.tools?.some((tool) => tool.name === 'finish_task') && ++workerCalls === 2) {
        throw Object.assign(new Error('synthetic permanent LLM failure'), { status: 401 })
      }
      yield* originalStream(params)
    })
    llm.queue.push({ toolCalls: [{ name: 'Bash', id: 'main-bg', input: {
      command: 'while [ ! -f release-main ]; do sleep 0.05; done; printf 42 > main-answer.txt',
    } }], stopReason: 'tool_use' })
    const { workerId, workspace } = await spawnBuiltin(internals, 'wechat::main-shell-failure' as ManagerKey)
    try {
      await waitUntil(async () => (await harness.findWorker(workerId))?.worker.incarnations[0].state === 'exited', 18_000)
      expect((await harness.findWorker(workerId))!.worker.incarnations[0].ended_reason).toBe('crashed')
      const registry = runtime.agentHandler.getBuiltinBgEntityRegistry()
      const shell = (await registry.list({ type: 'shell' })).find((record: any) => record.owner.worker_id === workerId)!
      expect(shell.owner.incarnation_id).toBeUndefined()
      expect(shell.status).toBe('running')
      expect(() => process.kill(shell.pgid, 0)).not.toThrow()
      llm.queue.push(
        { toolCalls: [{ name: 'Bash', id: 'main-check', input: { command: 'cat main-answer.txt' } }], stopReason: 'tool_use' },
        FINISH,
      )
      await fs.writeFile(join(workspace, 'release-main'), '')
      await waitUntil(async () => (await registry.get(shell.entity_id))?.exit_notification?.status === 'delivered')
      await waitUntil(async () => {
        const worker = (await harness.findWorker(workerId))!.worker
        return worker.incarnations.length === 2 && worker.incarnations[1].state === 'exited'
      })
      expect(await fs.readFile(join(workspace, 'main-answer.txt'), 'utf8')).toBe('42')
      expect((await harness.findWorker(workerId))!.worker.incarnations[1].ended_reason).toBe('completed')
      const session = await fs.readFile(join(internals.managerStack!.builtinDataDir, workerId, 'session.jsonl'), 'utf8')
      expect(session).toContain('<bg-notification>')
      expect(session).toContain(shell.entity_id)
      expect(session).toContain('main-check')
      const readResults = stream.mock.calls.flatMap(([params]) => params.messages.flatMap((message) =>
        'toolResults' in message ? message.toolResults : [],
      )).filter((block) => block.tool_use_id === 'main-check')
      expect(readResults).toEqual(expect.arrayContaining([expect.objectContaining({
        content: expect.stringContaining('42'), is_error: false,
      })]))
      await Promise.all([...(harness as any).stateChangeTails.values()])
    } finally {
      await fs.writeFile(join(workspace, 'release-main'), '')
    }
  }, 35_000)

  it.each(['main_completes', 'stop_worker'] as const)('生产分支后台 Shell 的完成与停止不会串线：%s', async (action) => {
    const { internals } = boot()
    const runtime = internals as any
    await runtime.agentHandler.releaseRecoveredWorkerEntityExits()
    const harness = internals.managerStack!.harness
    llm.queue.push({ text: '主线待命', stopReason: 'end_turn' })
    const { workerId, workspace } = await spawnBuiltin(internals, 'wechat::branch-shell' as ManagerKey)
    await waitUntil(async () => (await harness.findWorker(workerId))?.worker.incarnations[0].state === 'idle')
    llm.queue.push(
      { toolCalls: [{ name: 'Bash', id: 'branch-bg', input: {
        command: 'while [ ! -f release-branch ]; do sleep 0.05; done; printf 42 > branch-answer.txt',
      } }], stopReason: 'tool_use' },
      { text: '等待分支脚本完成', stopReason: 'end_turn' },
    )
    const query = await harness.queryWorker(workerId, '执行独立计算；完成后读取输出')
    const branch = async () => (await harness.findWorker(workerId))!.worker.incarnations.find((item) => item.seq === query.fork_seq)!
    const branchId = (await branch()).incarnation_id!
    try {
      await waitUntil(async () => (await branch()).state === 'idle', 18_000)
      const registry = runtime.agentHandler.getBuiltinBgEntityRegistry()
      const records = await registry.list({ type: 'shell' })
      const shell = records.find((record: any) => record.owner.incarnation_id === branchId)!
      expect(shell).toMatchObject({ status: 'running', owner: { worker_id: workerId, incarnation_id: branchId } })
      if (action === 'stop_worker') {
        await harness.requestWorkerStop(workerId)
        await waitUntil(async () => (await registry.get(shell.entity_id)).status !== 'running' &&
          (await harness.findWorker(workerId))!.worker.incarnations.every((item) => item.state === 'exited'))
        await waitUntil(async () => !await runtime.agentHandler.hasRunningBgForWorker(workerId, undefined, 'all'))
        expect(await (harness as any).queryReceiptStore.get(workerId, query.query_id)).toMatchObject({ state: 'failed' })
        const verified = await harness.requestWorkerStop(workerId)
        expect(verified.status).toBe('succeeded')
        expect((await harness.findWorker(workerId))!.worker.task.status).toBe('closed')
        return
      }
      llm.queue.push(FINISH)
      await harness.sendToWorker(workerId, '主线可以结束')
      await waitUntil(async () => (await harness.findWorker(workerId))?.worker.incarnations[0].state === 'exited')
      expect((await registry.get(shell.entity_id)).status).toBe('running')
      expect((await branch()).state).toBe('idle')
      llm.queue.push(
        { toolCalls: [{ name: 'Bash', id: 'branch-check', input: { command: 'cat branch-answer.txt' } }], stopReason: 'tool_use' },
        { toolCalls: [{ name: 'finish_task', id: 'branch-finish', input: { outcome: 'completed', summary: '已核验真实分支结果 42' } }], stopReason: 'tool_use' },
      )
      await fs.writeFile(join(workspace, 'release-branch'), '')
      await waitUntil(async () => (await branch()).state === 'exited')
      expect(await fs.readFile(join(workspace, 'branch-answer.txt'), 'utf8')).toBe('42')
      expect(await registry.get(shell.entity_id)).toMatchObject({ exit_notification: { status: 'delivered' } })
      expect(await (harness as any).queryReceiptStore.get(workerId, query.query_id)).toMatchObject({ state: 'completed' })
      expect((await harness.findWorker(workerId))!.worker.incarnations[0].state).toBe('exited')
      const settled = vi.fn()
      await harness.sendToExecutionBranch(workerId, branchId, '迟到的后台结果', 'late', settled)
      expect(settled).toHaveBeenCalledWith(expect.objectContaining({ status: 'dead_letter' }))
      expect((await harness.findWorker(workerId))!.worker.incarnations).toHaveLength(2)
    } finally {
      await fs.writeFile(join(workspace, 'release-branch'), '')
    }
  }, 35_000)

  // --- 验收 1 + 5：端到端拉起 + 工作目录就是 workspace ---

  it('builtin 生产 callback 在同一 Engine burst 下一轮消费新增 MCP，权限仍固定', async () => {
    const { internals } = boot()
    const external: ToolDefinition = { name: 'mcp__scrapling__get', category: 'mcp_skill', description: 'Fetch article',
      inputSchema: { type: 'object' }, isReadOnly: false, call: vi.fn(async () => ({ output: 'fetched', isError: false })) }
    let connected = false
    vi.spyOn((internals as any).mcpConnector, 'getAllTools').mockImplementation(() => connected ? [external] : [])
    const context = { worker_id: 'mcp-dynamic', workspace: { root: tmpRoot }, principal_permissions: BUILTIN_WORKER_PERMISSIONS }
    const builtin = internals.buildBuiltinWorkerRuntime(context)!
    const requests: string[][] = []
    const adapter: LLMAdapter = {
      async *stream(params) {
        requests.push(params.tools.map(tool => tool.name))
        if (requests.length === 1) {
          connected = true
          yield* chunksFromContent([{ type: 'tool_use', id: 'too-early', name: external.name, input: {} }], 'tool_use')
        } else if (requests.length === 2) yield* chunksFromContent([{ type: 'tool_use', id: 'fetch', name: external.name, input: {} }], 'tool_use')
        else yield* chunksFromContent([{ type: 'text', text: 'done' }], 'end_turn')
      },
      updateConfig() {},
    }
    const result = await engineModule.runEngine({ prompt: 'Fetch article', adapter, options: {
      model: builtin.model, systemPrompt: builtin.systemPrompt, tools: builtin.tools, maxTurns: 3,
    } })
    expect(result.outcome).toBe('completed')
    expect(requests[0]).not.toContain(external.name)
    expect(requests[1]).toContain(external.name)
    expect(external.call).toHaveBeenCalledOnce()
    const restricted = internals.buildBuiltinWorkerRuntime({ ...context, principal_permissions: {
      ...BUILTIN_WORKER_PERMISSIONS, tool_access: { ...BUILTIN_WORKER_PERMISSIONS.tool_access, mcp_skill: false },
    } })!
    expect(resolveTools(restricted).map(tool => tool.name)).not.toContain(external.name)
  })

  it('桌面与 guidance 仅提供给已授权主线，子 Agent 保持原能力边界', async () => {
    const { internals } = boot()
    const desktop = { name: 'mcp__computer-use__get_state', category: 'desktop', description: 'fixture desktop', inputSchema: { type: 'object', properties: {} }, isReadOnly: true, call: vi.fn() }
    vi.spyOn(internals.mcpConnector, 'getAllTools').mockReturnValue([desktop])
    internals.agentConfig.subagents = [{ name: 'reviewer', description: 'review', when_to_use: 'review', role: 'review' }]
    const run = vi.spyOn(internals.builtinSubagentRunner, 'run').mockResolvedValue({ output: 'accepted', isError: false })
    const base = { worker_id: 'desktop-boundary', workspace: { root: tmpRoot } }
    const unknownTools = resolveTools(internals.buildBuiltinWorkerRuntime(base)!)
    expect(unknownTools.map(tool => tool.name)).not.toContain(desktop.name)
    const tools = resolveTools(internals.buildBuiltinWorkerRuntime({ ...base, principal_permissions: BUILTIN_WORKER_PERMISSIONS })!)
    expect(tools.map(tool => tool.name)).toContain(desktop.name)
    expect(tools.map(tool => tool.name)).toContain('load_guidance')
    await tools.find(tool => tool.name === 'delegate_task')!.call({ subagent_type: 'reviewer', task: 'Review the fixture' }, {} as never)
    expect(run).toHaveBeenCalledOnce()
    const [, , , childTools, execution] = run.mock.calls[0] as any[]
    expect(childTools.map((tool: ToolDefinition) => tool.name)).not.toContain(desktop.name)
    expect(childTools.map((tool: ToolDefinition) => tool.name)).not.toContain('load_guidance')
    expect(childTools.map((tool: ToolDefinition) => tool.name)).not.toContain('send_to_subagent')
    expect(execution.resolvedPermissions.tool_access.desktop).toBe(false)
  })

  it('生产主线独立加载项目 guidance，不依赖原装 Skill', async () => {
    const { internals } = boot()
    const runtime = internals.buildBuiltinWorkerRuntime({ principal_permissions: testPrincipal(), worker_id: 'rule-read', workspace: { root: tmpRoot } })!
    const tool = resolveTools(runtime).find(tool => tool.name === 'load_guidance')!
    const result = await tool.call({ name: 'worker.project-context' }, {} as never)
    expect(result.isError).toBe(false)
    expect(result.output).toContain('由同一工作区的主线本地提交')
    expect(result.output).toContain('只读、问答和一次性文件处理不初始化项目')
  })

  it('验收 1/5：manager 不传 builtin → 真的拉起 worker，worker 真的执行了一次工具调用，且 cwd = spec.workspace', async () => {
    const { internals } = boot()
    llm.queue.push(
      { toolCalls: [{ name: 'Bash', id: 'c1', input: { command: 'pwd > pwd.txt' } }], stopReason: 'tool_use' },
      FINISH,
    )

    const managerKey = (`test::${'friend-f1'}` as ManagerKey)
    const { workspace } = await spawnBuiltin(internals, managerKey)

    await waitUntil(async () => {
      const [w] = await internals.managerStack!.harness.listWorkers(managerKey)
      return w.incarnations[0].state === 'exited' && Boolean(await internals.managerStack!.harness.getWorkerTurn(w.worker_id))
    })

    // 语义不变量：工具真的执行了（文件真的被写出来），而且是在 workspace 里执行的。
    const pwd = (await fs.readFile(join(workspace, 'pwd.txt'), 'utf-8')).trim()
    expect(pwd).toBe(await fs.realpath(workspace))

    const [done] = await internals.managerStack!.harness.listWorkers(managerKey)
    expect(done.incarnations[0].ended_reason).toBe('completed')
  })


  // --- P7 J Task 2：worker 权限随派活人身份收敛（端到端，真实生产装配） ---

  it('生产主线实际调用绑定的 Git 工具，动态观察仅进入消息历史', async () => {
    const { internals } = boot()
    llm.queue.push(
      { toolCalls: [{ name: 'inspect_workspace_git', id: 'git-live', input: {} }], stopReason: 'tool_use' },
      FINISH,
    )
    const managerKey = 'test::git-live' as ManagerKey
    const { workerId } = await spawnBuiltin(internals, managerKey)
    await waitUntil(async () => (await internals.managerStack!.harness.listWorkers(managerKey))[0].task.status === 'halted')
    const requests = vi.mocked(llm.adapter.stream).mock.calls.map(([params]) => params).filter((params) => params.tools.some((tool) => tool.name === 'finish_task'))
    const content = requests[1].messages.flatMap((message) => 'toolResults' in message ? message.toolResults : []).find((block) => block.tool_use_id === 'git-live')
    expect(content).toMatchObject({ is_error: false })
    if (!content) throw new Error('missing Git result')
    const result = JSON.parse(content.content.replace(/^\[\d{2}:\d{2}:\d{2}\]\n/, ''))
    expect(result).toMatchObject({ worker_id: workerId, git: { comparison: 'not_repository' } })
    expect(result.incarnation_id).toBeTruthy()
    expect(requests[0].systemPrompt).toBe(requests[1].systemPrompt)
    expect(requests[0].systemPrompt).not.toContain('<workspace-git-observation>')
    expect(JSON.stringify(requests[0].messages)).toContain('<workspace-git-observation>')
    await waitUntil(async () => Boolean(await internals.managerStack!.harness.getWorkerTurn(workerId)))
  })

  it('生产工具装配在 file_io 被拒绝时不暴露 Git 刷新能力', () => {
    const { internals } = boot()
    const builtin = internals.buildBuiltinWorkerRuntime({ worker_id: 'w-denied', workspace: { root: tmpRoot },
      workspace_git: { worker_id: 'w-denied', incarnation_id: 'i-denied', workspace_root: tmpRoot },
      principal_permissions: { ...BUILTIN_WORKER_PERMISSIONS, tool_access: { ...BUILTIN_WORKER_PERMISSIONS.tool_access, file_io: false } },
    })!
    expect(resolveTools(builtin).map((tool) => tool.name)).not.toContain('inspect_workspace_git')
  })

  /**
   * PR F spec 写死给 J 的验收项："worker 权限随发起人身份解析——否则 cutover 当天群里
   * 任何人都能让 worker 干 master 才该能干的事。"
   *
   * 这里走的是**真实生产链路**：真实 `principalResolver`（unified-agent 注入的那份，只把
   * 底下的 admin RPC 换成桩）→ 真实 `ManagerPrincipalStore` → 真实
   * `buildBuiltinWorkerRuntime` → 真实 `buildBuiltinWorkerTools`。
   * 断言落在"worker 到底看得到哪些工具"，不是"某个函数收到了某个参数"。
   */
  describe('P7 J：worker 工具面随派活人身份收敛', () => {
    const MANAGER_KEY = 'wechat::sess-perm' as ManagerKey

    function stubAdmin(internals: AgentInternals, toolAccess: Record<string, boolean>, memoryScopes: string[]): void {
      internals.rpcClient.call = (async (_port: unknown, method: string) => {
        if (method === 'resolve_principal_permissions') {
          return {
            resolved: {
              tool_access: {
                memory: true, messaging: true, task: true, mcp_skill: true,
                file_io: true, browser: true, shell: true, remote_exec: true, desktop: true,
                ...toolAccess,
              },
              cli_access: Object.fromEntries(CLI_DOMAINS.map((d) => [d, 'write'])),
              storage: { workspace_path: '/', access: 'readwrite' },
              memory_scopes: memoryScopes,
            },
            sources: {},
          }
        }
        if (method === 'find_master_friend') return { friend: null }
        return {}
      }) as never
    }

    /** 群里的普通成员（低权限）与 master——两个人在**同一个群**里先后说话。 */
    function friendOf(id: string, permission: 'normal' | 'master'): Friend {
      return {
        id,
        display_name: id,
        permission,
        channel_identities: [],
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      }
    }

    /** 唤醒边界解析（= `routeHumanMessages` 内部做的事），返回 manager 算好的那份档位。 */
    async function speak(internals: AgentInternals, friend: Friend): Promise<ResolvedPermissions | null> {
      const entry = await internals.managerStack!.principals.resolve(MANAGER_KEY, { friend, sessionType: 'private' })
      return entry.permissions
    }

    async function toolNamesFor(
      internals: AgentInternals,
      toolAccess: Record<string, boolean>,
      memoryScopes: string[] = ['team-x'],
    ): Promise<string[]> {
      stubAdmin(internals, toolAccess, memoryScopes)
      const principalPermissions = await speak(internals, friendOf('f-speaker', 'normal'))
      // 派活那一刻 manager 把算好的档位随 spawn 下传（`WorkerToolsContext.principalPermissions`
      // → `SpawnWorkerParams.principal_permissions` → 落 `context.json`）。
      const builtin = internals.buildBuiltinWorkerRuntime({
        worker_id: 'w-perm',
        workspace: { root: tmpRoot },
        origin: { spawned_by_episode: MANAGER_KEY, trigger_type: 'message', creator_friend_id: 'f-speaker' },
        ...(principalPermissions ? { principal_permissions: principalPermissions } : {}),
      })!
      return resolveTools(builtin).map((t) => t.name)
    }

    it('派活人没有 shell 权限 → 派出去的 worker 工具面里真的没有 Bash（文件工具仍在）', async () => {
      const { internals } = boot()
      const names = await toolNamesFor(internals, { shell: false })

      expect(names).not.toContain('Bash')
      expect(names).toContain('Read')
    })

    it('派活人有 shell 权限 → worker 拿得到 Bash（收敛不是一刀切地关掉）', async () => {
      const { internals } = boot()
      const names = await toolNamesFor(internals, { shell: true })

      expect(names).toContain('Bash')
    })

    it('派活人全开（含 messaging）→ worker 仍然拿不到任何 messaging 工具：v3 不变量不被身份放宽', async () => {
      const { internals } = boot()
      const names = await toolNamesFor(internals, {})

      expect(names.filter((n) => n.includes('crab-messaging'))).toEqual([])
      expect(names).not.toContain('send_message')
    })

    it('未解析主体的历史/系统 Worker 仅保留产品职责，不回退资源授权', () => {
      const { internals } = boot()
      const builtin = internals.buildBuiltinWorkerRuntime({
        worker_id: 'w-sys',
        workspace: { root: tmpRoot },
        origin: { spawned_by_episode: 'wechat::never-seen' as ManagerKey, trigger_type: 'scheduled' },
      })!
      const names = resolveTools(builtin).map((t) => t.name)
      // BUILTIN_WORKER_PERMISSIONS 开着 shell/file_io
      expect(names).not.toContain('Bash')
      expect(names).not.toContain('Read')
    })

    // --- PR #59 review 第一条（安全）：权限是身份属性，spawn 时固定，不随会话里谁说话漂移 ---

    /**
     * 等这批 worker 事件唤醒的 manager episode 落完盘再收尾——真实 harness 的 `onEvent` 是
     * 生产接线，worker 一进 idle 就会唤醒 manager 写会话状态，和 afterEach 的 rm 抢目录。
     */
    async function settle(internals: AgentInternals, managerKey: ManagerKey): Promise<void> {
      await waitUntil(async () => {
        const [w] = await internals.managerStack!.harness.listWorkers(managerKey)
        return w.incarnations[0].state !== 'running'
      })
      await waitUntil(async () => {
        const dir = join(process.env.DATA_DIR!, 'agent', 'managers', encodeURIComponent(MANAGER_KEY))
        try {
          return (await fs.readdir(dir)).includes('state.json')
        } catch {
          return false
        }
      })
    }

    /** adapter 落盘的那份 per-worker 上下文（resume/fork/续 burst/重启 revive 都从它重建）。 */
    async function readSpawnContext(internals: AgentInternals, workerId: string): Promise<BuiltinRuntimeContext> {
      const raw = await fs.readFile(join(internals.managerStack!.builtinDataDir, workerId, 'context.json'), 'utf-8')
      return JSON.parse(raw) as BuiltinRuntimeContext
    }

    /** 按发言人分档的 admin 桩：低权限成员没有 shell，master 全开。 */
    function stubAdminPerSpeaker(internals: AgentInternals): void {
      internals.rpcClient.call = (async (_port: unknown, method: string, params: { sender_friend_id?: string }) => {
        if (method === 'resolve_principal_permissions') {
          const isMaster = params.sender_friend_id === 'f-master'
          return {
            resolved: {
              tool_access: {
                memory: true, messaging: true, task: true, mcp_skill: true,
                file_io: true, browser: true, shell: isMaster, remote_exec: isMaster, desktop: isMaster,
              },
              cli_access: Object.fromEntries(CLI_DOMAINS.map((d) => [d, isMaster ? 'write' : 'none'])),
              storage: { workspace_path: '/', access: 'readwrite' },
              memory_scopes: ['group-g'],
            },
            sources: {},
          }
        }
        if (method === 'find_master_friend') return { friend: null }
        return {}
      }) as never
    }

    it('越权复现：低权限主体派出 worker 后主控切换为 Master 私聊主体 → W 的下一轮 / 续 burst / revive 都不得跟着升权', async () => {
      const { internals } = boot()
      stubAdminPerSpeaker(internals)

      // 1. 低权限成员 S 在群里发言 → manager 在唤醒边界算好 S 的档位（没有 shell）。
      const sPerms = await speak(internals, friendOf('f-lowpriv', 'normal'))
      expect(sPerms!.tool_access.shell).toBe(false)

      // 2. manager 以 S 的名义派活：真实 `harness.spawnWorker`，档位随 spawn 下传。
      llm.queue.push({ text: '先歇着', stopReason: 'end_turn' })
      const managerKey = MANAGER_KEY
      const worker = await internals.managerStack!.harness.spawnWorker({
        managerKey,
        title: '干活',
        prompt: '把活干完',
        origin: { spawned_by_episode: MANAGER_KEY, trigger_type: 'message', creator_friend_id: 'f-lowpriv' },
        report_to: { channel_id: 'wechat' as ModuleId, session_id: 'sess-perm' },
        impl: 'builtin',
        principal_permissions: sPerms ?? undefined,
      })
      const atSpawn = internals.buildBuiltinWorkerRuntime(await readSpawnContext(internals, worker.worker_id))!
      expect(resolveTools(atSpawn).map((t) => t.name)).not.toContain('Bash')

      // 3. master 随后在**同一个群**里发言 → session 级缓存被整体覆盖成 master 档位。
      const masterPerms = await speak(internals, friendOf('f-master', 'master'))
      expect(masterPerms!.tool_access.shell).toBe(true)

      // 4. W 的下一轮 turn：`tools` 是 thunk，engine 每轮重新 resolve —— 不得跟着升权。
      expect(resolveTools(atSpawn).map((t) => t.name)).not.toContain('Bash')

      // 5. resume / fork / idle→running 续 burst / 进程重启后的 revive：adapter 从 context.json
      //    重建 ctx 再调工厂（`runtimeFor`）——这条路只认 spawn 那一刻固定下来的那份。
      const onResume = internals.buildBuiltinWorkerRuntime(await readSpawnContext(internals, worker.worker_id))!
      expect(resolveTools(onResume).map((t) => t.name)).not.toContain('Bash')

      await settle(internals, managerKey)
    })

    it('反方向同样成立：Master 私聊派出的 Worker 不会随主控当前主体被降权', async () => {
      const { internals } = boot()
      stubAdminPerSpeaker(internals)

      const masterPerms = await speak(internals, friendOf('f-master', 'master'))
      llm.queue.push({ text: '先歇着', stopReason: 'end_turn' })
      const managerKey = MANAGER_KEY
      const worker = await internals.managerStack!.harness.spawnWorker({
        managerKey,
        title: '干活',
        prompt: '把活干完',
        origin: { spawned_by_episode: MANAGER_KEY, trigger_type: 'message', creator_friend_id: 'f-master' },
        report_to: { channel_id: 'wechat' as ModuleId, session_id: 'sess-perm' },
        impl: 'builtin',
        principal_permissions: masterPerms ?? undefined,
      })

      await speak(internals, friendOf('f-lowpriv', 'normal'))

      const onResume = internals.buildBuiltinWorkerRuntime(await readSpawnContext(internals, worker.worker_id))!
      expect(resolveTools(onResume).map((t) => t.name)).toContain('Bash')

      await settle(internals, managerKey)
    })

    it('权限固定不等于配置也固定：改了 model slot，同一个 worker 下次起化身用新 model，档位仍是 spawn 那一份', async () => {
      const { internals } = boot()
      stubAdminPerSpeaker(internals)

      const sPerms = await speak(internals, friendOf('f-lowpriv', 'normal'))
      llm.queue.push({ text: '先歇着', stopReason: 'end_turn' })
      const managerKey = MANAGER_KEY
      const worker = await internals.managerStack!.harness.spawnWorker({
        managerKey,
        title: '干活',
        prompt: '把活干完',
        origin: { spawned_by_episode: MANAGER_KEY, trigger_type: 'message', creator_friend_id: 'f-lowpriv' },
        report_to: { channel_id: 'wechat' as ModuleId, session_id: 'sess-perm' },
        impl: 'builtin',
        principal_permissions: sPerms ?? undefined,
      })

      // 生产权威路径：invalidation 后的 authenticated pull。worker 读 cost_effective slot。
      await applyConfigViaPull(internals, { cost_effective: connInfo('model-B') })
      await speak(internals, friendOf('f-master', 'master'))

      const next = internals.buildBuiltinWorkerRuntime(await readSpawnContext(internals, worker.worker_id))!
      // 运行配置现取：新化身用新 model。
      expect(next.model).toBe('model-B')
      // 权限固定：仍是 spawn 那一刻 S 的档位。
      expect(resolveTools(next).map((t) => t.name)).not.toContain('Bash')

      await settle(internals, managerKey)
    })
  })

  // --- 验收 6：hookRegistry 在生产路径上确实生效 ---

  it('验收 6：worker 在 Bash 里跑受禁 crabot 命令 → 被 CLI 权限闸拦下，命令没有真的执行', async () => {
    const { internals } = boot()
    const marker = join(tmpRoot, 'should-not-exist.txt')
    llm.queue.push(
      {
        // 未识别的 crabot 子命令 → cli-permission-gate fail-closed；`&& touch` 是探针。
        toolCalls: [{ name: 'Bash', id: 'c1', input: { command: `crabot zzz-not-a-real-subcommand && touch ${marker}` } }],
        stopReason: 'tool_use',
      },
      FINISH,
    )

    const managerKey = (`test::${'friend-hook'}` as ManagerKey)
    const { workerId } = await spawnBuiltin(internals, managerKey)
    await waitUntil(async () => {
      const [w] = await internals.managerStack!.harness.listWorkers(managerKey)
      return w.task.status === 'halted'
    })

    const sessionPath = join(internals.managerStack!.builtinDataDir, workerId, 'session.jsonl')
    expect(await fs.readFile(sessionPath, 'utf-8')).toContain('PERMISSION_DENIED')
    await expect(fs.access(marker)).rejects.toThrow()
  })

  // --- 验收 4 + 5：工具集逐项断言 ---

  describe('验收 4/5：worker 的工具集', () => {
    const skills: SkillConfig[] = [
      ...REQUIRED_MAINLINE_SKILLS,
      { id: 'demo-skill', name: 'demo-skill', description: '演示技能', skill_dir: '/tmp/skills/demo' },
    ]

    function toolNames(internals: AgentInternals, workspaceRoot: string): string[] {
      const builtin = internals.buildBuiltinWorkerRuntime({ principal_permissions: testPrincipal(),
        worker_id: 'w-tools',
        workspace: { root: workspaceRoot },
        origin: { spawned_by_episode: 'wechat::s', trigger_type: 'message' },
      })!
      return resolveTools(builtin).map((t) => t.name)
    }

    it('装了文件/shell、主线 Skill 和 tmp-page，且没有任何 crab-memory 工具', () => {
      const { internals } = boot(makeConfig({ skills, tmpPageBaseUrl: 'https://example.test' }))
      const names = toolNames(internals, tmpRoot)

      for (const n of ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'Skill']) {
        expect(names, `应装 ${n}`).toContain(n)
      }
      expect(names).toContain('tmp_page_create')
      expect(names.filter((name) => name.startsWith('mcp__crab-memory__'))).toEqual([])
    })

    it('mcp_skill 关闭只移除第三方 MCP/Skill，不移除 builtin 固定产品能力', () => {
      const { internals } = boot(makeConfig({
        skills,
        tmpPageBaseUrl: 'https://example.test',
        imageConfig: connInfo('image-model'),
      }))
      const principalPermissions: ResolvedPermissions = {
        ...BUILTIN_WORKER_PERMISSIONS,
        tool_access: { ...BUILTIN_WORKER_PERMISSIONS.tool_access, mcp_skill: false },
      }
      const builtin = internals.buildBuiltinWorkerRuntime({
        worker_id: 'w-product-tools',
        workspace: { root: tmpRoot },
        principal_permissions: principalPermissions,
      })!
      const names = resolveTools(builtin).map((tool) => tool.name)

      expect(names).toContain('Skill')
      expect(names.filter((name) => name.startsWith('tmp_page_'))).toEqual([
        'tmp_page_create',
        'tmp_page_update',
        'tmp_page_read_events',
        'tmp_page_delete',
        'tmp_page_list',
      ])
      expect(names).toContain('mcp__crab-image__generate_image')
    })

    it('不会恢复 builtin_tool_config 已明确禁用的生图工具', () => {
      const { internals } = boot(makeConfig({
        skills,
        tmpPageBaseUrl: 'https://example.test',
        imageConfig: connInfo('image-model'),
        builtinToolConfig: { disabled_tools: ['mcp__crab-image__generate_image'] },
      }))
      const principalPermissions: ResolvedPermissions = {
        ...BUILTIN_WORKER_PERMISSIONS,
        tool_access: { ...BUILTIN_WORKER_PERMISSIONS.tool_access, mcp_skill: false },
      }
      const builtin = internals.buildBuiltinWorkerRuntime({
        worker_id: 'w-image-disabled',
        workspace: { root: tmpRoot },
        principal_permissions: principalPermissions,
      })!
      const names = resolveTools(builtin).map((tool) => tool.name)

      expect(names).not.toContain('mcp__crab-image__generate_image')
      expect(names).toContain('tmp_page_create')
    })

    it('builtin tools always include persistent bg shell support and bind ownership to the worker', () => {
      const { internals } = boot()
      const builtin = internals.buildBuiltinWorkerRuntime({ principal_permissions: testPrincipal(),
        worker_id: 'w-bg-owner',
        workspace: { root: tmpRoot },
        origin: { spawned_by_episode: 'wechat::s', trigger_type: 'message' },
      })!
      const names = resolveTools(builtin).map((t) => t.name)
      expect(names).toEqual(expect.arrayContaining(['Bash', 'Output', 'Kill', 'ListEntities']))

      const options = internals.agentHandler!.createBuiltinBgToolOptions('w-bg-owner')
      expect(options.bgEntityCtx.owner.worker_id).toBe('w-bg-owner')
      expect(options.bgEntityCtx.taskId).toBe('w-bg-owner')
      expect(options.bgToolDeps.taskId).toBe('w-bg-owner')
    })

    it('missing AgentHandler fails loudly instead of silently falling back to synchronous Bash', () => {
      const { internals } = boot()
      internals.agentHandler = undefined
      const runtime = internals.buildBuiltinWorkerRuntime({ principal_permissions: testPrincipal(),
        worker_id: 'w-no-handler', workspace: { root: tmpRoot },
        origin: { spawned_by_episode: 'wechat::s', trigger_type: 'message' },
      })!
      expect(() => resolveTools(runtime)).toThrow(/AgentHandler is required/)
    })

    it('不含 messaging / set_cwd / goal 相关，也不含本阶段明确排除的那几个（逐项断言）', () => {
      const { internals } = boot(makeConfig({ skills }))
      const names = toolNames(internals, tmpRoot)

      // messaging 整面（v3：worker 不直接跟人类说话）
      for (const n of [
        'mcp__crab-messaging__send_message',
        'mcp__crab-messaging__get_message',
        'mcp__crab-messaging__read_feishu_document',
        'send_message',
      ]) {
        expect(names, `不该装 ${n}`).not.toContain(n)
      }
      expect(names.filter((n) => n.startsWith('mcp__crab-messaging__'))).toEqual([])
      // 工作目录不可中途切换（决策 3）
      expect(names).not.toContain('set_cwd')
      // goal 相关（决策 4）
      expect(names).not.toContain('set_task_goal')
      // 本阶段排除项
      for (const n of [
        'delegate_task', 'todo', 'find_task', 'get_task_progress',
        'list_active_subagents', 'get_subagent_output', 'stop_subagent', 'request_restart',
      ]) {
        expect(names, `不该装 ${n}`).not.toContain(n)
      }
    })

    it('工具的 cwd 恒等于 ctx.workspace.root（换一个 workspace 就换一个 cwd）', async () => {
      const { internals } = boot()
      const wsA = join(tmpRoot, 'ws-a')
      const wsB = join(tmpRoot, 'ws-b')
      await fs.mkdir(wsA, { recursive: true })
      await fs.mkdir(wsB, { recursive: true })

      for (const ws of [wsA, wsB]) {
        const builtin = internals.buildBuiltinWorkerRuntime({ principal_permissions: testPrincipal(), worker_id: 'w-cwd', workspace: { root: ws } })!
        const bash = resolveTools(builtin).find((t) => t.name === 'Bash')!
        const res = await bash.call({ command: 'pwd' }, { signal: new AbortController().signal })
        expect(String(res.output).trim()).toContain(await fs.realpath(ws))
      }
    })
  })

  // --- 验收 3：运行配置现取 ---

  it('验收 3：改 model slot 后起的新化身用新配置；已经起好的化身用的还是旧的', async () => {
    const runEngineSpy = vi.spyOn(engineModule, 'runEngine')
    const { internals } = boot()

    // 第一个 worker：跑一轮 end_turn 就停在 idle（化身还活着）。
    llm.queue.push({ text: '先歇着', stopReason: 'end_turn' })
    const objA = (`test::${'friend-a'}` as ManagerKey)
    await spawnBuiltin(internals, objA)
    await waitUntil(async () => {
      const [w] = await internals.managerStack!.harness.listWorkers(objA)
      return w.incarnations[0].state === 'idle'
    })
    expect(workerBurstModels(runEngineSpy)).toEqual(['model-A'])

    // 生产配置变更由 authenticated pull 驱动（update_config 已退役）。worker 读 cost_effective slot。
    await applyConfigViaPull(internals, { cost_effective: connInfo('model-B') })

    // 已经起好的那个化身不受影响：它那次 burst 仍记 model-A，没有被追溯改写。
    expect(workerBurstModels(runEngineSpy)).toEqual(['model-A'])

    // 新起的化身现取到 model-B。
    llm.queue.push(FINISH)
    const objB = (`test::${'friend-b'}` as ManagerKey)
    await spawnBuiltin(internals, objB)
    await waitUntil(async () => {
      const [w] = await internals.managerStack!.harness.listWorkers(objB)
      return w.task.status === 'halted'
    })
    expect(workerBurstModels(runEngineSpy)).toEqual(['model-A', 'model-B'])
  })

  // --- 验收 2：重启后 revive ---

  it('验收 2：换一个 UnifiedAgent 实例（内存态全丢）后，send_to_worker 仍能透明接续已终态的 worker', async () => {
    const { agent: firstAgent, internals: first } = boot()
    llm.queue.push(FINISH)
    const managerKey = (`test::${'friend-revive'}` as ManagerKey)
    const { workerId } = await spawnBuiltin(first, managerKey)
    await waitUntil(async () => {
      const [w] = await first.managerStack!.harness.listWorkers(managerKey)
      return w.incarnations[0].state === 'exited' && Boolean(await first.managerStack!.harness.getWorkerTurn(workerId))
    })
    await firstAgent.stop()

    // ---- 模拟进程重启：同一个 DATA_DIR 上重新装配一整套栈，内存里的 instances / 配置表全空。
    const { internals: restarted } = boot()
    llm.queue.push(FINISH)
    await restarted.managerStack!.harness.sendToWorker(workerId, '接着干')

    const [revived] = await restarted.managerStack!.harness.listWorkers(managerKey)
    // 新化身由重启后那套栈的注入工厂现取配置拉起来（seq=2），任务被接续。
    expect(revived.incarnations).toHaveLength(2)
    expect(revived.incarnations[1].seq).toBe(2)
    await waitUntil(async () => {
      const [w] = await restarted.managerStack!.harness.listWorkers(managerKey)
      return w.incarnations[1].state === 'exited'
    })
  })

  // --- systemPrompt：v3 worker 契约尾巴 ---

  it('真实主控装配可按需加载 child 工具，并读取 idle 父级下的 registry 子任务与通知', async () => {
    const { internals } = boot()
    const key = 'test::child-observation' as ManagerKey
    llm.queue.push({ text: '本轮结束', stopReason: 'end_turn' })
    const { workerId } = await spawnBuiltin(internals, key)
    const stack = internals.managerStack!
    await waitUntil(async () => (await stack.harness.listWorkers(key))[0].incarnations[0].state === 'idle')
    const registry = (internals as any).agentHandler.getBuiltinBgEntityRegistry()
    const now = new Date().toISOString()
    await registry.register({ entity_id: 'agent_observed', type: 'agent', status: 'running',
      owner: { friend_id: '__builtin_worker__', worker_id: workerId }, spawned_by_task_id: workerId,
      spawned_at: now, last_activity_at: now, ended_at: null, exit_code: null,
      task_description: '核对来源', messages_log_file: join(tmpRoot, 'child.jsonl'), result_file: null })
    const deps = (stack.registry as unknown as { deps: ManagerRegistryDeps }).deps
    await stack.principals.resolve(key, { sessionType: 'private', friend: { id: 'friend-f1', display_name: 'Fixture', permission: 'normal', channel_identities: [], created_at: 't', updated_at: 't' } })
    const faceState = createManagerToolFaceState()
    const face = () => deps.toolFace(key, false, undefined, undefined, { ...BUILTIN_WORKER_PERMISSIONS, tool_access: { ...BUILTIN_WORKER_PERMISSIONS.tool_access, task: true } }, undefined, undefined, faceState)
    const call = async (name: string, params: Record<string, unknown>) => {
      const loader = face().find(t => t.name === 'load_tool_family')!
      await loader.call({ family: 'worker' }, {})
      const result = await face().find(t => t.name === name)!.call(params, {})
      expect(result.isError).toBe(false)
      return JSON.parse(result.output)
    }
    expect(await call('get_worker_state', { worker_id: workerId })).toMatchObject({ mainline: { state: 'idle' },
      execution: { state: 'running', active_subagents: [{ subagent_id: 'agent_observed', task: '核对来源' }] } })
    expect(await call('list_worker_subagents', { worker_id: workerId })).toMatchObject({ subagents: [{ subagent_id: 'agent_observed' }] })
    expect(await call('get_worker_subagent_detail', { worker_id: workerId, subagent_id: 'agent_observed' })).toMatchObject({ subagent: { status: 'running' } })
    const trace = await call('get_worker_subagent_trace', { worker_id: workerId, subagent_id: 'agent_observed' })
    expect(trace.events).toEqual([])
    expect(trace.unavailable_reason).toBeTruthy()
    llm.queue.push({ text: '子任务仍在执行，本轮已结束', stopReason: 'end_turn' })
    await stack.harness.sendToWorker(workerId, '推进独立事项')
    await waitUntil(async () => (await stack.harness.readWorkerEvents(workerId)).filter(e => e.kind === 'turn_completed').length === 2)
    const turns = (await stack.harness.readWorkerEvents(workerId)).filter(e => e.kind === 'turn_completed')
    expect(turns.at(-1)?.detail).toMatchObject({ execution: { state: 'running', active_subagents: [{ subagent_id: 'agent_observed' }] } })
    await registry.update('agent_observed', { status: 'completed', ended_at: new Date().toISOString() })
    expect(await call('get_worker_detail', { worker_id: workerId })).toMatchObject({ execution: { state: 'running', notification_pending: true, active_subagents: [] } })
  })

  it('整体停止不能因主线退出就掩盖仍未确认退出的 child', async () => {
    const { internals } = boot()
    const key = 'test::child-stop' as ManagerKey
    llm.queue.push({ text: '等待 child', stopReason: 'end_turn' })
    const { workerId } = await spawnBuiltin(internals, key)
    const harness = internals.managerStack!.harness
    await waitUntil(async () => (await harness.listWorkers(key))[0].incarnations[0].state === 'idle')
    const registry = (internals as any).agentHandler.getBuiltinBgEntityRegistry()
    const now = new Date().toISOString()
    await registry.register({ entity_id: 'agent_unconfirmed', type: 'agent', status: 'running', owner: { friend_id: '__builtin_worker__', worker_id: workerId }, spawned_by_task_id: workerId, spawned_at: now, last_activity_at: now, ended_at: null, exit_code: null, task_description: 'unconfirmed child', messages_log_file: join(tmpRoot, 'child.jsonl'), result_file: null })
    const operation = await harness.requestWorkerStop(workerId)
    expect(operation.status).toBe('unknown')
    expect((await registry.get('agent_unconfirmed'))?.status).toBe('running')
    expect((await harness.listWorkers(key))[0].task.status).toBe('halted')
    await registry.update('agent_unconfirmed', { status: 'completed', ended_at: new Date().toISOString() })
    await (internals as any).agentHandler.releaseRecoveredWorkerEntityExits()
    await waitUntil(async () => (await registry.get('agent_unconfirmed'))?.exit_notification?.status === 'dead_letter')
    expect((await harness.listWorkers(key))[0].incarnations).toHaveLength(1)
  })

  it('重启中断 child 后无需人类输入，持久通知实际进入父 Worker 下一轮', async () => {
    const first = boot()
    const key = 'test::child-restart' as ManagerKey
    llm.queue.push({ text: '等待 child', stopReason: 'end_turn' })
    const { workerId } = await spawnBuiltin(first.internals, key)
    await waitUntil(async () => (await first.internals.managerStack!.harness.listWorkers(key))[0].incarnations[0].state === 'idle')
    const registry = (first.internals as any).agentHandler.getBuiltinBgEntityRegistry()
    const now = new Date().toISOString()
    await registry.register({ entity_id: 'agent_interrupted', type: 'agent', status: 'running', owner: { friend_id: '__builtin_worker__', worker_id: workerId }, spawned_by_task_id: workerId, spawned_at: now, last_activity_at: now, ended_at: null, exit_code: null, task_description: 'child test', messages_log_file: join(tmpRoot, 'child.jsonl'), result_file: null })
    await first.agent.stop()
    const restarted = boot()
    const handler = (restarted.internals as any).agentHandler
    const runner = (restarted.internals as any).builtinSubagentRunner
    await handler.getBuiltinBgEntityRegistry().recoverPersistent()
    await runner.recoverAfterRestart()
    await reconcileManagerStack(restarted.internals.managerStack!)
    llm.queue.push({ text: '已收到子任务中断事实', stopReason: 'end_turn' })
    await handler.releaseRecoveredWorkerEntityExits()
    await waitUntil(async () => (await registry.get('agent_interrupted'))?.exit_notification?.status === 'delivered')
    await waitUntil(async () => (await restarted.internals.managerStack!.harness.listWorkers(key))[0].incarnations[0].state === 'idle')
    const session = await fs.readFile(join(restarted.internals.managerStack!.builtinDataDir, workerId, 'session.jsonl'), 'utf8')
    expect(session).toContain('<sub_agent_notification>')
    expect(session).toContain('agent_interrupted')
    expect(session).toContain('interrupted')
    expect((await registry.list({ type: 'agent' })).length).toBe(1)
  })

  it('idle 重启两次仍续写同一 trace，旧 cursor 可读取真实新增工具结果', async () => {
    let current = boot()
    llm.queue.push({ text: '等待下一步', stopReason: 'end_turn' })
    const key = 'test::trace-restart' as ManagerKey
    const { workerId } = await spawnBuiltin(current.internals, key)
    const idle = async () => {
      const [worker] = await current.internals.managerStack!.harness.listWorkers(key)
      return worker.incarnations[0].state === 'idle' && Boolean(await current.internals.managerStack!.harness.getWorkerTurn(workerId))
    }
    await waitUntil(idle)
    const metaPath = join(current.internals.managerStack!.builtinDataDir, workerId, 'meta-1.json')
    const traceId = JSON.parse(await fs.readFile(metaPath, 'utf8')).trace_id
    const store = () => (current.internals as any).traceStore
    const prefix = structuredClone((await store().getFullTrace(traceId)).spans)
    let offset = prefix.length
    for (let restart = 0; restart < 2; restart++) {
      await current.agent.stop()
      current = boot()
      await reconcileManagerStack(current.internals.managerStack!)
      llm.queue.push(
        { toolCalls: [{ name: 'Bash', id: `restart-${restart}`, input: { command: `printf test-${restart}` } }], stopReason: 'tool_use' },
        { text: `已检查 ${restart}`, stopReason: 'end_turn' },
      )
      await current.internals.managerStack!.harness.sendToWorker(workerId, '继续检查')
      await waitUntil(idle)
      const [worker] = await current.internals.managerStack!.harness.listWorkers(key)
      expect(worker.incarnations).toHaveLength(1)
      expect(JSON.parse(await fs.readFile(metaPath, 'utf8')).trace_id).toBe(traceId)
      const adapter = current.internals.managerStack!.adapters.get('builtin')!
      const window = await adapter.readTrace({ ...worker.incarnations[0], worker_id: workerId } as any, { offset })
      expect(window.unavailableReason).toBeUndefined()
      expect(window.events.some((event) => event.kind === 'tool_result')).toBe(true)
      const trace = await store().getFullTrace(traceId)
      expect(trace.spans.slice(0, prefix.length)).toEqual(prefix)
      expect(window.nextCursor.offset).toBeGreaterThan(offset)
      offset = window.nextCursor.offset
    }
  })

  it.each([false, true])('systemPrompt 不受管理员人格影响，保留 Skill 与 workspace 快照（subagents=%s）', (withSubagents) => {
    const { internals } = boot(makeConfig({
      systemPrompt: '你是测试人格',
      skills: [
        ...REQUIRED_MAINLINE_SKILLS,
        { id: 'demo-skill', name: 'demo-skill', description: '演示技能', skill_dir: '/tmp/skills/demo' },
      ],
      subagents: withSubagents ? [{
        id: 'reviewer', name: 'reviewer', description: '代码审查', when_to_use: '需要审查时使用',
        role: '审查员', workflow: '读取并审查', deliverables: '审查结论',
        model: connInfo('review-model'), max_turns: 3,
        builtin_capabilities: { file_system: true, shell: false, task_intel: false, crab_memory: false, crab_messaging: false },
        allowed_mcp_server_ids: [], allowed_skill_ids: [],
      }] : undefined,
    }))
    const workspaceRoot = join(tmpRoot, 'ws-prompt')
    const agents = '# Workspace rules\nInspect the current implementation before editing.\n'
    const builtin = internals.buildBuiltinWorkerRuntime({ principal_permissions: testPrincipal(),
      worker_id: 'w-prompt',
      workspace: { root: workspaceRoot },
      workspace_instructions: {
        snapshot: { source: 'agents_md', captured_at: '2026-08-21T00:00:00.000Z', digest: 'test-digest' },
        text: agents,
      },
    })!
    const prompt = resolvePrompt(builtin)

    expect(prompt).not.toContain('你是测试人格')
    ;(internals as any).agentConfig.system_prompt = '另一种人格，不应进入 Worker'
    expect(resolvePrompt(builtin)).toBe(prompt)
    expect(prompt).toContain('<available_skills>')
    expect(prompt).toContain('demo-skill')
    expect(prompt).toContain(agents)
    expect(prompt).toContain('<workspace-agents-md>')
    expect(prompt).toContain('你是一个能使用工具完成任务的 AI 助手')
    expect(prompt).toContain('worker.coordination')
    for (const unavailable of [
      'send_message', 'ask_human', 'todo', 'lookup_friend', 'list_groups', 'list_contacts',
      'list_sessions', 'get_subagent_output', 'list_active_subagents', 'find_task',
      'get_task_progress', 'set_task_goal', 'store_memory', 'search_long_term', 'process_highlights',
    ]) {
      expect(prompt, `builtin prompt 不应引导调用 ${unavailable}`).not.toContain(unavailable)
    }
    expect(prompt).not.toContain('主控')
    expect(prompt).not.toContain('Manager')
    expect(prompt).not.toContain('## 你和 Crabot 系统的对话边界')
    expect(prompt).not.toContain('## 可用子 Agent')
    const tools = resolveTools(builtin)
    const delegate = tools.find((tool) => tool.name === 'delegate_task')
    expect(Boolean(delegate)).toBe(withSubagents)
    expect(tools.some(tool => tool.name === 'send_to_subagent')).toBe(withSubagents)
    if (withSubagents) {
      expect(prompt).not.toContain('需要审查时使用')
      expect(delegate!.description).toContain('reviewer')
      expect(delegate!.description).toContain('需要审查时使用')
      expect(delegate!.description).toContain('自动送回结果或错误；需要查看进展或读取通知中未展开的结果时，可使用 Output')
      expect(delegate!.description).toContain('结束本轮不会终止子 Agent')
      expect(delegate!.description).toContain('使用 send_to_subagent，传入原 agent_id')
      expect((delegate!.inputSchema.properties as Record<string, { enum?: string[] }>).subagent_type.enum).toEqual(['reviewer'])
      expect(prompt).toContain('没有其他可推进工作、只缺异步结果时，可以直接结束本轮，不必通过反复调用工具维持回合')
    }
    expect(tools.find((tool) => tool.name === 'Skill')!.description).toContain('BEFORE doing any work')
    expect(tools.find((tool) => tool.name === 'Output')!.description).not.toContain('get_subagent_output')
    expect(prompt).not.toContain('crabot-cli')
    expect(prompt).not.toContain('crabot mcp add')
    expect(prompt).not.toContain('## 记忆存储指引')
    expect(prompt).not.toContain('store_memory')
    expect(prompt).not.toContain('search_memory')
    // 决策 4：goal 模式关闭（GOAL_MODE_DETAILS 段不注入）。
    expect(prompt).not.toContain('## 目标模式详解')

    expect(prompt).toContain(workspaceRoot)
    expect(prompt).toContain('按人类明确的完成条件做必要验证')
    expect(prompt).toContain('已有产物和直接证据足够时立即收口')
    expect(prompt).toContain('没有其他可推进工作、只缺异步结果时，可以直接结束本轮，不必通过反复调用工具维持回合')
  })

  // --- 缺配置时 fail-loud ---

  it('model_config 缺 cost_effective slot → 工厂抛错，spawn 如实落成一次失败尝试（不静默降级）', async () => {
    const { internals } = boot(makeConfig({ modelConfig: { powerful: connInfo('model-A') } }))
    const managerKey = (`test::${'friend-noconf'}` as ManagerKey)

    // Keep this test on the intended factory failure seam instead of the earlier runtime
    // admission guard; Admin now refuses to publish such a config in production.
    // P6-B：registry gate 也要一并旁路——缺 cost_effective 时 builtin 在 registry 里同样
    // not ready（模型 slot 不可解析），那是更靠前的同一 fail-loud 语义，但本测试
    // 的验收点是工厂抛错如实落 failed 尝试。
    const admission = internals.managerStack!.harness.deps.assertExecutionAdmission
    const implReady = internals.managerStack!.harness.deps.assertWorkerImplReady
    // P6-C：纯选择器同样要旁路（缺 cost_effective 时 builtin 在 registry 里 not ready，
    // 选择器会先于工厂抛错——本测试验收的是工厂失败缝）。
    const selector = internals.managerStack!.harness.deps.selectWorkerImpl
    const builtinDefaults = internals.managerStack!.harness.deps.builtinSpawnDefaults
    internals.managerStack!.harness.deps.assertExecutionAdmission = undefined
    internals.managerStack!.harness.deps.assertWorkerImplReady = undefined
    internals.managerStack!.harness.deps.selectWorkerImpl = undefined
    // fence 里的 assertReady 同理（缺 cost_effective 时 builtin not ready）。
    const fence = internals.managerStack!.harness.deps.acquireWorkerFence
    internals.managerStack!.harness.deps.acquireWorkerFence = undefined
    internals.managerStack!.harness.deps.builtinSpawnDefaults = (ctx: unknown) => internals.buildBuiltinWorkerRuntime(ctx)
    await expect(spawnBuiltin(internals, managerKey)).rejects.toThrow(/cost_effective/)
    internals.managerStack!.harness.deps.assertExecutionAdmission = admission
    internals.managerStack!.harness.deps.assertWorkerImplReady = implReady
    internals.managerStack!.harness.deps.selectWorkerImpl = selector
    internals.managerStack!.harness.deps.acquireWorkerFence = fence
    internals.managerStack!.harness.deps.builtinSpawnDefaults = builtinDefaults

    const [w] = await internals.managerStack!.harness.listWorkers(managerKey)
    expect(w.task.status).toBe('halted')
    expect(w.incarnations[0].ended_reason).toBe('failed')
    // Failure preserves the Worker evidence even when the follow-up Manager has no resolved identity.
    const activity = await internals.managerStack!.harness.getWorkerTerminal(w.worker_id)
    expect(activity.kind).toBeDefined()
  })
})
