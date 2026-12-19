import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BuiltinSubagentRunner, type BuiltinSubagentExecutionContext } from '../../src/workers/builtin/subagent-runner.js'
import { BgEntityRegistry } from '../../src/engine/bg-entities/registry.js'
import { TraceStore } from '../../src/core/trace-store.js'
import type { LSPManager } from '../../src/lsp/lsp-manager.js'
import type { SubAgentConfig } from '../../src/types.js'
import type { LLMAdapter } from '../../src/engine/llm-adapter.js'
import type { ToolDefinition } from '../../src/engine/types.js'
import * as llmModule from '../../src/engine/llm-adapter.js'
import { BUILTIN_WORKER_PERMISSIONS } from '../../src/workers/builtin/runtime.js'
import { authorizeTool, fileAuthorization } from '../../src/permissions/tool-authorization.js'
import { chunksFromContent } from '../engine/helpers/mock-stream.js'

const profile = { id: 'test', name: 'test', description: 'test', when_to_use: 'test',
  model: { endpoint: 'https://test.invalid', apikey: 'test', model_id: 'fixture', format: 'openai' },
  builtin_capabilities: { file_system: true, shell: true }, allowed_mcp_server_ids: [], allowed_skill_ids: [],
} as unknown as SubAgentConfig

describe('builtin child execution protection', () => {
  let dir: string, registry: BgEntityRegistry, runner: BuiltinSubagentRunner, previousDataDir: string | undefined
  let caller: { worker_id: string; incarnation_id: string; caller_instance_id: string; parent_trace_id: string }
  beforeEach(async () => {
    dir = await fs.mkdtemp(join(tmpdir(), 'child-execution-protection-'))
    previousDataDir = process.env.DATA_DIR; process.env.DATA_DIR = dir
    registry = new BgEntityRegistry(join(dir, 'registry.json'))
    const traces = new TraceStore(1, join(dir, 'traces'))
    const parent = traces.startTrace({ module_id: 'test', trigger: { type: 'task', summary: 'original parent' } })
    caller = { worker_id: 'worker-1', incarnation_id: 'original-incarnation', caller_instance_id: 'worker-1#1', parent_trace_id: parent.trace_id }
    runner = new BuiltinSubagentRunner(traces, {} as LSPManager, undefined, registry)
  })
  afterEach(async () => {
    await runner.stopWorker('worker-1')
    await vi.waitFor(() => expect((runner as unknown as { abortControllers: Map<string, AbortController> }).abortControllers.size).toBe(0))
    vi.restoreAllMocks()
    if (previousDataDir === undefined) delete process.env.DATA_DIR
    else process.env.DATA_DIR = previousDataDir
    await fs.rm(dir, { recursive: true, force: true })
  })
  function context(verify: () => Promise<void>): BuiltinSubagentExecutionContext {
    return { assertExecutionProtectionReady: verify, permissionConfig: { mode: 'bypass' },
      resolvedPermissions: BUILTIN_WORKER_PERMISSIONS, availableSkills: [], getCwd: () => dir }
  }
  function adapter() {
    const stream = vi.fn(async function* () { yield* chunksFromContent([{ type: 'text', text: 'original child result' }], 'end_turn') })
    vi.spyOn(llmModule, 'createAdapter').mockReturnValue({ updateConfig() {}, stream })
    return stream
  }
  async function launch(execution: BuiltinSubagentExecutionContext, tools: ToolDefinition[] = []) {
    const result = await runner.run(profile, { task: 'original child task', context: 'original context' },
      { worker_subagent: caller }, tools, execution)
    expect(result.isError).toBe(false)
    return (JSON.parse(result.output) as { agent_id: string }).agent_id
  }

  it('refuses creation before writing a child record or constructing its adapter', async () => {
    const stream = adapter(), create = vi.mocked(llmModule.createAdapter)
    await expect(launch(context(async () => { throw new Error('backend unavailable') }))).rejects.toThrow('执行保护不可用')
    expect(await runner.list('worker-1')).toHaveLength(0)
    expect(create).not.toHaveBeenCalled(); expect(stream).not.toHaveBeenCalled()
  })

  it('rechecks after image authorization/preparation before creating the child', async () => {
    let ready = true
    const verify = vi.fn(async () => { if (!ready) throw new Error('backend unavailable') })
    const stream = adapter(), file = join(dir, 'image.image')
    await fs.writeFile(file, Buffer.from([255, 216, 255, 224, 0, 0]))
    const permissions = { ...BUILTIN_WORKER_PERMISSIONS, storage: { workspace_path: dir, access: 'read' as const } }
    const read = authorizeTool({ name: 'Read', description: '', inputSchema: {}, isReadOnly: true,
      call: async () => ({ output: '', isError: false }),
    }, fileAuthorization('worker', () => permissions, () => dir, 'file_path', false))
    const authorization = read.authorization!
    const tools = [{ ...read, authorization: { ...authorization, check: async (input: Record<string, unknown>) => {
      const result = await authorization.check(input); ready = false; return result
    } } }]
    await expect(runner.run({ ...profile, model: { ...profile.model, supports_vision: true } },
      { task: 'original image task', image_paths: [file] }, { worker_subagent: caller }, tools, context(verify),
    )).rejects.toThrow('执行保护不可用')
    expect(await runner.list('worker-1')).toHaveLength(0); expect(stream).not.toHaveBeenCalled()
  })

  it('checks the real child Engine after tool preparation and does not replay after recovery', async () => {
    let ready = true
    const verify = vi.fn(async () => { if (!ready) throw new Error('backend unavailable') }), stream = adapter()
    const id = await launch({ ...context(verify), prepareTools: async () => { ready = false } })
    await vi.waitFor(async () => expect((await runner.get('worker-1', id))?.status).toBe('failed'))
    expect(stream).not.toHaveBeenCalled()
    ready = true; await new Promise<void>(resolve => setImmediate(resolve)); expect(stream).not.toHaveBeenCalled()
    const next = await launch(context(verify))
    await vi.waitFor(async () => expect((await runner.get('worker-1', next))?.status).toBe('completed'))
    expect(stream).toHaveBeenCalledOnce()
    expect((await runner.get('worker-1', id))?.status).toBe('failed')
  })

  it('rechecks before each child request while retaining its original parent identity', async () => {
    let ready = true, calls = 0
    const verify = vi.fn(async () => { if (!ready) throw new Error('backend unavailable') })
    const child: LLMAdapter = { updateConfig() {}, async *stream() {
      calls++
      if (calls === 1) yield* chunksFromContent([{ type: 'tool_use', id: 'read-1', name: 'Read', input: {} }], 'tool_use')
      else yield* chunksFromContent([{ type: 'text', text: 'must not be requested' }], 'end_turn')
    } }
    vi.spyOn(llmModule, 'createAdapter').mockReturnValue(child)
    const call = vi.fn(async () => { ready = false; return { output: 'actual tool result', isError: false } })
    const id = await launch(context(verify), [{ name: 'Read', description: '', inputSchema: {}, isReadOnly: true, call }])
    await vi.waitFor(async () => expect((await runner.get('worker-1', id))?.status).toBe('failed'))
    expect(calls).toBe(1)
    expect(call).toHaveBeenCalledOnce()
    const record = await runner.get('worker-1', id)
    expect(record?.worker_id).toBe(caller.worker_id)
    expect(record?.task).toBe('original child task')
    expect((await registry.get(id))?.owner).toMatchObject({ worker_id: caller.worker_id, incarnation_id: caller.incarnation_id })
    expect(verify.mock.calls.length).toBeGreaterThan(2)
  })
})
