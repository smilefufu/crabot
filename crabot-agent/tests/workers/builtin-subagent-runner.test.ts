import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BuiltinSubagentRunner } from '../../src/workers/builtin/subagent-runner.js'
import { PersonalTaskAdmission } from '../../src/workers/harness/personal-task-admission.js'
import { BgEntityRegistry } from '../../src/engine/bg-entities/registry.js'
import type { TraceStore } from '../../src/core/trace-store.js'
import type { LSPManager } from '../../src/lsp/lsp-manager.js'
import type { SkillConfig, SubAgentConfig } from '../../src/types.js'
import type { ToolDefinition } from '../../src/engine/types.js'
import { checkToolPermission } from '../../src/engine/permission-checker.js'
import { authorizeTool, fileAuthorization } from '../../src/permissions/tool-authorization.js'
import { BUILTIN_WORKER_PERMISSIONS } from '../../src/workers/builtin/runtime.js'

const { createAdapter, spawnPersistentAgent } = vi.hoisted(() => ({
  createAdapter: vi.fn(),
  spawnPersistentAgent: vi.fn(),
}))

vi.mock('../../src/engine/llm-adapter.js', () => ({ createAdapter }))
vi.mock('../../src/engine/bg-entities/bg-agent.js', () => ({ spawnPersistentAgent }))

function testSubagent(overrides: Partial<SubAgentConfig> = {}): SubAgentConfig {
  return {
    id: 'code-writer',
    name: 'code_writer',
    description: '编写代码',
    when_to_use: '需要实现时使用',
    model: { endpoint: 'https://example.test', apikey: 'test', model_id: 'test-model', format: 'openai' },
    max_turns: 3,
    builtin_capabilities: { file_system: true, shell: true, task_intel: false, crab_memory: false, crab_messaging: false },
    allowed_mcp_server_ids: [],
    allowed_skill_ids: [],
    hook_preset: 'lsp_diagnostics',
    ...overrides,
  } as SubAgentConfig
}

const AVAILABLE_SKILLS: SkillConfig[] = [
  { id: 'skill-a', name: 'skill-a', description: 'A', skill_dir: '/skills/a' },
  { id: 'skill-b', name: 'skill-b', description: 'B', skill_dir: '/skills/b' },
  {
    id: 'builtin-systematic-debugging',
    name: 'systematic-debugging',
    description: 'Debugging',
    skill_dir: '/skills/systematic-debugging',
  },
]

function fakeTool(name: string): ToolDefinition {
  return {
    name,
    description: name,
    inputSchema: { type: 'object', properties: {} },
    isReadOnly: true,
    call: async () => ({ output: name, isError: false }),
  }
}

function executionContext(availableSkills: ReadonlyArray<SkillConfig> = []) {
  return {
    permissionConfig: { mode: 'bypass' as const },
    resolvedPermissions: BUILTIN_WORKER_PERMISSIONS,
    availableSkills,
    getCwd: () => '/workspace',
  }
}

describe('BuiltinSubagentRunner execution boundary', () => {
  let dir: string
  let registry: BgEntityRegistry
  const lspManager = {} as LSPManager

  beforeEach(async () => {
    vi.clearAllMocks()
    dir = await fs.mkdtemp(join(tmpdir(), 'builtin-subagent-runner-'))
    process.env.DATA_DIR = dir
    registry = new BgEntityRegistry(join(dir, 'registry.json'))
    createAdapter.mockReturnValue({})
  })

  afterEach(async () => {
    delete process.env.DATA_DIR
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('把授权图片 bytes 与 vision 配置交给子 Agent，保留 task/context', async () => {
    const bytes = Buffer.from([255, 216, 255, 224, 0, 0])
    const file = join(dir, 'image.image')
    await fs.writeFile(file, bytes)
    const permissions = { ...BUILTIN_WORKER_PERMISSIONS, storage: { workspace_path: dir, access: 'read' as const } }
    const read = authorizeTool(fakeTool('Read'), fileAuthorization('worker', () => permissions, () => dir, 'file_path', false))
    spawnPersistentAgent.mockResolvedValue('agent-image')
    const runner = new BuiltinSubagentRunner({} as TraceStore, lspManager, undefined, registry)
    await runner.run(testSubagent({ model: { ...testSubagent().model, supports_vision: true } }),
      { task: '识别图片', context: '引用原图', image_paths: [file] },
      { worker_subagent: { worker_id: 'worker-1', parent_trace_id: 'trace-parent' } }, [read],
      { ...executionContext(), resolvedPermissions: permissions, getCwd: () => dir })
    expect(spawnPersistentAgent.mock.calls[0][0]).toMatchObject({ supportsVision: true, prompt: [
      { type: 'text', text: '## Parent Context\n引用原图\n\n## Your Task\n识别图片' },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: bytes.toString('base64') } },
    ] })
  })

  it('图片路径不绕过父 Worker 的文件授权，拒绝时不启动 child', async () => {
    const runner = new BuiltinSubagentRunner({} as TraceStore, lspManager, undefined, registry)
    const result = await runner.run(testSubagent({ model: { ...testSubagent().model, supports_vision: true } }),
      { task: '识别图片', image_paths: ['/unauthorized.jpg'] },
      { worker_subagent: { worker_id: 'worker-1', parent_trace_id: 'trace-parent' } }, [], executionContext())
    expect(result).toMatchObject({ isError: true, output: expect.stringContaining('PERMISSION_DENIED') })
    expect(spawnPersistentAgent).not.toHaveBeenCalled()
  })

  it('主任务满额仍能派子 Agent，内存紧张时只暂停新增', async () => {
    const sample = vi.fn((): 'normal' | 'pressure' => 'normal')
    const personalTasks = new PersonalTaskAdmission(() => 1, sample)
    personalTasks.observe('worker-1', true)
    spawnPersistentAgent.mockResolvedValue('agent-branch')
    const runner = new BuiltinSubagentRunner({} as TraceStore, lspManager, undefined, registry)
    const launch = () => runner.run(testSubagent(), { task: '子任务' }, {
      worker_subagent: { worker_id: 'worker-1', parent_trace_id: 'trace-parent' },
    }, [], { ...executionContext(), personalTasks })
    sample.mockReturnValueOnce('pressure')
    expect(await launch()).toMatchObject({ isError: true, output: expect.stringMatching(/内存.*未启动.*稍后重试/) })
    expect(spawnPersistentAgent).not.toHaveBeenCalled()
    expect((await launch()).isError).toBe(false)
    expect(spawnPersistentAgent).toHaveBeenCalledOnce()
    expect(sample).toHaveBeenCalledTimes(2)
    expect(personalTasks.count).toBe(1)
  })

  it('执行分支派发子 Agent 时保留自身归属和同一权限守卫', async () => {
    spawnPersistentAgent.mockResolvedValue('agent-branch')
    const runner = new BuiltinSubagentRunner({} as TraceStore, lspManager, undefined, registry)
    await runner.run(testSubagent(), { task: '分支任务' }, {
      worker_subagent: { worker_id: 'worker-1', incarnation_id: 'branch-1', parent_trace_id: 'trace-branch' },
    }, [fakeTool('Bash')], executionContext())
    const options = spawnPersistentAgent.mock.calls[0][0]
    expect(options.owner).toMatchObject({ worker_id: 'worker-1', incarnation_id: 'branch-1' })
    expect(options.subTrace.parentTraceId).toBe('trace-branch')
    expect(options.resolvedPermissions).toEqual(BUILTIN_WORKER_PERMISSIONS)
    expect(options.tools.map((tool: ToolDefinition) => tool.name)).toContain('Bash')
  })

  it('child binds its own Shell tools and restart notifications cannot reach the parent', async () => {
    spawnPersistentAgent.mockResolvedValue('agent_child')
    const runner = new BuiltinSubagentRunner({} as TraceStore, lspManager, undefined, registry)
    const parentTools = ['Bash', 'Output', 'Kill', 'ListEntities'].map(fakeTool)
    await runner.run(testSubagent(), { task: 'test' }, {
      worker_subagent: { worker_id: 'worker-1', parent_trace_id: 'trace-parent' },
    }, parentTools, { ...executionContext(), getCwd: () => dir })
    const opts = spawnPersistentAgent.mock.calls[0][0]
    const runtime = opts.createExecution('agent_child', new AbortController().signal)
    expect((typeof runtime.tools === 'function' ? runtime.tools() : runtime.tools).every((tool: ToolDefinition) => !parentTools.includes(tool))).toBe(true)
    expect(opts.systemPrompt).toContain('系统会在结果到达后自动恢复你的执行')
    const now = new Date().toISOString()
    await registry.register({ entity_id: 'shell_child', type: 'shell', status: 'completed', exit_code: 0,
      owner: { friend_id: '__builtin_worker__', worker_id: 'worker-1', subagent_id: 'agent_child' },
      spawned_by_task_id: 'worker-1', spawned_at: now, last_activity_at: now, ended_at: now,
      command: 'test', log_file: join(dir, 'shell.log'), pid: 1, pgid: 1, process_started_at: now,
      exit_notification: { status: 'pending', updated_at: now, attempts: 0 } })
    expect(await runner.routeShellExit('shell_child')).toBe(true)
    expect((await registry.get('shell_child'))?.exit_notification?.status).toBe('pending')
    const inputs = await runtime.drainExternalInputs()
    expect(inputs).toHaveLength(1)
    runtime.onSystemInjection({ type: 'external_input', text: inputs[0], turnNumber: 1, injectedAtMs: 0 })
    expect(await runtime.continueAfterTurn()).toBe(false)
    await runtime.close()
    const restarted = new BuiltinSubagentRunner({} as TraceStore, lspManager, undefined, registry)
    await registry.register({ ...(await registry.get('shell_child'))!, entity_id: 'shell_late',
      exit_notification: { status: 'pending', updated_at: now, attempts: 0 } })
    expect(await restarted.routeShellExit('shell_late')).toBe(true)
    expect((await registry.get('shell_late'))?.exit_notification?.status).toBe('dead_letter')
  })

  it('an existing child rebuilds newly granted tools and rejects a retained tool after revocation', async () => {
    spawnPersistentAgent.mockResolvedValue('agent_child')
    const runner = new BuiltinSubagentRunner({} as TraceStore, lspManager, undefined, registry)
    let permitted = false
    const parentTool = authorizeTool(fakeTool('Bash'), { role: 'worker', entry: 'shell', available: () => permitted,
      check: async () => permitted ? { allowed: true } : { allowed: false, reason: 'PERMISSION_DENIED' } })
    const execution = { ...executionContext(), prepareTools: vi.fn(async () => {}), getParentTools: () => permitted ? [parentTool] : [] }
    await runner.run(testSubagent(), { task: 'test' }, { worker_subagent: { worker_id: 'worker-1', parent_trace_id: 'trace-parent' } }, [], execution)
    const runtime = spawnPersistentAgent.mock.calls[0][0].createExecution('agent_child', new AbortController().signal)
    expect(runtime.tools()).toHaveLength(0)
    permitted = true
    await runtime.prepareTools()
    const retained = runtime.tools().find((tool: ToolDefinition) => tool.name === 'Bash')!
    expect(retained).toBeDefined()
    expect((await retained.authorization.check({ command: 'true' })).allowed).toBe(true)
    permitted = false
    expect((await retained.authorization.check({ command: 'true' })).allowed).toBe(false)
    expect(runtime.tools()).toHaveLength(0)
    await runtime.close()
  })

  it('a retained child Skill reference cannot load a user Skill after mcp_skill is revoked', async () => {
    spawnPersistentAgent.mockResolvedValue('agent_child')
    const runner = new BuiltinSubagentRunner({} as TraceStore, lspManager, undefined, registry)
    let permitted = true
    await runner.run(testSubagent({ allowed_skill_ids: ['skill-a'] }), { task: 'test' },
      { worker_subagent: { worker_id: 'worker-1', parent_trace_id: 'trace-parent' } }, [], {
        ...executionContext(AVAILABLE_SKILLS), getResolvedPermissions: () => ({ ...BUILTIN_WORKER_PERMISSIONS,
          tool_access: { ...BUILTIN_WORKER_PERMISSIONS.tool_access, mcp_skill: permitted } }),
      })
    const runtime = spawnPersistentAgent.mock.calls[0][0].createExecution('agent_child', new AbortController().signal)
    const retained = runtime.tools().find((tool: ToolDefinition) => tool.name === 'Skill')!
    expect((await retained.authorization.check({ skill: 'skill-a' })).allowed).toBe(true)
    permitted = false
    expect((await retained.authorization.check({ skill: 'skill-a' })).allowed).toBe(false)
    expect((await retained.call({ skill: 'skill-a' }, {})).isError).toBe(true)
    await runtime.close()
  })

  it('拒绝在 AgentHandler 注入共享 registry 前运行', async () => {
    const runner = new BuiltinSubagentRunner({} as TraceStore, lspManager)
    await expect(runner.recoverAfterRestart()).rejects.toThrow('registry is unavailable')
  })

  it('queues only to a live child of the same caller incarnation', async () => {
    const caller = { worker_id: 'worker-1', caller_instance_id: 'worker-1#1', parent_trace_id: 'trace-parent' }
    const now = new Date().toISOString()
    let runtime: any
    const controller = new AbortController()
    spawnPersistentAgent.mockImplementationOnce(async opts => {
      await registry.register({ entity_id: 'agent_child', type: 'agent', status: 'running', owner: opts.owner,
        spawned_by_task_id: 'worker-1', spawned_at: now, last_activity_at: now, ended_at: null, exit_code: null,
        task_description: 'test', messages_log_file: '', result_file: null })
      runtime = opts.createExecution('agent_child', controller.signal)
      return 'agent_child'
    })
    const runner = new BuiltinSubagentRunner({} as TraceStore, lspManager, undefined, registry)
    await runner.run(testSubagent(), { task: 'test' }, { worker_subagent: caller }, [], executionContext())
    for (const wrong of [
      { ...caller, worker_id: 'other' }, { ...caller, incarnation_id: 'fork' },
      { ...caller, caller_instance_id: 'worker-1#2' },
    ]) expect((await runner.sendInput('agent_child', 'wrong', { worker_subagent: wrong })).isError).toBe(true)
    expect(await runner.sendInput('agent_child', 'continue', { worker_subagent: caller })).toEqual({
      isError: false, output: JSON.stringify({ agent_id: 'agent_child', status: 'queued' }),
    })
    expect(await runtime.continueAfterTurn()).toBe(true)
    expect(await runtime.drainExternalInputs()).toEqual(['[parent input]\ncontinue'])
    expect(await runtime.continueAfterTurn()).toBe(false)
    expect((await runner.sendInput('agent_child', 'late', { worker_subagent: caller })).isError).toBe(true)
    await runtime.close()
    expect((await runner.sendInput('agent_child', 'unavailable', { worker_subagent: caller })).isError).toBe(true)
  })

  it.each(['code_planner', 'code_writer', 'task_reviewer'])('子任务按 %s 自身的模型连接派发', async (name) => {
    spawnPersistentAgent.mockResolvedValue('agent-child')
    const runner = new BuiltinSubagentRunner({} as TraceStore, lspManager, undefined, registry)
    const adapter = { role: name }
    createAdapter.mockReturnValue(adapter)
    const model = {
      endpoint: `https://${name.replaceAll('_', '-')}.example.test`,
      apikey: 'test-key', model_id: `${name}-model`, format: 'openai' as const,
    }

    await runner.run(
      testSubagent({ name, model }),
      { task: '完成已明确的子任务' },
      { worker_subagent: { worker_id: 'worker-1', parent_trace_id: 'trace-parent' } },
      [], executionContext(),
    )

    expect(createAdapter).toHaveBeenCalledWith({ endpoint: model.endpoint, apikey: model.apikey, format: model.format })
    expect(spawnPersistentAgent.mock.calls[0][0]).toMatchObject({ model: model.model_id, adapter })
  })

  it('异步 child 继承 Worker 权限和完整执行 hooks', async () => {
    spawnPersistentAgent.mockResolvedValue('agent-child')
    const runner = new BuiltinSubagentRunner({} as TraceStore, lspManager, undefined, registry)

    await runner.run(
      testSubagent({
        builtin_capabilities: { ...testSubagent().builtin_capabilities, crab_memory: true },
        allowed_skill_ids: ['skill-b'],
      }),
      { task: '运行测试' },
      { worker_subagent: { worker_id: 'worker-1', parent_trace_id: 'trace-parent' } },
      [fakeTool('Skill'), fakeTool('mcp__crab-memory__search_memory')],
      executionContext(AVAILABLE_SKILLS),
    )

    const options = spawnPersistentAgent.mock.calls[0][0]
    expect(options.permissionConfig).toEqual(executionContext().permissionConfig)
    expect(options.resolvedPermissions).toEqual(BUILTIN_WORKER_PERMISSIONS)
    expect(options.senderIsMaster).toBe(false)
    expect(options.lspManager).toBe(lspManager)
    expect(options.tools.map((tool: ToolDefinition) => tool.name)).toEqual(['Skill'])
    expect(options.systemPrompt).toContain('<name>skill-b</name>')
    expect(options.systemPrompt).not.toContain('<name>skill-a</name>')
    expect(options.hookRegistry.getMatching('PreToolUse', { toolName: 'Bash', toolInput: { command: 'crabot config get' } })).toHaveLength(1)
    expect(options.hookRegistry.getMatching('PreToolUse', { toolName: 'Write', toolInput: {} })).toHaveLength(1)
    expect(options.hookRegistry.getMatching('PostToolUse', { toolName: 'Write', toolInput: {} })).toHaveLength(1)
  })

  it('旧输入额外携带 sync=true 也只异步派发，并继承 Worker 权限和完整执行 hooks', async () => {
    spawnPersistentAgent.mockResolvedValue('agent-child')
    const runner = new BuiltinSubagentRunner({} as TraceStore, lspManager, undefined, registry)

    await runner.run(
      testSubagent({
        builtin_capabilities: { ...testSubagent().builtin_capabilities, crab_memory: true },
        allowed_skill_ids: ['skill-a'],
      }),
      { task: '运行测试', context: '保留父上下文', sync: true } as never,
      { worker_subagent: { worker_id: 'worker-1', parent_trace_id: 'trace-parent' } },
      [fakeTool('Skill'), fakeTool('mcp__crab-memory__search_memory')],
      executionContext(AVAILABLE_SKILLS),
    )

    const options = spawnPersistentAgent.mock.calls[0][0]
    expect(options.prompt).toBe('## Parent Context\n保留父上下文\n\n## Your Task\n运行测试')
    expect(options.permissionConfig).toEqual(executionContext().permissionConfig)
    expect(options.resolvedPermissions).toEqual(BUILTIN_WORKER_PERMISSIONS)
    expect(options.senderIsMaster).toBe(false)
    expect(options.lspManager).toBe(lspManager)
    expect(options.tools.map((tool: ToolDefinition) => tool.name)).toEqual(['Skill'])
    expect(options.systemPrompt).toContain('<name>skill-a</name>')
    expect(options.systemPrompt).not.toContain('<name>skill-b</name>')
    expect(options.hookRegistry.getMatching('PreToolUse', { toolName: 'Bash', toolInput: { command: 'crabot config get' } })).toHaveLength(1)
    expect(options.hookRegistry.getMatching('PreToolUse', { toolName: 'Write', toolInput: {} })).toHaveLength(1)
    expect(options.hookRegistry.getMatching('PostToolUse', { toolName: 'Write', toolInput: {} })).toHaveLength(1)
    expect(spawnPersistentAgent).toHaveBeenCalledOnce()
  })

  it('发起人关闭第三方 Skill 时，profile 内置 Skill 仍能在执行期调用', async () => {
    spawnPersistentAgent.mockResolvedValue('agent-child')
    const runner = new BuiltinSubagentRunner({} as TraceStore, lspManager, undefined, registry)
    const restrictedPermissions = {
      ...BUILTIN_WORKER_PERMISSIONS,
      tool_access: { ...BUILTIN_WORKER_PERMISSIONS.tool_access, mcp_skill: false },
    }

    await runner.run(
      testSubagent({ allowed_skill_ids: ['skill-a', 'builtin-systematic-debugging'] }),
      { task: '运行测试' },
      { worker_subagent: { worker_id: 'worker-1', parent_trace_id: 'trace-parent' } },
      [fakeTool('Skill')],
      {
        permissionConfig: { mode: 'denyList', toolNames: ['Skill'] },
        resolvedPermissions: restrictedPermissions,
        availableSkills: AVAILABLE_SKILLS,
        getCwd: () => '/workspace',
      },
    )

    const options = spawnPersistentAgent.mock.calls[0][0]
    const skillTool = options.tools.find((tool: ToolDefinition) => tool.name === 'Skill')
    expect(options.systemPrompt).toContain('<name>systematic-debugging</name>')
    expect(options.systemPrompt).not.toContain('<name>skill-a</name>')
    await expect(checkToolPermission(
      'Skill',
      { skill: 'systematic-debugging' },
      skillTool,
      options.permissionConfig,
    )).resolves.toEqual({ allowed: true })
  })

  it('常规输入与旧 sync 输入都告警并跳过当前不可用的 allowed Skill', async () => {
    spawnPersistentAgent.mockResolvedValue('agent-child')
    const runner = new BuiltinSubagentRunner({} as TraceStore, lspManager, undefined, registry)
    const subagent = testSubagent({ allowed_skill_ids: ['missing-skill'] })
    const context = { worker_subagent: { worker_id: 'worker-1', parent_trace_id: 'trace-parent' } }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    try {
      await expect(runner.run(
        subagent,
        { task: '异步' },
        context,
        [fakeTool('Skill')],
        executionContext(AVAILABLE_SKILLS),
      )).resolves.toMatchObject({ isError: false })
      await expect(runner.run(
        subagent,
        { task: '旧输入', sync: true } as never,
        context,
        [fakeTool('Skill')],
        executionContext(AVAILABLE_SKILLS),
      )).resolves.toMatchObject({ isError: false })

      expect(spawnPersistentAgent.mock.calls[0][0].tools).toEqual([])
      expect(spawnPersistentAgent.mock.calls[1][0].tools).toEqual([])
      expect(warn).toHaveBeenCalledTimes(2)
      for (const [message] of warn.mock.calls) {
        expect(String(message)).toContain('missing-skill')
      }
    } finally {
      warn.mockRestore()
    }
  })
})

describe('BuiltinSubagentRunner restart recovery', () => {
  it('child trace 用追加式 call/result 保证增量 cursor 不漏结果', async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), 'builtin-subagent-trace-'))
    try {
      const registry = new BgEntityRegistry(join(dir, 'registry.json'))
      await registry.register({
        entity_id: 'agent-child', type: 'agent', status: 'running', trace_id: 'trace-child',
        task_description: '读取文件', messages_log_file: join(dir, 'child.jsonl'), result_file: null,
        owner: { friend_id: '__builtin_worker__', worker_id: 'worker-1' }, spawned_by_task_id: 'worker-1',
        spawned_at: '2026-08-22T00:00:00.000Z', exit_code: null, ended_at: null, last_activity_at: '2026-08-22T00:00:00.000Z',
      })
      const trace = {
        spans: [{
          type: 'tool_call', started_at: '2026-08-22T00:00:01.000Z',
          details: { call_id: 'engine-call', tool_use_id: 'provider-call', tool_name: 'Read', input_summary: '{"path":"a"}' },
        }],
      }
      const traceStore = { getFullTrace: vi.fn(async () => trace) } as unknown as TraceStore
      const runner = new BuiltinSubagentRunner(traceStore, {} as LSPManager, undefined, registry)

      const first = await runner.readTrace('worker-1', 'agent-child')
      expect(first).toMatchObject({
        events: [{
          kind: 'tool_call',
          detail: { call_id: 'engine-call', tool_use_id: 'provider-call', name: 'Read', input: '{"path":"a"}' },
        }],
        nextCursor: { offset: 1 },
      })
      trace.spans.push({
        type: 'tool_result', started_at: '2026-08-22T00:00:02.000Z',
        details: { call_id: 'engine-call', tool_use_id: 'provider-call', output_summary: 'done' },
      })

      await expect(runner.readTrace('worker-1', 'agent-child', first.nextCursor)).resolves.toMatchObject({
        events: [{ kind: 'tool_result', detail: { call_id: 'engine-call', tool_use_id: 'provider-call' } }],
        nextCursor: { offset: 2 },
      })
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('旧 tool span 只有确切结果时才生成兼容配对 ID', async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), 'builtin-subagent-legacy-trace-'))
    try {
      const registry = new BgEntityRegistry(join(dir, 'registry.json'))
      await registry.register({
        entity_id: 'agent-child', type: 'agent', status: 'completed', trace_id: 'trace-child',
        task_description: '读取文件', messages_log_file: join(dir, 'child.jsonl'), result_file: null,
        owner: { friend_id: '__builtin_worker__', worker_id: 'worker-1' }, spawned_by_task_id: 'worker-1',
        spawned_at: '2026-08-22T00:00:00.000Z', exit_code: 0,
        ended_at: '2026-08-22T00:00:03.000Z', last_activity_at: '2026-08-22T00:00:03.000Z',
      })
      const traceStore = {
        getFullTrace: vi.fn(async () => ({
          spans: [
            {
              span_id: 'legacy-no-result', type: 'tool_call', started_at: '2026-08-22T00:00:01.000Z',
              details: { tool_name: 'Read', input_summary: '{"path":"a"}' },
            },
            {
              span_id: 'legacy-completed', type: 'tool_call', started_at: '2026-08-22T00:00:02.000Z',
              ended_at: '2026-08-22T00:00:03.000Z',
              details: { tool_name: 'Bash', input_summary: 'pwd', output_summary: 'done' },
            },
          ],
        })),
      } as unknown as TraceStore
      const runner = new BuiltinSubagentRunner(traceStore, {} as LSPManager, undefined, registry)

      const result = await runner.readTrace('worker-1', 'agent-child')
      expect(result.events[0].detail).not.toHaveProperty('call_id')
      expect(result.events.slice(1)).toMatchObject([
        { kind: 'tool_call', detail: { call_id: 'legacy-completed' } },
        { kind: 'tool_result', detail: { call_id: 'legacy-completed' } },
      ])
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('marks only Worker-owned running children as interrupted after an Agent restart', async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), 'builtin-subagent-recovery-'))
    try {
      const registry = new BgEntityRegistry(join(dir, 'registry.json'))
      await registry.register({
        entity_id: 'agent-worker-child', type: 'agent', status: 'running',
        subagent_type: 'code_writer', trace_id: 'trace-child', task_description: '实现变更',
        messages_log_file: join(dir, 'child.jsonl'), result_file: null,
        owner: { friend_id: '__builtin_worker__', worker_id: 'worker-1' }, spawned_by_task_id: 'worker-1',
        spawned_at: '2026-08-22T00:00:00.000Z', exit_code: null, ended_at: null, last_activity_at: '2026-08-22T00:00:00.000Z',
      })
      await registry.register({
        entity_id: 'agent-other-owner', type: 'agent', status: 'running',
        task_description: '不属于 Worker', messages_log_file: join(dir, 'other.jsonl'), result_file: null,
        owner: { friend_id: 'friend-1' }, spawned_by_task_id: 'task-1',
        spawned_at: '2026-08-22T00:00:00.000Z', exit_code: null, ended_at: null, last_activity_at: '2026-08-22T00:00:00.000Z',
      })
      const runner = new BuiltinSubagentRunner({} as TraceStore, {} as LSPManager, undefined, registry)

      await expect(runner.recoverAfterRestart()).resolves.toBe(1)
      await expect(runner.list('worker-1')).resolves.toMatchObject([{ subagent_id: 'agent-worker-child', status: 'interrupted' }])
      await expect(registry.get('agent-other-owner')).resolves.toMatchObject({ status: 'running' })
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})
