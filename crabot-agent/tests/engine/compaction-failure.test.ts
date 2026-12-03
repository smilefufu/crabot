import { describe, it, expect, vi } from 'vitest'
import { runEngine } from '../../src/engine/query-loop.js'
import { ContextManager, createBuiltinCompactionProfile } from '../../src/engine/context-manager.js'
import { StreamTimeoutError } from '../../src/engine/retry-utils.js'
import { defineTool } from '../../src/engine/tool-framework.js'
import type { LLMAdapter } from '../../src/engine/llm-adapter.js'
import { createUserMessage, createAssistantMessage } from '../../src/engine/types.js'
import type { StreamChunk, EngineOptions, EngineMessage, LLMStreamParams, LiveProgressEvent } from '../../src/engine/types.js'

/**
 * 上下文压缩故障链回归（研究报告 `.superpowers/sdd/pi-compaction-study.md` §五）：
 * 摘要 LLM 失败时 engine 不得把"假压缩"当成压缩成功，abort 必须穿透。
 */

const readTool = defineTool({
  name: 'Read',
  description: 'Read a file',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
  isReadOnly: true,
  call: async () => ({ output: 'file content', isError: false }),
})

function baseOptions(overrides: Partial<EngineOptions> = {}): EngineOptions {
  return {
    systemPrompt: 'You are a test assistant.',
    tools: [],
    model: 'test-model',
    maxTurns: 10,
    ...overrides,
  }
}

function toolUseResponse(
  usage: { inputTokens: number; outputTokens: number },
): ReadonlyArray<StreamChunk> {
  return [
    { type: 'message_start', messageId: 'msg-1' },
    { type: 'tool_use_start', id: 'tu-1', name: 'Read' },
    { type: 'tool_use_delta', id: 'tu-1', inputJson: JSON.stringify({ path: '/tmp/a' }) },
    { type: 'tool_use_end', id: 'tu-1' },
    { type: 'message_end', stopReason: 'tool_use', usage },
  ]
}

function textResponse(text: string): ReadonlyArray<StreamChunk> {
  return [
    { type: 'message_start', messageId: 'msg-1' },
    { type: 'text_delta', text },
    { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } },
  ]
}

/**
 * 5 轮 tool_use（messages 达 11 条 > keepRecentMessages=6），第 5 轮 usage 9000 >= 阈值 8000，
 * 第 6 轮开始前触发压缩。第 6 次 adapter 调用就是压缩摘要调用。
 */
function historyResponses(): ReadonlyArray<ReadonlyArray<StreamChunk>> {
  const small = { inputTokens: 10, outputTokens: 10 }
  return [
    toolUseResponse(small),
    toolUseResponse(small),
    toolUseResponse(small),
    toolUseResponse(small),
    toolUseResponse({ inputTokens: 9_000, outputTokens: 10 }),
  ]
}

/** 前 5 次正常，第 6 次（摘要调用）按 onSummaryCall 决定行为 */
function adapterFailingOnSummary(
  onSummaryCall: () => AsyncGenerator<StreamChunk>,
): LLMAdapter {
  const history = historyResponses()
  let callIndex = 0
  return {
    async *stream(params) {
      const index = callIndex++
      if (index < history.length) {
        for (const chunk of history[index]) yield chunk
        return
      }
      // 摘要调用（也可能是压缩之后的主轮调用）
      for await (const chunk of onSummaryCall()) {
        if (params.signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError')
        }
        yield chunk
      }
    },
    updateConfig() {},
  }
}

function hasSummaryMessage(messages: ReadonlyArray<EngineMessage>): boolean {
  return messages.some(
    (m) =>
      m.role === 'user' &&
      typeof (m as { content?: unknown }).content === 'string' &&
      ((m as { content: string }).content.includes('[Earlier conversation summary]') ||
        (m as { content: string }).content.includes('[Summary of earlier conversation]')),
  )
}

describe('runEngine context compaction failure', () => {
  it('fails the run instead of silently continuing on a fake compaction', async () => {
    const adapter = adapterFailingOnSummary(async function* () {
      yield { type: 'error', error: 'summary provider 429 (retries exhausted)' } as StreamChunk
    })
    const onCompactionEnd = vi.fn()

    const result = await runEngine({
      prompt: 'hi',
      adapter,
      options: baseOptions({
        tools: [readTool],
        contextWindowTokens: 10_000,
        onCompactionEnd,
      }),
    })

    expect(result.outcome).toBe('failed')
    expect(result.error).toContain('上下文压缩失败')
    expect(result.error).toContain('429')
    // messages 未被"假压缩"改写
    expect(hasSummaryMessage(result.finalMessages)).toBe(false)
    // onCompactionEnd 不得谎报成功
    expect(onCompactionEnd).toHaveBeenCalledTimes(1)
    const info = onCompactionEnd.mock.calls[0][0] as {
      beforeCount: number
      afterCount: number
      batchesApplied: number
      consumedMessages: number
      failedReason?: string
    }
    expect(info.failedReason).toBeDefined()
    expect(info.afterCount).toBe(info.beforeCount)
    expect(info.batchesApplied).toBe(0)
    expect(info.consumedMessages).toBe(0)
  })

  it('does not rewrite messages when the run is aborted during compaction', async () => {
    const controller = new AbortController()
    const adapter = adapterFailingOnSummary(async function* () {
      // 摘要调用刚开始就被用户取消
      controller.abort()
      yield { type: 'message_start', messageId: 'msg-x' } as StreamChunk
      yield { type: 'text_delta', text: '摘要（不该被采用）' } as StreamChunk
      yield { type: 'message_end', stopReason: 'end_turn' } as StreamChunk
    })

    const result = await runEngine({
      prompt: 'hi',
      adapter,
      options: baseOptions({
        tools: [readTool],
        contextWindowTokens: 10_000,
        abortSignal: controller.signal,
      }),
    })

    expect(result.outcome).toBe('aborted')
    // abort 途中不许再改一次上下文
    expect(hasSummaryMessage(result.finalMessages)).toBe(false)
  })

  it('reports compaction failure in the max_tokens compact-retry path', async () => {
    // 主轮 max_tokens + 空文本 → 走 compact-retry；此时摘要调用失败
    const responses: ReadonlyArray<ReadonlyArray<StreamChunk>> = [
      [
        { type: 'message_start', messageId: 'msg-1' },
        { type: 'message_end', stopReason: 'max_tokens', usage: { inputTokens: 10, outputTokens: 0 } },
      ],
    ]
    let callIndex = 0
    const adapter: LLMAdapter = {
      async *stream() {
        const index = callIndex++
        if (index < responses.length) {
          for (const chunk of responses[index]) yield chunk
          return
        }
        yield { type: 'error', error: 'summary provider down' } as StreamChunk
      },
      updateConfig() {},
    }

    const initialMessages: EngineMessage[] = ['任务来源', 'a', 'b', 'c', 'd', 'e', 'f', 'g'].map(
      (text) => createUserMessage(text),
    )

    const result = await runEngine({
      prompt: 'unused',
      initialMessages,
      adapter,
      options: baseOptions({ contextWindowTokens: 100000 }),
    })

    expect(result.outcome).toBe('failed')
    expect(result.error).toContain('上下文压缩失败')
    expect(hasSummaryMessage(result.finalMessages)).toBe(false)
  })

  it('still completes normally when compaction succeeds', async () => {
    // 反向不变量：成功路径行为不变（压缩成功 → 摘要进上下文 → 继续跑到 completed）
    let phase = 0
    let summaryCalls = 0
    const history = historyResponses()
    const adapter: LLMAdapter = {
      async *stream(params) {
        if (params.tools.length === 0) {
          summaryCalls++
          yield* textResponse('对话摘要')
          return
        }
        const index = phase++
        const chunks = index < history.length ? history[index] : textResponse('done')
        for (const chunk of chunks) yield chunk
      },
      updateConfig() {},
    }
    const onCompactionEnd = vi.fn()

    const result = await runEngine({
      prompt: 'hi',
      adapter,
      options: baseOptions({ tools: [readTool], contextWindowTokens: 10_000, onCompactionEnd }),
    })

    expect(result.outcome).toBe('completed')
    expect(result.finalText).toBe('done')
    expect(hasSummaryMessage(result.finalMessages)).toBe(true)
    const info = onCompactionEnd.mock.calls[0][0] as {
      failedReason?: string
      afterCount: number
      beforeCount: number
      batchesApplied: number
      consumedMessages: number
    }
    expect(info.failedReason).toBeUndefined()
    expect(info.afterCount).toBeLessThan(info.beforeCount)
    expect(info.batchesApplied).toBe(summaryCalls)
    expect(summaryCalls).toBeGreaterThan(0)
    expect(info.consumedMessages).toBeGreaterThan(0)
  })
})

describe('上下文压缩重试期配置热切换', () => {
  it('runEngine compactInPlace 重试期收到 subscribeConfigChanged 后唤醒切换模型，摘要不带 maxTokens/thinking 且后续推理延续新模型', async () => {
    const listeners = new Set<() => void>()
    let generation = 1
    let oldInferenceCalls = 0
    const recorded: Array<{ adapter: string; model: string; isSummary: boolean; maxTokens?: number; thinking?: unknown }> = []
    const progress: LiveProgressEvent[] = []
    const largeTool = defineTool({
      name: 'Read',
      description: 'Read a file',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      isReadOnly: true,
      call: async () => ({ output: '详细上下文内容 '.repeat(200), isError: false }),
    })
    const oldAdapter: LLMAdapter = {
      async *stream(params: LLMStreamParams) {
        const isSummary = params.tools.length === 0
        recorded.push({ adapter: 'old', model: params.model, isSummary, maxTokens: params.maxTokens, thinking: params.thinking })
        if (!isSummary && oldInferenceCalls++ === 0) {
          yield* toolUseResponse({ inputTokens: 9_000, outputTokens: 20 })
          return
        }
        if (isSummary) {
          setTimeout(() => {
            generation = 2
            for (const listener of [...listeners]) listener()
          }, 15)
        }
        throw new StreamTimeoutError('idle', 120_000)
      },
      updateConfig() {},
    }
    const newAdapter: LLMAdapter = {
      async *stream(params: LLMStreamParams) {
        const isSummary = params.tools.length === 0
        recorded.push({ adapter: 'new', model: params.model, isSummary, maxTokens: params.maxTokens, thinking: params.thinking })
        yield* textResponse(isSummary ? '摘要' : '新模型完成')
      },
      updateConfig() {},
    }

    const result = await runEngine({
      prompt: '上下文 '.repeat(200),
      adapter: oldAdapter,
      options: baseOptions({
        tools: [largeTool],
        model: 'old-model',
        contextWindowTokens: 10_000,
        initialConfigGeneration: 1,
        configGeneration: () => generation,
        subscribeConfigChanged: (listener) => {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        onConfigChanged: async () => ({
          adapter: newAdapter,
          model: 'new-model',
          maxTokens: 4096,
          thinking: { level: 'high' },
        }),
        onLiveProgress: (event) => progress.push(event),
      }),
    })

    expect(result.outcome).toBe('completed')
    expect(result.finalText).toBe('新模型完成')
    expect(recorded).toEqual([
      { adapter: 'old', model: 'old-model', isSummary: false, maxTokens: undefined, thinking: undefined },
      { adapter: 'old', model: 'old-model', isSummary: true, maxTokens: undefined, thinking: undefined },
      { adapter: 'new', model: 'new-model', isSummary: true, maxTokens: undefined, thinking: undefined },
      { adapter: 'new', model: 'new-model', isSummary: false, maxTokens: 4096, thinking: { level: 'high' } },
    ])
    expect(progress.filter((e) => e.type === 'llm_retry')).toEqual([
      expect.objectContaining({
        type: 'llm_retry',
        retryMode: 'connection_recovery',
      }),
    ])
    expect(listeners.size).toBe(0)
  }, 5_000)

  it('ContextManager.compactIncrementally 多批次压缩与超大恢复（reduceOversizedText）均支持重试期热切换并延续新模型', async () => {
    // 1) 多批次压缩：第 1 批 attempt 1 失败前 generation 已前进 → 立即切到 newAdapter，第 2 批直接从 newAdapter 开始
    let generation = 1
    const multiBatchCalls: string[] = []
    const oldBatchAdapter: LLMAdapter = {
      async *stream(params) {
        multiBatchCalls.push(`old:${params.model}`)
        generation = 2
        throw new StreamTimeoutError('idle', 120_000)
      },
      updateConfig() {},
    }
    const newBatchAdapter: LLMAdapter = {
      async *stream(params) {
        multiBatchCalls.push(`new:${params.model}`)
        yield* textResponse('s')
      },
      updateConfig() {},
    }

    const cm1 = new ContextManager({ maxContextTokens: 10_000 })
    const multiMessages = [
      createUserMessage('a'.repeat(18_000)),
      createUserMessage('b'.repeat(18_000)),
      createUserMessage('c'.repeat(18_000)),
    ]
    const multiResult = await cm1.compactIncrementally({
      state: { protectedHead: [], history: multiMessages, protectedTail: [] },
      profile: createBuiltinCompactionProfile({ mainRequestFixedTokens: 0, preferredKeepRecent: 0 }),
      target: { kind: 'fit_hard_cap', hardCapTokens: 8_000 },
      adapter: oldBatchAdapter,
      model: 'old-model',
      initialConfigGeneration: 1,
      configGeneration: () => generation,
      onConfigChanged: async () => ({ adapter: newBatchAdapter, model: 'new-model' }),
    })

    expect(multiResult.failedReason).toBeUndefined()
    expect(multiResult.batchesApplied).toBe(2)
    expect(multiBatchCalls).toEqual(['old:old-model', 'new:new-model', 'new:new-model'])

    // 2) 超大恢复路径（recoverCapacity -> reduceOversizedText）：sleep 期间被 subscribeConfigChanged 唤醒换新模型
    const listeners = new Set<() => void>()
    let recoveryGen = 1
    const recoveryCalls: string[] = []
    const oldRecoveryAdapter: LLMAdapter = {
      async *stream(params) {
        recoveryCalls.push(`old:${params.model}`)
        setTimeout(() => {
          recoveryGen = 2
          for (const listener of [...listeners]) listener()
        }, 15)
        throw new StreamTimeoutError('idle', 120_000)
      },
      updateConfig() {},
    }
    const newRecoveryAdapter: LLMAdapter = {
      async *stream(params) {
        recoveryCalls.push(`new:${params.model}`)
        yield* textResponse('ok')
      },
      updateConfig() {},
    }

    const cm2 = new ContextManager({ maxContextTokens: 1_000 })
    const oversizedResult = await cm2.compactIncrementally({
      state: { protectedHead: [], history: [createUserMessage('z'.repeat(4_000))], protectedTail: [] },
      profile: createBuiltinCompactionProfile({ mainRequestFixedTokens: 0, preferredKeepRecent: 0 }),
      target: { kind: 'fit_hard_cap', hardCapTokens: 800 },
      adapter: oldRecoveryAdapter,
      model: 'old-model',
      initialConfigGeneration: 1,
      configGeneration: () => recoveryGen,
      subscribeConfigChanged: (listener) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      onConfigChanged: async () => ({ adapter: newRecoveryAdapter, model: 'new-model' }),
    })

    expect(oversizedResult.failedReason).toBeUndefined()
    expect(recoveryCalls[0]).toBe('old:old-model')
    expect(recoveryCalls.length).toBeGreaterThanOrEqual(2)
    expect(recoveryCalls.slice(1).every((c) => c === 'new:new-model')).toBe(true)
    expect(listeners.size).toBe(0)
  }, 5_000)

  it('未进入重试的正常压缩保持 §11 episode 快照语义，不提前消费新配置', async () => {
    let generation = 1
    const onConfigChanged = vi.fn(async () => ({ adapter: newAdapter, model: 'new-model' }))
    const recorded: Array<{ adapter: string; model: string; isSummary: boolean }> = []
    let turn = 0
    const oldAdapter: LLMAdapter = {
      async *stream(params) {
        const isSummary = params.tools.length === 0
        recorded.push({ adapter: 'old', model: params.model, isSummary })
        if (!isSummary && turn++ === 0) {
          generation = 2
          yield* toolUseResponse({ inputTokens: 9_000, outputTokens: 20 })
          return
        }
        yield* textResponse(isSummary ? '摘要' : '旧快照完成')
      },
      updateConfig() {},
    }
    const newAdapter: LLMAdapter = {
      async *stream(params) {
        recorded.push({ adapter: 'new', model: params.model, isSummary: params.tools.length === 0 })
        yield* textResponse('不应走到')
      },
      updateConfig() {},
    }
    const largeTool = defineTool({
      name: 'Read',
      description: 'Read a file',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      isReadOnly: true,
      call: async () => ({ output: '详细上下文内容 '.repeat(200), isError: false }),
    })

    const result = await runEngine({
      prompt: '上下文 '.repeat(200),
      adapter: oldAdapter,
      options: baseOptions({
        tools: [largeTool],
        model: 'old-model',
        contextWindowTokens: 10_000,
        initialConfigGeneration: 1,
        configGeneration: () => generation,
        onConfigChanged,
      }),
    })

    expect(result.outcome).toBe('completed')
    expect(result.finalText).toBe('旧快照完成')
    expect(onConfigChanged).not.toHaveBeenCalled()
    expect(recorded).toEqual([
      { adapter: 'old', model: 'old-model', isSummary: false },
      { adapter: 'old', model: 'old-model', isSummary: true },
      { adapter: 'old', model: 'old-model', isSummary: false },
    ])
  })

  it('beforeAttempt 内 drainExternalInputs 触发 compactInPlace 重试切配后，紧接的推理直接使用新配置', async () => {
    const listeners = new Set<() => void>()
    let generation = 1
    let drained = false
    const recorded: Array<{ adapter: string; model: string; isSummary: boolean; maxTokens?: number; thinking?: unknown }> = []
    const oldAdapter: LLMAdapter = {
      async *stream(params: LLMStreamParams) {
        const isSummary = params.tools.length === 0
        recorded.push({ adapter: 'old', model: params.model, isSummary, maxTokens: params.maxTokens, thinking: params.thinking })
        if (!isSummary) {
          throw new Error('unexpected inference call on oldAdapter after beforeAttempt compaction swap')
        }
        setTimeout(() => {
          generation = 2
          for (const listener of [...listeners]) listener()
        }, 15)
        throw new StreamTimeoutError('idle', 120_000)
      },
      updateConfig() {},
    }
    const newAdapter: LLMAdapter = {
      async *stream(params: LLMStreamParams) {
        const isSummary = params.tools.length === 0
        recorded.push({ adapter: 'new', model: params.model, isSummary, maxTokens: params.maxTokens, thinking: params.thinking })
        yield* textResponse(isSummary ? '摘要' : '注入压缩后切配完成')
      },
      updateConfig() {},
    }
    const initialMessages: EngineMessage[] = [
      createUserMessage('a'.repeat(6_000)),
      createAssistantMessage([{ type: 'text', text: 'ok' }], 'end_turn'),
      createUserMessage('a'.repeat(6_000)),
      createAssistantMessage([{ type: 'text', text: 'ok' }], 'end_turn'),
      createUserMessage('r1'),
      createAssistantMessage([{ type: 'text', text: 'ok' }], 'end_turn'),
      createUserMessage('r2'),
      createAssistantMessage([{ type: 'text', text: 'ok' }], 'end_turn'),
      createUserMessage('r3'),
      createAssistantMessage([{ type: 'text', text: 'ok' }], 'end_turn'),
    ]

    const result = await runEngine({
      prompt: '',
      initialMessages,
      adapter: oldAdapter,
      options: baseOptions({
        tools: [readTool],
        model: 'old-model',
        contextWindowTokens: 10_000,
        drainExternalInputs: () => {
          if (drained) return []
          drained = true
          return ['b'.repeat(22_000)]
        },
        initialConfigGeneration: 1,
        configGeneration: () => generation,
        subscribeConfigChanged: (listener) => {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        onConfigChanged: async () => ({
          adapter: newAdapter,
          model: 'new-model',
          maxTokens: 2048,
          thinking: { level: 'medium' },
        }),
      }),
    })

    expect(result.outcome).toBe('completed')
    expect(result.finalText).toBe('注入压缩后切配完成')
    expect(recorded).toEqual([
      { adapter: 'old', model: 'old-model', isSummary: true, maxTokens: undefined, thinking: undefined },
      { adapter: 'new', model: 'new-model', isSummary: true, maxTokens: undefined, thinking: undefined },
      { adapter: 'new', model: 'new-model', isSummary: false, maxTokens: 2048, thinking: { level: 'medium' } },
    ])
    expect(listeners.size).toBe(0)
  }, 5_000)
})
