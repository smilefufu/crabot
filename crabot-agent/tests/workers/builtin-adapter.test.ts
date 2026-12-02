import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { randomUUID } from 'crypto'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { buildChildEnv } from '../../src/core/runtime-env.js'
import { BuiltinWorkerAdapter, WorkerExitedError } from '../../src/workers/builtin/adapter.js'
import { SessionTree } from '../../src/workers/session-tree.js'
import type { SpawnSpec, IncarnationHandle, IncarnationRef, StateChangeReport, WorkerContractState } from '../../src/workers/types.js'
import type { LLMAdapter, LLMStreamParams } from '../../src/engine/llm-adapter-types.js'
import { createUserMessage, defineTool } from '../../src/engine/index.js'
import type { EngineMessage, EngineResult, ToolDefinition } from '../../src/engine/index.js'
import { HttpResponseError } from '../../src/engine/retry-utils.js'
import type { AgentTrace } from '../../src/types.js'
import * as engineModule from '../../src/engine/query-loop.js'
import { chunksFromContent } from '../engine/helpers/mock-stream.js'
import { assertToolMessageIntegrity } from '../../src/engine/tool-message-integrity.js'
import { WorkspaceGitInspector } from '../../src/workers/harness/workspace-git-inspector.js'
import { createWorkspaceGitTool } from '../../src/workers/workspace-git-capability.js'

/** engine 的 FORCED_SUMMARY_PROMPT 首句(query-loop.ts)。worker 不跟人类说话、也没有
 *  send_message 工具，这段文案一旦出现在它的上下文里就是 bug。 */
const FORCED_SUMMARY_MARKER = '你刚才以 end_turn 结束但还没有向人类发送任何内容'

function forkOptions() {
  return {
    query_id: randomUUID(),
    establishment_deadline_at: new Date(Date.now() + 30_000).toISOString(),
  }
}

function makeAdapter(
  responses: Array<{
    text?: string
    reasoning?: string
    toolCalls?: Array<{ name: string; id: string; input: Record<string, unknown> }>
    stopReason: 'end_turn' | 'tool_use'
  }>,
): LLMAdapter {
  let i = 0
  return {
    stream: vi.fn(async function* () {
      const r = responses[i++] ?? responses[responses.length - 1]
      const content: unknown[] = []
      if (r.reasoning) content.push({ type: 'raw_reasoning', data: { reasoning_content: r.reasoning } })
      if (r.text) content.push({ type: 'text', text: r.text })
      for (const tc of r.toolCalls ?? []) {
        content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input })
      }
      yield* chunksFromContent(content, r.stopReason, { inputTokens: 100, outputTokens: 50 })
    }),
    updateConfig: () => {},
  } as unknown as LLMAdapter
}

function throwingAdapter(): LLMAdapter {
  return {
    stream: vi.fn(async function* () {
      throw new Error('boom')
    }),
    updateConfig: () => {},
  } as unknown as LLMAdapter
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

/**
 * 第一个 stream 调用返回给定响应，第二个及后续调用先 await gate 再抛错——用于测试续 burst
 * 崩溃场景。gate 让调用方能精确控制"第二个 burst 已经进入 running、但还没抛错"这个窗口，
 * 便于在其间 sendInput 制造待处理消息。
 */
function makeAdapterWithSecondBurstError(
  gate: Promise<void>,
  firstBurstResponse: {
    text?: string
    toolCalls?: Array<{ name: string; id: string; input: Record<string, unknown> }>
    stopReason: 'end_turn' | 'tool_use'
  },
): LLMAdapter {
  let callCount = 0
  return {
    stream: vi.fn(async function* () {
      if (callCount > 0) {
        await gate
        throw new Error('second burst error')
      }
      callCount++
      const r = firstBurstResponse
      const content: unknown[] = []
      if (r.text) content.push({ type: 'text', text: r.text })
      for (const tc of r.toolCalls ?? []) {
        content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input })
      }
      yield* chunksFromContent(content, r.stopReason, { inputTokens: 100, outputTokens: 50 })
    }),
    updateConfig: () => {},
  } as unknown as LLMAdapter
}

/** 像 makeAdapter，但每次 stream() 先 await gate——用于制造"burst 仍在跑"的可控窗口。 */
function makeGatedAdapter(
  gate: Promise<void>,
  responses: Array<{
    text?: string
    toolCalls?: Array<{ name: string; id: string; input: Record<string, unknown> }>
    stopReason: 'end_turn' | 'tool_use'
  }>,
): LLMAdapter {
  let i = 0
  return {
    stream: vi.fn(async function* () {
      await gate
      const r = responses[i++] ?? responses[responses.length - 1]
      const content: unknown[] = []
      if (r.text) content.push({ type: 'text', text: r.text })
      for (const tc of r.toolCalls ?? []) {
        content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input })
      }
      yield* chunksFromContent(content, r.stopReason, { inputTokens: 100, outputTokens: 50 })
    }),
    updateConfig: () => {},
  } as unknown as LLMAdapter
}

/**
 * 像 makeAdapter，但从第二次 stream() 调用起先 await gate——用于制造"主线 burst 已经
 * idle 落定、fork 的 burst 还卡着没跑完"这个可控窗口，同一个 mock adapter 被主线和
 * fork 共用（贴合 builtinConfigs 按 worker_id 缓存、fork 复用同一 builtin.adapter 的实现）。
 */
function makeAdapterGatedFromSecondCall(
  gate: Promise<void>,
  responses: Array<{
    text?: string
    toolCalls?: Array<{ name: string; id: string; input: Record<string, unknown> }>
    stopReason: 'end_turn' | 'tool_use'
  }>,
): LLMAdapter {
  let i = 0
  return {
    stream: vi.fn(async function* () {
      if (i > 0) await gate
      const r = responses[i++] ?? responses[responses.length - 1]
      const content: unknown[] = []
      if (r.text) content.push({ type: 'text', text: r.text })
      for (const tc of r.toolCalls ?? []) {
        content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input })
      }
      yield* chunksFromContent(content, r.stopReason, { inputTokens: 100, outputTokens: 50 })
    }),
    updateConfig: () => {},
  } as unknown as LLMAdapter
}

/** 主线第一轮完成工具后，第二轮 LLM 调用挂起；第三次调用留给 fork 立即回答。 */
function makeAdapterWithInFlightMainTurn(gate: Promise<void>): LLMAdapter & {
  stream: ReturnType<typeof vi.fn>
  messageSnapshots: LLMStreamParams[]
} {
  let callNumber = 0
  const messageSnapshots: LLMStreamParams[] = []
  const stream = vi.fn((_params: LLMStreamParams) => {
    messageSnapshots.push({
      ..._params,
      messages: [..._params.messages],
      tools: [..._params.tools],
    })
    const currentCall = callNumber++
    return (async function* () {
      if (currentCall === 1) await gate
      const response = currentCall === 0
        ? {
            toolCalls: [{ name: 'echo', id: 'main-tool', input: { s: 'main' } }],
            stopReason: 'tool_use' as const,
          }
        : currentCall === 1
          ? { text: '主线完成', stopReason: 'end_turn' as const }
          : { text: '侧问回答', stopReason: 'end_turn' as const }
      const content: unknown[] = []
      if ('text' in response && response.text) content.push({ type: 'text', text: response.text })
      for (const tc of 'toolCalls' in response ? response.toolCalls : []) {
        content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input })
      }
      yield* chunksFromContent(content, response.stopReason, { inputTokens: 100, outputTokens: 50 })
    })()
  })
  return {
    stream,
    messageSnapshots,
    updateConfig: () => {},
  } as unknown as LLMAdapter & { stream: ReturnType<typeof vi.fn>; messageSnapshots: LLMStreamParams[] }
}

/** 首轮已经落盘并进入 idle，第二轮因 gate 挂起；后续调用留给 fork。 */
function makeAdapterWithStaleHandleMainTurn(gate: Promise<void>): LLMAdapter {
  let callNumber = 0
  return {
    stream: vi.fn((_params: LLMStreamParams) => {
      const currentCall = callNumber++
      return (async function* () {
        if (currentCall === 1) await gate
        const text = currentCall === 0
          ? '首轮已完成'
          : currentCall === 1
            ? '第二轮主线回复'
            : '侧问回答'
        yield* chunksFromContent([{ type: 'text' as const, text }], 'end_turn', {
          inputTokens: 100,
          outputTokens: 50,
        })
      })()
    }),
    updateConfig: () => {},
  } as unknown as LLMAdapter
}

/** 一个无副作用的工具，用来在测试里造出 assistant(tool_use) + toolResults 的成对消息。 */
const ECHO_TOOL: ToolDefinition = defineTool({
  name: 'echo',
  description: '回显',
  isReadOnly: true,
  inputSchema: { type: 'object', properties: { s: { type: 'string' } } },
  call: async () => ({ output: 'ok', isError: false }),
})

interface TurnScript {
  text?: string
  toolCalls?: Array<{ name: string; id: string; input: Record<string, unknown> }>
  stopReason: 'end_turn' | 'tool_use' | 'max_tokens'
  usage?: { inputTokens: number; outputTokens: number }
}

/**
 * 会区分"worker 的 turn 调用"与"压缩摘要调用"的 mock。
 *
 * 判据是 `systemPrompt`：ContextManager.compactWithLLM 用自己的 DEFAULT_COMPACT_SYSTEM_PROMPT
 * 调 callNonStreaming；主线和执行分支均不使用该摘要提示词。
 * 摘要调用不消费 turn 脚本。
 */
function isCompactionCall(params: { systemPrompt?: string }): boolean {
  return (params.systemPrompt ?? '').includes('你正在为一个长任务压缩上下文')
}

function makeCompactionAwareAdapter(turns: TurnScript[]): LLMAdapter & { compactionCalls: number } {
  let i = 0
  const self = {
    compactionCalls: 0,
    stream: vi.fn(async function* (params: { systemPrompt?: string }) {
      if (isCompactionCall(params)) {
        self.compactionCalls++
        yield* chunksFromContent([{ type: 'text', text: '这是被折叠段的摘要。' }], 'end_turn', {
          inputTokens: 50,
          outputTokens: 20,
        })
        return
      }
      const r = turns[i++] ?? turns[turns.length - 1]
      const content: unknown[] = []
      if (r.text) content.push({ type: 'text', text: r.text })
      for (const tc of r.toolCalls ?? []) {
        content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input })
      }
      yield* chunksFromContent(content, r.stopReason, r.usage ?? { inputTokens: 100, outputTokens: 50 })
    }),
    updateConfig: () => {},
  }
  return self as unknown as LLMAdapter & { compactionCalls: number }
}

/**
 * "起跑 N 条 → burst 内压缩 → 继续跑到 L>N" 的复现脚本（配 contextWindowTokens: 2000，
 * 阈值 = 2000×0.8 = 1600）：
 *
 * - burst 1（spawn）：5 轮 echo + 1 轮收口 → 树里 12 条消息；
 * - sendInput 追加 1 条 → burst 2 起跑 N = 13；
 * - burst 2 turn 1（b1）汇报 inputTokens=1900 > 1600 → turn 2 开头 shouldCompact 命中，
 *   15 条被整体重写成 8 条 [首条, 摘要, 最近 6 条]；
 * - 其后 b2/b3/b4 + 收口共 7 条 → L = 15。L(15) >= N(13)，旧 length 断言不触发；
 *   `slice(13)` 取到的是压缩后数组的 index 13（toolResults b4，**孤儿**）与 14。
 */
function compactionScript(): TurnScript[] {
  const echo = (id: string, usage?: { inputTokens: number; outputTokens: number }): TurnScript => ({
    toolCalls: [{ name: 'echo', id, input: { s: id } }],
    stopReason: 'tool_use',
    ...(usage ? { usage } : {}),
  })
  return [
    echo('a1'), echo('a2'), echo('a3'), echo('a4'), echo('a5'),
    { text: '第一段结束', stopReason: 'end_turn' },
    // burst 2：第一轮汇报满窗口 usage，逼出下一轮开头的压缩。
    echo('b1', { inputTokens: 1900, outputTokens: 50 }),
    echo('b2'), echo('b3'), echo('b4'),
    { text: '第二段结束', stopReason: 'end_turn' },
  ]
}

/** 每轮都返回 text='' + stop_reason='max_tokens'（engine 眼里的"静默 max_tokens"）。 */
function makeSilentMaxTokensAdapter(gate?: Promise<void>): LLMAdapter {
  return {
    stream: vi.fn(async function* (params: { systemPrompt?: string }) {
      if (gate) await gate
      if (isCompactionCall(params)) {
        // 压缩摘要调用（消息太少时 ContextManager 直接返回原样，这里也照常给一段文本）
        yield* chunksFromContent([{ type: 'text', text: '摘要' }], 'end_turn')
        return
      }
      yield* chunksFromContent([], 'max_tokens', { inputTokens: 199_000, outputTokens: 0 })
    }),
    updateConfig: () => {},
  } as unknown as LLMAdapter
}

/**
 * 返回路径里所有"孤儿 tool_result"的 tool_use_id：一条 toolResults 消息，其紧邻的前一条
 * 不是携带同名 tool_use 的 assistant 消息。孤儿 tool_result 会让 LLM API 直接 400，
 * 且 400 文案不匹配任何自愈判定——落在 session 树里就是永久卡死。
 */
function orphanToolResultIds(path: ReadonlyArray<EngineMessage>): string[] {
  const orphans: string[] = []
  path.forEach((msg, idx) => {
    if (!('toolResults' in msg)) return
    const prev = idx > 0 ? path[idx - 1] : undefined
    const available = new Set<string>(
      prev?.role === 'assistant'
        ? prev.content.filter((b) => b.type === 'tool_use').map((b) => (b as { id: string }).id)
        : [],
    )
    for (const r of msg.toolResults) {
      if (!available.has(r.tool_use_id)) orphans.push(r.tool_use_id)
    }
  })
  return orphans
}

function spec(opts: {
  adapter: LLMAdapter
  worker_id?: string
  tools?: ReadonlyArray<ToolDefinition>
  contextWindowTokens?: number
  systemPrompt?: string
  maxTurnsPerBurst?: number
}): SpawnSpec {
  return {
    worker_id: opts.worker_id ?? randomUUID(),
    prompt: '测试任务',
    workspace: { root: '/tmp/ws' },
    builtin: {
      adapter: opts.adapter,
      model: 'test',
      systemPrompt: opts.systemPrompt ?? '',
      tools: opts.tools ?? [],
      ...(opts.contextWindowTokens !== undefined ? { contextWindowTokens: opts.contextWindowTokens } : {}),
      ...(opts.maxTurnsPerBurst !== undefined ? { maxTurnsPerBurst: opts.maxTurnsPerBurst } : {}),
    },
  }
}

async function waitState(
  adapter: BuiltinWorkerAdapter,
  h: IncarnationHandle,
  target: WorkerContractState,
): Promise<void> {
  const deadline = Date.now() + 2000
  let last: WorkerContractState | undefined
  while (Date.now() < deadline) {
    last = await adapter.state(h)
    if (last === target) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error(`waitState timeout: expected '${target}', last seen '${last}'`)
}

describe('BuiltinWorkerAdapter', () => {
  let tmp: string

  beforeEach(async () => {
    tmp = await fs.mkdtemp(join(tmpdir(), 'builtin-adapter-'))
  })

  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true })
  })

  it('rebinds child caller identity and preserves Output state across bursts only within one incarnation', async () => {
    const contexts: import('../../src/engine/types.js').ToolCallContext[] = []
    const childContexts: import('../../src/engine/types.js').ToolCallContext[] = []
    const calls = ['Output', 'send_to_subagent', 'delegate_task'].map((name, i) => ({ name, id: `context-${i}`, input: {} }))
    const llm = makeAdapter([
      { toolCalls: calls, stopReason: 'tool_use' }, { text: 'burst one', stopReason: 'end_turn' },
      { toolCalls: calls.map(c => ({ ...c, id: `${c.id}-2` })), stopReason: 'tool_use' }, { text: 'burst two', stopReason: 'end_turn' },
      { toolCalls: calls.map(c => ({ ...c, id: `${c.id}-3` })), stopReason: 'tool_use' }, { text: 'new incarnation', stopReason: 'end_turn' },
    ])
    const base = spec({ adapter: llm })
    const tools = () => calls.map(({ name }) => defineTool({
      name, description: name, inputSchema: { type: 'object' },
      call: async (_input, context) => {
        if (name === 'Output') contexts.push(context)
        else childContexts.push(context)
        return { output: 'ok', isError: false }
      },
    }))
    const s = { ...base, builtin: { ...base.builtin!, tools } }
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp, resolveRuntime: () => s.builtin! })
    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'idle')
    contexts[0].outputWaitState!.set('target', { waitMs: 1800000, readOffset: 0 })
    await adapter.sendInput(h, 'continue')
    await waitState(adapter, h, 'idle')
    expect(contexts[1].outputWaitState).toBe(contexts[0].outputWaitState)
    expect(contexts[1].outputWaitState!.get('target')?.waitMs).toBe(1800000)
    expect(childContexts.slice(0, 4).map(c => c.worker_subagent?.caller_instance_id)).toEqual(Array(4).fill(`${h.worker_id}#1`))
    await adapter.kill(h)
    expect(contexts[0].outputWaitState!.size).toBe(0)
    const next = await adapter.resume({ ...h }, 'resume')
    await waitState(adapter, next, 'idle')
    expect(contexts[2].outputWaitState).not.toBe(contexts[0].outputWaitState)
    expect(childContexts[4].worker_subagent?.caller_instance_id).toBe(`${h.worker_id}#2`)
    expect(childContexts[5].worker_subagent?.caller_instance_id).toBe(`${h.worker_id}#2`)
  })

  it.each(['tool_use', 'max_tokens'] as const)('keeps persisted and subsequent builtin histories paired after %s', async stopReason => {
    const toolCall = vi.fn(async () => ({ output: 'saved real result', isError: false }))
    const llm = makeCompactionAwareAdapter([
      { text: 'first reply', toolCalls: [{ id: 'integrity-call', name: 'echo', input: {} }], stopReason },
      { text: 'continued', stopReason: 'end_turn' },
    ])
    const requests: EngineMessage[][] = []
    const stream = llm.stream.bind(llm)
    llm.stream = params => { requests.push(structuredClone(params.messages) as EngineMessage[]); return stream(params) }
    const s = spec({ adapter: llm, tools: [defineTool({ name: 'echo', description: 'echo', inputSchema: {}, call: toolCall })] })
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp, resolveRuntime: () => s.builtin! })
    let h = await adapter.spawn(s)
    await waitState(adapter, h, stopReason === 'tool_use' ? 'idle' : 'exited')
    const original = JSON.parse(await fs.readFile(join(tmp, h.worker_id, 'meta-1.json'), 'utf8'))
    let tree = await SessionTree.load(join(tmp, h.worker_id, 'session.jsonl'))
    const saved = tree.pathTo(original.tip_node_id)
    expect(() => assertToolMessageIntegrity(saved)).not.toThrow()
    const result = saved.flatMap(message => 'toolResults' in message ? message.toolResults : [])
    expect(result).toHaveLength(1)
    expect(result[0].is_error).toBe(stopReason === 'max_tokens')
    expect(toolCall).toHaveBeenCalledTimes(stopReason === 'tool_use' ? 1 : 0)
    if (stopReason === 'max_tokens') {
      h = await adapter.resume({ ...h, session_ref: original.tip_node_id }, 'continue after failure')
      await waitState(adapter, h, 'idle')
    }
    await adapter.sendInput(h, 'next input')
    await waitState(adapter, h, 'idle')
    const fork = await adapter.fork(h, 'question', forkOptions())
    await waitState(adapter, fork, 'exited')
    expect(requests.length).toBeGreaterThanOrEqual(4)
    for (const messages of requests) expect(() => assertToolMessageIntegrity(messages)).not.toThrow()
    for (const handle of [h, fork]) {
      const meta = JSON.parse(await fs.readFile(join(tmp, handle.worker_id, `meta-${handle.seq}.json`), 'utf8'))
      tree = await SessionTree.load(join(tmp, handle.worker_id, 'session.jsonl'))
      expect(() => assertToolMessageIntegrity(tree.pathTo(meta.tip_node_id))).not.toThrow()
    }
    expect(toolCall).toHaveBeenCalledTimes(stopReason === 'tool_use' ? 1 : 0)
  })

  it('spawn → burst end_turn → idle，纯文本终端视图可读', async () => {
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({
      adapter: makeAdapter([{ text: '想了想，先问你：A 还是 B？', stopReason: 'end_turn' }]),
    })

    const h = await adapter.spawn(s)

    // IncarnationHandle.session_ref 由 adapter 在 spawn 返回前即填入真值(protocol-agent-v3
    // §6.1),builtin 的真值是本化身创建那一刻的 tip node_id——与彼时磁盘 meta 记录一致。
    // 必须在 burst(fire-and-forget)推进 tip 之前读,burst 结束后 tip 会前进到会话末尾,
    // 不再等于 handle 创建时刻的快照(这本身是符合预期的:handle.session_ref 是创建时的
    // 引用,不是持续跟随的实时游标)。
    expect(h.session_ref).toBeTruthy()
    const metaAtSpawn = JSON.parse(await fs.readFile(join(tmp, h.worker_id, 'meta-1.json'), 'utf-8'))
    expect(h.session_ref).toBe(metaAtSpawn.tip_node_id)

    await waitState(adapter, h, 'idle')

    await expect(adapter.readTerminal(h)).resolves.toMatchObject({
      kind: 'headless_text',
      text: expect.stringContaining('A 还是 B'),
    })
  })

  it('首次 spawn 把执行用的同一 prompt 传给化身 trace，且只传一次', async () => {
    const startIncarnationTrace = vi.fn(() => 'trace-initial')
    const adapter = new BuiltinWorkerAdapter({
      dataDir: tmp,
      traceHooks: {
        startIncarnationTrace,
        appendTurn: () => {},
        finishIncarnationTrace: () => {},
      },
    })
    const s = spec({ adapter: makeAdapter([{ text: '等待后续', stopReason: 'end_turn' }]) })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'idle')

    expect(startIncarnationTrace).toHaveBeenCalledOnce()
    expect(startIncarnationTrace).toHaveBeenCalledWith(expect.objectContaining({
      worker_id: s.worker_id,
      seq: 1,
      initial_input: s.prompt,
    }))
  })

  it('运行快照在请求完成前可读，内部重试实际消费队列并保留追加记录', async () => {
    const gate = deferred<void>()
    const started = deferred<void>()
    const retried = deferred<void>()
    const records: import('../../src/workers/types.js').WorkerRuntimeEvent[] = []
    const requests: string[] = []
    const llm: LLMAdapter = { updateConfig() {}, async *stream(params) {
      requests.push(JSON.stringify(params.messages))
      if (requests.length === 1) {
        started.resolve()
        await gate.promise
        throw Object.assign(new Error('upstream 502'), { status: 502 })
      }
      yield* chunksFromContent([{ type: 'text', text: 'done' }], 'end_turn')
    } }
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp, traceHooks: {
      startIncarnationTrace: () => 'runtime-trace', appendTurn() {}, finishIncarnationTrace() {},
      appendRuntimeEvent: (_id, event) => { records.push(event); if (event.event === 'retry_wait') retried.resolve() },
    } })
    const h = await adapter.spawn(spec({ adapter: llm }))
    await started.promise
    expect(await adapter.readRuntime(h)).toMatchObject({ phase: 'llm_request', request: { attempt: 1 } })
    await adapter.sendInput(h, 'normal-one')
    await adapter.sendInput(h, 'normal-two')
    await adapter.sendInput(h, 'priority-three', { immediate_redirect: true })
    expect(await adapter.readRuntime(h)).toMatchObject({ pending_inputs: { normal: 2, priority: 1 } })
    gate.resolve()
    await retried.promise
    expect(await adapter.readRuntime(h)).toMatchObject({ phase: 'retry_wait' })
    await waitState(adapter, h, 'idle')
    expect(requests).toHaveLength(2)
    expect(requests[1]).toContain('normal-two')
    expect(requests[1].indexOf('priority-three')).toBeLessThan(requests[1].indexOf('normal-one'))
    expect(records.filter(event => event.event === 'request_started')).toHaveLength(2)
    expect(records.filter(event => event.event === 'request_completed')).toHaveLength(1)
    expect(await adapter.readRuntime(h)).toMatchObject({ phase: 'idle', pending_inputs: { normal: 0, priority: 0 } })
  })

  it('工具生命周期只写 trace，不在完整 turn 前触发 native activity 通知', async () => {
    const gate = deferred<void>()
    const traceEvents: Array<{ phase: string; responseId: string }> = []
    const appendLlmResponse = vi.fn((_traceId, event) => {
      traceEvents.push({ phase: 'llm_response', responseId: event.responseId })
    })
    const appendToolLifecycle = vi.fn()
    const onNativeActivity = vi.fn()
    const adapter = new BuiltinWorkerAdapter({
      dataDir: tmp,
      onNativeActivity,
      traceHooks: {
        startIncarnationTrace: () => 'trace-tool',
        appendLlmResponse,
        appendTurn: (_traceId, event) => {
          traceEvents.push({ phase: 'turn', responseId: event.responseId })
        },
        appendToolLifecycle: (traceId, event) => {
          appendToolLifecycle(traceId, event)
          traceEvents.push({ phase: event.type, responseId: event.responseId })
        },
        finishIncarnationTrace: () => {},
      },
    })
    const waitTool = defineTool({
      name: 'wait_tool', description: 'wait', inputSchema: {},
      call: async () => {
        await gate.promise
        return { output: 'done', isError: false }
      },
    })
    const h = await adapter.spawn(spec({
      adapter: makeAdapter([
        { toolCalls: [{ name: 'wait_tool', id: 'provider-call', input: {} }], stopReason: 'tool_use' },
        { stopReason: 'end_turn' },
      ]),
      tools: [waitTool],
    }))

    await vi.waitFor(() => expect(appendToolLifecycle).toHaveBeenCalledWith(
      'trace-tool', expect.objectContaining({ type: 'tool_started', toolUseId: 'provider-call' }),
    ))
    expect(traceEvents.map((event) => event.phase)).toEqual(['llm_response', 'tool_started'])
    expect(traceEvents[1].responseId).toBe(traceEvents[0].responseId)
    expect(onNativeActivity).not.toHaveBeenCalled()

    gate.resolve()
    await waitState(adapter, h, 'idle')
    expect(traceEvents.map((event) => event.phase)).toEqual([
      'llm_response', 'tool_started', 'tool_finished', 'turn', 'llm_response', 'turn',
    ])
    expect(traceEvents.slice(0, 4).every((event) => event.responseId === traceEvents[0].responseId)).toBe(true)
    expect(onNativeActivity).toHaveBeenCalled()
  })

  it('纯 raw_reasoning 回合不记录 assistant_text', async () => {
    const appendLlmResponse = vi.fn()
    const adapter = new BuiltinWorkerAdapter({
      dataDir: tmp,
      traceHooks: {
        startIncarnationTrace: () => 'trace-reasoning',
        appendLlmResponse,
        appendTurn: () => {},
        finishIncarnationTrace: () => {},
      },
    })

    const h = await adapter.spawn(spec({
      adapter: makeAdapter([{ reasoning: 'internal plan', stopReason: 'end_turn' }]),
    }))
    await waitState(adapter, h, 'idle')

    expect(appendLlmResponse).toHaveBeenCalledWith(
      'trace-reasoning',
      expect.objectContaining({ assistantText: '' }),
    )
  })

  it('llm span 分开投影模型调用与 assistant 文本，且 cursor 按 span 推进一次', async () => {
    const longAssistantText = `先检查当前配置。\n${'这是完整的子 Agent 输出。'.repeat(40)}`
    const trace = {
      spans: [
        {
          type: 'llm_call',
          started_at: '2026-08-20T01:00:00.000Z',
          details: { stop_reason: 'tool_use', assistant_text: longAssistantText, usage: { input_tokens: 10, output_tokens: 5 } },
        },
        {
          span_id: 'tool-1',
          type: 'tool_call',
          started_at: '2026-08-20T01:00:01.000Z',
          ended_at: '2026-08-20T01:00:01.200Z',
          details: { name: 'shell', input_summary: 'pwd', output_summary: '/workspace' },
        },
        {
          type: 'llm_call',
          started_at: '2026-08-20T01:00:02.000Z',
          details: { stop_reason: 'tool_use' },
        },
      ],
    } as unknown as AgentTrace
    const adapter = new BuiltinWorkerAdapter({
      dataDir: tmp,
      traceHooks: {
        startIncarnationTrace: () => 'trace-1',
        appendTurn: () => {},
        finishIncarnationTrace: () => {},
      },
      traceReader: { readTrace: async () => trace,
        readSpansAfterSeq: (_id: string, seq: number) => ({ spans: trace.spans.map((span, index) => ({ span, seq: index })).filter(item => item.seq >= seq), lastSeq: trace.spans.length - 1 }) },
    })
    const h = await adapter.spawn(spec({ adapter: makeAdapter([{ stopReason: 'end_turn' }]) }))
    await waitState(adapter, h, 'idle')

    const first = await adapter.readTrace(h)

    expect(first.events).toMatchObject([
      { kind: 'llm_call', summary: 'llm tool_use', source_offset: 0, detail: { stop_reason: 'tool_use' } },
      { kind: 'message', role: 'assistant', summary: longAssistantText.replace(/\s+/g, ' ').trim().slice(0, 200), source_offset: 0, detail: { content: longAssistantText } },
      { kind: 'tool_call', summary: 'shell', source_offset: 1, detail: { call_id: 'tool-1', name: 'shell', input: 'pwd' } },
      { kind: 'tool_result', source_offset: 1, detail: { call_id: 'tool-1', output: '/workspace' } },
      { kind: 'llm_call', summary: 'llm tool_use', source_offset: 2 },
    ])
    expect(first.events[0].detail).not.toHaveProperty('assistant_text')
    expect(first.nextCursor).toEqual({ offset: 3 })
    await expect(adapter.readTrace(h, first.nextCursor)).resolves.toEqual({ events: [], nextCursor: { offset: 3 } })
  })

  it('reads spans by log seq when the trace source exposes seq windows', async () => {
    const span = { span_id: 'late', trace_id: 'trace-1', type: 'tool_call', started_at: '2026-08-20T01:00:03.000Z',
      details: { name: 'shell', call_id: 'call-1' } }
    const adapter = new BuiltinWorkerAdapter({
      dataDir: tmp,
      traceHooks: {
        startIncarnationTrace: () => 'trace-1',
        appendTurn: () => {},
        finishIncarnationTrace: () => {},
      },
      traceReader: {
        readTrace: async () => ({ trace_id: 'trace-1', spans: [span], status: 'running' } as unknown as AgentTrace),
        readSpansAfterSeq: (_traceId: string, seq: number) => seq > 7 ? { spans: [], lastSeq: 9 } : { spans: [{ span: span as never, seq: 8 }], lastSeq: 9 },
      },
    })
    const h = await adapter.spawn(spec({ adapter: makeAdapter([{ stopReason: 'end_turn' }]) }))
    await waitState(adapter, h, 'idle')

    const first = await adapter.readTrace(h, { offset: 1 })
    expect(first.events).toMatchObject([{ kind: 'tool_call', source_offset: 8 }])
    expect(first.nextCursor).toEqual({ offset: 10 })
    expect((await adapter.readTrace(h, first.nextCursor)).events).toEqual([])
    expect((await adapter.readTrace(h, first.nextCursor)).nextCursor).toEqual({ offset: 10 })
  })

  it('append-only 工具结果可从上次 cursor 单独读到，并与调用共享 call_id', async () => {
    const trace = {
      spans: [{
        span_id: 'source-call',
        type: 'tool_call',
        started_at: '2026-08-20T01:00:01.000Z',
        status: 'completed',
        details: {
          call_id: 'engine-call', tool_use_id: 'provider-call', tool_name: 'delegate_task',
          input_summary: '{"task":"核对数据"}',
        },
      }],
    } as unknown as AgentTrace
    const adapter = new BuiltinWorkerAdapter({
      dataDir: tmp,
      traceHooks: {
        startIncarnationTrace: () => 'trace-1',
        appendTurn: () => {},
        finishIncarnationTrace: () => {},
      },
      traceReader: { readTrace: async () => trace,
        readSpansAfterSeq: (_id: string, seq: number) => ({ spans: trace.spans.map((span, index) => ({ span, seq: index })).filter(item => item.seq >= seq), lastSeq: trace.spans.length - 1 }) },
    })
    const h = await adapter.spawn(spec({ adapter: makeAdapter([{ stopReason: 'end_turn' }]) }))
    await waitState(adapter, h, 'idle')

    const first = await adapter.readTrace(h)
    expect(first).toMatchObject({
      events: [{ kind: 'tool_call', detail: { call_id: 'engine-call', tool_use_id: 'provider-call' } }],
      nextCursor: { offset: 1 },
    })

    trace.spans.push({
      span_id: 'source-result',
      trace_id: 'trace-1',
      type: 'tool_result',
      started_at: '2026-08-20T01:00:02.000Z',
      ended_at: '2026-08-20T01:00:02.000Z',
      status: 'completed',
      details: {
        call_id: 'engine-call', tool_use_id: 'provider-call', tool_name: 'delegate_task',
        output_summary: '{"agent_id":"agent-child","status":"launched"}',
        subagent_id: 'agent-child',
      },
    } as never)
    await expect(adapter.readTrace(h, first.nextCursor)).resolves.toMatchObject({
      events: [{
        kind: 'tool_result', subagent_id: 'agent-child',
        detail: { call_id: 'engine-call', tool_use_id: 'provider-call' },
      }],
      nextCursor: { offset: 2 },
    })
  })

  it('旧 tool span 没有结果时不伪造 paired-lifecycle call_id', async () => {
    const trace = {
      spans: [{
        span_id: 'legacy-no-result',
        type: 'tool_call',
        started_at: '2026-08-20T01:00:01.000Z',
        status: 'completed',
        details: { name: 'shell', input_summary: 'pwd' },
      }],
    } as unknown as AgentTrace
    const adapter = new BuiltinWorkerAdapter({
      dataDir: tmp,
      traceHooks: {
        startIncarnationTrace: () => 'trace-1',
        appendTurn: () => {},
        finishIncarnationTrace: () => {},
      },
      traceReader: { readTrace: async () => trace,
        readSpansAfterSeq: (_id: string, seq: number) => ({ spans: trace.spans.map((span, index) => ({ span, seq: index })).filter(item => item.seq >= seq), lastSeq: trace.spans.length - 1 }) },
    })
    const h = await adapter.spawn(spec({ adapter: makeAdapter([{ stopReason: 'end_turn' }]) }))
    await waitState(adapter, h, 'idle')

    const result = await adapter.readTrace(h)
    expect(result.events).toMatchObject([{ kind: 'tool_call', detail: { name: 'shell', input: 'pwd' } }])
    expect(result.events[0].detail).not.toHaveProperty('call_id')
  })

  it('context_assembly 的 message_batch 投影为 Manager user message', async () => {
    const trace = {
      spans: [{
        type: 'context_assembly',
        started_at: '2026-08-20T01:00:00.000Z',
        details: {
          context_type: 'worker',
          message_batch: [{ sender: 'manager', text: '侧问问题', is_mention_crab: false }],
        },
      }],
    } as unknown as AgentTrace
    const adapter = new BuiltinWorkerAdapter({
      dataDir: tmp,
      traceHooks: {
        startIncarnationTrace: () => 'trace-1',
        appendTurn: () => {},
        finishIncarnationTrace: () => {},
      },
      traceReader: { readTrace: async () => trace,
        readSpansAfterSeq: (_id: string, seq: number) => ({ spans: trace.spans.map((span, index) => ({ span, seq: index })).filter(item => item.seq >= seq), lastSeq: trace.spans.length - 1 }) },
    })
    const h = await adapter.spawn(spec({ adapter: makeAdapter([{ stopReason: 'end_turn' }]) }))
    await waitState(adapter, h, 'idle')

    await expect(adapter.readTrace(h)).resolves.toMatchObject({
      events: [{
        kind: 'message',
        role: 'user',
        summary: '侧问问题',
        detail: { content: '侧问问题' },
        source_offset: 0,
      }],
      nextCursor: { offset: 1 },
    })
  })

  it('普通 context_assembly 不把非 Manager 消息批次投影为 user message', async () => {
    const trace = {
      spans: [{
        type: 'context_assembly',
        started_at: '2026-08-20T01:00:00.000Z',
        details: {
          context_type: 'worker',
          message_batch: [{ sender: 'system', text: '普通上下文', is_mention_crab: false }],
        },
      }],
    } as unknown as AgentTrace
    const adapter = new BuiltinWorkerAdapter({
      dataDir: tmp,
      traceHooks: {
        startIncarnationTrace: () => 'trace-1',
        appendTurn: () => {},
        finishIncarnationTrace: () => {},
      },
      traceReader: { readTrace: async () => trace,
        readSpansAfterSeq: (_id: string, seq: number) => ({ spans: trace.spans.map((span, index) => ({ span, seq: index })).filter(item => item.seq >= seq), lastSeq: trace.spans.length - 1 }) },
    })
    const h = await adapter.spawn(spec({ adapter: makeAdapter([{ stopReason: 'end_turn' }]) }))
    await waitState(adapter, h, 'idle')

    await expect(adapter.readTrace(h)).resolves.toMatchObject({
      events: [{ kind: 'lifecycle', summary: 'context_assembly' }],
      nextCursor: { offset: 1 },
    })
  })

  it('delegate_task 的完整 child id 落在 span 后，截断输出仍可跳转 child', async () => {
    const trace = {
      spans: [{
        span_id: 'delegate-1',
        type: 'tool_call',
        started_at: '2026-08-22T00:00:00.000Z',
        details: {
          name: 'delegate_task',
          input_summary: '{"task":"实现"}',
          output_summary: `{"agent_id":"agent-child","output":"${'x'.repeat(500)}`,
          subagent_id: 'agent-child',
        },
      }],
    } as unknown as AgentTrace
    const adapter = new BuiltinWorkerAdapter({
      dataDir: tmp,
      traceHooks: {
        startIncarnationTrace: () => 'trace-1',
        appendTurn: () => {},
        finishIncarnationTrace: () => {},
      },
      traceReader: { readTrace: async () => trace,
        readSpansAfterSeq: (_id: string, seq: number) => ({ spans: trace.spans.map((span, index) => ({ span, seq: index })).filter(item => item.seq >= seq), lastSeq: trace.spans.length - 1 }) },
    })
    const h = await adapter.spawn(spec({ adapter: makeAdapter([{ stopReason: 'end_turn' }]) }))
    await waitState(adapter, h, 'idle')

    await expect(adapter.readTrace(h)).resolves.toMatchObject({
      events: [
        { kind: 'tool_call', subagent_id: 'agent-child' },
        { kind: 'tool_result', subagent_id: 'agent-child' },
      ],
    })
  })

  it('子 Agent read model 只委托给 Worker 所属的 trace reader', async () => {
    const child = {
      subagent_id: 'agent-child', worker_id: 'worker-parent', executor_impl: 'builtin' as const,
      type: 'code_writer', name: 'code_writer', task: '实现变更', status: 'running' as const,
      started_at: '2026-08-22T00:00:00.000Z',
    }
    const readSubagentTrace = vi.fn(async () => ({
      events: [{ ts: '2026-08-22T00:00:01.000Z', kind: 'message' as const, role: 'assistant' as const, summary: '正在实现' }],
      nextCursor: { offset: 1 },
    }))
    const adapter = new BuiltinWorkerAdapter({
      dataDir: tmp,
      traceReader: {
        readTrace: async () => undefined,
        readSpansAfterSeq: () => undefined,
        listSubagents: async (workerId) => workerId === 'worker-parent' ? [child] : [],
        getSubagent: async (workerId, subagentId) => workerId === 'worker-parent' && subagentId === child.subagent_id ? child : undefined,
        readSubagentTrace,
      },
    })
    const h = await adapter.spawn(spec({ worker_id: 'worker-parent', adapter: makeAdapter([{ stopReason: 'end_turn' }]) }))
    await waitState(adapter, h, 'idle')

    await expect(adapter.listSubagents(h)).resolves.toEqual([child])
    await expect(adapter.getSubagent(h, child.subagent_id)).resolves.toEqual(child)
    await expect(adapter.readSubagentTrace(h, child.subagent_id, { offset: 0 })).resolves.toMatchObject({
      events: [{ summary: '正在实现' }], nextCursor: { offset: 1 },
    })
    expect(readSubagentTrace).toHaveBeenCalledWith('worker-parent', child.subagent_id, { offset: 0 })
  })

  it('常驻化身只以真实 engine/input 进展更新时间，主线与 fork 回调均接线', async () => {
    let now = 1_000
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    const runEngineSpy = vi.spyOn(engineModule, 'runEngine').mockImplementation(
      () => new Promise(() => {}),
    )
    try {
      const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
      const h = await adapter.spawn(spec({ adapter: makeAdapter([{ stopReason: 'end_turn' }]), maxTurnsPerBurst: 64 }))
      await vi.waitFor(() => expect(runEngineSpy).toHaveBeenCalledTimes(1))
      expect(await adapter.lastActivityAt(h)).toBe(1_000)

      // 没有任何 engine/input 回调时,时间流逝本身不能续命。
      now = 1_500
      expect(await adapter.lastActivityAt(h)).toBe(1_000)

      now = 2_000
      const mainOptions = runEngineSpy.mock.calls[0][0].options
      expect(mainOptions.maxTurns).toBe(64)
      mainOptions.onLiveProgress!({ type: 'tools_start', tools: [] })
      expect(await adapter.lastActivityAt(h)).toBe(2_000)

      now = 3_000
      mainOptions.onTurn!({ responseId: 'response-1', turnNumber: 1, assistantText: '', toolCalls: [], stopReason: 'end_turn' })
      expect(await adapter.lastActivityAt(h)).toBe(3_000)

      now = 4_000
      await adapter.sendInput(h, '运行中追加的输入')
      expect(await adapter.lastActivityAt(h)).toBe(4_000)

      const fork = await adapter.fork(h, '侧问', forkOptions())
      await vi.waitFor(() => expect(runEngineSpy).toHaveBeenCalledTimes(2))
      now = 5_000
      const forkEngineOptions = runEngineSpy.mock.calls[1][0].options
      expect(forkEngineOptions).not.toHaveProperty('maxTurns')
      forkEngineOptions.onLiveProgress!({ type: 'tools_end', results: [] })
      expect(await adapter.lastActivityAt(fork)).toBe(5_000)

      now = 6_000
      await expect(adapter.sendInput({ ...h, seq: 99 }, '不存在的化身')).rejects.toThrow(/no such incarnation/)
      expect(await adapter.lastActivityAt(h)).toBe(4_000)
    } finally {
      runEngineSpy.mockRestore()
      nowSpy.mockRestore()
    }
  })

  it('执行分支在主线仍运行时实际执行 Shell，并使用自己的 execution token', async () => {
    const mainGate = deferred<void>()
    const branchFile = join(tmp, 'branch-result')
    const tool = defineTool({
      name: 'branch_shell', description: '运行本地合成验收脚本',
      inputSchema: { type: 'object', properties: {} },
      call: async () => {
        const { stdout } = await promisify(execFile)('/bin/sh', ['-c',
          'printf "%s:%s" "$CRABOT_TOKEN" "$((6 * 7))" > "$1"; cat "$1"', 'branch', branchFile,
        ], { env: buildChildEnv() })
        return { isError: false, output: stdout }
      },
    })
    let calls = 0
    const llm = {
      stream: vi.fn(async function* () {
        const call = calls++
        if (call === 0) {
          await mainGate.promise
          yield* chunksFromContent([{ type: 'text', text: '主线结束本轮' }], 'end_turn')
        } else if (call === 1) {
          yield* chunksFromContent([{ type: 'tool_use', id: 'branch-shell', name: tool.name, input: {} }], 'tool_use')
        } else {
          yield* chunksFromContent([{ type: 'text', text: '分支核验完成' }], 'end_turn')
        }
      }), updateConfig: () => {},
    } as unknown as LLMAdapter
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const main = await adapter.spawn({ ...spec({ adapter: llm, tools: [tool] }), execution_env: { CRABOT_TOKEN: 'main-synthetic' } })
    try {
      await vi.waitFor(() => expect(llm.stream).toHaveBeenCalledTimes(1))
      const branch = await adapter.fork(main, '运行计算脚本', {
        ...forkOptions(), incarnation_id: randomUUID(), execution_env: { CRABOT_TOKEN: 'branch-synthetic' },
      })
      await waitState(adapter, branch, 'exited')
      expect(await adapter.state(main)).toBe('running')
      expect(await fs.readFile(branchFile, 'utf8')).toBe('branch-synthetic:42')
    } finally {
      mainGate.resolve()
      await adapter.dispose()
    }
  })

  it('分支 finish_task 等待自身后台结果，结算失败重试不重复输入，也不污染主线', async () => {
    const branchId = randomUUID()
    let pending = true
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp, traceHooks: {
      startIncarnationTrace: ({ seq }) => `trace-${seq}`, appendTurn: () => {}, finishIncarnationTrace: () => {},
      hasRunningBgEntities: async (_worker, incarnation) => incarnation === branchId && pending,
    } })
    const llm = makeAdapter([
      { text: '主线待命', stopReason: 'end_turn' },
      { toolCalls: [{ name: 'finish_task', id: 'early', input: { outcome: 'completed', summary: '过早完成' } }], stopReason: 'tool_use' },
      { text: '等待后台', stopReason: 'end_turn' },
      { text: '已收到后台结果', stopReason: 'end_turn' },
      { text: '已核验后台结果', stopReason: 'end_turn' },
    ])
    const main = await adapter.spawn(spec({ adapter: llm }))
    await waitState(adapter, main, 'idle')
    const branch = await adapter.fork(main, '处理分支任务', { ...forkOptions(), incarnation_id: branchId })
    try {
      await waitState(adapter, branch, 'idle')
      const text = '<bg-notification>独立结果 42</bg-notification>'
      await expect(adapter.sendInput(branch, text, { delivery_id: 'bg-1', onAccepted: async () => { throw new Error('settlement write failed') } })).rejects.toThrow('settlement write failed')
      await waitState(adapter, branch, 'idle')
      await adapter.sendInput(branch, text, { delivery_id: 'bg-1', onAccepted: async () => { pending = false } })
      await waitState(adapter, branch, 'exited')
      const meta = JSON.parse(await fs.readFile(join(tmp, main.worker_id, 'meta-2.json'), 'utf8'))
      const tree = await SessionTree.load(join(tmp, main.worker_id, 'session.jsonl'))
      const branchMessages = tree.pathTo(meta.tip_node_id)
      expect(branchMessages.filter((message) => message.role === 'user' && message.content === text)).toHaveLength(1)
      expect(JSON.stringify(branchMessages)).toContain('finish_task 未生效')
      const mainMeta = JSON.parse(await fs.readFile(join(tmp, main.worker_id, 'meta-1.json'), 'utf8'))
      expect(JSON.stringify(tree.pathTo(mainMeta.tip_node_id))).not.toContain('独立结果 42')
      expect(await adapter.state(main)).toBe('idle')
    } finally { await adapter.dispose() }
  })

  it('分支接受 kill 后晚到的 finish_task 不能覆盖终止结果', async () => {
    const branchGate = deferred<void>()
    let call = 0
    const engine = vi.spyOn(engineModule, 'runEngine').mockImplementation(async (params) => {
      const isBranch = ++call > 1
      if (isBranch) await branchGate.promise
      return { outcome: 'completed', finalText: '', totalTurns: 1, usage: { inputTokens: 0, outputTokens: 0 },
        finalMessages: params.initialMessages ?? [], tool_call_count: 0, wrote_memory_or_scene: false,
        ...(isBranch ? { exitToolCall: { name: 'finish_task', input: { outcome: 'completed', summary: '晚到的结果' } } } : {}),
      }
    })
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    try {
      const main = await adapter.spawn(spec({ adapter: makeAdapter([{ text: '', stopReason: 'end_turn' }]) }))
      await waitState(adapter, main, 'idle')
      const branch = await adapter.fork(main, '执行请求', forkOptions())
      await vi.waitFor(() => expect(call).toBe(2))
      await adapter.kill(branch)
      branchGate.resolve()
      await waitState(adapter, branch, 'exited')
      expect(JSON.parse(await fs.readFile(join(tmp, main.worker_id, 'meta-2.json'), 'utf8')).ended_reason).toBe('killed')
      expect(await adapter.state(main)).toBe('idle')
    } finally { branchGate.resolve(); await adapter.dispose(); engine.mockRestore() }
  })

  it('执行分支预算耗尽且没有结果时明确失败，不伪造完成', async () => {
    const engine = vi.spyOn(engineModule, 'runEngine').mockImplementation(async (params) => ({
      outcome: engine.mock.calls.length === 1 ? 'completed' : 'max_turns', finalText: '', totalTurns: 200,
      usage: { inputTokens: 0, outputTokens: 0 }, finalMessages: params.initialMessages ?? [], tool_call_count: 0, wrote_memory_or_scene: false,
    }))
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    try {
      const main = await adapter.spawn(spec({ adapter: makeAdapter([{ text: '', stopReason: 'end_turn' }]), maxTurnsPerBurst: 2 }))
      await waitState(adapter, main, 'idle')
      const branch = await adapter.fork(main, '执行请求', forkOptions())
      await waitState(adapter, branch, 'exited')
      const meta = JSON.parse(await fs.readFile(join(tmp, main.worker_id, 'meta-2.json'), 'utf8'))
      expect(meta).toMatchObject({ ended_reason: 'failed', outcome: 'failed' })
      expect(engine.mock.calls[1][0].options).not.toHaveProperty('maxTurns')
    } finally { await adapter.dispose(); engine.mockRestore() }
  })

  it('重启时等待后台的执行分支记为丢失，主线 idle 保持可恢复', async () => {
    const workerDir = join(tmp, 'worker-restart')
    await fs.mkdir(workerDir)
    await fs.writeFile(join(workerDir, 'meta-1.json'), JSON.stringify({ seq: 1, state: 'idle', tip_node_id: 'main-tip' }))
    await fs.writeFile(join(workerDir, 'meta-2.json'), JSON.stringify({ seq: 2, state: 'idle', query_id: 'query-1', tip_node_id: 'branch-tip' }))
    expect(await BuiltinWorkerAdapter.scanOrphans(tmp)).toMatchObject([{ worker_id: 'worker-restart', seq: 2 }])
    expect(JSON.parse(await fs.readFile(join(workerDir, 'meta-1.json'), 'utf8')).state).toBe('idle')
    expect(JSON.parse(await fs.readFile(join(workerDir, 'meta-2.json'), 'utf8'))).toMatchObject({ state: 'exited', ended_reason: 'crashed' })
  })

  it('执行分支保留工具，切换新请求，且收尾只清理自身 child', async () => {
    const stopBackgroundWork = vi.fn()
    const stopWorkerSubagents = vi.fn()
    const startIncarnationTrace = vi.fn(({ seq }: { seq: number }) => `trace-${seq}`)
    const traceEvents: Array<{ traceId: string; phase: string; responseId: string }> = []
    const forkReports: StateChangeReport[] = []
    const delegateTask = defineTool({
      name: 'delegate_task',
      description: '派发子 Agent',
      inputSchema: { type: 'object', properties: {} },
      call: async () => ({ isError: false, output: 'launched' }),
    })
    const echoCall = vi.fn(async () => ({ isError: false, output: 'ok' }))
    const echoTool = defineTool({
      ...ECHO_TOOL,
      call: echoCall,
    })
    const llm = makeAdapter([
      { text: '主线待命', stopReason: 'end_turn' },
      { toolCalls: [{ name: 'echo', id: 'fork-tool', input: { s: 'forbidden' } }], stopReason: 'tool_use' },
      { text: '侧问结果', stopReason: 'end_turn' },
      { toolCalls: [{ name: 'finish_task', id: 'finish-main', input: { outcome: 'completed', summary: '主线完成' } }], stopReason: 'tool_use' },
    ])
    const adapter = new BuiltinWorkerAdapter({
      dataDir: tmp,
      onStateChange: (handle, state, report) => {
        if (handle.seq === 2 && state === 'exited' && report) forkReports.push(report)
      },
      traceHooks: {
        startIncarnationTrace,
        appendLlmResponse: (traceId, event) => {
          traceEvents.push({ traceId, phase: 'llm_response', responseId: event.responseId })
        },
        appendTurn: (traceId, event) => {
          traceEvents.push({ traceId, phase: 'turn', responseId: event.responseId })
        },
        appendToolLifecycle: (traceId, event) => {
          traceEvents.push({ traceId, phase: event.type, responseId: event.responseId })
        },
        finishIncarnationTrace: () => {},
        stopBackgroundWork,
        stopWorkerSubagents,
      },
    })
    const s = spec({ adapter: llm, tools: [delegateTask, echoTool] })
    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'idle')

    const tree = await SessionTree.load(join(tmp, s.worker_id, 'session.jsonl'))
    const forkHandle = await adapter.fork(
      { worker_id: s.worker_id, seq: h.seq, session_ref: tree.latestTip()! },
      '侧问',
      forkOptions(),
    )
    await waitState(adapter, forkHandle, 'exited')

    const forkCall = (llm.stream as unknown as { mock: { calls: Array<[{ tools: ReadonlyArray<ToolDefinition>; systemPrompt?: string }]> } }).mock.calls[1][0]
    expect(forkCall.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(['echo', 'delegate_task', 'finish_task']))
    expect(forkCall.tools.find((tool) => tool.name === 'finish_task')!.description).toContain('说明缺口并直接结束本轮，不调用本工具')
    expect(echoCall).toHaveBeenCalledOnce()
    expect(forkCall.systemPrompt).toContain('按本次新请求查证、解释或执行，不继续继承的旧计划')
    expect(forkCall.systemPrompt).toContain('使用本次允许的能力')
    expect(forkCall.systemPrompt).not.toContain('也不调用任何工具')
    expect(forkCall.systemPrompt).not.toContain('只有问题明确询问 Crabot 系统自身的实时运行事实')
    expect(forkReports.at(-1)?.lastText).toBe('侧问结果')
    expect(stopBackgroundWork).toHaveBeenCalledWith(s.worker_id, forkHandle.incarnation_id)
    const forkTraceEvents = traceEvents.filter((event) => event.traceId === `trace-${forkHandle.seq}`)
    expect(forkTraceEvents.map((event) => event.phase)).toEqual([
      'llm_response', 'tool_started', 'tool_finished', 'turn', 'llm_response', 'turn',
    ])
    expect(forkTraceEvents.slice(0, 4).every((event) => event.responseId === forkTraceEvents[0].responseId)).toBe(true)
    expect(startIncarnationTrace).toHaveBeenCalledWith(expect.objectContaining({
      seq: forkHandle.seq,
      initial_input: '侧问',
    }))

    await adapter.sendInput(h, '结束主线')
    await waitState(adapter, h, 'exited')
    expect(stopWorkerSubagents).toHaveBeenCalledWith(s.worker_id)
    expect(stopBackgroundWork).toHaveBeenCalledOnce()
  })

  it('主线第二次 LLM 调用进行中时，fork 继承最近完整 turn 的 tool-result 并让主线继续', async () => {
    const mainGate = deferred<void>()
    const llm = makeAdapterWithInFlightMainTurn(mainGate.promise)
    const forkReports: StateChangeReport[] = []
    const adapter = new BuiltinWorkerAdapter({
      dataDir: tmp,
      onStateChange: (handle, state, report) => {
        if (handle.seq === 2 && state === 'exited' && report) forkReports.push(report)
      },
    })
    const s = spec({ adapter: llm, tools: [ECHO_TOOL] })
    const h = await adapter.spawn(s)

    // 第二次 stream 已经开始且被 gate 挂住，说明第一轮的 assistant(tool_use) 和 tool_result
    // 已经完成；此时持久化 SessionTree 仍只有 spawn 的根节点。
    await vi.waitFor(() => expect(llm.stream).toHaveBeenCalledTimes(2))
    const forkHandle = await adapter.fork(
      { worker_id: s.worker_id, seq: h.seq, session_ref: h.session_ref },
      '当前进展？',
      forkOptions(),
    )
    await waitState(adapter, forkHandle, 'exited')

    const forkCall = llm.messageSnapshots[2]
    expect(forkCall).toBeDefined()
    const forkMessages = forkCall.messages
    expect(forkMessages.map((message) => message.role)).toEqual(['user', 'assistant', 'user', 'user'])
    expect(forkMessages[0]).toMatchObject({ role: 'user', content: '测试任务' })
    expect(forkMessages[1]).toMatchObject({
      role: 'assistant',
      content: expect.arrayContaining([
        expect.objectContaining({ type: 'tool_use', id: 'main-tool', name: 'echo' }),
      ]),
    })
    expect(forkMessages[2]).toMatchObject({
      role: 'user',
      toolResults: [expect.objectContaining({
        tool_use_id: 'main-tool',
        content: expect.stringContaining('ok'),
        is_error: false,
      })],
    })
    expect(forkMessages[3]).toMatchObject({ role: 'user', content: '当前进展？' })
    expect(forkReports.at(-1)?.lastText).toBe('侧问回答')

    // fork 的 session_ref 必须能在重载后的 SessionTree 中恢复完整父 history；不能只
    // 依赖本次 runEngine 调用时的内存快照。主线仍停在旧 tip，fork 的补链也不能改它。
    const forkMeta = JSON.parse(await fs.readFile(join(tmp, s.worker_id, 'meta-2.json'), 'utf-8')) as { tip_node_id: string }
    const persistedTree = await SessionTree.load(join(tmp, s.worker_id, 'session.jsonl'))
    const persistedForkPath = persistedTree.pathTo(forkMeta.tip_node_id)
    expect(persistedForkPath.map((message) => message.role)).toEqual(['user', 'assistant', 'user', 'user', 'assistant'])
    expect(orphanToolResultIds(persistedForkPath)).toEqual([])
    const mainMeta = JSON.parse(await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')) as { tip_node_id: string }
    expect(mainMeta.tip_node_id).toBe(h.session_ref)

    // 侧问完成不应取消或替换主线正在等待的第二轮；放行后主线仍能正常收口。
    mainGate.resolve()
    await waitState(adapter, h, 'idle')
    expect(llm.stream).toHaveBeenCalledTimes(3)
    await expect(adapter.readTerminal(h)).resolves.toMatchObject({
      kind: 'headless_text',
      text: expect.stringContaining('主线完成'),
    })
  })

  it('调用方持有旧 session_ref 时，运行中的 fork 仍继承主线最新内存 history', async () => {
    const runEngineSpy = vi.spyOn(engineModule, 'runEngine')
    const mainGate = deferred<void>()
    const llm = makeAdapterWithStaleHandleMainTurn(mainGate.promise)
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({ adapter: llm })
    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'idle')

    // h.session_ref 是 spawn 时的 root；首轮完成后，主线的持久化 tip 已经前进。
    await adapter.sendInput(h, '第二轮主线输入')
    await vi.waitFor(() => expect(runEngineSpy).toHaveBeenCalledTimes(2))

    // query_worker 读取台账时可能仍拿到 h.session_ref 这个旧 root。
    const fork = await adapter.fork(
      { worker_id: s.worker_id, seq: h.seq, session_ref: h.session_ref },
      '当前进展？',
      forkOptions(),
    )
    await vi.waitFor(() => expect(runEngineSpy).toHaveBeenCalledTimes(3))

    const forkMessages = runEngineSpy.mock.calls[2][0].initialMessages as EngineMessage[]
    expect(forkMessages.some((message) => JSON.stringify(message).includes('首轮已完成'))).toBe(true)
    expect(forkMessages.some((message) => JSON.stringify(message).includes('第二轮主线输入'))).toBe(true)
    expect(forkMessages.at(-1)).toMatchObject({ role: 'user', content: '当前进展？' })

    mainGate.resolve()
    await waitState(adapter, h, 'idle')
    await waitState(adapter, fork, 'exited')
  })

  it('finish_task → exited(completed)', async () => {
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({
      adapter: makeAdapter([
        {
          toolCalls: [{ name: 'finish_task', id: 'call_1', input: { outcome: 'completed', summary: '搞定了' } }],
          stopReason: 'tool_use',
        },
      ]),
    })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'exited')

    const metaRaw = await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')
    const meta = JSON.parse(metaRaw)
    expect(meta.state).toBe('exited')
    expect(meta.ended_reason).toBe('completed')
    expect(meta.outcome).toBe('completed')
  })

  it('finish_task 的 summary 经 onStateChange 上报(worker 全程只调工具时,这是它唯一的交付物)', async () => {
    // 生产故障:定时反思 worker 全程只调工具,一次 assistant text 都没产出 ——
    // outputLog 的写入条件 `if (event.assistantText)` 一次都不触发,output.log 根本
    // 不会被创建,report.lastText 也是空。结论只在 finish_task 的 summary 参数里。
    const seen: Array<{ state: WorkerContractState; report?: StateChangeReport }> = []
    const adapter = new BuiltinWorkerAdapter({
      dataDir: tmp,
      onStateChange: (_h, state, report) => {
        seen.push({ state, ...(report ? { report } : {}) })
      },
    })
    const SUMMARY = '今日反思完成:三次任务都拖到截止前一天才开工,建议把开工日也排进日程。'
    const s = spec({
      adapter: makeAdapter([
        // content 里没有 text 块,只有 tool_use —— 复刻生产上那个 worker 的形态。
        {
          toolCalls: [{ name: 'finish_task', id: 'call_1', input: { outcome: 'completed', summary: SUMMARY } }],
          stopReason: 'tool_use',
        },
      ]),
    })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'exited')

    const exited = seen.find((e) => e.state === 'exited')
    expect(exited).toBeDefined()
    expect(exited!.report?.summary).toBe(SUMMARY)
    expect(exited!.report?.endReason).toBe('completed')
    // 前提如实成立:这条 worker 没有任何 assistant text,output 通道整个是空的。
    expect(exited!.report?.lastText ?? '').toBe('')
    await expect(adapter.readTerminal(h)).resolves.toEqual({
      kind: 'unavailable',
      unavailable_reason: 'headless_without_text',
    })
  })

  it('finish_task 的 summary 不是字符串(LLM 乱填)→ 不上报,不把非文本当作 worker 的结论', async () => {
    const seen: Array<{ state: WorkerContractState; report?: StateChangeReport }> = []
    const adapter = new BuiltinWorkerAdapter({
      dataDir: tmp,
      onStateChange: (_h, state, report) => {
        seen.push({ state, ...(report ? { report } : {}) })
      },
    })
    const s = spec({
      adapter: makeAdapter([
        {
          toolCalls: [{ name: 'finish_task', id: 'call_1', input: { outcome: 'completed', summary: { a: 1 } } }],
          stopReason: 'tool_use',
        },
      ]),
    })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'exited')

    const exited = seen.find((e) => e.state === 'exited')
    expect(exited!.report?.summary).toBeUndefined()
    // 终态本身照常落定,不因为 summary 不合规就改判。
    expect(exited!.report?.endReason).toBe('completed')
  })

  it('finish_task 终态守卫:名下仍有 running bg entity → 打回续 burst,等待后 idle(拆分 spec 2026-08-28 修订)', async () => {
    const seen: Array<{ state: WorkerContractState; report?: StateChangeReport }> = []
    const stopBackgroundWork = vi.fn()
    // 第一次查询(收尾段):subagent 还在跑 → 拒绝;之后返回 false(模拟 subagent 完成)。
    let bgRunning = true
    const adapter = new BuiltinWorkerAdapter({
      dataDir: tmp,
      onStateChange: (_h, state, report) => {
        seen.push({ state, ...(report ? { report } : {}) })
      },
      traceHooks: {
        startIncarnationTrace: () => 'trace-1',
        appendTurn: () => {},
        finishIncarnationTrace: () => {},
        stopBackgroundWork,
        hasRunningBgEntities: async () => bgRunning,
      },
    })
    const s = spec({
      adapter: makeAdapter([
        // 第一轮:subagent 还在跑时 worker 就调 finish_task → 守卫打回。
        { toolCalls: [{ name: 'finish_task', id: 'call_1', input: { outcome: 'completed', summary: '提前收尾' } }], stopReason: 'tool_use' },
        // 第二轮:bg entity 已结束,end_turn 正常等待/收尾。
        { text: '子任务完成,验证通过', stopReason: 'end_turn' },
      ]),
    })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'idle')
    bgRunning = false
    // 打回后必须续过第二轮 burst:第二轮 end_turn 落 idle,证明第一轮没有按 finish_task 终态化。
    await adapter.sendInput(h, '继续')
    await waitState(adapter, h, 'idle')

    const metaRaw = await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')
    const meta = JSON.parse(metaRaw)
    expect(meta.state).toBe('idle')
    expect(meta.ended_reason).toBeUndefined()
    // 从未 exited:没有终态上报,也没有连带杀 subagent。
    expect(seen.some((e) => e.state === 'exited')).toBe(false)
    expect(stopBackgroundWork).not.toHaveBeenCalled()
    // 会话树里有打回提醒,worker 下一轮能看到。
    const treeRaw = await fs.readFile(join(tmp, s.worker_id, 'session.jsonl'), 'utf-8')
    expect(treeRaw).toContain('finish_task 未生效')
  })

  it('finish_task 终态守卫:bg entity 全部结束后调用 → 正常 exited(completed)', async () => {
    const adapter = new BuiltinWorkerAdapter({
      dataDir: tmp,
      traceHooks: {
        startIncarnationTrace: () => 'trace-1',
        appendTurn: () => {},
        finishIncarnationTrace: () => {},
        hasRunningBgEntities: async () => false,
      },
    })
    const s = spec({
      adapter: makeAdapter([
        { toolCalls: [{ name: 'finish_task', id: 'call_1', input: { outcome: 'completed', summary: '搞定了' } }], stopReason: 'tool_use' },
      ]),
    })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'exited')

    const metaRaw = await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')
    const meta = JSON.parse(metaRaw)
    expect(meta.state).toBe('exited')
    expect(meta.outcome).toBe('completed')
  })

  it('守卫打回时以失败 tool_result 回给 worker(engine 合成的 [exit_tool] 被改写)', async () => {
    const gate = deferred<void>()
    let callNumber = 0
    const adapter = new BuiltinWorkerAdapter({
      dataDir: tmp,
      traceHooks: {
        startIncarnationTrace: () => 'trace-1',
        appendTurn: () => {},
        finishIncarnationTrace: () => {},
        hasRunningBgEntities: async () => true,
      },
    })
    const s = spec({
      adapter: {
        stream: vi.fn((_params: LLMStreamParams) => {
          const currentCall = callNumber++
          return (async function* () {
            if (currentCall === 0) await gate
            const r = currentCall === 0
              ? { toolCalls: [{ name: 'finish_task', id: 'call_1', input: { outcome: 'completed', summary: '收尾' } }], stopReason: 'tool_use' as const }
              : { text: '继续等待', stopReason: 'end_turn' as const }
            const content: unknown[] = []
            if ('text' in r && r.text) content.push({ type: 'text', text: r.text })
            for (const tc of r.toolCalls ?? []) content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input })
            yield* chunksFromContent(content, r.stopReason, { inputTokens: 10, outputTokens: 5 })
          })()
        }),
        updateConfig: () => {},
      } as unknown as LLMAdapter,
    })

    const h = await adapter.spawn(s)
    gate.resolve()
    await waitState(adapter, h, 'idle')

    // 落树的是 finish_task 的失败 tool_result(含提醒文案),不再是成功的 [exit_tool]。
    const treeRaw = await fs.readFile(join(tmp, s.worker_id, 'session.jsonl'), 'utf-8')
    expect(treeRaw).toContain('finish_task 未生效')
    expect(treeRaw).toContain('"is_error":true')
    expect(treeRaw).not.toContain('[exit_tool]')
  })

  it('守卫打回时排空收尾期间排队的输入:immediate_redirect 先于普通输入进下一轮上下文', async () => {
    const gate = deferred<void>()
    let callNumber = 0
    const messageSnapshots: LLMStreamParams[] = []
    const adapter = new BuiltinWorkerAdapter({
      dataDir: tmp,
      traceHooks: {
        startIncarnationTrace: () => 'trace-1',
        appendTurn: () => {},
        finishIncarnationTrace: () => {},
        hasRunningBgEntities: async () => true,
      },
    })
    const s = spec({
      adapter: {
        stream: vi.fn((_params: LLMStreamParams) => {
          messageSnapshots.push({ ..._params, messages: [..._params.messages], tools: [..._params.tools] })
          const currentCall = callNumber++
          return (async function* () {
            if (currentCall === 0) await gate
            const r = currentCall === 0
              ? { toolCalls: [{ name: 'finish_task', id: 'call_1', input: { outcome: 'completed', summary: '收尾' } }], stopReason: 'tool_use' as const }
              : { text: '收到,继续', stopReason: 'end_turn' as const }
            const content: unknown[] = []
            if ('text' in r && r.text) content.push({ type: 'text', text: r.text })
            for (const tc of r.toolCalls ?? []) content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input })
            yield* chunksFromContent(content, r.stopReason, { inputTokens: 10, outputTokens: 5 })
          })()
        }),
        updateConfig: () => {},
      } as unknown as LLMAdapter,
    })

    const h = await adapter.spawn(s)
    // 第一轮 LLM 挂起期间(worker running)排队:immediate_redirect 必须先于普通输入被消费。
    await adapter.sendInput(h, '普通排队输入')
    await adapter.sendInput(h, '立即改向输入', { immediate_redirect: true })
    gate.resolve()
    await waitState(adapter, h, 'idle')

    const second = messageSnapshots[1]
    expect(second).toBeDefined()
    const joined = JSON.stringify(second!.messages)
    expect(joined).toContain('finish_task 未生效')
    expect(joined).toContain('普通排队输入')
    expect(joined).toContain('立即改向输入')
    expect(joined.indexOf('立即改向输入')).toBeLessThan(joined.indexOf('普通排队输入'))
  })

  it('engine 抛错 → exited(crashed)', async () => {
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({ adapter: throwingAdapter() })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'exited')

    const metaRaw = await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')
    const meta = JSON.parse(metaRaw)
    expect(meta.state).toBe('exited')
    expect(meta.ended_reason).toBe('crashed')
    expect(await adapter.readRuntime(h)).toMatchObject({ phase: 'ended', error: expect.any(String), request: { attempt: 1 } })
  })

  it('runBurst 传递 disableCompaction: false 到 runEngine', async () => {
    const runEngineSpy = vi.spyOn(engineModule, 'runEngine')
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({
      adapter: makeAdapter([{ text: '测试输出', stopReason: 'end_turn' }]),
    })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'idle')

    expect(runEngineSpy).toHaveBeenCalled()
    const callArgs = runEngineSpy.mock.calls[0]?.[0]
    expect(callArgs?.options?.disableCompaction).toBe(false)
  })

  it('runBurst 静默 end_turn 不触发 engine 的 forced_summary 追问,也不多烧 LLM 轮次', async () => {
    const llm = makeAdapter([{ stopReason: 'end_turn' }]) // 无 text、无工具调用 = 静默 end_turn
    const workerAdapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const h = await workerAdapter.spawn(spec({ adapter: llm }))
    await waitState(workerAdapter, h, 'idle')

    const streamMock = llm.stream as unknown as { mock: { calls: Array<[{ messages: unknown }]> } }
    // 语义不变量①:worker 的上下文里从未出现过 forced_summary 的文案(它连 send_message
    // 工具都没有,被催也无从执行)。messages 数组是 engine 跨轮原地 push 的同一个引用,
    // 事后 stringify 即可看到本次 burst 注入过的全部内容。
    expect(JSON.stringify(streamMock.mock.calls)).not.toContain(FORCED_SUMMARY_MARKER)
    // 语义不变量②:静默 end_turn 直接被接受,只跑了一轮 LLM(gate 生效时会变成 1+3 轮)。
    expect(streamMock.mock.calls).toHaveLength(1)
  })

  it('sendInput(idle) 成功转 running 才更新 activityAt，失败投递不更新', async () => {
    let now = 1_000
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    const gate = deferred<void>()
    try {
      const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
      const h = await adapter.spawn(spec({
        adapter: makeAdapterGatedFromSecondCall(gate.promise, [
          { text: '首轮', stopReason: 'end_turn' },
          { text: '续轮', stopReason: 'end_turn' },
        ]),
      }))
      await waitState(adapter, h, 'idle')

      now = 2_000
      await adapter.sendInput(h, 'idle 输入')
      await vi.waitFor(async () => expect(await adapter.lastActivityAt(h)).toBe(2_000))

      now = 3_000
      const activityBeforeFailedInput = await adapter.lastActivityAt(h)
      await expect(adapter.sendInput({ ...h, seq: 99 }, '失败输入')).rejects.toThrow(/no such incarnation/)
      expect(await adapter.lastActivityAt(h)).toBe(activityBeforeFailedInput)

      gate.resolve()
      await waitState(adapter, h, 'idle')
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('sendInput(idle) → 追加新一轮用户消息并起新 burst，新 burst可见旧上下文', async () => {
    const runEngineSpy = vi.spyOn(engineModule, 'runEngine')
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({
      adapter: makeAdapter([
        { text: '第一轮回复', stopReason: 'end_turn' },
        { text: '第二轮回复', stopReason: 'end_turn' },
      ]),
    })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'idle')

    await adapter.sendInput(h, '追加的问题')
    expect(await adapter.state(h)).toBe('running')
    await waitState(adapter, h, 'idle')

    expect(runEngineSpy).toHaveBeenCalledTimes(2)
    const secondCallArgs = runEngineSpy.mock.calls[1]?.[0]
    const serialized = JSON.stringify(secondCallArgs?.initialMessages ?? [])
    expect(serialized).toContain('测试任务') // 首轮 prompt 仍在上下文里
    expect(serialized).toContain('第一轮回复') // 首轮 assistant 回复仍在上下文里
    expect(serialized).toContain('追加的问题') // 新注入的用户消息

    await expect(adapter.readTerminal(h)).resolves.toMatchObject({
      kind: 'headless_text',
      text: expect.stringContaining('第二轮回复'),
    })
  })

  it.each([true, false])('startup trace recovery serializes with input without replacing its session (recoveryFirst=%s)', async (recoveryFirst) => {
    const adapter1 = new BuiltinWorkerAdapter({ dataDir: tmp })
    const h = await adapter1.spawn(spec({ adapter: makeAdapter([{ text: 'initial reply', stopReason: 'end_turn' }]) }))
    await waitState(adapter1, h, 'idle')
    const entered = deferred()
    const gate = deferred()
    const resolveRuntime = vi.fn(async () => {
      if (resolveRuntime.mock.calls.length === 1) {
        entered.resolve()
        await gate.promise
      }
      return { adapter: makeAdapter([{ text: 'continued reply', stopReason: 'end_turn' }]), model: 'test', systemPrompt: '', tools: [] }
    })
    const adapter2 = new BuiltinWorkerAdapter({ dataDir: tmp, resolveRuntime })
    const recover = () => adapter2.reconcileTraces([{ worker_id: h.worker_id, task: { status: 'executing' }, incarnations: [{ ...h, impl: 'builtin', state: 'idle' }] }] as any)
    const input = () => adapter2.sendInput(h, 'first concurrent input')
    const first = recoveryFirst ? recover() : input()
    await entered.promise
    const second = recoveryFirst ? input() : recover()
    // Drain the competing filesystem reads while the first rehydration is suspended.
    await new Promise(resolve => setTimeout(resolve, 50))
    const callsWhileBlocked = resolveRuntime.mock.calls.length
    gate.resolve()
    await Promise.all([first, second])
    await waitState(adapter2, h, 'idle')
    await adapter2.sendInput(h, 'second input')
    await waitState(adapter2, h, 'idle')
    const meta = JSON.parse(await fs.readFile(join(tmp, h.worker_id, 'meta-1.json'), 'utf8'))
    const tree = await SessionTree.load(join(tmp, h.worker_id, 'session.jsonl'))
    const path = JSON.stringify(tree.pathTo(meta.tip_node_id))
    expect(callsWhileBlocked).toBe(1)
    expect(path).toContain('initial reply')
    expect(path).toContain('first concurrent input')
    expect(path).toContain('second input')
  })

  it('进程重启后的 idle 化身按下一条普通输入重建同一 session，并起新的 burst', async () => {
    const workerId = randomUUID()
    const adapter1 = new BuiltinWorkerAdapter({ dataDir: tmp })
    const h = await adapter1.spawn(spec({
      worker_id: workerId,
      adapter: makeAdapter([{ text: '第一轮回复', stopReason: 'end_turn' }]),
    }))
    await waitState(adapter1, h, 'idle')

    const adapter2 = new BuiltinWorkerAdapter({
      dataDir: tmp,
      resolveRuntime: () => ({
        adapter: makeAdapter([{ text: '重建后的回复', stopReason: 'end_turn' }]),
        model: 'test',
        systemPrompt: '',
        tools: [],
      }),
    })

    await adapter2.sendInput(h, '重启后继续')
    await waitState(adapter2, h, 'idle')

    const restored = (adapter2 as any).instances.get(`${workerId}#1`) as { executionEnv?: Record<string, string> }
    expect(restored.executionEnv).toEqual({ CRABOT_ACTOR: 'agent' })
    const meta = JSON.parse(await fs.readFile(join(tmp, workerId, 'meta-1.json'), 'utf-8'))
    expect(meta.state).toBe('idle')
    const tree = await SessionTree.load(join(tmp, workerId, 'session.jsonl'))
    expect(JSON.stringify(tree.pathTo(meta.tip_node_id))).toContain('第一轮回复')
    expect(JSON.stringify(tree.pathTo(meta.tip_node_id))).toContain('重启后继续')
    expect(JSON.stringify(tree.pathTo(meta.tip_node_id))).toContain('重建后的回复')
  })

  it.each([true, false])('重启后的真实 Git 工具保留启动基线且不补造历史（baseline=%s）', async (hasBaseline) => {
    const workerId = randomUUID()
    const binding = { worker_id: workerId, incarnation_id: randomUUID(), workspace_root: tmp,
      ...(hasBaseline ? { baseline: (await new WorkspaceGitInspector().inspect(tmp)).current } : {}) }
    const adapter1 = new BuiltinWorkerAdapter({ dataDir: tmp })
    const h = await adapter1.spawn({ ...spec({ worker_id: workerId, adapter: makeAdapter([{ text: 'idle', stopReason: 'end_turn' }]) }),
      incarnation_id: binding.incarnation_id, workspace: { root: tmp }, workspace_git: binding })
    await waitState(adapter1, h, 'idle')
    const llm = makeAdapter([
      { toolCalls: [{ name: 'inspect_workspace_git', id: 'inspect-restored', input: {} }], stopReason: 'tool_use' },
      { text: 'refreshed', stopReason: 'end_turn' },
    ])
    const adapter2 = new BuiltinWorkerAdapter({ dataDir: tmp, resolveRuntime: (ctx) => {
      expect(ctx.workspace_git).toEqual(binding)
      return { adapter: llm, model: 'test', systemPrompt: '', tools: [createWorkspaceGitTool(ctx.workspace_git!)] }
    } })
    await adapter2.sendInput(h, 'inspect after restart')
    await waitState(adapter2, h, 'idle')
    const params = vi.mocked(llm.stream).mock.calls[1][0]
    const content = params.messages.flatMap((message) => 'toolResults' in message ? message.toolResults : []).find((block) => block.tool_use_id === 'inspect-restored')
    expect(content).toMatchObject({ is_error: false })
    if (!content) throw new Error('missing real tool result')
    const result = JSON.parse(content.content.replace(/^\[\d{2}:\d{2}:\d{2}\]\n/, ''))
    expect(result).toMatchObject({ worker_id: workerId, incarnation_id: binding.incarnation_id,
      git: { comparison: hasBaseline ? 'not_repository' : 'unavailable' } })
    expect(result.git.baseline).toEqual(binding.baseline)
    if (!hasBaseline) expect(result.git.comparison_reason).toBe('baseline_missing')
  })

  it('重启后先 fork 再重建 idle 主线时复用已驻留的 session tree', async () => {
    const workerId = randomUUID()
    const adapter1 = new BuiltinWorkerAdapter({ dataDir: tmp })
    const h = await adapter1.spawn(spec({
      worker_id: workerId,
      adapter: makeAdapter([{ text: '第一轮回复', stopReason: 'end_turn' }]),
    }))
    await waitState(adapter1, h, 'idle')
    const initialMeta = JSON.parse(await fs.readFile(join(tmp, workerId, 'meta-1.json'), 'utf-8'))

    const adapter2 = new BuiltinWorkerAdapter({
      dataDir: tmp,
      resolveRuntime: () => ({
        adapter: makeAdapter([{ text: '重建后的回复', stopReason: 'end_turn' }]),
        model: 'test',
        systemPrompt: '',
        tools: [],
      }),
    })
    const firstFork = await adapter2.fork({
      worker_id: workerId,
      seq: 1,
      session_ref: initialMeta.tip_node_id,
    }, '重启后先侧问', forkOptions())
    await waitState(adapter2, firstFork, 'exited')

    await adapter2.sendInput(h, '重启后继续')
    await waitState(adapter2, h, 'idle')
    const continuedMeta = JSON.parse(await fs.readFile(join(tmp, workerId, 'meta-1.json'), 'utf-8'))

    const secondFork = await adapter2.fork({
      worker_id: workerId,
      seq: 1,
      session_ref: continuedMeta.tip_node_id,
    }, '从继续后的主线侧问', forkOptions())
    expect(secondFork.seq).toBe(3)
    await waitState(adapter2, secondFork, 'exited')
  })

  it('scanOrphans 已标 crashed 的 running 化身不能被 idle 重建路径复活', async () => {
    const workerId = randomUUID()
    const gate = deferred<void>()
    const adapter1 = new BuiltinWorkerAdapter({ dataDir: tmp })
    const h = await adapter1.spawn(spec({
      worker_id: workerId,
      adapter: makeGatedAdapter(gate.promise, [{ text: '不会完成', stopReason: 'end_turn' }]),
    }))
    expect(await adapter1.state(h)).toBe('running')
    await BuiltinWorkerAdapter.scanOrphans(tmp)

    const adapter2 = new BuiltinWorkerAdapter({
      dataDir: tmp,
      resolveRuntime: () => ({
        adapter: makeAdapter([{ text: '不应执行', stopReason: 'end_turn' }]),
        model: 'test',
        systemPrompt: '',
        tools: [],
      }),
    })
    await expect(adapter2.sendInput(h, '不应被接收')).rejects.toThrow(/no such incarnation/)
    expect(JSON.parse(await fs.readFile(join(tmp, workerId, 'meta-1.json'), 'utf-8'))).toMatchObject({
      state: 'exited',
      ended_reason: 'crashed',
    })
    gate.resolve()
  })

  it('sendInput(running) → 进入待注入队列，burst 间隙自动续 burst，消息不丢', async () => {
    const runEngineSpy = vi.spyOn(engineModule, 'runEngine')
    const gate = deferred<void>()
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({
      adapter: makeGatedAdapter(gate.promise, [
        { text: '第一轮回复', stopReason: 'end_turn' },
        { text: '处理完排队消息', stopReason: 'end_turn' },
      ]),
    })

    const h = await adapter.spawn(s)
    expect(await adapter.state(h)).toBe('running')

    await adapter.sendInput(h, '排队消息1')
    await adapter.sendInput(h, '排队消息2')
    // 仍在同一个 burst 内，两条注入都进了队列，没有触发新 burst。
    expect(await adapter.state(h)).toBe('running')

    gate.resolve()
    await waitState(adapter, h, 'idle')

    // 第一个 burst 结束发现队列非空 → 原地续了第二个 burst。
    expect(runEngineSpy).toHaveBeenCalledTimes(2)

    const tree = await SessionTree.load(join(tmp, s.worker_id, 'session.jsonl'))
    const tip = tree.latestTip()
    expect(tip).not.toBeNull()
    const serialized = tree.pathTo(tip!).map((m) => JSON.stringify(m))
    const idxQ1 = serialized.findIndex((c) => c.includes('排队消息1'))
    const idxQ2 = serialized.findIndex((c) => c.includes('排队消息2'))
    const idxFinal = serialized.findIndex((c) => c.includes('处理完排队消息'))
    expect(idxQ1).toBeGreaterThan(-1)
    expect(idxQ2).toBeGreaterThan(idxQ1)
    expect(idxFinal).toBeGreaterThan(idxQ2)
  })

  it('sendInput(exited) → 抛 WorkerExitedError', async () => {
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({
      adapter: makeAdapter([
        { toolCalls: [{ name: 'finish_task', id: 'call_1', input: { outcome: 'completed', summary: '搞定了' } }], stopReason: 'tool_use' },
      ]),
    })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'exited')

    await expect(adapter.sendInput(h, '还有件事')).rejects.toThrow(WorkerExitedError)
    try {
      await adapter.sendInput(h, '还有件事')
      expect.unreachable('sendInput 应该在 exited 态抛出 WorkerExitedError')
    } catch (err) {
      expect(err).toBeInstanceOf(WorkerExitedError)
      expect((err as WorkerExitedError).worker_id).toBe(s.worker_id)
      expect((err as WorkerExitedError).seq).toBe(1)
    }
  })

  it('resume(prev, wakeInput) → 派生 seq+1 新化身，pathTo 连续含 wakeInput', async () => {
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({
      adapter: makeAdapter([
        { toolCalls: [{ name: 'finish_task', id: 'call_1', input: { outcome: 'completed', summary: '第一段完成' } }], stopReason: 'tool_use' },
        { text: '欢迎回来', stopReason: 'end_turn' },
      ]),
    })

    const h1 = await adapter.spawn(s)
    await waitState(adapter, h1, 'exited')

    const metaRaw = await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')
    const meta = JSON.parse(metaRaw) as { tip_node_id: string }
    const prevRef: IncarnationRef = { worker_id: s.worker_id, seq: 1, session_ref: meta.tip_node_id }

    const h2 = await adapter.resume(prevRef, '我回来了')
    expect(h2.seq).toBe(2)

    // h2.session_ref 是 resume 返回时刻新化身自己的引用，与彼时磁盘 meta-2.json 记录一致，
    // 且不是 prevRef 那个已经结束的旧化身的引用（protocol-agent-v3 §6.1）。必须在续 burst
    // （fire-and-forget）推进 tip 之前读，理由同 spawn 测试里的同款断言。
    expect(h2.session_ref).toBeTruthy()
    const meta2AtResume = JSON.parse(await fs.readFile(join(tmp, s.worker_id, 'meta-2.json'), 'utf-8'))
    expect(h2.session_ref).toBe(meta2AtResume.tip_node_id)
    expect(h2.session_ref).not.toBe(prevRef.session_ref)

    await waitState(adapter, h2, 'idle')

    const tree = await SessionTree.load(join(tmp, s.worker_id, 'session.jsonl'))
    const tip = tree.latestTip()
    expect(tip).not.toBeNull()
    const serialized = tree.pathTo(tip!).map((m) => JSON.stringify(m))
    const idxPrompt = serialized.findIndex((c) => c.includes('测试任务'))
    const idxWake = serialized.findIndex((c) => c.includes('我回来了'))
    const idxReply = serialized.findIndex((c) => c.includes('欢迎回来'))
    expect(idxPrompt).toBe(0)
    expect(idxWake).toBeGreaterThan(idxPrompt)
    expect(idxReply).toBeGreaterThan(idxWake)

    // resume 之后新化身独立落盘，读老 seq 的 meta 不受影响。
    const meta2Raw = await fs.readFile(join(tmp, s.worker_id, 'meta-2.json'), 'utf-8')
    const meta2 = JSON.parse(meta2Raw)
    expect(meta2.state).toBe('idle')
  })

  // --- fork（侧问分支）---

  it('fork(prev, forkInput) → 主线 idle 状态和 tip 不受影响，fork 有独立输出，fork 能看到主线历史', async () => {
    const runEngineSpy = vi.spyOn(engineModule, 'runEngine')
    const gate = deferred<void>()
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({
      adapter: makeAdapterGatedFromSecondCall(gate.promise, [
        { text: '首轮回复', stopReason: 'end_turn' },
        { text: '侧问回复', stopReason: 'end_turn' },
      ]),
      systemPrompt: '主线任务 prompt <available_skills> crabot-cli',
      tools: [ECHO_TOOL],
    })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'idle')

    const treeBeforeFork = await SessionTree.load(join(tmp, s.worker_id, 'session.jsonl'))
    const mainTip = treeBeforeFork.latestTip()
    expect(mainTip).not.toBeNull()

    const prevRef: IncarnationRef = { worker_id: s.worker_id, seq: 1, session_ref: mainTip! }
    const forkHandle = await adapter.fork(prevRef, '侧问问题', forkOptions())
    expect(forkHandle.seq).toBe(2)

    // forkHandle.session_ref 是 fork 自己的引用(fork 分支节点自己的 tip node_id)，不是主线
    // mainTip 的照抄(protocol-agent-v3 §6.1:"fork 化身填 fork 自己的引用，不是父化身的")。
    // 必须在 gate.resolve() 放行 fork 的 burst、推进 fork 自己的 tip 之前读，理由同
    // spawn/resume 测试里的同款断言。
    expect(forkHandle.session_ref).toBeTruthy()
    expect(forkHandle.session_ref).not.toBe(mainTip)
    const forkMetaAtFork = JSON.parse(await fs.readFile(join(tmp, s.worker_id, 'meta-2.json'), 'utf-8'))
    expect(forkHandle.session_ref).toBe(forkMetaAtFork.tip_node_id)

    // fork 的 burst 还卡在 gate 里没跑完：此时主线状态/tip 必须完全不受影响。注意：不能
    // 用 SessionTree.load(...).latestTip() 判断——那是整个共享文件"最后一次 append"的
    // 全局游标，fork 往 prev.session_ref 上分支追加后，这个全局游标必然指向 fork 的新
    // 节点。真正代表"主线自己的续接点"的是主线化身自己维护的 tip（落在 meta-1.json 的
    // tip_node_id 里），必须仍然等于 fork 之前的 mainTip。
    expect(await adapter.state(h)).toBe('idle')
    let mainMeta = JSON.parse(await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')) as { tip_node_id: string }
    expect(mainMeta.tip_node_id).toBe(mainTip)

    gate.resolve()
    await waitState(adapter, forkHandle, 'exited')

    // fork 结束后主线依旧不受影响。
    expect(await adapter.state(h)).toBe('idle')
    mainMeta = JSON.parse(await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')) as { tip_node_id: string }
    expect(mainMeta.tip_node_id).toBe(mainTip)

    // fork 化身独立 meta：exited(completed)。
    const forkMetaRaw = await fs.readFile(join(tmp, s.worker_id, 'meta-2.json'), 'utf-8')
    const forkMeta = JSON.parse(forkMetaRaw)
    expect(forkMeta.state).toBe('exited')
    expect(forkMeta.ended_reason).toBe('completed')
    expect(forkMeta.outcome).toBe('completed')

    // fork 文本独立可读，且与主线输出互不串。
    await expect(adapter.readTerminal(forkHandle)).resolves.toMatchObject({
      kind: 'headless_text',
      text: expect.stringContaining('侧问回复'),
    })
    const mainOutput = await adapter.readTerminal(h)
    expect(mainOutput).toMatchObject({ kind: 'headless_text', text: expect.stringContaining('首轮回复') })
    expect(mainOutput.kind === 'unavailable' ? '' : mainOutput.text).not.toContain('侧问回复')

    // fork 看得到主线历史：第二次 runEngine 调用（fork 的 burst）的 initialMessages 里
    // 含首轮 prompt、首轮 assistant 回复、以及 forkInput 本身。
    expect(runEngineSpy).toHaveBeenCalledTimes(2)
    const forkCallArgs = runEngineSpy.mock.calls[1]?.[0]
    const forkMessages = forkCallArgs?.initialMessages as EngineMessage[]
    expect(forkMessages.at(-1)).toMatchObject({ role: 'user', content: '侧问问题' })
    expect(forkMessages.some((message) => message.role === 'user' && message.content === '测试任务')).toBe(true)
    expect(forkMessages.some((message) => message.role === 'assistant' && JSON.stringify(message).includes('首轮回复'))).toBe(true)
    const forkSystemPrompt = typeof forkCallArgs?.options.systemPrompt === 'function'
      ? forkCallArgs.options.systemPrompt()
      : forkCallArgs?.options.systemPrompt
    expect(forkSystemPrompt).toContain('主线任务 prompt <available_skills> crabot-cli')
    expect(forkSystemPrompt).toContain('按本次新请求查证、解释或执行，不继续继承的旧计划')
    expect(forkSystemPrompt).toContain('使用本次允许的能力')
    expect(forkSystemPrompt).not.toContain('也不调用任何工具')
    expect(forkSystemPrompt).not.toContain('只有问题明确询问 Crabot 系统自身的实时运行事实')
    const forkTools = typeof forkCallArgs?.options.tools === 'function'
      ? forkCallArgs.options.tools()
      : forkCallArgs?.options.tools
    expect(forkTools?.map((tool: ToolDefinition) => tool.name)).toContain('finish_task')
    const serialized = JSON.stringify(forkCallArgs?.initialMessages ?? [])
    expect(serialized).toContain('测试任务')
    expect(serialized).toContain('首轮回复')
    expect(serialized).toContain('侧问问题')

    // session 树分叉：mainTip 现在有且仅有一个孩子（fork 的分支节点），主线没有继续。
    const raw = await fs.readFile(join(tmp, s.worker_id, 'session.jsonl'), 'utf-8')
    const rawNodes = raw
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as { node_id: string; parent_id: string | null })
    const childrenOfMainTip = rawNodes.filter((n) => n.parent_id === mainTip)
    expect(childrenOfMainTip.length).toBe(1)

    const forkPath = (await SessionTree.load(join(tmp, s.worker_id, 'session.jsonl'))).pathTo(forkMeta.tip_node_id)
    expect(orphanToolResultIds(forkPath)).toEqual([])
  })

  it('执行分支静默 end_turn 保留既有完成边界，不触发 forced_summary 追问，也不多烧 LLM 轮次', async () => {
    const llm = makeAdapter([
      { text: '首轮回复', stopReason: 'end_turn' }, // 主线 burst
      { stopReason: 'end_turn' }, // fork 的 burst:静默 end_turn(此后重复该条)
    ])
    const workerAdapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({ adapter: llm })
    const h = await workerAdapter.spawn(s)
    await waitState(workerAdapter, h, 'idle')

    const tree = await SessionTree.load(join(tmp, s.worker_id, 'session.jsonl'))
    const prevRef: IncarnationRef = { worker_id: s.worker_id, seq: 1, session_ref: tree.latestTip()! }
    const forkHandle = await workerAdapter.fork(prevRef, '侧问问题', forkOptions())
    await waitState(workerAdapter, forkHandle, 'exited')

    const streamMock = llm.stream as unknown as { mock: { calls: Array<[{ messages: unknown }]> } }
    expect(JSON.stringify(streamMock.mock.calls)).not.toContain(FORCED_SUMMARY_MARKER)
    // 主线 1 轮 + fork 1 轮 = 2 轮;gate 生效时 fork 会多烧 3 轮。
    expect(streamMock.mock.calls).toHaveLength(2)

    const forkMeta = JSON.parse(await fs.readFile(join(tmp, s.worker_id, 'meta-2.json'), 'utf-8'))
    expect(forkMeta.ended_reason).toBe('completed')
    expect(forkMeta.outcome).toBe('completed')
  })

  it('fork 不要求 prev 处于任何特定状态：主线仍 running 时也能 fork', async () => {
    const gate = deferred<void>()
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({
      adapter: makeGatedAdapter(gate.promise, [
        { text: '主线回复', stopReason: 'end_turn' },
        { text: '侧问回复', stopReason: 'end_turn' },
      ]),
    })

    const h = await adapter.spawn(s)
    expect(await adapter.state(h)).toBe('running')

    // 主线首个 burst 还没跑完（卡在 gate），此时 fork：session_ref 用根节点（prompt 节点）。
    const tree = await SessionTree.load(join(tmp, s.worker_id, 'session.jsonl'))
    const rootTip = tree.latestTip()
    expect(rootTip).not.toBeNull()
    const prevRef: IncarnationRef = { worker_id: s.worker_id, seq: 1, session_ref: rootTip! }

    const forkHandle = await adapter.fork(prevRef, '侧问问题', forkOptions())
    expect(forkHandle.seq).toBe(2)

    gate.resolve()
    await waitState(adapter, h, 'idle')
    await waitState(adapter, forkHandle, 'exited')

    expect(await adapter.state(h)).toBe('idle')
    const forkMetaRaw = await fs.readFile(join(tmp, s.worker_id, 'meta-2.json'), 'utf-8')
    const forkMeta = JSON.parse(forkMetaRaw)
    expect(forkMeta.state).toBe('exited')
    expect(forkMeta.outcome).toBe('completed')
  })

  it('fork 之后 resume 主线：seq 分配不与 fork 撞号（fork 消耗 seq 2，resume 应得 seq 3）', async () => {
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({
      adapter: makeAdapter([
        { text: '首轮回复', stopReason: 'end_turn' },
        { text: '侧问回复', stopReason: 'end_turn' },
        { toolCalls: [{ name: 'finish_task', id: 'call_1', input: { outcome: 'completed', summary: '主线完成' } }], stopReason: 'tool_use' },
        { text: '欢迎回来', stopReason: 'end_turn' },
      ]),
    })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'idle')

    const tree1 = await SessionTree.load(join(tmp, s.worker_id, 'session.jsonl'))
    const mainTip = tree1.latestTip()!
    const forkRef: IncarnationRef = { worker_id: s.worker_id, seq: 1, session_ref: mainTip }
    const forkHandle = await adapter.fork(forkRef, '侧问问题', forkOptions())
    expect(forkHandle.seq).toBe(2)
    await waitState(adapter, forkHandle, 'exited')

    // 主线继续跑到 finish_task → exited。
    await adapter.sendInput(h, '继续')
    await waitState(adapter, h, 'exited')

    const mainMetaRaw = await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')
    const mainMeta = JSON.parse(mainMetaRaw) as { tip_node_id: string }
    const resumeRef: IncarnationRef = { worker_id: s.worker_id, seq: 1, session_ref: mainMeta.tip_node_id }

    const resumedHandle = await adapter.resume(resumeRef, '我回来了')
    expect(resumedHandle.seq).toBe(3)
    await waitState(adapter, resumedHandle, 'idle')
  })

  it('五轮 review PoC：resume 时 nextSeq 必须磁盘感知，不能只看内存 instances（重建/常驻不全时会与磁盘上未重建的化身撞号，覆盖其 meta/output）', async () => {
    // builtin 的 resume/fork 目前要求 worker_id 在 builtinConfigs 里“本进程 spawn 过”
    // （见 resume()/fork() 顶部的 fail-fast 守卫），跨进程重启后这个守卫本身就会先于
    // nextSeq 拒绝调用——不像 cc/codex 那样能在重启后经 ensureRuntime 走到 nextSeq。
    // 但 nextSeq 只扫 this.instances（内存）这件事本身就是 bug：只要该 worker 有一个化身
    // 不在 instances 里（不管是因为跨进程重启、还是内存表未完整重建），nextSeq 就会漏看
    // 磁盘上它的号位。这里不模拟完整重启，而是直接删掉 fork 化身（#2）在内存 instances
    // 里的条目——精确复现"内存不知道 #2 存在，但磁盘上 meta-2.json/output-2.log 都在"
    // 这个 nextSeq 唯一关心的前提条件，同时保留 builtinConfigs/#1 条目以满足与本次修复
    // 无关的既有守卫。
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({
      adapter: makeAdapter([
        { text: '首轮回复', stopReason: 'end_turn' },
        { text: '侧问回复', stopReason: 'end_turn' },
        { toolCalls: [{ name: 'finish_task', id: 'call_1', input: { outcome: 'completed', summary: '主线完成' } }], stopReason: 'tool_use' },
        { text: '重启后继续', stopReason: 'end_turn' },
      ]),
    })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'idle')

    const tree1 = await SessionTree.load(join(tmp, s.worker_id, 'session.jsonl'))
    const mainTip = tree1.latestTip()!
    const forkRef: IncarnationRef = { worker_id: s.worker_id, seq: 1, session_ref: mainTip }
    const forkHandle = await adapter.fork(forkRef, '侧问问题', forkOptions())
    expect(forkHandle.seq).toBe(2)
    await waitState(adapter, forkHandle, 'exited')

    // 主线继续跑到 finish_task → exited，满足 resume 的前置条件。
    await adapter.sendInput(h, '继续')
    await waitState(adapter, h, 'exited')

    const meta2Before = await fs.readFile(join(tmp, s.worker_id, 'meta-2.json'), 'utf-8')
    const output2Before = await fs.readFile(join(tmp, s.worker_id, 'output-2.log'), 'utf-8')

    const mainMetaRaw = await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')
    const mainMeta = JSON.parse(mainMetaRaw) as { tip_node_id: string }
    const resumeRef: IncarnationRef = { worker_id: s.worker_id, seq: 1, session_ref: mainMeta.tip_node_id }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const adapterAny = adapter as any
    expect((adapterAny.instances as Map<string, unknown>).has(`${s.worker_id}#2`)).toBe(true)
    ;(adapterAny.instances as Map<string, unknown>).delete(`${s.worker_id}#2`)

    // 旧版 nextSeq 只扫内存 instances：此时只剩 #1，算出 2——与磁盘上 #2 的号位撞上，
    // resume 会用 writeMeta(dir, 2, ...) 覆盖 meta-2.json，新化身的 outputLog 也指向
    // 复用中的 output-2.log。
    const resumedHandle = await adapter.resume(resumeRef, '我回来了')
    await waitState(adapter, resumedHandle, 'idle')

    // 磁盘感知修复后：新化身分配到 3（不是 2），不撞上 #2 的号位。
    expect(resumedHandle.seq).toBe(3)

    // #2 的 meta/output 原封不动，没有被 resume 静默覆盖/复用。
    const meta2After = await fs.readFile(join(tmp, s.worker_id, 'meta-2.json'), 'utf-8')
    const output2After = await fs.readFile(join(tmp, s.worker_id, 'output-2.log'), 'utf-8')
    expect(meta2After).toBe(meta2Before.toString())
    expect(output2After).toBe(output2Before.toString())
  })

  it('kill running fork 化身：fork burst 的 abortSignal 被触发，终态 exited(killed) 而不是 crashed', async () => {
    const runEngineSpy = vi.spyOn(engineModule, 'runEngine')
    const gate = deferred<void>()
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({
      adapter: makeAdapterGatedFromSecondCall(gate.promise, [
        { text: '首轮回复', stopReason: 'end_turn' },
        { text: '侧问回复', stopReason: 'end_turn' },
      ]),
    })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'idle')

    const tree = await SessionTree.load(join(tmp, s.worker_id, 'session.jsonl'))
    const mainTip = tree.latestTip()!
    const prevRef: IncarnationRef = { worker_id: s.worker_id, seq: 1, session_ref: mainTip }

    // fork 调用会触发 fork burst，其中会卡在 gate（因为是第二次调用）
    const forkHandle = await adapter.fork(prevRef, '侧问问题', forkOptions())
    expect(forkHandle.seq).toBe(2)

    // 等待足够长的时间让 fork burst 进入卡在 gate 的状态
    await new Promise((r) => setTimeout(r, 100))

    // 确认 fork burst 的 abortSignal 已被创建（第二次 runEngine 调用是 fork 的）
    expect(runEngineSpy.mock.calls.length).toBeGreaterThanOrEqual(2)
    const forkCallArgs = runEngineSpy.mock.calls[1]?.[0]
    expect(forkCallArgs?.options?.abortSignal).toBeDefined()
    expect(forkCallArgs?.options?.abortSignal?.aborted).toBe(false) // 还没被 abort

    // kill fork 化身
    await adapter.kill(forkHandle)

    // 确认 kill 后 abortSignal 被触发
    expect(forkCallArgs?.options?.abortSignal?.aborted).toBe(true)

    // 放行 gate 让 fork burst 继续，会检测到 abortSignal 被触发
    gate.resolve()
    await waitState(adapter, forkHandle, 'exited')

    // 验证 fork 化身的终态：应该是 exited(killed)，不能是 crashed
    const forkMetaRaw = await fs.readFile(join(tmp, s.worker_id, 'meta-2.json'), 'utf-8')
    const forkMeta = JSON.parse(forkMetaRaw)
    expect(forkMeta.state).toBe('exited')
    expect(forkMeta.ended_reason).toBe('killed') // 这是关键断言，当前代码会返回 'crashed'
  })

  // --- 并发竞态回归（per-worker 互斥）---

  /** 从 session.jsonl 读出全部节点，用于检测树是否分叉（同一 parent_id 出现多个孩子）。 */
  async function loadRawNodes(worker_id: string): Promise<Array<{ node_id: string; parent_id: string | null; message: unknown }>> {
    const raw = await fs.readFile(join(tmp, worker_id, 'session.jsonl'), 'utf-8')
    return raw
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l))
  }

  function assertNoFork(nodes: Array<{ node_id: string; parent_id: string | null }>): void {
    const childCount = new Map<string, number>()
    for (const n of nodes) {
      if (n.parent_id === null) continue
      childCount.set(n.parent_id, (childCount.get(n.parent_id) ?? 0) + 1)
    }
    for (const [parent, count] of childCount) {
      expect(count, `node ${parent} 有 ${count} 个孩子——树分叉了`).toBe(1)
    }
  }

  it('sendInput(idle) 背靠背并发不 await：两条消息都不丢且树无分叉', async () => {
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({
      adapter: makeAdapter([
        { text: '首轮回复', stopReason: 'end_turn' },
        { text: '第二轮回复', stopReason: 'end_turn' },
        { text: '第三轮回复', stopReason: 'end_turn' },
      ]),
    })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'idle')

    // 关键：两次调用之间不 await——复现"都读到 idle、拿同一 tip"的竞态场景。
    const p1 = adapter.sendInput(h, '并发消息A')
    const p2 = adapter.sendInput(h, '并发消息B')
    await Promise.all([p1, p2])

    await waitState(adapter, h, 'idle')

    const nodes = await loadRawNodes(s.worker_id)
    assertNoFork(nodes)

    const serialized = nodes.map((n) => JSON.stringify(n.message))
    expect(serialized.some((c) => c.includes('并发消息A'))).toBe(true)
    expect(serialized.some((c) => c.includes('并发消息B'))).toBe(true)
  })

  it('burst 收尾"判定队列为空→落 idle"窗口期注入的 sendInput 不丢', async () => {
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const gate = deferred<void>()
    const s = spec({
      adapter: makeGatedAdapter(gate.promise, [
        { text: '首轮回复', stopReason: 'end_turn' },
        { text: '窗口期消息的回复', stopReason: 'end_turn' },
      ]),
    })

    const h = await adapter.spawn(s)
    expect(await adapter.state(h)).toBe('running')

    // burst 被 gate 卡住时装好拦截：一旦收尾段判定要落 idle，就在"判定完成、状态还没
    // 真正落定"这个当口抢发 sendInput，复现窗口期竞态（transitionState 是私有方法，
    // 用实例属性覆盖原型方法来精确命中这个窗口——比纯靠时序凑巧命中更可靠）。
    // 用 deferred 而非轮询 state() 等收敛：instance.state 在 transitionState 内部落 idle
    // 后、mutex 真正释放前就已可见，轮询可能逮到这个转瞬即逝的中间态就提前判定"已收敛"，
    // 而注入的续 burst 其实还没跑完——那样断言会读到写了一半的树，是测试自身的假竞态，
    // 不是被测代码的问题；等第二次 transitionState('idle') 真正落盘完成才是可靠的收敛信号。
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const adapterAny = adapter as any
    const originalTransitionState = adapterAny.transitionState.bind(adapter)
    let idleCount = 0
    const secondIdle = deferred<void>()
    adapterAny.transitionState = async (instanceArg: unknown, handleArg: unknown, state: string) => {
      const result = await originalTransitionState(instanceArg, handleArg, state)
      if (state === 'idle') {
        idleCount++
        if (idleCount === 1) {
          void adapter.sendInput(h, '窗口期消息')
        } else {
          secondIdle.resolve()
        }
      }
      return result
    }

    gate.resolve()
    await secondIdle.promise

    const nodes = await loadRawNodes(s.worker_id)
    assertNoFork(nodes)
    const serialized = nodes.map((n) => JSON.stringify(n.message))
    expect(serialized.some((c) => c.includes('窗口期消息'))).toBe(true)
  })

  it('续 burst 途中崩溃且 pendingInputs 非空 → 终端视图能读到 dead-letter 消息（真实调用链）', async () => {
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const gate = deferred<void>()
    const s = spec({
      adapter: makeAdapterWithSecondBurstError(gate.promise, { text: '首轮回复', stopReason: 'end_turn' }),
    })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'idle')

    // sendInput(idle) 起第二个 burst：mutex.run 内先把消息 append 进树、转 running，
    // 返回时 state 已经是 running——第二个 burst 的 stream() 此刻正卡在 gate 里。
    await adapter.sendInput(h, '触发续 burst')
    expect(await adapter.state(h)).toBe('running')

    // 第二个 burst 仍在跑（未抛错），此刻 sendInput 走的是 running 分支：入队而不起新 burst。
    await adapter.sendInput(h, '待处理消息1')
    await adapter.sendInput(h, '待处理消息2')
    expect(await adapter.state(h)).toBe('running')

    // 放行 gate：第二个 burst 的 stream() 抛错 → runEngine 内部 catch 收敛为
    // outcome='failed'（finalMessages 未变短，不会误触发压缩防御）→ runBurst 收尾段
    // 判定 failed → transitionExited('crashed')，此时 pendingInputs 仍是那两条排队消息。
    gate.resolve()
    await waitState(adapter, h, 'exited')

    const terminal = await adapter.readTerminal(h)
    const text = terminal.kind === 'unavailable' ? '' : terminal.text
    expect(text).toContain('[dead-letter]')
    expect(text).toContain('2 unsent message(s)')
    expect(text).toContain('待处理消息1')
    expect(text).toContain('待处理消息2')
  })

  it('并发 resume 同一 prev：仅一次成功，无树分叉', async () => {
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({
      adapter: makeAdapter([
        { toolCalls: [{ name: 'finish_task', id: 'call_1', input: { outcome: 'completed', summary: '第一段完成' } }], stopReason: 'tool_use' },
        { text: '欢迎回来A', stopReason: 'end_turn' },
        { text: '欢迎回来B', stopReason: 'end_turn' },
      ]),
    })

    const h1 = await adapter.spawn(s)
    await waitState(adapter, h1, 'exited')

    const metaRaw = await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')
    const meta = JSON.parse(metaRaw) as { tip_node_id: string }
    const prevRef: IncarnationRef = { worker_id: s.worker_id, seq: 1, session_ref: meta.tip_node_id }

    const results = await Promise.allSettled([
      adapter.resume(prevRef, '我回来了-A'),
      adapter.resume(prevRef, '我回来了-B'),
    ])

    const fulfilled = results.filter((r): r is PromiseFulfilledResult<IncarnationHandle> => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected')
    expect(fulfilled.length).toBe(1)
    expect(rejected.length).toBe(1)

    const nodes = await loadRawNodes(s.worker_id)
    assertNoFork(nodes)
    const childrenOfPrevTip = nodes.filter((n) => n.parent_id === prevRef.session_ref)
    expect(childrenOfPrevTip.length).toBe(1)

    const winner = fulfilled[0]!.value
    expect(winner.seq).toBe(2)
    await waitState(adapter, winner, 'idle')
  })

  it('resume 失败后可重试：append 抛错不阻断后续重试（幂等性）', async () => {
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({
      adapter: makeAdapter([
        { toolCalls: [{ name: 'finish_task', id: 'call_1', input: { outcome: 'completed', summary: '第一段完成' } }], stopReason: 'tool_use' },
        { text: '欢迎回来', stopReason: 'end_turn' },
      ]),
    })

    const h1 = await adapter.spawn(s)
    await waitState(adapter, h1, 'exited')

    const metaRaw = await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')
    const meta = JSON.parse(metaRaw) as { tip_node_id: string }
    const prevRef: IncarnationRef = { worker_id: s.worker_id, seq: 1, session_ref: meta.tip_node_id }

    // 首次 resume 时 sessionTree.append 会抛错，模拟磁盘瞬时故障。
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const adapterAny = adapter as any
    let appendCallCount = 0
    // 找到 worker 的 sessionTree（从任意 instance 中取出）
    let sessionTreeInstance: SessionTree | undefined
    for (const inst of (adapterAny.instances as Map<string, any>).values()) {
      if (inst.worker_id === s.worker_id) {
        sessionTreeInstance = inst.sessionTree
        break
      }
    }
    expect(sessionTreeInstance).toBeDefined()

    const originalAppend = sessionTreeInstance!.append.bind(sessionTreeInstance)
    sessionTreeInstance!.append = vi.fn(async (...args) => {
      appendCallCount++
      if (appendCallCount === 1) {
        throw new Error('simulated transient disk error')
      }
      return originalAppend(...args)
    })

    // 第一次 resume 失败
    const firstResumeResult = await Promise.allSettled([adapter.resume(prevRef, '尝试1')])
    expect(firstResumeResult[0]!.status).toBe('rejected')
    const firstError = (firstResumeResult[0] as PromiseRejectedResult).reason
    expect(firstError instanceof Error ? firstError.message : String(firstError)).toMatch(/transient disk error/)

    // 第二次 resume 应该成功（不被"重复 resume"拒绝）
    const secondResumeResult = await Promise.allSettled([adapter.resume(prevRef, '尝试2')])
    expect(secondResumeResult[0]!.status).toBe('fulfilled')
    const successfulHandle = (secondResumeResult[0] as PromiseFulfilledResult<IncarnationHandle>).value
    expect(successfulHandle.seq).toBe(2)
    await waitState(adapter, successfulHandle, 'idle')

    // 第三次 resume 才应该被拒（真正的重复 resume）
    const thirdResumeResult = await Promise.allSettled([adapter.resume(prevRef, '尝试3')])
    expect(thirdResumeResult[0]!.status).toBe('rejected')
    const thirdError = (thirdResumeResult[0] as PromiseRejectedResult).reason
    expect(thirdError instanceof Error ? thirdError.message : String(thirdError)).toMatch(/already resumed/)
  })

  it('resume 失败后可重试：writeMeta 抛错后重试成功（不留孤儿实例）', async () => {
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({
      adapter: makeAdapter([
        { toolCalls: [{ name: 'finish_task', id: 'call_1', input: { outcome: 'completed', summary: '第一段完成' } }], stopReason: 'tool_use' },
        { text: '欢迎回来', stopReason: 'end_turn' },
      ]),
    })

    const h1 = await adapter.spawn(s)
    await waitState(adapter, h1, 'exited')

    const metaRaw = await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')
    const meta = JSON.parse(metaRaw) as { tip_node_id: string }
    const prevRef: IncarnationRef = { worker_id: s.worker_id, seq: 1, session_ref: meta.tip_node_id }

    // 首次 resume 时 writeMeta 会抛错，模拟磁盘写入瞬时故障。
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const adapterAny = adapter as any
    let writeMetaCallCount = 0
    const originalWriteMeta = adapterAny.writeMeta.bind(adapter)
    adapterAny.writeMeta = vi.fn(async (...args) => {
      writeMetaCallCount++
      if (writeMetaCallCount === 1) {
        throw new Error('simulated writeMeta disk error')
      }
      return originalWriteMeta(...args)
    })

    // 第一次 resume 失败（writeMeta 抛错）
    const firstResumeResult = await Promise.allSettled([adapter.resume(prevRef, '尝试1')])
    expect(firstResumeResult[0]!.status).toBe('rejected')
    const firstError = (firstResumeResult[0] as PromiseRejectedResult).reason
    expect(firstError instanceof Error ? firstError.message : String(firstError)).toMatch(/writeMeta disk error/)

    // 验证没有留下孤儿实例：instances 里不应该有 seq=2 的条目
    // （因为 writeMeta 失败了，instances.set 还没执行）
    const key2Before = `${s.worker_id}#2`
    expect((adapterAny.instances as Map<string, any>).has(key2Before)).toBe(false)

    // 第二次 resume 应该成功（不被"重复 resume"拒绝）
    const secondResumeResult = await Promise.allSettled([adapter.resume(prevRef, '尝试2')])
    expect(secondResumeResult[0]!.status).toBe('fulfilled')
    const successfulHandle = (secondResumeResult[0] as PromiseFulfilledResult<IncarnationHandle>).value
    expect(successfulHandle.seq).toBe(2)
    await waitState(adapter, successfulHandle, 'idle')

    // 验证元数据确实被写入磁盘
    const meta2Raw = await fs.readFile(join(tmp, s.worker_id, 'meta-2.json'), 'utf-8')
    const meta2 = JSON.parse(meta2Raw)
    expect(meta2.state).toBe('idle')

    // 第三次 resume 才应该被拒（真正的重复 resume）
    const thirdResumeResult = await Promise.allSettled([adapter.resume(prevRef, '尝试3')])
    expect(thirdResumeResult[0]!.status).toBe('rejected')
    const thirdError = (thirdResumeResult[0] as PromiseRejectedResult).reason
    expect(thirdError instanceof Error ? thirdError.message : String(thirdError)).toMatch(/already resumed/)
  })

  // --- kill / 崩溃恢复扫描 ---

  it('kill running 化身：burst 的 abortSignal 被触发，终态 exited(killed)', async () => {
    const runEngineSpy = vi.spyOn(engineModule, 'runEngine')
    const gate = deferred<void>()
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({
      adapter: makeGatedAdapter(gate.promise, [{ text: '不会被看到的回复', stopReason: 'end_turn' }]),
    })

    const h = await adapter.spawn(s)
    expect(await adapter.state(h)).toBe('running')

    await adapter.kill(h)

    // abortSignal 已经被触发——burst 还卡在 gate 里，尚未来得及跑完。
    const callArgs = runEngineSpy.mock.calls[0]?.[0]
    const abortSignal = callArgs?.options?.abortSignal
    expect(abortSignal).toBeDefined()
    expect(abortSignal?.aborted).toBe(true)
    expect(await adapter.state(h)).toBe('running') // burst 还没真正收尾

    // 放行 gate：stream 恢复，query-loop 在检测到 abortSignal.aborted 后以 outcome='aborted' 收尾。
    gate.resolve()
    await waitState(adapter, h, 'exited')

    const metaRaw = await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')
    const meta = JSON.parse(metaRaw)
    expect(meta.state).toBe('exited')
    expect(meta.ended_reason).toBe('killed')
  })

  it('dispose 中断并等待活跃 burst，完成后拒绝新执行', async () => {
    const runEngineSpy = vi.spyOn(engineModule, 'runEngine')
    const gate = deferred<void>()
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({
      adapter: makeGatedAdapter(gate.promise, [{ text: '不会被看到的回复', stopReason: 'end_turn' }]),
    })

    const h = await adapter.spawn(s)
    await vi.waitFor(() => expect(runEngineSpy).toHaveBeenCalledTimes(1))

    let disposed = false
    const disposePromise = adapter.dispose().then(() => { disposed = true })
    const abortSignal = runEngineSpy.mock.calls[0]?.[0].options?.abortSignal
    await vi.waitFor(() => expect(abortSignal?.aborted).toBe(true))
    await Promise.resolve()
    expect(disposed).toBe(false)

    gate.resolve()
    await disposePromise
    expect(await adapter.state(h)).toBe('exited')
    const meta = JSON.parse(await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8'))
    expect(meta.ended_reason).toBe('crashed')
    await expect(adapter.provision({ root: tmp }, { skills: [], mcp_servers: [] })).rejects.toThrow(/shutting down/)
  })

  it('kill 打在 sendInput(idle→running) 转态后、续 burst 安装新 controller 前的窗口 → 终态 exited(killed)，不起新 burst（P1 全分支终审回归）', async () => {
    const runEngineSpy = vi.spyOn(engineModule, 'runEngine')
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({
      adapter: makeAdapter([
        { text: '第一轮回复', stopReason: 'end_turn' },
        { text: '不应该被看到的第二轮回复', stopReason: 'end_turn' },
      ]),
    })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'idle')
    expect(runEngineSpy).toHaveBeenCalledTimes(1)

    // 精确命中窗口①：覆写 transitionState，在 sendInput 的 idle→running 转态落定后（仍在
    // sendInput 那次 mutex.run 的临界区内、锁释放前）插入一次 kill 调用——kill 因此在锁
    // 队列里排在"续 burst 安装新 controller"的 continuation 之前获锁，复现终审描述的
    // "kill abort 了旧 controller、新 burst 照跑"竞态。覆写手法与既有窗口②测试一致。
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const adapterAny = adapter as any
    const originalTransitionState = adapterAny.transitionState.bind(adapter)
    let killPromise: Promise<void> | undefined
    adapterAny.transitionState = async (instanceArg: unknown, handleArg: unknown, state: string) => {
      const result = await originalTransitionState(instanceArg, handleArg, state)
      if (state === 'running' && !killPromise) {
        killPromise = adapter.kill(h)
      }
      return result
    }

    await adapter.sendInput(h, '追加的问题')
    await killPromise
    await waitState(adapter, h, 'exited')

    const metaRaw = await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')
    const meta = JSON.parse(metaRaw)
    expect(meta.state).toBe('exited')
    expect(meta.ended_reason).toBe('killed')

    // 续 burst 没有真正起来：runEngine 调用次数仍停在 spawn 那一次，第二轮回复没被消费。
    expect(runEngineSpy).toHaveBeenCalledTimes(1)
    const terminal = await adapter.readTerminal(h)
    expect(terminal.kind === 'unavailable' ? '' : terminal.text).not.toContain('不应该被看到的第二轮回复')
  })

  it('kill idle 化身 → 直接 exited(killed)，不经过 burst', async () => {
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({
      adapter: makeAdapter([{ text: '首轮回复', stopReason: 'end_turn' }]),
    })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'idle')

    await adapter.kill(h)
    expect(await adapter.state(h)).toBe('exited')

    const metaRaw = await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')
    const meta = JSON.parse(metaRaw)
    expect(meta.state).toBe('exited')
    expect(meta.ended_reason).toBe('killed')
  })

  it('重启后 stop 闲置化身不重新解析运行配置或启动模型', async () => {
    const llm = makeAdapter([{ text: '首轮回复', stopReason: 'end_turn' }])
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({ adapter: llm })
    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'idle')
    await adapter.dispose()
    const resolveRuntime = vi.fn(() => { throw new Error('must not resolve runtime') })
    const stopBackgroundWork = vi.fn(async () => {})
    const restarted = new BuiltinWorkerAdapter({ dataDir: tmp, resolveRuntime, traceHooks: { stopBackgroundWork } as any })
    await restarted.stop(h)
    expect(await restarted.state(h)).toBe('exited')
    expect(resolveRuntime).not.toHaveBeenCalled()
    expect(stopBackgroundWork).toHaveBeenCalledWith(h.worker_id, undefined)
    expect(llm.stream).toHaveBeenCalledTimes(1)
    await restarted.dispose()
  })

  it('kill 已 exited 的化身 → 幂等返回，不抛错、不覆盖原 ended_reason', async () => {
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({
      adapter: makeAdapter([
        { toolCalls: [{ name: 'finish_task', id: 'call_1', input: { outcome: 'completed', summary: '搞定了' } }], stopReason: 'tool_use' },
      ]),
    })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'exited')

    await expect(adapter.kill(h)).resolves.toBeUndefined()
    await expect(adapter.kill(h)).resolves.toBeUndefined()

    const metaRaw = await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')
    const meta = JSON.parse(metaRaw)
    expect(meta.state).toBe('exited')
    expect(meta.ended_reason).toBe('completed') // kill 没有覆盖掉原本的终态原因
  })

  // --- turn 边界外部输入注入（spec 2026-08-29-worker-input-turn-boundary-delivery）---

  /** 受 gate 控制的测试工具：call 挂起即把 burst 卡在「工具执行中」，便于在其间投递。 */
  function gatedTool(gate: Promise<void>): ToolDefinition {
    return defineTool({
      name: 'probe_wait',
      description: 'test gate tool',
      inputSchema: { type: 'object', properties: {} },
      isReadOnly: true,
      call: async () => {
        await gate
        return { output: 'probe done', isError: false }
      },
    })
  }

  it('turn 边界注入:burst 工具执行期间投递的输入,在下一轮 LLM 调用前以 [manager input] user message 出现', async () => {
    const toolGate = deferred<void>()
    const messageSnapshots: LLMStreamParams[] = []
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({
      adapter: {
        stream: vi.fn((_params: LLMStreamParams) => {
          messageSnapshots.push({ ..._params, messages: [..._params.messages], tools: [..._params.tools] })
          return (async function* () {
            const r = messageSnapshots.length === 1
              ? { toolCalls: [{ name: 'probe_wait', id: 'call_1', input: {} }], stopReason: 'tool_use' as const }
              : { text: '看到新指令了', stopReason: 'end_turn' as const }
            const content: unknown[] = []
            if ('text' in r && r.text) content.push({ type: 'text', text: r.text })
            for (const tc of r.toolCalls ?? []) content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input })
            yield* chunksFromContent(content, r.stopReason, { inputTokens: 10, outputTokens: 5 })
          })()
        }),
        updateConfig: () => {},
      } as unknown as LLMAdapter,
      tools: [gatedTool(toolGate.promise)],
    })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'running') // burst 已进入 probe_wait 的 gate
    await adapter.sendInput(h, '中途指令')
    toolGate.resolve()
    await waitState(adapter, h, 'idle')

    const second = messageSnapshots[1]
    expect(second).toBeDefined()
    const injected = second!.messages.filter(
      (m) => m.role === 'user' && JSON.stringify(m).includes('[manager input]') && JSON.stringify(m).includes('中途指令'),
    )
    expect(injected).toHaveLength(1)
  })

  it('immediate 优先:turn 边界注入时 immediate_redirect 输入先于普通输入', async () => {
    const toolGate = deferred<void>()
    const messageSnapshots: LLMStreamParams[] = []
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({
      adapter: {
        stream: vi.fn((_params: LLMStreamParams) => {
          messageSnapshots.push({ ..._params, messages: [..._params.messages], tools: [..._params.tools] })
          return (async function* () {
            const r = messageSnapshots.length === 1
              ? { toolCalls: [{ name: 'probe_wait', id: 'call_1', input: {} }], stopReason: 'tool_use' as const }
              : { text: '收到', stopReason: 'end_turn' as const }
            const content: unknown[] = []
            if ('text' in r && r.text) content.push({ type: 'text', text: r.text })
            for (const tc of r.toolCalls ?? []) content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input })
            yield* chunksFromContent(content, r.stopReason, { inputTokens: 10, outputTokens: 5 })
          })()
        }),
        updateConfig: () => {},
      } as unknown as LLMAdapter,
      tools: [gatedTool(toolGate.promise)],
    })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'running')
    await adapter.sendInput(h, '普通排队输入')
    await adapter.sendInput(h, '立即改向输入', { immediate_redirect: true })
    toolGate.resolve()
    await waitState(adapter, h, 'idle')

    const second = JSON.stringify(messageSnapshots[1]!.messages)
    expect(second).toContain('[manager input]')
    expect(second.indexOf('立即改向输入')).toBeLessThan(second.indexOf('普通排队输入'))
  })

  it('幂等:turn 边界注入过的输入在 end_turn 收尾时不会被 drainQueuedInputs 重复注入', async () => {
    const toolGate = deferred<void>()
    const messageSnapshots: LLMStreamParams[] = []
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({
      adapter: {
        stream: vi.fn((_params: LLMStreamParams) => {
          messageSnapshots.push({ ..._params, messages: [..._params.messages], tools: [..._params.tools] })
          return (async function* () {
            const r = messageSnapshots.length === 1
              ? { toolCalls: [{ name: 'probe_wait', id: 'call_1', input: {} }], stopReason: 'tool_use' as const }
              : { text: '完成', stopReason: 'end_turn' as const }
            const content: unknown[] = []
            if ('text' in r && r.text) content.push({ type: 'text', text: r.text })
            for (const tc of r.toolCalls ?? []) content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input })
            yield* chunksFromContent(content, r.stopReason, { inputTokens: 10, outputTokens: 5 })
          })()
        }),
        updateConfig: () => {},
      } as unknown as LLMAdapter,
      tools: [gatedTool(toolGate.promise)],
    })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'running')
    await adapter.sendInput(h, '只注入一次的指令')
    toolGate.resolve()
    await waitState(adapter, h, 'idle')

    const second = JSON.stringify(messageSnapshots[1]!.messages)
    expect(second).toContain('只注入一次的指令')
    // burst 到 end_turn 收尾为止,该输入在第二轮上下文中恰好出现一次(无收尾重复)
    expect(second.split('只注入一次的指令')).toHaveLength(2) // 1 次出现 = 2 段
  })

  it('收尾兜底:turn 边界注入之后、收尾窗口内新到的输入仍走 drainQueuedInputs 续 burst', async () => {
    const toolGate = deferred<void>()
    const llmGate = deferred<void>()
    const messageSnapshots: LLMStreamParams[] = []
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({
      adapter: {
        stream: vi.fn((_params: LLMStreamParams) => {
          messageSnapshots.push({ ..._params, messages: [..._params.messages], tools: [..._params.tools] })
          const call = messageSnapshots.length
          return (async function* () {
            if (call === 1) await toolGate.promise
            if (call === 2) await llmGate.promise
            const r = call === 1
              ? { toolCalls: [{ name: 'probe_wait', id: 'call_1', input: {} }], stopReason: 'tool_use' as const }
              : { text: call === 2 ? '第一轮收尾' : '续 burst 完成', stopReason: 'end_turn' as const }
            const content: unknown[] = []
            if ('text' in r && r.text) content.push({ type: 'text', text: r.text })
            for (const tc of r.toolCalls ?? []) content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input })
            yield* chunksFromContent(content, r.stopReason, { inputTokens: 10, outputTokens: 5 })
          })()
        }),
        updateConfig: () => {},
      } as unknown as LLMAdapter,
      tools: [gatedTool(toolGate.promise)],
    })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'running')
    // ① 工具执行期间投递 → turn 边界注入
    await adapter.sendInput(h, '边界注入')
    toolGate.resolve()
    // ② end_turn 前的 LLM 轮挂起期间投递 → end_turn 收尾窗口排队,走 drainQueuedInputs 续 burst
    await vi.waitFor(async () => expect(messageSnapshots.length).toBe(2))
    await adapter.sendInput(h, '收尾兜底')
    llmGate.resolve()
    await waitState(adapter, h, 'idle')

    // 边界注入出现在第二轮(turn 边界),收尾兜底出现在第二轮且由收尾 drain 带入第三轮
    expect(JSON.stringify(messageSnapshots[1]!.messages)).toContain('边界注入')
    const third = messageSnapshots[2]
    expect(third).toBeDefined()
    expect(JSON.stringify(third!.messages)).toContain('收尾兜底')
    expect(JSON.stringify(third!.messages)).toContain('边界注入') // 会话历史延续
  })

  it('主线和执行分支各自装配独立的输入源', async () => {
    const runEngineSpy = vi.spyOn(engineModule, 'runEngine')
    const gate = deferred<void>()
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({
      adapter: makeAdapterGatedFromSecondCall(gate.promise, [
        { text: '首轮回复', stopReason: 'end_turn' },
        { text: '侧问回复', stopReason: 'end_turn' },
      ]),
    })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'idle')

    const treeBeforeFork = await SessionTree.load(join(tmp, s.worker_id, 'session.jsonl'))
    const prevRef: IncarnationRef = { worker_id: s.worker_id, seq: 1, session_ref: treeBeforeFork.latestTip()! }
    const forkHandle = await adapter.fork(prevRef, '侧问问题', forkOptions())
    gate.resolve()
    await waitState(adapter, forkHandle, 'exited')

    expect(runEngineSpy).toHaveBeenCalledTimes(2)
    const mainOptions = runEngineSpy.mock.calls[0]?.[0].options
    const forkOptions2 = runEngineSpy.mock.calls[1]?.[0].options
    expect(typeof mainOptions?.drainExternalInputs).toBe('function')
    expect(typeof mainOptions?.hasPendingExternalInputs).toBe('function')
    expect(typeof forkOptions2?.drainExternalInputs).toBe('function')
    expect(forkOptions2?.drainExternalInputs).not.toBe(mainOptions?.drainExternalInputs)
    expect(typeof forkOptions2?.hasPendingExternalInputs).toBe('function')
  })

  it('注入消息遇 burst 内压缩:在压缩保留段进入后续上下文,不因压缩丢失', async () => {
    const toolGate = deferred<void>()
    const messageSnapshots: LLMStreamParams[] = []
    const echoTurn = (id: string): TurnScript => ({
      toolCalls: [{ name: 'echo', id, input: { s: id } }],
      stopReason: 'tool_use',
    })
    const llm = makeCompactionAwareAdapter([
      // 5 轮 echo 凑过 keepRecentMessages(6);gated 轮 usage 1900 > 阈值 1600,
      // gated 轮挂起期间注入 → 下一轮开头 shouldCompact 命中,注入在保留段
      echoTurn('e1'), echoTurn('e2'), echoTurn('e3'), echoTurn('e4'), echoTurn('e5'),
      { toolCalls: [{ name: 'probe_wait', id: 'call_1', input: {} }], stopReason: 'tool_use', usage: { inputTokens: 1900, outputTokens: 50 } },
      { text: '压缩后继续', stopReason: 'end_turn' },
    ])
    const baseStream = llm.stream as unknown as {
      mock: { calls: Array<[{ messages: unknown[] }]> }
    }
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({
      adapter: llm as unknown as LLMAdapter,
      contextWindowTokens: 2000,
      tools: [ECHO_TOOL, gatedTool(toolGate.promise)],
    })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'running')
    // 等 gated 轮的 LLM 调用开始(第 6 次非压缩调用)再投递,保证注入位于上下文尾部
    await vi.waitFor(() => {
      const turnCalls = baseStream.mock.calls.filter(([p]) => !isCompactionCall(p))
      expect(turnCalls).toHaveLength(6)
    })
    await adapter.sendInput(h, '压缩前注入的指令')
    toolGate.resolve()
    await waitState(adapter, h, 'idle')

    // 压缩真实发生;注入消息在保留段进入压缩后的上下文(下一轮 LLM 调用可见),
    // 并随压缩后的序列落 session 树——不因压缩丢失
    expect(llm.compactionCalls).toBeGreaterThanOrEqual(1)
    const lastTurnMessages = (() => {
      const turnCalls = baseStream.mock.calls.filter(([p]) => !isCompactionCall(p))
      return JSON.stringify(turnCalls.at(-1)![0].messages)
    })()
    expect(lastTurnMessages).toContain('压缩前注入的指令')
    const treeRaw = await fs.readFile(join(tmp, s.worker_id, 'session.jsonl'), 'utf-8')
    expect(treeRaw).toContain('压缩前注入的指令')
  })

  it('系统通知不误标:同队列的 <bg-notification> 不加 [manager input] 前缀、不落 manager trace,manager 消息不受影响', async () => {
    const toolGate = deferred<void>()
    const managerInputs: string[] = []
    const messageSnapshots: LLMStreamParams[] = []
    const adapter = new BuiltinWorkerAdapter({
      dataDir: tmp,
      traceHooks: {
        startIncarnationTrace: () => 'trace-1',
        appendTurn: () => {},
        appendManagerInput: (_traceId, text) => managerInputs.push(text),
        finishIncarnationTrace: () => {},
      },
    })
    const s = spec({
      adapter: {
        stream: vi.fn((_params: LLMStreamParams) => {
          messageSnapshots.push({ ..._params, messages: [..._params.messages], tools: [..._params.tools] })
          return (async function* () {
            const r = messageSnapshots.length === 1
              ? { toolCalls: [{ name: 'probe_wait', id: 'call_1', input: {} }], stopReason: 'tool_use' as const }
              : { text: '看到', stopReason: 'end_turn' as const }
            const content: unknown[] = []
            if ('text' in r && r.text) content.push({ type: 'text', text: r.text })
            for (const tc of r.toolCalls ?? []) content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input })
            yield* chunksFromContent(content, r.stopReason, { inputTokens: 10, outputTokens: 5 })
          })()
        }),
        updateConfig: () => {},
      } as unknown as LLMAdapter,
      tools: [gatedTool(toolGate.promise)],
    })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'running')
    // 复审识别的场景:running burst 中 bg shell 退出通知与 manager 投递先后进同一队列
    await adapter.sendInput(h, '<bg-notification>\nshell_xxx 已退出，状态 completed\n</bg-notification>')
    await adapter.sendInput(h, '真正的 manager 指令')
    toolGate.resolve()
    await waitState(adapter, h, 'idle')

    const second = JSON.stringify(messageSnapshots[1]!.messages)
    // 通知保持裸信封(无 manager 前缀),manager 消息带前缀——worker 可区分来源
    expect(second).toContain('<bg-notification>\\nshell_xxx 已退出')
    expect(second).not.toContain('[manager input]\\n<bg-notification>')
    expect(second).toContain('[manager input]\\n真正的 manager 指令')
    // trace 只落 manager 消息,不把系统通知误标为 manager 名义
    expect(managerInputs).toEqual(['[manager input]\n真正的 manager 指令'])
  })

  it('appendManagerInput:turn 边界注入的输入经 traceHooks 落 message/user trace 事件', async () => {
    const toolGate = deferred<void>()
    const managerInputs: string[] = []
    const adapter = new BuiltinWorkerAdapter({
      dataDir: tmp,
      traceHooks: {
        startIncarnationTrace: () => 'trace-1',
        appendTurn: () => {},
        appendManagerInput: (_traceId, text) => managerInputs.push(text),
        finishIncarnationTrace: () => {},
      },
    })
    const s = spec({
      adapter: {
        stream: vi.fn((_params: LLMStreamParams) => {
          return (async function* () {
            const r = managerInputs.length === 0
              ? { toolCalls: [{ name: 'probe_wait', id: 'call_1', input: {} }], stopReason: 'tool_use' as const }
              : { text: '看到', stopReason: 'end_turn' as const }
            const content: unknown[] = []
            if ('text' in r && r.text) content.push({ type: 'text', text: r.text })
            for (const tc of r.toolCalls ?? []) content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input })
            yield* chunksFromContent(content, r.stopReason, { inputTokens: 10, outputTokens: 5 })
          })()
        }),
        updateConfig: () => {},
      } as unknown as LLMAdapter,
      tools: [gatedTool(toolGate.promise)],
    })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'running')
    await adapter.sendInput(h, '要进 trace 的输入')
    toolGate.resolve()
    await waitState(adapter, h, 'idle')

    expect(managerInputs).toEqual(['[manager input]\n要进 trace 的输入'])
  })

  // --- scanOrphans（崩溃恢复扫描）---

  describe('BuiltinWorkerAdapter.scanOrphans', () => {
    it('把 state=running 的 meta 原子改写为 exited(crashed) 并返回；坏 JSON 文件跳过', async () => {
      const runningDir = join(tmp, 'worker-running')
      await fs.mkdir(runningDir, { recursive: true })
      await fs.writeFile(
        join(runningDir, 'meta-1.json'),
        JSON.stringify({ seq: 1, state: 'running', tip_node_id: 'node-1' }),
        'utf-8',
      )

      const idleDir = join(tmp, 'worker-idle')
      await fs.mkdir(idleDir, { recursive: true })
      await fs.writeFile(
        join(idleDir, 'meta-1.json'),
        JSON.stringify({ seq: 1, state: 'idle', tip_node_id: 'node-2' }),
        'utf-8',
      )

      const corruptDir = join(tmp, 'worker-corrupt')
      await fs.mkdir(corruptDir, { recursive: true })
      await fs.writeFile(join(corruptDir, 'meta-1.json'), '{ not valid json', 'utf-8')

      const orphans = await BuiltinWorkerAdapter.scanOrphans(tmp)

      expect(orphans).toEqual([{ worker_id: 'worker-running', seq: 1, impl: 'builtin', session_ref: 'node-1' }])

      const runningMeta = JSON.parse(await fs.readFile(join(runningDir, 'meta-1.json'), 'utf-8'))
      expect(runningMeta.state).toBe('exited')
      expect(runningMeta.ended_reason).toBe('crashed')
      expect(runningMeta.tip_node_id).toBe('node-1') // 其余字段保留

      const idleMeta = JSON.parse(await fs.readFile(join(idleDir, 'meta-1.json'), 'utf-8'))
      expect(idleMeta.state).toBe('idle') // 未被扫描器改动

      const corruptRaw = await fs.readFile(join(corruptDir, 'meta-1.json'), 'utf-8')
      expect(corruptRaw).toBe('{ not valid json') // 坏文件原样保留，未被改写
    })

    it('空 dataDir 或不存在时返回空数组', async () => {
      const emptyDir = join(tmp, 'does-not-exist')
      const orphans = await BuiltinWorkerAdapter.scanOrphans(emptyDir)
      expect(orphans).toEqual([])
    })
  })

  // --- 主线/执行分支 runBurst: outputLog.append 失败不触发 unhandledRejection ---

  /** 临时挂一个 unhandledRejection 监听，收集 reason，测试结束时摘掉。 */
  function captureUnhandledRejections(): { reasons: unknown[]; restore: () => void } {
    const reasons: unknown[] = []
    const listener = (reason: unknown) => {
      reasons.push(reason)
    }
    process.on('unhandledRejection', listener)
    return { reasons, restore: () => process.removeListener('unhandledRejection', listener) }
  }

  /**
   * 第一轮受 gate 控制（放行前装好 outputLog.append 的 reject mock）；第二轮起插入一段
   * *真实*的宏任务延迟（setTimeout，不是受测试代码控制的 deferred）——复现"burst 跨越
   * 多个真实事件循环 tick"的场景，让第一轮 onTurn 里 push 的 rejecting promise 在真正被
   * Promise.all 接住之前，有机会先被 Node 判定为 unhandledRejection（这正是线上"burst
   * 跑几分钟"场景的加速版：用一次真实 setTimeout 制造出同等性质的事件循环间隔，而不是
   * 单纯堆微任务——否则 Promise.all 的 .then 几乎在同一轮微任务里就把 handler 接上，
   * 复现不出 bug）。第一轮工具调一个不存在的工具名，让 engine 走"tool not found”错误
   * 结果分支后继续下一轮，而不是直接 end_turn 收尾。
   */
  function makeAdapterGatedThenRealDelay(
    gate: Promise<void>,
    delayMs: number,
    responses: Array<{
      text?: string
      toolCalls?: Array<{ name: string; id: string; input: Record<string, unknown> }>
      stopReason: 'end_turn' | 'tool_use'
    }>,
  ): LLMAdapter {
    let i = 0
    return {
      stream: vi.fn(async function* () {
        if (i === 0) {
          await gate
        } else {
          await new Promise((r) => setTimeout(r, delayMs))
        }
        const r = responses[i++] ?? responses[responses.length - 1]
        const content: unknown[] = []
        if (r.text) content.push({ type: 'text', text: r.text })
        for (const tc of r.toolCalls ?? []) {
          content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input })
        }
        yield* chunksFromContent(content, r.stopReason, { inputTokens: 100, outputTokens: 50 })
      }),
      updateConfig: () => {},
    } as unknown as LLMAdapter
  }

  it('runBurst: onTurn 里 outputLog.append reject 不触发 unhandledRejection，化身按 crashed 收尾', async () => {
    const capture = captureUnhandledRejections()
    try {
      const gate = deferred<void>()
      const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
      const s = spec({
        adapter: makeAdapterGatedThenRealDelay(gate.promise, 50, [
          { text: '第一轮输出(落盘会失败)', toolCalls: [{ name: 'no_such_tool', id: 'call_1', input: {} }], stopReason: 'tool_use' },
          { text: '第二轮输出', stopReason: 'end_turn' },
        ]),
      })

      const h = await adapter.spawn(s)

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const adapterAny = adapter as any
      const instance = (adapterAny.instances as Map<string, { outputLog: { append: (t: string) => Promise<void> } }>).get(
        `${s.worker_id}#1`,
      )
      expect(instance).toBeDefined()
      // 顶替掉 outputLog.append，让 onTurn 里的落盘调用 reject——模拟磁盘写失败。
      instance!.outputLog.append = vi.fn(async () => {
        throw new Error('simulated output-log disk error')
      })

      gate.resolve()
      await waitState(adapter, h, 'exited')

      expect(capture.reasons).toEqual([])

      const metaRaw = await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')
      const meta = JSON.parse(metaRaw)
      expect(meta.state).toBe('exited')
      expect(meta.ended_reason).toBe('crashed')
    } finally {
      capture.restore()
    }
  })

  it('执行分支 runBurst: onTurn 里 outputLog.append reject 不触发 unhandledRejection，fork 化身按 crashed 收尾', async () => {
    const capture = captureUnhandledRejections()
    try {
      const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
      const s = spec({
        adapter: makeAdapter([{ text: '主线首轮', stopReason: 'end_turn' }]),
      })

      const h = await adapter.spawn(s)
      await waitState(adapter, h, 'idle')

      const metaRaw = await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')
      const meta = JSON.parse(metaRaw) as { tip_node_id: string }
      const prevRef: IncarnationRef = { worker_id: s.worker_id, seq: 1, session_ref: meta.tip_node_id }

      const forkGate = deferred<void>()
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const adapterAny = adapter as any
      const builtinConfig = (adapterAny.builtinConfigs as Map<string, { adapter: unknown }>).get(s.worker_id)!
      builtinConfig.adapter = makeAdapterGatedThenRealDelay(forkGate.promise, 50, [
        { text: '侧问第一轮(落盘会失败)', toolCalls: [{ name: 'no_such_tool', id: 'call_1', input: {} }], stopReason: 'tool_use' },
        { text: '侧问第二轮', stopReason: 'end_turn' },
      ])

      const forkHandle = await adapter.fork(prevRef, '侧问一下', forkOptions())
      const forkInstance = (adapterAny.instances as Map<string, { outputLog: { append: (t: string) => Promise<void> } }>).get(
        `${s.worker_id}#${forkHandle.seq}`,
      )
      expect(forkInstance).toBeDefined()
      forkInstance!.outputLog.append = vi.fn(async () => {
        throw new Error('simulated output-log disk error (fork)')
      })

      forkGate.resolve()
      await waitState(adapter, forkHandle, 'exited')

      expect(capture.reasons).toEqual([])

      const forkMetaRaw = await fs.readFile(join(tmp, s.worker_id, `meta-${forkHandle.seq}.json`), 'utf-8')
      const forkMeta = JSON.parse(forkMetaRaw)
      expect(forkMeta.state).toBe('exited')
      expect(forkMeta.ended_reason).toBe('crashed')
    } finally {
      capture.restore()
    }
  })

  // --- 安全网自身兜底：transitionExited 二次抛错不触发 unhandledRejection ---

  it('safetyNetExit: runBurst 意外抛错后，安全网自己的 transitionExited(writeMeta) 再抛错也不触发 unhandledRejection、不崩进程', async () => {
    const capture = captureUnhandledRejections()
    try {
      const gate = deferred<void>()
      const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
      const s = spec({
        adapter: makeGatedAdapter(gate.promise, [{ text: '首轮输出(落盘会失败)', stopReason: 'end_turn' }]),
      })

      const h = await adapter.spawn(s)
      expect(await adapter.state(h)).toBe('running')

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const adapterAny = adapter as any
      const instance = (adapterAny.instances as Map<string, { outputLog: { append: (t: string) => Promise<void> } }>).get(
        `${s.worker_id}#1`,
      )
      expect(instance).toBeDefined()
      // onTurn 里的落盘失败 → runBurst 走 writeErrors 分支，向外抛错，命中 spawn() 里
      // this.runBurst(...).catch(...) 这层安全网。
      instance!.outputLog.append = vi.fn(async () => {
        throw new Error('simulated output-log disk error')
      })

      // 安全网内部会调 transitionExited → writeMeta：这里让它也抛错，模拟 ENOSPC/EIO 之类
      // "安全网自己也救不回来"的场景——修复前这个 rejection 没人接，会成为 unhandledRejection。
      let writeMetaCalled: () => void = () => {}
      const writeMetaCalledPromise = new Promise<void>((resolve) => {
        writeMetaCalled = resolve
      })
      const originalWriteMeta = adapterAny.writeMeta.bind(adapter)
      adapterAny.writeMeta = vi.fn(async (...args: unknown[]) => {
        writeMetaCalled()
        throw new Error('simulated writeMeta disk error (safety net)')
      })

      gate.resolve()
      await writeMetaCalledPromise
      // writeMeta 抛错发生在微任务链路更深处，给事件循环留出真实的宏任务间隔，让
      // Node 有机会把"没人接住的 rejection"判定为 unhandledRejection（修复前会命中）。
      await new Promise((r) => setTimeout(r, 50))
      await new Promise((r) => setTimeout(r, 50))

      expect(capture.reasons).toEqual([])

      // 化身状态不可靠是预期的（writeMeta 一直失败，磁盘/内存都没能落到 exited），
      // 这里只关心"没有崩进程"，不对 instance.state 做强断言。
      adapterAny.writeMeta = originalWriteMeta
    } finally {
      capture.restore()
    }
  })

  // --- spawn: 重复 worker_id fail-fast ---

  it('spawn 同一 worker_id 两次(本进程内存已有化身) → 第二次 fail-fast 抛错，不影响第一个化身', async () => {
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const workerId = randomUUID()
    const s1 = spec({ adapter: makeAdapter([{ text: '第一次', stopReason: 'end_turn' }]), worker_id: workerId })
    const h1 = await adapter.spawn(s1)
    await waitState(adapter, h1, 'idle')

    const s2 = spec({ adapter: makeAdapter([{ text: '第二次', stopReason: 'end_turn' }]), worker_id: workerId })
    await expect(adapter.spawn(s2)).rejects.toThrow(/already spawned/)

    // 第一个化身状态未被破坏。
    expect(await adapter.state(h1)).toBe('idle')
  })

  it('spawn 跨进程重复:磁盘已有 meta-1.json 但新 adapter 实例内存为空 → fail-fast 抛错', async () => {
    const workerId = randomUUID()
    const adapter1 = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s1 = spec({ adapter: makeAdapter([{ text: '第一次', stopReason: 'end_turn' }]), worker_id: workerId })
    const h1 = await adapter1.spawn(s1)
    await waitState(adapter1, h1, 'idle')

    // 模拟新进程重启：全新 adapter 实例，instances/builtinConfigs 都是空的，只有磁盘留着旧化身。
    const adapter2 = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s2 = spec({ adapter: makeAdapter([{ text: '第二次', stopReason: 'end_turn' }]), worker_id: workerId })
    await expect(adapter2.spawn(s2)).rejects.toThrow(/already has meta-1\.json on disk/)
  })

  it('spawn 背靠背并发不 await 同一 worker_id：恰一个成功一个被拒，session.jsonl 单根，仅一个 burst 起跑', async () => {
    const runEngineSpy = vi.spyOn(engineModule, 'runEngine')
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const workerId = randomUUID()
    const s1 = spec({ adapter: makeAdapter([{ text: '第一个 spawn 的回复', stopReason: 'end_turn' }]), worker_id: workerId })
    const s2 = spec({ adapter: makeAdapter([{ text: '第二个 spawn 的回复', stopReason: 'end_turn' }]), worker_id: workerId })

    // 关键：两次调用之间不 await——复现"两次并发 spawn 同一 worker_id 都穿过三重守卫"的
    // 竞态场景（守卫检查与提交之间隔着多个 await，不加锁的话两次调用都会读到守卫落空）。
    const results = await Promise.allSettled([adapter.spawn(s1), adapter.spawn(s2)])

    const fulfilled = results.filter((r): r is PromiseFulfilledResult<IncarnationHandle> => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected')
    expect(fulfilled.length).toBe(1)
    expect(rejected.length).toBe(1)
    const rejectedReason = (rejected[0] as PromiseRejectedResult).reason
    expect(rejectedReason instanceof Error ? rejectedReason.message : String(rejectedReason)).toMatch(/already spawned/)

    const winner = fulfilled[0]!.value
    await waitState(adapter, winner, 'idle')

    // session.jsonl 单根：被拒的那次从未建根节点/写 meta，不会跟赢家的根节点混进同一棵树。
    const nodes = await loadRawNodes(workerId)
    const roots = nodes.filter((n) => n.parent_id === null)
    expect(roots.length).toBe(1)

    // 仅一个 burst 起跑：被拒的那次从未提交，自然也不会 fire-and-forget 起 runBurst。
    expect(runEngineSpy).toHaveBeenCalledTimes(1)
  })

  // --- onStateChange 异常隔离：观察者永不阻断状态机 ---

  it('onStateChange 回调同步抛错 → 状态机继续运行，终态正确，错误仅 console.error', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const onStateChangeErrors: Error[] = []

    const adapter = new BuiltinWorkerAdapter({
      dataDir: tmp,
      onStateChange: () => {
        const err = new Error('onStateChange observer error')
        onStateChangeErrors.push(err)
        throw err
      },
    })

    const s = spec({
      adapter: makeAdapter([
        { text: '首轮回复', stopReason: 'end_turn' },
        { text: '第二轮回复', stopReason: 'end_turn' },
      ]),
    })

    // spawn 触发 transitionState(running→idle)，其中 onStateChange 会抛错。
    // 状态机应该继续运转，不被回调错误打断。
    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'idle')

    // 第一次 transitionState 调用（spawn→idle）抛错被捕获
    expect(onStateChangeErrors.length).toBeGreaterThan(0)
    expect(consoleErrorSpy).toHaveBeenCalled()

    // sendInput(idle→running)：状态机从 idle 正常转到 running，再回 idle，
    // 第二次和第三次 onStateChange 调用都会抛错。
    const errorCountBefore = onStateChangeErrors.length
    await adapter.sendInput(h, '后续问题')
    await waitState(adapter, h, 'idle')

    // 状态机应该跑到底，终态正确，onStateChange 又被调用多次且每次都抛错
    expect(await adapter.state(h)).toBe('idle')
    expect(onStateChangeErrors.length).toBeGreaterThan(errorCountBefore)

    // console.error 应该被多次调用（每次 onStateChange 抛错一次）
    expect(consoleErrorSpy.mock.calls.length).toBeGreaterThan(1)

    // 验证 meta 文件的最终状态正确（不被 onStateChange 抛错覆盖）
    const metaRaw = await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')
    const meta = JSON.parse(metaRaw)
    expect(meta.state).toBe('idle')

    consoleErrorSpy.mockRestore()
  })

  // --- fork: 提交次序对齐 resume(writeMeta 成功后才 instances.set) ---

  it('fork: writeMeta 抛错 → instances 无残留(提交次序与 resume 对齐)', async () => {
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({ adapter: makeAdapter([{ text: '主线首轮', stopReason: 'end_turn' }]) })
    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'idle')

    const metaRaw = await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')
    const meta = JSON.parse(metaRaw) as { tip_node_id: string }
    const prevRef: IncarnationRef = { worker_id: s.worker_id, seq: 1, session_ref: meta.tip_node_id }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const adapterAny = adapter as any
    const originalWriteMeta = adapterAny.writeMeta.bind(adapter)
    let writeMetaCallCount = 0
    adapterAny.writeMeta = vi.fn(async (...args: unknown[]) => {
      writeMetaCallCount++
      if (writeMetaCallCount === 1) {
        throw new Error('simulated writeMeta disk error (fork)')
      }
      return originalWriteMeta(...args)
    })

    await expect(adapter.fork(prevRef, '侧问', forkOptions())).rejects.toThrow(/simulated writeMeta disk error \(fork\)/)

    // writeMeta 失败了，instances 里不应该有 seq=2 的孤儿条目。
    const key2 = `${s.worker_id}#2`
    expect((adapterAny.instances as Map<string, unknown>).has(key2)).toBe(false)

    // 重试应该能成功（fork 没有像 resume 那样的"重复"标记，重试是无副作用的）。
    const retryHandle = await adapter.fork(prevRef, '侧问-重试', forkOptions())
    expect(retryHandle.seq).toBe(2)
    await waitState(adapter, retryHandle, 'exited')
  })

  // --- 上下文压缩（F2） ---

  it('preserves a capacity failure in the same idle incarnation and continues without repeating its tool', async () => {
    const written = vi.fn(async () => ({ output: 'saved '.repeat(15_000), isError: false }))
    const tool = defineTool({ name: 'write', description: 'write', inputSchema: {}, isReadOnly: false, call: written })
    let first = true
    let failSummary = true
    const llm: LLMAdapter = {
      updateConfig() {},
      async *stream(params) {
        if (params.tools.length === 0) {
          if (failSummary) throw new Error('invalid api key')
          yield* chunksFromContent([{ type: 'text', text: 'The write completed.' }], 'end_turn')
        } else if (first) {
          first = false
          yield* chunksFromContent([{ type: 'tool_use', id: 'write-once', name: 'write', input: {} }], 'tool_use')
        } else yield* chunksFromContent([{ type: 'text', text: 'continued' }], 'end_turn')
      },
    }
    const changes = vi.fn()
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp, onStateChange: changes })
    const s = spec({ adapter: llm, tools: [tool], contextWindowTokens: 12_000 })
    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'idle')
    expect(changes.mock.calls.at(-1)?.[2]).not.toHaveProperty('completionSource')
    await expect(adapter.readTerminal(h)).resolves.toMatchObject({ text: expect.stringContaining('执行现场已保存') })
    const before = JSON.parse(await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8'))
    const tree = await SessionTree.load(join(tmp, s.worker_id, 'session.jsonl'))
    expect(JSON.stringify(tree.pathTo(before.tip_node_id))).toContain('saved ')
    failSummary = false
    await adapter.sendInput(h, 'continue')
    await waitState(adapter, h, 'idle')
    expect(written).toHaveBeenCalledTimes(1)
    expect(await fs.readdir(join(tmp, s.worker_id))).not.toContain('meta-2.json')
    await expect(adapter.readTerminal(h)).resolves.toMatchObject({ text: expect.stringContaining('continued') })
  })

  it.each(['failed', 'aborted'] as const)(
    '部分成功后 %s 收尾仍把最后成功状态写成新根链',
    async (outcome) => {
      const runEngineSpy = vi.spyOn(engineModule, 'runEngine').mockImplementationOnce(async (params) => {
        const origin = params.initialMessages?.[0] ?? createUserMessage('task-origin')
        const finalMessages = [
          origin,
          createUserMessage('[Earlier conversation summary]\nfirst-batch-summary'),
          createUserMessage('RECENT_AFTER_PARTIAL_COMPACTION'),
        ]
        params.options.onCompactionEnd?.({
          beforeCount: params.initialMessages?.length ?? 0,
          afterCount: finalMessages.length,
          batchesApplied: 1,
          consumedMessages: 4,
          durationMs: 1,
          failedReason: outcome === 'aborted' ? 'aborted' : 'second batch failed',
        })
        return {
          outcome,
          finalText: '',
          totalTurns: 0,
          usage: { inputTokens: 0, outputTokens: 0 },
          ...(outcome === 'failed' ? { error: 'second batch failed' } : {}),
          finalMessages,
          tool_call_count: 0,
          wrote_memory_or_scene: false,
        } satisfies EngineResult
      })

      try {
        const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
        const s = spec({ adapter: makeAdapter([{ text: 'unused', stopReason: 'end_turn' }]) })
        const h = await adapter.spawn(s)
        await waitState(adapter, h, 'exited')

        const raw = await fs.readFile(join(tmp, s.worker_id, 'session.jsonl'), 'utf-8')
        const nodes = raw.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line) as {
          node_id: string
          parent_id: string | null
        })
        expect(nodes.filter((node) => node.parent_id === null)).toHaveLength(2)

        const tree = await SessionTree.load(join(tmp, s.worker_id, 'session.jsonl'))
        const meta = JSON.parse(await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')) as {
          tip_node_id: string
        }
        const compactedPath = tree.pathTo(meta.tip_node_id)
        expect(JSON.stringify(compactedPath)).toContain('first-batch-summary')
        expect(JSON.stringify(compactedPath)).toContain('RECENT_AFTER_PARTIAL_COMPACTION')
        expect(tree.pathTo(nodes[0].node_id)).toHaveLength(1)
      } finally {
        runEngineSpy.mockRestore()
      }
    },
  )

  it('burst 内发生压缩 → 不得把错位后缀嫁接到老链（数据损坏复现）', async () => {
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const llm = makeCompactionAwareAdapter(compactionScript())
    const s = spec({ adapter: llm, tools: [ECHO_TOOL], contextWindowTokens: 2000 })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'idle')

    // 第一段 burst 建出 13 条消息的老链（1 prompt + 5×(assistant tool_use + toolResults) + 1 收口
    // assistant = 12，再加下面 sendInput 的 1 条 user）。
    const treeAfterBurst1 = await SessionTree.load(join(tmp, s.worker_id, 'session.jsonl'))
    const tipAfterBurst1 = treeAfterBurst1.latestTip()!
    const oldChainLen = treeAfterBurst1.pathTo(tipAfterBurst1).length
    expect(oldChainLen).toBe(12)

    await adapter.sendInput(h, '继续干活')
    await waitState(adapter, h, 'idle')

    // 第二段 burst：turn 1 汇报 1900 tokens（阈值 2000×0.8=1600）→ turn 2 开头触发压缩，
    // 压缩把 15 条重写成 8 条，随后又跑到 15 条收口。L(15) >= N(13) —— 旧的 length 防御断言
    // 不会触发，静默放行。
    expect(llm.compactionCalls).toBeGreaterThan(0)

    const tree = await SessionTree.load(join(tmp, s.worker_id, 'session.jsonl'))
    const meta = JSON.parse(await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')) as { tip_node_id: string }
    const path = tree.pathTo(meta.tip_node_id)
    const serialized = JSON.stringify(path)

    // ① 摘要节点必须在路径里（后缀 slice 会把它掐掉）。
    expect(serialized).toContain('[Earlier conversation summary]')
    // ② 压缩后新生成的消息一条都不能丢（后缀 slice 会掐掉 b1/b2/b3）。
    for (const id of ['b1', 'b2', 'b3', 'b4']) {
      expect(serialized).toContain(id)
    }
    // ③ 路径里不得出现孤儿 tool_result —— 它会让后续任何 resume/fork 永久 API 400。
    expect(orphanToolResultIds(path)).toEqual([])
  })

  it('压缩后老链一个节点不删：从压缩点之前的节点仍能 fork，拿到的是未压缩全量', async () => {
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const llm = makeCompactionAwareAdapter([
      ...compactionScript(),
      // fork 侧问：第一轮汇报满窗口 usage，逼出第二轮开头的压缩——从压缩点之前的老节点
      // fork 拿到的是未压缩全量，本来就可能超窗口，fork burst 必须自己也能压。
      { toolCalls: [{ name: 'echo', id: 'f1', input: {} }], stopReason: 'tool_use', usage: { inputTokens: 1900, outputTokens: 50 } },
      { text: 'fork 侧问回复', stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 10 } },
    ])
    const s = spec({ adapter: llm, tools: [ECHO_TOOL], contextWindowTokens: 2000 })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'idle')
    const treeAfterBurst1 = await SessionTree.load(join(tmp, s.worker_id, 'session.jsonl'))
    const oldTip = treeAfterBurst1.latestTip()!

    await adapter.sendInput(h, '继续干活')
    await waitState(adapter, h, 'idle')

    // 老链仍然完整可回溯（压缩点之前的节点）。
    const tree = await SessionTree.load(join(tmp, s.worker_id, 'session.jsonl'))
    const oldPath = tree.pathTo(oldTip)
    expect(oldPath.length).toBe(12)
    expect(JSON.stringify(oldPath)).not.toContain('[Earlier conversation summary]')
    expect(orphanToolResultIds(oldPath)).toEqual([])

    // 从这个未压缩的老节点 fork：能跑通，且 fork burst 自己也开着压缩（否则老链 fork 必撞窗口）。
    const compactionCallsBeforeFork = llm.compactionCalls
    const forkH = await adapter.fork({ worker_id: s.worker_id, seq: 1, session_ref: oldTip }, '侧问一句', forkOptions())
    await waitState(adapter, forkH, 'exited')
    const forkMeta = JSON.parse(await fs.readFile(join(tmp, s.worker_id, 'meta-2.json'), 'utf-8')) as {
      ended_reason: string
      tip_node_id: string
    }
    expect(forkMeta.ended_reason).toBe('completed')
    // fork burst 内部确实压过一次（disableCompaction 若为 true，这里恒为 0）。
    expect(llm.compactionCalls).toBeGreaterThan(compactionCallsBeforeFork)

    const treeAfterFork = await SessionTree.load(join(tmp, s.worker_id, 'session.jsonl'))
    const forkPath = treeAfterFork.pathTo(forkMeta.tip_node_id)
    expect(orphanToolResultIds(forkPath)).toEqual([])
    expect(JSON.stringify(forkPath)).toContain('[Earlier conversation summary]')
    expect(JSON.stringify(forkPath)).toContain('fork 侧问回复')

    // 主线 tip 不受 fork 影响。
    const mainMeta = JSON.parse(await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')) as { tip_node_id: string }
    expect(mainMeta.tip_node_id).not.toBe(forkMeta.tip_node_id)
    expect(orphanToolResultIds(treeAfterFork.pathTo(mainMeta.tip_node_id))).toEqual([])
  })

  it('压缩后 resume：新化身从压缩链续跑，路径无孤儿 tool_result', async () => {
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const llm = makeCompactionAwareAdapter([
      ...compactionScript(),
      { text: 'resume 后第一轮', stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 10 } },
    ])
    const s = spec({ adapter: llm, tools: [ECHO_TOOL], contextWindowTokens: 2000 })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'idle')
    await adapter.sendInput(h, '继续干活')
    await waitState(adapter, h, 'idle')

    await adapter.kill(h)
    const meta1 = JSON.parse(await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')) as { tip_node_id: string }
    const h2 = await adapter.resume({ worker_id: s.worker_id, seq: 1, session_ref: meta1.tip_node_id }, '醒醒')
    await waitState(adapter, h2, 'idle')

    const tree = await SessionTree.load(join(tmp, s.worker_id, 'session.jsonl'))
    const meta2 = JSON.parse(await fs.readFile(join(tmp, s.worker_id, 'meta-2.json'), 'utf-8')) as { tip_node_id: string }
    const path = tree.pathTo(meta2.tip_node_id)
    expect(orphanToolResultIds(path)).toEqual([])
    const serialized = JSON.stringify(path)
    expect(serialized).toContain('[Earlier conversation summary]')
    expect(serialized).toContain('醒醒')
    expect(serialized).toContain('resume 后第一轮')
  })

  it('未发生压缩时 write-back 仍是"后缀挂在 tip 下"：不另起新链', async () => {
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({ adapter: makeAdapter([{ text: '一轮就收工', stopReason: 'end_turn' }]) })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'idle')

    // 单根：prompt 根节点 + 一条 assistant，没有第二条根。
    const raw = await fs.readFile(join(tmp, s.worker_id, 'session.jsonl'), 'utf-8')
    const nodes = raw.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as { parent_id: string | null })
    expect(nodes.length).toBe(2)
    expect(nodes.filter((n) => n.parent_id === null).length).toBe(1)
  })

  it('主线与执行分支都开压缩（disableCompaction: false）', async () => {
    const runEngineSpy = vi.spyOn(engineModule, 'runEngine')
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({
      adapter: makeAdapter([
        { text: '主线首轮', stopReason: 'end_turn' },
        { text: 'fork 回复', stopReason: 'end_turn' },
      ]),
    })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'idle')
    const meta = JSON.parse(await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')) as { tip_node_id: string }
    const forkH = await adapter.fork({ worker_id: s.worker_id, seq: 1, session_ref: meta.tip_node_id }, '侧问', forkOptions())
    await waitState(adapter, forkH, 'exited')

    expect(runEngineSpy.mock.calls[0]?.[0]?.options?.disableCompaction).toBe(false)
    expect(runEngineSpy.mock.calls[1]?.[0]?.options?.disableCompaction).toBe(false)
  })

  it('静默 max_tokens 后容量处理无法继续，保存现场并回到 idle', async () => {
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    // 每轮都返回 text='' + stop_reason='max_tokens'：engine 压两次仍不行 → finishTask()
    // 容量处理无法推进时保存原化身，不伪造任务完成。
    const s = spec({ adapter: makeSilentMaxTokensAdapter() })

    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'idle')

    const meta = JSON.parse(await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')) as {
      state: string
      ended_reason: string
      outcome: string
    }
    expect(meta.state).toBe('idle')
    expect(meta.ended_reason).toBeUndefined()
    expect(meta.outcome).toBeUndefined()

    // manager 侧看得见原因：文本视图有一条明确的错误信号，不再是"零输出零错误信号"。
    await expect(adapter.readTerminal(h)).resolves.toMatchObject({
      kind: 'headless_text',
      text: expect.stringContaining('上下文超限'),
    })
  })

  it('容量处理失败时不自动续 burst，pendingInputs 落入原会话链', async () => {
    const gate = deferred<void>()
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({ adapter: makeSilentMaxTokensAdapter(gate.promise) })

    const h = await adapter.spawn(s)
    expect(await adapter.state(h)).toBe('running')
    await adapter.sendInput(h, '再推一把')
    gate.resolve()
    await waitState(adapter, h, 'idle')

    const meta = JSON.parse(await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')) as { ended_reason?: string; tip_node_id: string }
    expect(meta.ended_reason).toBeUndefined()
    const terminal = await adapter.readTerminal(h)
    const text = terminal.kind === 'unavailable' ? '' : terminal.text
    expect(text).not.toContain('[dead-letter]')
    const tree = await SessionTree.load(join(tmp, s.worker_id, 'session.jsonl'))
    expect(JSON.stringify(tree.pathTo(meta.tip_node_id))).toContain('再推一把')
  })

  it('fork burst 静默 max_tokens → exited(failed)，不是 completed', async () => {
    const adapter = new BuiltinWorkerAdapter({ dataDir: tmp })
    const s = spec({ adapter: makeSilentMaxTokensAdapter() })
    // 主线保留 idle 会话；一次性侧问仍以真实失败结束。
    const h = await adapter.spawn(s)
    await waitState(adapter, h, 'idle')
    const meta = JSON.parse(await fs.readFile(join(tmp, s.worker_id, 'meta-1.json'), 'utf-8')) as { tip_node_id: string }

    const forkH = await adapter.fork({ worker_id: s.worker_id, seq: 1, session_ref: meta.tip_node_id }, '侧问', forkOptions())
    await waitState(adapter, forkH, 'exited')
    const forkMeta = JSON.parse(await fs.readFile(join(tmp, s.worker_id, 'meta-2.json'), 'utf-8')) as {
      ended_reason: string
      outcome: string
    }
    expect(forkMeta.ended_reason).toBe('failed')
    expect(forkMeta.outcome).toBe('failed')
  })

  it('runBurst: 前一轮正常期间配置变更后在后续轮重试切换，并在 continueBurst 中延续及支持睡眠唤醒', async () => {
    const listeners = new Set<() => void>()
    const seen: string[] = []
    let generation = 1
    let turn1ToolRan = false
    const burst1FinalTurnEntered = deferred<void>()
    const holdGate = deferred<void>()
    let adapterRef!: BuiltinWorkerAdapter
    let handleRef!: IncarnationHandle

    const echoTool = defineTool({
      name: 'echo',
      description: 'echo tool',
      inputSchema: {},
      isReadOnly: true,
      call: async () => {
        if (!turn1ToolRan) {
          turn1ToolRan = true
          generation = 2
          for (const listener of [...listeners]) listener()
          return { output: 'step1-ok', isError: false }
        }
        return { output: 'step2-ok', isError: false }
      },
    })

    let aCalls = 0
    const adapterA: LLMAdapter = {
      stream: vi.fn(async function* (params: LLMStreamParams) {
        seen.push(`A:${params.model}:${params.maxTokens ?? 'none'}:${(params.thinking as { level?: string } | undefined)?.level ?? 'none'}`)
        if (aCalls++ === 0) {
          yield* chunksFromContent([{ type: 'tool_use', id: 'tc-1', name: 'echo', input: {} }], 'tool_use',
            { inputTokens: 10, outputTokens: 2 })
          return
        }
        throw new HttpResponseError(429, 'rate limited', 'test', 60_000)
      }),
      updateConfig: () => {},
    }

    let bCalls = 0
    const adapterB: LLMAdapter = {
      stream: vi.fn(async function* (params: LLMStreamParams) {
        seen.push(`B:${params.model}:${params.maxTokens ?? 'none'}:${(params.thinking as { level?: string } | undefined)?.level ?? 'none'}`)
        bCalls++
        if (bCalls === 1) {
          yield* chunksFromContent([{ type: 'tool_use', id: 'tc-2', name: 'echo', input: {} }], 'tool_use',
            { inputTokens: 10, outputTokens: 2 })
          return
        }
        if (bCalls === 2) {
          burst1FinalTurnEntered.resolve()
          await holdGate.promise
          yield* chunksFromContent([{ type: 'text', text: 'burst-1-done' }], 'end_turn',
            { inputTokens: 10, outputTokens: 2 })
          return
        }
        setTimeout(() => {
          generation = 3
          for (const listener of [...listeners]) listener()
        }, 15)
        throw new HttpResponseError(429, 'rate limited', 'test', 60_000)
      }),
      updateConfig: () => {},
    }

    const adapterC: LLMAdapter = {
      stream: vi.fn(async function* (params: LLMStreamParams) {
        seen.push(`C:${params.model}:${params.maxTokens ?? 'none'}:${(params.thinking as { level?: string } | undefined)?.level ?? 'none'}`)
        yield* chunksFromContent([{ type: 'text', text: 'burst-2-done' }], 'end_turn',
          { inputTokens: 10, outputTokens: 2 })
      }),
      updateConfig: () => {},
    }

    adapterRef = new BuiltinWorkerAdapter({
      dataDir: tmp,
      onRuntimeConfigApplied: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      runtimeConfigAppliedGeneration: () => generation,
      resolveModelConfig: () => generation === 2
        ? { adapter: adapterB, model: 'model-b', maxTokens: undefined, thinking: undefined }
        : { adapter: adapterC, model: 'model-c', maxTokens: undefined, thinking: undefined },
    })

    const workerId = randomUUID()
    handleRef = await adapterRef.spawn({
      worker_id: workerId,
      prompt: '热更测试',
      workspace: { root: '/tmp/ws' },
      builtin: {
        adapter: adapterA,
        model: 'model-a',
        maxTokens: 1024,
        thinking: { level: 'high' },
        configGeneration: 1,
        systemPrompt: '',
        tools: [echoTool],
      },
    })

    await burst1FinalTurnEntered.promise
    await adapterRef.sendInput(handleRef, 'follow-up burst')
    holdGate.resolve()
    await waitState(adapterRef, handleRef, 'idle')

    expect(seen).toEqual([
      'A:model-a:1024:high',
      'A:model-a:1024:high',
      'B:model-b:none:none',
      'B:model-b:none:none',
      'B:model-b:none:none',
      'C:model-c:none:none',
    ])
    expect(listeners.size).toBe(0)
  })
})
