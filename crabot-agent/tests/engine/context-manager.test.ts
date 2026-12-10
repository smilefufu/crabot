import { describe, it, expect, vi } from 'vitest'
import {
  createUserMessage,
  createAssistantMessage,
  createToolResultMessage,
  type EngineMessage,
  type ContentBlock,
  type StreamChunk,
} from '../../src/engine/types'
import {
  ContextManager,
  CompactionFailedError,
  MANAGER_SUMMARY_MESSAGE_PREFIX,
  MANAGER_SUMMARY_RECALL_HINT,
  createBuiltinCompactionProfile,
  createManagerCompactionProfile,
  formatCompactionSummaryMessage,
  parseCompactionSummaryMessage,
  type CompactionState,
} from '../../src/engine/context-manager'
import { HttpResponseError } from '../../src/engine/retry-utils'
import type { LLMAdapter, LLMStreamParams } from '../../src/engine/llm-adapter'

describe('shared continuity rules', () => {
  it('shares summary requirements while preserving profile windows, prefixes and callbacks', () => {
    const onBatchApplied = async () => {}
    const builtin = createBuiltinCompactionProfile()
    const manager = createManagerCompactionProfile({ onBatchApplied })
    expect(manager.summarySystemPrompt).toBe(builtin.summarySystemPrompt)
    expect(manager.summarySystemPrompt).toContain('来源和适用范围')
    expect(manager.preferredKeepRecent).toBe(6)
    expect(builtin.preferredKeepRecent).toBe(6)
    expect(manager.summaryMessagePrefix).not.toBe(builtin.summaryMessagePrefix)
    expect(manager.onBatchApplied).toBe(onBatchApplied)
    expect(createManagerCompactionProfile({ summarySystemPrompt: 'custom' }).summarySystemPrompt).toBe('custom')
  })
})

function mockAdapter(responseText: string): LLMAdapter {
  return {
    async *stream() {
      yield { type: 'message_start', messageId: 'msg_1' } as StreamChunk
      yield { type: 'text_delta', text: responseText } as StreamChunk
      yield { type: 'message_end', stopReason: 'end_turn' } as StreamChunk
    },
    updateConfig() {},
  }
}

function mockFailingAdapter(errorMessage: string): LLMAdapter {
  return {
    async *stream() {
      yield { type: 'error', error: errorMessage } as StreamChunk
    },
    updateConfig() {},
  }
}

/** 摘要调用中途被取消：adapter 直接抛 AbortError（callNonStreaming 不重试、原样上抛）。 */
function mockAbortingAdapter(): LLMAdapter {
  return {
    // eslint-disable-next-line require-yield
    async *stream() {
      throw new DOMException('Aborted', 'AbortError')
    },
    updateConfig() {},
  }
}

interface CapturedCall {
  messages: EngineMessage[]
  systemPrompt: string
  signal?: AbortSignal
}

function capturingAdapter(responseText: string): { adapter: LLMAdapter; captured: CapturedCall } {
  const captured: CapturedCall = { messages: [], systemPrompt: '' }
  const adapter: LLMAdapter = {
    async *stream(params) {
      captured.messages = [...params.messages]
      captured.systemPrompt = params.systemPrompt
      captured.signal = params.signal
      yield { type: 'message_start', messageId: 'msg_1' } as StreamChunk
      yield { type: 'text_delta', text: responseText } as StreamChunk
      yield { type: 'message_end', stopReason: 'end_turn' } as StreamChunk
    },
    updateConfig() {},
  }
  return { adapter, captured }
}

function makeTextMessages(count: number, charsEach: number): EngineMessage[] {
  const messages: EngineMessage[] = []
  const text = 'a'.repeat(charsEach)
  for (let i = 0; i < count; i++) {
    if (i % 2 === 0) {
      messages.push(createUserMessage(text))
    } else {
      messages.push(createAssistantMessage([{ type: 'text', text }], 'end_turn'))
    }
  }
  return messages
}

function compactionState(messages: ReadonlyArray<EngineMessage>): CompactionState {
  return {
    protectedHead: messages.slice(0, 1),
    history: messages.slice(1),
    protectedTail: [],
  }
}

function scriptedAdapter(
  handle: (
    params: LLMStreamParams,
    callIndex: number,
  ) => { readonly text: string; readonly stopReason?: string } | Error,
): { readonly adapter: LLMAdapter; readonly calls: LLMStreamParams[] } {
  const calls: LLMStreamParams[] = []
  const adapter: LLMAdapter = {
    async *stream(params) {
      const callIndex = calls.length
      calls.push(params)
      const reply = handle(params, callIndex)
      if (reply instanceof Error) throw reply
      yield { type: 'message_start', messageId: `summary-${callIndex}` } as StreamChunk
      if (reply.text.length > 0) {
        yield { type: 'text_delta', text: reply.text } as StreamChunk
      }
      yield {
        type: 'message_end',
        stopReason: reply.stopReason ?? 'end_turn',
      } as StreamChunk
    },
    updateConfig() {},
  }
  return { adapter, calls }
}

function promptText(params: LLMStreamParams): string {
  const content = (params.messages[0] as { content: string | ContentBlock[] }).content
  if (typeof content !== 'string') throw new Error('expected text summary prompt')
  return content
}

describe('ContextManager', () => {
  describe('estimateMessageTokens', () => {
    it('should return a reasonable estimate for text messages', () => {
      // ~4 chars per token + 4 overhead
      const msg = createUserMessage('Hello, world!') // 13 chars => ~3.25 + 4 = ~7
      const cm = new ContextManager({ maxContextTokens: 10000 })
      const tokens = cm.estimateMessageTokens(msg)

      expect(tokens).toBeGreaterThanOrEqual(5)
      expect(tokens).toBeLessThanOrEqual(15)
    })

    it('should estimate tool_use blocks including name and JSON input length', () => {
      const toolUseBlock: ContentBlock = {
        type: 'tool_use',
        id: 'tu_123',
        name: 'search_documents',
        input: { query: 'find something important', limit: 10 },
      }
      const msg = createAssistantMessage([toolUseBlock], 'tool_use')
      const cm = new ContextManager({ maxContextTokens: 10000 })
      const tokens = cm.estimateMessageTokens(msg)

      // tool name (17 chars) + JSON of input + overhead
      // Should be substantially more than just overhead
      expect(tokens).toBeGreaterThan(10)
    })

    it('should estimate image blocks as ~1000 tokens', () => {
      const msg = createUserMessage([
        {
          type: 'image',
          source: {
            type: 'base64',
            media_type: 'image/png',
            data: 'iVBORw0KGgo=',
          },
        },
      ])
      const cm = new ContextManager({ maxContextTokens: 10000 })
      const tokens = cm.estimateMessageTokens(msg)

      // Should include ~1000 for the image + overhead
      expect(tokens).toBeGreaterThanOrEqual(1000)
      expect(tokens).toBeLessThanOrEqual(1100)
    })

    it('should estimate tool result messages', () => {
      const msg = createToolResultMessage('tu_123', 'Found 5 results with details', false)
      const cm = new ContextManager({ maxContextTokens: 10000 })
      const tokens = cm.estimateMessageTokens(msg)

      expect(tokens).toBeGreaterThan(4) // overhead at minimum
    })
  })

  describe('estimateTotalTokens', () => {
    it('should sum tokens across all messages', () => {
      const cm = new ContextManager({ maxContextTokens: 10000 })
      const messages = [
        createUserMessage('Hello'),
        createAssistantMessage([{ type: 'text', text: 'Hi there' }], 'end_turn'),
      ]

      const total = cm.estimateTotalTokens(messages)
      const individual = messages.reduce(
        (sum, msg) => sum + cm.estimateMessageTokens(msg),
        0
      )

      expect(total).toBe(individual)
    })
  })

  describe('shouldCompact', () => {
    it('should return false when token usage is under threshold', () => {
      const cm = new ContextManager({ maxContextTokens: 100000 })
      // Small messages, well under 80% of 100k
      const messages = [
        createUserMessage('Hi'),
        createAssistantMessage([{ type: 'text', text: 'Hello' }], 'end_turn'),
      ]

      expect(cm.shouldCompact(messages)).toBe(false)
    })

    it('should return true when token usage reaches threshold', () => {
      // Use a small maxContextTokens so we can easily exceed 80%
      const cm = new ContextManager({ maxContextTokens: 100, compactThreshold: 0.8 })
      // Each message: 400 chars / 4 = 100 tokens + 4 overhead = 104 tokens
      // 2 messages = ~208 tokens > 80 (80% of 100)
      const messages = makeTextMessages(2, 400)

      expect(cm.shouldCompact(messages)).toBe(true)
    })

    it('should respect custom compactThreshold', () => {
      const cm = new ContextManager({ maxContextTokens: 200, compactThreshold: 0.5 })
      // 1 message with 400 chars => ~104 tokens > 100 (50% of 200)
      const messages = [createUserMessage('a'.repeat(400))]

      expect(cm.shouldCompact(messages)).toBe(true)
    })

    // spec 2026-07-21 改动 3：真实 usage 触发
    it('should trigger on lastObservedContextTokens even when message estimate is small', () => {
      const cm = new ContextManager({ maxContextTokens: 1000, compactThreshold: 0.8 })
      // 消息本身估算远低于阈值，但上一轮 usage 观测已达 900 >= 800
      const messages = makeTextMessages(2, 20)

      expect(cm.shouldCompact(messages, {
        lastObservedContextTokens: 900,
        messageCountAtObservation: 2,
      })).toBe(true)
    })

    it('should not trigger when lastObservedContextTokens is under threshold', () => {
      const cm = new ContextManager({ maxContextTokens: 1000, compactThreshold: 0.8 })
      const messages = makeTextMessages(2, 20)

      expect(cm.shouldCompact(messages, {
        lastObservedContextTokens: 500,
        messageCountAtObservation: 2,
      })).toBe(false)
    })

    it('should add estimated delta of messages appended after the observation', () => {
      const cm = new ContextManager({ maxContextTokens: 1000, compactThreshold: 0.8 })
      // 观测时 2 条消息（700 tokens），其后新增 2 条大消息：
      // 每条 400 chars / 4 + 4 = 104，delta=208，700+208=908 >= 800 → 触发
      const messages = makeTextMessages(4, 400)

      expect(cm.shouldCompact(messages, {
        lastObservedContextTokens: 700,
        messageCountAtObservation: 2,
      })).toBe(true)

      // 同一观测值但只算前 2 条（无新增消息）→ 不触发
      expect(cm.shouldCompact(messages.slice(0, 2), {
        lastObservedContextTokens: 700,
        messageCountAtObservation: 2,
      })).toBe(false)
    })

    it('should fall back to estimation when observation is stale (messages shrunk)', () => {
      const cm = new ContextManager({ maxContextTokens: 1000, compactThreshold: 0.8 })
      // messageCountAtObservation > messages.length（compaction 后消息数回缩）→ 观测失效
      const messages = makeTextMessages(2, 20)

      expect(cm.shouldCompact(messages, {
        lastObservedContextTokens: 900,
        messageCountAtObservation: 10,
      })).toBe(false)
    })

    // spec 2026-07-21 改动 3：usage 缺失时估算计入 system prompt + tools schema
    it('should count system prompt length in the estimation fallback', () => {
      const cm = new ContextManager({ maxContextTokens: 1000, compactThreshold: 0.8 })
      const messages = makeTextMessages(2, 20)
      // 4000 chars / 4 = 1000 tokens >= 800 → 触发
      const systemPrompt = 's'.repeat(4000)

      expect(cm.shouldCompact(messages, { systemPrompt })).toBe(true)
      // 不传 systemPrompt → 纯消息估算远低于阈值
      expect(cm.shouldCompact(messages)).toBe(false)
    })

    it('should count tools schema in the estimation fallback', () => {
      const cm = new ContextManager({ maxContextTokens: 1000, compactThreshold: 0.8 })
      const messages = makeTextMessages(2, 20)
      const tools = [
        {
          name: 'big_tool',
          description: 'd'.repeat(3200),
          inputSchema: { type: 'object', properties: {} },
          isReadOnly: false,
        },
      ]
      // description 3200 chars / 4 ≈ 800 tokens >= 800 → 触发
      expect(cm.shouldCompact(messages, { tools })).toBe(true)
      expect(cm.shouldCompact(messages)).toBe(false)
    })
  })

  describe('updateFromUsage / getCumulativeUsage', () => {
    it('should track cumulative usage across multiple updates', () => {
      const cm = new ContextManager({ maxContextTokens: 10000 })

      expect(cm.getCumulativeUsage()).toEqual({ inputTokens: 0, outputTokens: 0 })

      cm.updateFromUsage({ inputTokens: 100, outputTokens: 50 })
      expect(cm.getCumulativeUsage()).toEqual({ inputTokens: 100, outputTokens: 50 })

      cm.updateFromUsage({ inputTokens: 200, outputTokens: 75 })
      expect(cm.getCumulativeUsage()).toEqual({ inputTokens: 300, outputTokens: 125 })

      cm.updateFromUsage({ inputTokens: 50, outputTokens: 25 })
      expect(cm.getCumulativeUsage()).toEqual({ inputTokens: 350, outputTokens: 150 })
    })
  })

  describe('compactWithLLM', () => {
    it('should call LLM with summarization prompt and return summary + recent messages', async () => {
      const cm = new ContextManager({
        maxContextTokens: 10000,
        keepRecentMessages: 2,
      })

      const messages: EngineMessage[] = [
        createUserMessage('First question'),
        createAssistantMessage([{ type: 'text', text: 'First answer' }], 'end_turn'),
        createUserMessage('Second question'),
        createAssistantMessage([{ type: 'text', text: 'Second answer' }], 'end_turn'),
        createUserMessage('Third question'),
        createAssistantMessage([{ type: 'text', text: 'Third answer' }], 'end_turn'),
      ]

      const adapter = mockAdapter('S')
      const compacted = await cm.compactWithLLM(messages, adapter, 'test-model')

      // Should have: 1 first + 1 summary + 2 recent = 4
      expect(compacted).toHaveLength(4)

      // First slot 是被钉住的首条 user message
      expect(compacted[0]).toBe(messages[0])

      // Second slot 是 LLM 摘要
      expect(compacted[1].role).toBe('user')
      const summaryContent = (compacted[1] as { content: string | ContentBlock[] }).content
      expect(typeof summaryContent).toBe('string')
      expect(summaryContent).toContain('[Earlier conversation summary]')
      expect(summaryContent).toContain('\nS')

      // Last 2 messages should be preserved exactly
      expect(compacted[2]).toBe(messages[4])
      expect(compacted[3]).toBe(messages[5])
    })

    it('should preserve recent messages unchanged', async () => {
      const cm = new ContextManager({
        maxContextTokens: 10000,
        keepRecentMessages: 3,
      })

      const messages: EngineMessage[] = [
        createUserMessage(`Old message 1 ${'x'.repeat(200)}`),
        createAssistantMessage([{ type: 'text', text: `Old response 1 ${'x'.repeat(200)}` }], 'end_turn'),
        createUserMessage('Recent 1'),
        createAssistantMessage([{ type: 'text', text: 'Recent response 1' }], 'end_turn'),
        createUserMessage('Recent 2'),
      ]

      const adapter = mockAdapter('S')
      const compacted = await cm.compactWithLLM(messages, adapter, 'test-model')

      // 1 first + 1 summary + 3 recent = 5
      expect(compacted).toHaveLength(5)
      expect(compacted[0]).toBe(messages[0])
      expect(compacted[2]).toBe(messages[2])
      expect(compacted[3]).toBe(messages[3])
      expect(compacted[4]).toBe(messages[4])
    })

    // 坑 1：摘要失败静默降级成"假压缩"。旧实现 catch 后回退 compactMessages，
    // 而后者对 tool_result 返回全量正文——上层看到"压缩成功"，token 却几乎没降。
    it('rejects with CompactionFailedError instead of a fake compaction when the summary LLM fails', async () => {
      const cm = new ContextManager({
        maxContextTokens: 10000,
        keepRecentMessages: 2,
      })

      const messages: EngineMessage[] = [
        createUserMessage('First question'),
        createAssistantMessage([{ type: 'text', text: `First answer ${'x'.repeat(200)}` }], 'end_turn'),
        createUserMessage('Second question'),
        createAssistantMessage([{ type: 'text', text: 'Second answer' }], 'end_turn'),
      ]

      const adapter = mockFailingAdapter('LLM service unavailable')

      await expect(cm.compactWithLLM(messages, adapter, 'test-model')).rejects.toBeInstanceOf(
        CompactionFailedError,
      )
      // 原始 messages 不被改写
      expect(messages).toHaveLength(4)
    })

    it('never returns a "compacted" result whose tokens did not actually drop (summary LLM failure)', async () => {
      // 复现坑 1 的可观测后果：worker 场景的 token 由 tool_result 正文主导，
      // 文本回退只丢掉 tool_use 入参/图片/消息开销，正文一字不减。
      const cm = new ContextManager({
        maxContextTokens: 100000,
        keepRecentMessages: 2,
      })

      const bashOutput = 'x'.repeat(40000)
      const messages: EngineMessage[] = [
        createUserMessage('任务来源：跑一遍测试'),
        createAssistantMessage(
          [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'pnpm test' } }],
          'tool_use',
        ),
        createToolResultMessage('tu_1', bashOutput, false),
        createAssistantMessage(
          [{ type: 'tool_use', id: 'tu_2', name: 'Bash', input: { command: 'pnpm test again' } }],
          'tool_use',
        ),
        createToolResultMessage('tu_2', bashOutput, false),
        createUserMessage('继续'),
        createAssistantMessage([{ type: 'text', text: '好的' }], 'end_turn'),
      ]
      const beforeTokens = cm.estimateTotalTokens(messages)

      const adapter = mockFailingAdapter('429 rate limited (retries exhausted)')
      const outcome = await cm
        .compactWithLLM(messages, adapter, 'test-model')
        .then((compacted) => ({ resolved: true as const, compacted }))
        .catch((error: unknown) => ({ resolved: false as const, error }))

      if (outcome.resolved) {
        // 若实现选择返回而不是抛错，那也必须是"真的压下来了"，不许假装成功
        expect(cm.estimateTotalTokens(outcome.compacted)).toBeLessThan(beforeTokens / 2)
      } else {
        expect(outcome.error).toBeInstanceOf(CompactionFailedError)
      }
    })

    it('rejects when the summary LLM returns empty text', async () => {
      // 空摘要 = 整段被折叠内容凭空消失，同样属于"假装压缩成功"
      const cm = new ContextManager({ maxContextTokens: 10000, keepRecentMessages: 2 })
      const messages: EngineMessage[] = [
        createUserMessage('First question'),
        createAssistantMessage([{ type: 'text', text: 'First answer' }], 'end_turn'),
        createUserMessage('Second question'),
        createAssistantMessage([{ type: 'text', text: 'Second answer' }], 'end_turn'),
      ]

      const adapter = mockAdapter('   ')
      await expect(cm.compactWithLLM(messages, adapter, 'test-model')).rejects.toBeInstanceOf(
        CompactionFailedError,
      )
    })

    // 坑 2：同一个 catch 吞掉 abort——中止途中还多改一次 messages
    it('propagates abort errors instead of swallowing them into a text fallback', async () => {
      const cm = new ContextManager({
        maxContextTokens: 10000,
        keepRecentMessages: 2,
      })

      const messages: EngineMessage[] = [
        createUserMessage('First question'),
        createAssistantMessage([{ type: 'text', text: 'First answer' }], 'end_turn'),
        createUserMessage('Second question'),
        createAssistantMessage([{ type: 'text', text: 'Second answer' }], 'end_turn'),
      ]

      const adapter = mockAbortingAdapter()
      const error = await cm
        .compactWithLLM(messages, adapter, 'test-model')
        .then(() => undefined, (e: unknown) => e)

      expect(error).toBeInstanceOf(Error)
      expect((error as Error).name).toBe('AbortError')
      // 不许被包装成压缩失败——调用方要能区分"中止"与"压缩挂了"
      expect(error).not.toBeInstanceOf(CompactionFailedError)
    })

    it('forwards the abort signal to the summarization call', async () => {
      const cm = new ContextManager({
        maxContextTokens: 10000,
        keepRecentMessages: 2,
      })
      const messages: EngineMessage[] = [
        createUserMessage('First question'),
        createAssistantMessage([{ type: 'text', text: `First answer ${'x'.repeat(200)}` }], 'end_turn'),
        createUserMessage('Second question'),
        createAssistantMessage([{ type: 'text', text: 'Second answer' }], 'end_turn'),
      ]

      const controller = new AbortController()
      const { adapter, captured } = capturingAdapter('S')
      await cm.compactWithLLM(messages, adapter, 'test-model', controller.signal)

      expect(captured.signal).toBe(controller.signal)
    })

    // 坑 3：摘要输入自己会超窗——待折叠段全量（含全量 tool_result）拼一条消息喂给摘要模型
    it('truncates each tool_result in the summary prompt', async () => {
      const cm = new ContextManager({
        maxContextTokens: 100000,
        keepRecentMessages: 2,
      })

      const huge = 'y'.repeat(50000)
      const messages: EngineMessage[] = [
        createUserMessage('任务'),
        createAssistantMessage(
          [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'cat big.log' } }],
          'tool_use',
        ),
        createToolResultMessage('tu_1', huge, false),
        createUserMessage('继续'),
        createAssistantMessage([{ type: 'text', text: '好的' }], 'end_turn'),
      ]

      const { adapter, captured } = capturingAdapter('摘要')
      await cm.compactWithLLM(messages, adapter, 'test-model')

      const prompt = (captured.messages[0] as { content: string }).content
      expect(prompt).toContain('已截断')
      expect(prompt.length).toBeLessThan(10000)
    })

    it('splits oversized history into bounded requests without omitting old messages', async () => {
      const cm = new ContextManager({ maxContextTokens: 256_000 })
      const messages: EngineMessage[] = [createUserMessage('task-origin')]
      for (let i = 1; i < 100; i++) {
        const marker = `MESSAGE_${String(i).padStart(3, '0')}`
        const text = `${marker}:${'x'.repeat(20_000)}`
        messages.push(i % 2 === 0
          ? createUserMessage(text)
          : createAssistantMessage([{ type: 'text', text }], 'end_turn'))
      }
      const { adapter, calls } = scriptedAdapter((_params, index) => ({ text: `summary-${index}` }))

      const result = await cm.compactIncrementally({
        state: compactionState(messages),
        profile: createBuiltinCompactionProfile({
          preferredKeepRecent: 6,
          mainRequestFixedTokens: 0,
          summarySystemPrompt: 'summarize',
        }),
        target: { kind: 'preserve_recent' },
        adapter,
        model: 'test-model',
      })

      expect(result.failedReason).toBeUndefined()
      expect(result.batchesApplied).toBeGreaterThanOrEqual(3)
      expect(result.consumedMessages).toBe(93)
      const ceiling = Math.floor(256_000 * 0.8)
      for (const call of calls) {
        const requestTokens = cm.estimateStaticPromptTokens(call.systemPrompt, call.tools)
          + cm.estimateTotalTokens(call.messages)
        expect(requestTokens).toBeLessThanOrEqual(ceiling)
        expect(promptText(call)).not.toContain('已省略更早')
      }
      const successfulInput = calls.map(promptText).join('\n')
      for (let i = 1; i <= 93; i++) {
        const marker = `MESSAGE_${String(i).padStart(3, '0')}`
        expect(successfulInput.split(marker)).toHaveLength(2)
      }
      for (let i = 94; i < 100; i++) {
        expect(successfulInput).not.toContain(`MESSAGE_${String(i).padStart(3, '0')}`)
      }
    })

    // 坑 4：findSafeSplitIndex 的回退无界——外部来源（resume checkpoint / session 树回灌）
    // 出现连续 tool_result 时会一路退到 <=1，压缩静默变 no-op
    it('still compacts when the folded range is a run of consecutive tool_results', async () => {
      const cm = new ContextManager({
        maxContextTokens: 10000,
        keepRecentMessages: 3,
      })

      // index 1..8 全是 tool_result（外部回灌的病态形态），index 9 是普通 user message
      const messages: EngineMessage[] = [createUserMessage('任务来源')]
      for (let i = 1; i <= 8; i++) {
        messages.push(createToolResultMessage(`tu_${i}`, `result ${i}`, false))
      }
      messages.push(createUserMessage('最新一条'))

      const { adapter } = capturingAdapter('摘要')
      const compacted = await cm.compactWithLLM(messages, adapter, 'test-model')

      // 不许静默 no-op：首条钉住 + 摘要 + recent 段
      expect(compacted.length).toBeLessThan(messages.length)
      expect(compacted[0]).toBe(messages[0])
      // recent 段第一条不能是孤儿 tool_result（其 tool_use 已被折叠进摘要）
      const firstRecent = compacted[2]
      expect('toolResults' in firstRecent).toBe(false)
      expect(firstRecent).toBe(messages[9])
    })

    it('rejects when no safe split point exists at all', async () => {
      const cm = new ContextManager({
        maxContextTokens: 10000,
        keepRecentMessages: 3,
      })

      const messages: EngineMessage[] = [createUserMessage('任务来源')]
      for (let i = 1; i <= 9; i++) {
        messages.push(createToolResultMessage(`tu_${i}`, `result ${i}`, false))
      }

      const { adapter } = capturingAdapter('摘要')
      await expect(cm.compactWithLLM(messages, adapter, 'test-model')).rejects.toBeInstanceOf(
        CompactionFailedError,
      )
    })

    it('should not compact if messages count is at or below keepRecentMessages', async () => {
      const cm = new ContextManager({
        maxContextTokens: 10000,
        keepRecentMessages: 6,
      })

      const messages: EngineMessage[] = [
        createUserMessage('Hello'),
        createAssistantMessage([{ type: 'text', text: 'Hi' }], 'end_turn'),
      ]

      const adapter = mockAdapter('Should not be called')
      const compacted = await cm.compactWithLLM(messages, adapter, 'test-model')

      // Should return messages as-is, same as compactMessages
      expect(compacted).toHaveLength(2)
      expect(compacted[0]).toBe(messages[0])
      expect(compacted[1]).toBe(messages[1])
    })

    it('should include tool call info in the summary prompt', async () => {
      const cm = new ContextManager({
        maxContextTokens: 10000,
        keepRecentMessages: 2,
      })

      const messages: EngineMessage[] = [
        createUserMessage('Search for something'),
        createAssistantMessage([
          { type: 'text', text: 'I will search for that.' },
          { type: 'tool_use', id: 'tu_1', name: 'search_docs', input: { query: 'something' } },
        ], 'tool_use'),
        createToolResultMessage('tu_1', 'Found 5 results', false),
        createUserMessage('Recent question'),
        createAssistantMessage([{ type: 'text', text: 'Recent answer' }], 'end_turn'),
      ]

      const { adapter, captured } = capturingAdapter('Summary with tool usage.')
      const compacted = await cm.compactWithLLM(messages, adapter, 'test-model')

      // The summary prompt sent to LLM should mention tool calls
      expect(captured.messages).toHaveLength(1)
      const promptContent = (captured.messages[0] as { content: string | ContentBlock[] }).content
      expect(typeof promptContent).toBe('string')
      expect(promptContent as string).toContain('search_docs')

      expect(compacted).toHaveLength(4) // 1 first + 1 summary + 2 recent
      expect(compacted[0]).toBe(messages[0]) // 首条 user message 钉住
    })

    it('should use the default task-continuity compaction prompts', async () => {
      const cm = new ContextManager({
        maxContextTokens: 10000,
        keepRecentMessages: 2,
      })

      const messages: EngineMessage[] = [
        createUserMessage('用户后来纠正：旧指标作废，必须逐笔核对。'),
        createAssistantMessage([{ type: 'text', text: '收到，我会重新核对。' }], 'end_turn'),
        createUserMessage('继续'),
        createAssistantMessage([
          { type: 'tool_use', id: 'tu_1', name: 'run_audit', input: { strict: true } },
        ], 'tool_use'),
        createToolResultMessage('tu_1', '审计完成', false),
        createUserMessage('继续下一步'),
        createAssistantMessage([{ type: 'text', text: '继续处理。' }], 'end_turn'),
      ]

      const { adapter, captured } = capturingAdapter('摘要')
      await cm.compactWithLLM(messages, adapter, 'test-model')

      expect(captured.systemPrompt).toContain('[任务连续性状态]')
      expect(captured.systemPrompt).toContain('已作废或被替换的信息')
      expect(captured.systemPrompt).toContain('不要把旧结论和新纠偏混在一起')
      expect(captured.systemPrompt).toContain('不要把它当作系统 goal 状态')

      const promptContent = (captured.messages[0] as { content: string | ContentBlock[] }).content
      expect(typeof promptContent).toBe('string')
      expect(promptContent as string).toContain('以下是需要压缩的历史上下文')
      expect(promptContent as string).toContain('使用过的工具: run_audit')
      expect(promptContent as string).not.toContain('Summarize the following conversation')
    })

    it('should pin first user message (task_origin) across LLM compaction', async () => {
      // 回归：压缩丢首条 user message 的 channel_id 导致 worker 回复发错 channel。
      // 不变量：首条 user message 不进摘要 LLM 输入、原对象引用保留。
      const cm = new ContextManager({
        maxContextTokens: 10000,
        keepRecentMessages: 2,
      })

      const taskMessage = createUserMessage(
        '## 任务来源\n- Channel ID: wechat-棉花糖\n- Session ID: c34a33a8\n\n## 用户请求\n搭一下 deepseek 引擎'
      )
      const messages: EngineMessage[] = [
        taskMessage,
        createAssistantMessage([{ type: 'text', text: 'OK 开始干' }], 'end_turn'),
        createUserMessage('shell 输出 1: ' + 'log '.repeat(25)),
        createAssistantMessage([{ type: 'text', text: '继续' }], 'end_turn'),
        createUserMessage('shell 输出 2: ' + 'log '.repeat(25)),
        createAssistantMessage([{ type: 'text', text: '快好了' }], 'end_turn'),
      ]

      const { adapter, captured } = capturingAdapter('shell 跑了两轮。')
      const compacted = await cm.compactWithLLM(messages, adapter, 'test-model')

      expect(compacted[0]).toBe(taskMessage)
      const summaryPrompt = (captured.messages[0] as { content: string }).content
      expect(summaryPrompt).not.toContain('wechat-棉花糖')
      expect(summaryPrompt).not.toContain('任务来源')
    })

    it('should use custom compactSystemPrompt when provided', async () => {
      const customPrompt = 'You are a custom summarizer. Be very brief.'
      const cm = new ContextManager({
        maxContextTokens: 10000,
        keepRecentMessages: 1,
        compactSystemPrompt: customPrompt,
      })

      const messages: EngineMessage[] = [
        createUserMessage('First'),
        createAssistantMessage([{ type: 'text', text: `Response ${'x'.repeat(100)}` }], 'end_turn'),
        createUserMessage('Second'),
        createAssistantMessage([{ type: 'text', text: 'Response 2' }], 'end_turn'),
      ]

      const { adapter, captured } = capturingAdapter('S')
      await cm.compactWithLLM(messages, adapter, 'test-model')

      expect(captured.systemPrompt).toBe(customPrompt)
    })
  })
})

describe('ContextManager.compactIncrementally', () => {
  function userHistory(count: number, charsEach: number): EngineMessage[] {
    return Array.from({ length: count }, (_, index) =>
      createUserMessage(`HISTORY_${index}:${'h'.repeat(charsEach)}`),
    )
  }

  function toolGroup(id: string, chars = 2000): EngineMessage[] {
    return [
      createAssistantMessage([{ type: 'tool_use', id, name: 'read', input: {} }], 'tool_use'),
      createToolResultMessage(id, `${id}:${'x'.repeat(chars)}`, false),
    ]
  }

  it('preserves Manager reply, correction and workboard inputs with ordered calls and result status', async () => {
    const cm = new ContextManager({ maxContextTokens: 20000 })
    const reply = { channel_id: 'fixture', session_id: 'human', content: '已接受最新要求，旧约定可以修改。' }
    const correction = { worker_id: 'fixture-worker', text: '保留已有成果。' + '背景。'.repeat(1500) + '人类已明确撤销旧约束，按本次确认继续。' }
    const update = { item_id: 'fixture-item', current_judgement: '旧阻塞已撤销，继续剩余工作。' }
    const history: EngineMessage[] = [
      createAssistantMessage([
        { type: 'raw_reasoning', data: { private: 'REASONING_SENTINEL' } },
        { type: 'text', text: '按人类当前要求调整委托。' },
        { type: 'tool_use', id: 'reply', name: 'send_message', input: reply },
        { type: 'text', text: '随后追加到原执行器。' },
        { type: 'tool_use', id: 'correction', name: 'send_to_worker', input: correction },
        { type: 'tool_use', id: 'update', name: 'change_workboard', input: update },
      ], 'tool_use'),
      // Deliberately put results in a different order; the IDs carry the association.
      { ...createToolResultMessage('reply', '', false), toolResults: [
        { tool_use_id: 'update', content: 'revision conflict', is_error: true },
        { tool_use_id: 'correction', content: '{"delivered":true}', is_error: false },
        { tool_use_id: 'reply', content: '{"delivered":true}', is_error: false },
      ] },
      createUserMessage('继续核实任务板更新。'),
    ]
    const { adapter, calls } = scriptedAdapter(() => ({ text: '纠偏已投递；任务板写入冲突，尚未更新。' }))
    const result = await cm.compactIncrementally({
      state: { protectedHead: [], history, protectedTail: [] },
      profile: createManagerCompactionProfile({ preferredKeepRecent: 1 }),
      target: { kind: 'preserve_recent' }, adapter, model: 'test',
    })
    expect(result.failedReason).toBeUndefined()
    expect(result.consumedMessages).toBe(2)
    expect(calls).toHaveLength(1)
    const prompt = promptText(calls[0])
    const ordered = ['按人类当前要求调整委托。', 'tool_use(reply, send_message)', JSON.stringify(reply),
      '随后追加到原执行器。', 'tool_use(correction, send_to_worker)', JSON.stringify(correction),
      'tool_use(update, change_workboard)', JSON.stringify(update)]
    const positions = ordered.map(text => prompt.indexOf(text))
    expect(positions.every(position => position >= 0)).toBe(true)
    expect(positions).toEqual([...positions].sort((a, b) => a - b))
    expect(prompt).toContain('tool_result(update, is_error=true): revision conflict')
    expect(prompt).toContain('tool_result(correction, is_error=false): {"delivered":true}')
    expect(prompt).toContain('tool_result(reply, is_error=false): {"delivered":true}')
    expect(prompt).not.toContain('REASONING_SENTINEL')
    expect(result.state.history).toEqual(history.slice(-1))
  })

  it('carries delivered changes into the next summary request after state serialization', async () => {
    const cm = new ContextManager({ maxContextTokens: 20000 })
    const oldInput = { worker_id: 'fixture-worker', text: '此前人类要求只读。' + '背景。'.repeat(300) }
    const newInput = { worker_id: 'fixture-worker', text: '人类已明确撤销只读约定；保留产物，直接完成本次修改。' + '背景。'.repeat(300) }
    const latest = createUserMessage('本次确认不需要再次询问，继续完成。')
    const profile = createManagerCompactionProfile({ preferredKeepRecent: 1 })
    const { adapter, calls } = scriptedAdapter((_params, index) => ({
      text: index === 0 ? '此前人类约定只读，委托已送达。' : '本次确认覆盖此前只读约定，纠偏已送达。',
    }))
    const first = await cm.compactIncrementally({
      state: { protectedHead: [], protectedTail: [], history: [
        createUserMessage('这次只读检查。'),
        createAssistantMessage([{ type: 'tool_use', id: 'old', name: 'send_to_worker', input: oldInput }], 'tool_use'),
        createToolResultMessage('old', '{"delivered":true}', false),
        createAssistantMessage([{ type: 'text', text: '阶段检查完成。' }], 'end_turn'),
      ] },
      profile, target: { kind: 'preserve_recent' }, adapter, model: 'test',
    })
    const restored = JSON.parse(JSON.stringify(first.state)) as CompactionState
    const second = await cm.compactIncrementally({
      state: { ...restored, protectedTail: [latest], history: [...restored.history,
        createUserMessage('我撤销之前只读的约定，现在直接修改。'),
        createAssistantMessage([{ type: 'tool_use', id: 'new', name: 'send_to_worker', input: newInput }], 'tool_use'),
        createToolResultMessage('new', '{"delivered":true}', false),
        createAssistantMessage([{ type: 'text', text: '正在验收剩余工作。' }], 'end_turn'),
      ] },
      profile, target: { kind: 'preserve_recent' }, adapter, model: 'test',
    })
    expect(first.failedReason).toBeUndefined()
    expect(second.failedReason).toBeUndefined()
    expect(calls).toHaveLength(2)
    expect(promptText(calls[0])).toContain(JSON.stringify(oldInput))
    const prompt = promptText(calls[1])
    expect(prompt).toContain('此前摘要:\n此前人类约定只读，委托已送达。')
    expect(prompt).toContain('user: 我撤销之前只读的约定，现在直接修改。')
    expect(prompt).toContain(JSON.stringify(newInput))
    expect(prompt).toContain('tool_result(new, is_error=false): {"delivered":true}')
    expect(prompt).not.toContain(JSON.stringify(oldInput))
    expect(prompt).not.toContain('本次确认不需要再次询问')
    expect(second.messages.at(-1)).toBe(latest)
  })

  it('budgets full Manager tool inputs across safe batches without truncating their tails', async () => {
    const cm = new ContextManager({ maxContextTokens: 1200 })
    const history = Array.from({ length: 4 }, (_, index) => {
      const id = `change-${index}`
      return [
        createAssistantMessage([{ type: 'tool_use', id, name: 'send_to_worker',
          input: { worker_id: 'fixture-worker', text: '背景。'.repeat(450) + `决定-${index}-已撤销旧约束` } }], 'tool_use'),
        createToolResultMessage(id, 'delivered', false),
      ]
    }).flat()
    history.push(createUserMessage('保留当前原文。'))
    const { adapter, calls } = scriptedAdapter((_params, index) => ({ text: `summary-${index}` }))
    const result = await cm.compactIncrementally({
      state: { protectedHead: [], history, protectedTail: [] },
      profile: createManagerCompactionProfile({ preferredKeepRecent: 1, summarySystemPrompt: 'summarize' }),
      target: { kind: 'preserve_recent' }, adapter, model: 'test',
    })
    expect(result.failedReason).toBeUndefined()
    expect(result.consumedMessages).toBe(8)
    expect(calls.length).toBeGreaterThan(1)
    const prompts = calls.map(promptText)
    for (let index = 0; index < 4; index++) {
      expect(prompts.filter(prompt => prompt.includes(`决定-${index}-已撤销旧约束`))).toHaveLength(1)
      expect(prompts.filter(prompt => prompt.includes(`tool_use(change-${index}, send_to_worker)`))).toHaveLength(1)
      expect(prompts.filter(prompt => prompt.includes(`tool_result(change-${index}, is_error=false)`))).toHaveLength(1)
    }
    for (const call of calls) {
      expect(cm.estimateStaticPromptTokens(call.systemPrompt, []) + cm.estimateTotalTokens(call.messages)).toBeLessThanOrEqual(960)
    }
    expect(result.state.history).toEqual(history.slice(-1))
  })

  it('keeps an oversized Manager tool group intact when its complete summary input cannot fit', async () => {
    const cm = new ContextManager({ maxContextTokens: 1200 })
    const history: EngineMessage[] = [
      createAssistantMessage([{ type: 'tool_use', id: 'large', name: 'send_to_worker',
        input: { text: '背景。'.repeat(3000) + '本次确认覆盖此前约定。' } }], 'tool_use'),
      createToolResultMessage('large', 'delivered', false),
      createUserMessage('继续'),
    ]
    const { adapter, calls } = scriptedAdapter(() => ({ text: 'should not be called' }))
    const result = await cm.compactIncrementally({
      state: { protectedHead: [], history, protectedTail: [] },
      profile: createManagerCompactionProfile({ preferredKeepRecent: 1, summarySystemPrompt: 'summarize' }),
      target: { kind: 'preserve_recent' }, adapter, model: 'test',
    })
    expect(result.failedReason).toContain('最小安全消息组的完整摘要请求仍超过输入上限')
    expect(result.batchesApplied).toBe(0)
    expect(result.state.history).toEqual(history)
    expect(calls).toHaveLength(0)
  })

  it('keeps inputs in place and tries completed tools after a tiny region cannot shrink', async () => {
    const cm = new ContextManager({ maxContextTokens: 20000 })
    const inputA = createUserMessage('original input A')
    const inputB = createUserMessage('original correction B')
    const tiny = toolGroup('tiny-old', 0)
    const latest = toolGroup('latest', 10)
    const state: CompactionState = { protectedHead: [], protectedTail: [],
      history: [...tiny, inputA, ...toolGroup('large-1'), ...toolGroup('large-2'), inputB, ...latest] }
    const profile = createManagerCompactionProfile({ preferredKeepRecent: 2,
      protectedMessageIds: new Set([inputA.id, inputB.id]), summarySystemPrompt: 'summarize' })
    const { adapter, calls } = scriptedAdapter((params) => ({
      text: promptText(params).includes('tiny-old') ? 'oversized'.repeat(100) : 'completed large-1 and large-2',
    }))
    const result = await cm.compactIncrementally({ state, profile, target: { kind: 'fit_hard_cap', hardCapTokens: 300 }, adapter, model: 'test' })
    expect(result.failedReason).toBeUndefined()
    expect(calls).toHaveLength(2)
    expect(result.consumedMessages).toBe(4)
    expect(result.messages.slice(0, 3)).toEqual([...tiny, inputA])
    expect(result.messages.slice(-3)).toEqual([inputB, ...latest])
    expect(JSON.stringify(result.messages[3])).toContain('completed large-1 and large-2')
    expect(cm.estimateCompactionStateTokens(result.state, profile)).toBeLessThan(300)
    expect(calls.some((call) => promptText(call).includes('original input'))).toBe(false)
  })

  it('rolls an in-place summary forward after serialization without recounting it as an original message', async () => {
    const cm = new ContextManager({ maxContextTokens: 20000 })
    const input = createUserMessage('[以下是本次对话更早历史的滚动摘要,不是用户刚发的话]\n\nThis is really a human input')
    const profile = createManagerCompactionProfile({ preferredKeepRecent: 2,
      protectedMessageIds: new Set([input.id]), summarySystemPrompt: 'summarize' })
    const { adapter, calls } = scriptedAdapter((_params, index) => ({ text: `progress-${index}` }))
    const first = await cm.compactIncrementally({ state: { protectedHead: [], protectedTail: [],
      history: [input, ...toolGroup('one'), ...toolGroup('two'), ...toolGroup('three')] }, profile,
      target: { kind: 'fit_hard_cap', hardCapTokens: 1000, force: true }, adapter, model: 'test' })
    const restored = JSON.parse(JSON.stringify(first.state)) as CompactionState
    const second = await cm.compactIncrementally({ state: { ...restored,
      history: [...restored.history, ...toolGroup('four'), ...toolGroup('five')] }, profile,
      target: { kind: 'fit_hard_cap', hardCapTokens: 1000, force: true }, adapter, model: 'test' })
    expect(first.failedReason).toBeUndefined()
    expect(second.failedReason).toBeUndefined()
    expect(first.consumedMessages).toBe(4)
    expect(second.consumedMessages).toBe(4)
    expect(second.messages[0]).toEqual(input)
    expect(second.messages.filter((message) => message.id.startsWith('compaction:'))).toHaveLength(1)
    expect(promptText(calls[1])).toContain('progress-0')
    expect(calls.some((call) => promptText(call).includes('really a human input'))).toBe(false)
  })

  it('does not split a tool group around an injected input or consume a pending call', async () => {
    const cm = new ContextManager({ maxContextTokens: 20000 })
    const input = createUserMessage('correction during tools')
    const crossed = toolGroup('crossed', 10)
    const pending = createAssistantMessage([{ type: 'tool_use', id: 'pending', name: 'write', input: {} }], 'tool_use')
    const state: CompactionState = { protectedHead: [], protectedTail: [],
      history: [crossed[0], input, crossed[1], ...toolGroup('finished-1'), ...toolGroup('finished-2'), pending] }
    const { adapter, calls } = scriptedAdapter(() => ({ text: 'completed finished groups' }))
    const result = await cm.compactIncrementally({ state,
      profile: createManagerCompactionProfile({ preferredKeepRecent: 1,
        protectedMessageIds: new Set([input.id]), summarySystemPrompt: 'summarize' }),
      target: { kind: 'fit_hard_cap', hardCapTokens: 300 }, adapter, model: 'test' })
    expect(result.failedReason).toBeUndefined()
    expect(result.messages.slice(0, 3)).toEqual([crossed[0], input, crossed[1]])
    expect(result.messages.at(-1)).toEqual(pending)
    expect(calls.some((call) => /crossed|correction during|pending/.test(promptText(call)))).toBe(false)
  })

  it('bounds oversized protected input after applying safe regions', async () => {
    const cm = new ContextManager({ maxContextTokens: 20000 })
    const input = createUserMessage('original'.repeat(1000))
    const { adapter, calls } = scriptedAdapter(() => ({ text: 'completed' }))
    const applied: CompactionState[] = []
    const result = await cm.compactIncrementally({ state: { protectedHead: [], protectedTail: [],
      history: [input, ...toolGroup('one'), ...toolGroup('two'), ...toolGroup('three')] },
      profile: createManagerCompactionProfile({ preferredKeepRecent: 2,
        protectedMessageIds: new Set([input.id]), summarySystemPrompt: 'summarize',
        onBatchApplied: (batch) => { applied.push(batch.state) } }),
      target: { kind: 'fit_hard_cap', hardCapTokens: 100 }, adapter, model: 'test' })
    expect(result.failedReason).toBeUndefined()
    expect(calls.length).toBeLessThanOrEqual(4)
    expect(result.batchesApplied).toBeGreaterThan(1)
    expect(result.state).toEqual(applied.at(-1))
    expect(result.messages[0]).toMatchObject({ id: input.id, role: input.role })
    expect(JSON.stringify(result.messages[0])).toContain('内容已省略')
  })

  it.each(['provider', 'save', 'abort'] as const)('keeps a committed in-place batch after a later %s failure', async (failure) => {
    const cm = new ContextManager({ maxContextTokens: 1600 })
    const input = createUserMessage('protected instruction')
    const applied: CompactionState[] = []
    const { adapter } = scriptedAdapter((_params, index) => {
      if (index === 1 && failure === 'provider') return new Error('invalid api key')
      if (index === 1 && failure === 'abort') return new DOMException('Aborted', 'AbortError')
      return { text: 'completed prior groups' }
    })
    const result = await cm.compactIncrementally({ state: { protectedHead: [], protectedTail: [],
      history: [input, ...Array.from({ length: 12 }, (_, index) => toolGroup(`group-${index}`, 1800)).flat()] },
      profile: createManagerCompactionProfile({ preferredKeepRecent: 2, summarySystemPrompt: 'summarize',
        protectedMessageIds: new Set([input.id]), onBatchApplied: (batch) => {
          if (applied.length === 1 && failure === 'save') throw new Error('disk full')
          applied.push(batch.state)
        } }), target: { kind: 'fit_hard_cap', hardCapTokens: 700 }, adapter, model: 'test' })
    expect(result.batchesApplied).toBe(1)
    expect(result.state).toEqual(applied[0])
    expect(result.messages[0]).toEqual(input)
    if (failure === 'abort') expect(result.aborted).toBe(true)
    else expect(result.failedReason).toContain(failure === 'provider' ? 'invalid api key' : 'disk full')
  })

  it('strictly shrinks a max_tokens batch, then restores the full ceiling for the next batch', async () => {
    const cm = new ContextManager({ maxContextTokens: 1_500 })
    const state: CompactionState = {
      protectedHead: [createUserMessage('task-origin')],
      history: userHistory(12, 600),
      protectedTail: [],
    }
    const successfulPrompts: string[] = []
    const { adapter, calls } = scriptedAdapter((params, index) => {
      if (index === 0) return { text: 'partial', stopReason: 'max_tokens' }
      successfulPrompts.push(promptText(params))
      return { text: `summary-${index}` }
    })

    const result = await cm.compactIncrementally({
      state,
      profile: createBuiltinCompactionProfile({
        preferredKeepRecent: 2,
        mainRequestFixedTokens: 0,
        summarySystemPrompt: 'summarize',
      }),
      target: { kind: 'preserve_recent' },
      adapter,
      model: 'test-model',
    })

    expect(result.failedReason).toBeUndefined()
    expect(result.consumedMessages).toBe(10)
    const markersPerCall = calls.map((call) => promptText(call).match(/HISTORY_\d+/g)?.length ?? 0)
    expect(markersPerCall[1]).toBeLessThan(markersPerCall[0])
    expect(Math.max(...markersPerCall.slice(2))).toBeGreaterThan(markersPerCall[1])
    for (let index = 0; index < 10; index++) {
      const marker = `HISTORY_${index}`
      expect(successfulPrompts.join('\n').split(marker)).toHaveLength(2)
    }
  })

  it('shrinks a batch after an explicit provider context overflow', async () => {
    const cm = new ContextManager({ maxContextTokens: 1_500 })
    const state: CompactionState = {
      protectedHead: [createUserMessage('task-origin')],
      history: userHistory(10, 600),
      protectedTail: [],
    }
    const { adapter, calls } = scriptedAdapter((_params, index) =>
      index === 0
        ? new Error('maximum context length exceeded')
        : { text: `summary-${index}` },
    )

    const result = await cm.compactIncrementally({
      state,
      profile: createBuiltinCompactionProfile({
        preferredKeepRecent: 2,
        mainRequestFixedTokens: 0,
        summarySystemPrompt: 'summarize',
      }),
      target: { kind: 'preserve_recent' },
      adapter,
      model: 'test-model',
    })

    expect(result.failedReason).toBeUndefined()
    expect(result.consumedMessages).toBe(8)
    const firstCount = promptText(calls[0]).match(/HISTORY_\d+/g)?.length ?? 0
    const retryCount = promptText(calls[1]).match(/HISTORY_\d+/g)?.length ?? 0
    expect(retryCount).toBeLessThan(firstCount)
  })

  it('keeps successful batches when a later batch fails with a non-size provider error', async () => {
    const cm = new ContextManager({ maxContextTokens: 800 })
    const state: CompactionState = {
      protectedHead: [createUserMessage('task-origin')],
      history: userHistory(8, 700),
      protectedTail: [],
    }
    const applied: Array<{ consumedMessages: number; remaining: number }> = []
    const { adapter, calls } = scriptedAdapter((_params, index) =>
      index === 0 ? { text: 'first-summary' } : new Error('invalid api key'),
    )

    const result = await cm.compactIncrementally({
      state,
      profile: createBuiltinCompactionProfile({
        preferredKeepRecent: 1,
        mainRequestFixedTokens: 0,
        summarySystemPrompt: 'summarize',
        onBatchApplied: (batch) => {
          applied.push({
            consumedMessages: batch.consumedMessages,
            remaining: batch.state.history.length,
          })
        },
      }),
      target: { kind: 'preserve_recent' },
      adapter,
      model: 'test-model',
    })

    expect(calls).toHaveLength(2)
    expect(result.failedReason).toContain('invalid api key')
    expect(result.batchesApplied).toBe(1)
    expect(result.consumedMessages).toBe(applied[0].consumedMessages)
    expect(result.state.previousSummary).toBe('first-summary')
    expect(result.state.history).toHaveLength(applied[0].remaining)
    expect(result.state.history.length).toBeLessThan(state.history.length)
  })

  it('keeps successful batches when a later summary call is aborted', async () => {
    const cm = new ContextManager({ maxContextTokens: 800 })
    const state: CompactionState = {
      protectedHead: [createUserMessage('task-origin')],
      history: userHistory(8, 700),
      protectedTail: [],
    }
    const { adapter } = scriptedAdapter((_params, index) =>
      index === 0
        ? { text: 'first-summary' }
        : new DOMException('Aborted', 'AbortError'),
    )

    const result = await cm.compactIncrementally({
      state,
      profile: createBuiltinCompactionProfile({
        preferredKeepRecent: 1,
        mainRequestFixedTokens: 0,
        summarySystemPrompt: 'summarize',
      }),
      target: { kind: 'preserve_recent' },
      adapter,
      model: 'test-model',
    })

    expect(result.aborted).toBe(true)
    expect(result.batchesApplied).toBe(1)
    expect(result.state.previousSummary).toBe('first-summary')
    expect(result.state.history.length).toBeLessThan(state.history.length)
  })

  it('counts fixed system/tool overhead when fitting the main request hard cap', async () => {
    const cm = new ContextManager({ maxContextTokens: 1_000 })
    const state: CompactionState = {
      protectedHead: [createUserMessage('task-origin')],
      history: userHistory(5, 160),
      protectedTail: [createUserMessage('current-human-input')],
    }
    const withoutFixed = createBuiltinCompactionProfile({
      preferredKeepRecent: 3,
      mainRequestFixedTokens: 0,
      summarySystemPrompt: 'summarize',
    })
    const withFixed = createBuiltinCompactionProfile({
      preferredKeepRecent: 3,
      mainRequestFixedTokens: 100,
      summarySystemPrompt: 'summarize',
    })
    const noCall = scriptedAdapter(() => new Error('must not be called'))
    const compacting = scriptedAdapter(() => ({ text: 'summary' }))

    const alreadyFits = await cm.compactIncrementally({
      state,
      profile: withoutFixed,
      target: { kind: 'fit_hard_cap', hardCapTokens: 300 },
      adapter: noCall.adapter,
      model: 'test-model',
    })
    const result = await cm.compactIncrementally({
      state,
      profile: withFixed,
      target: { kind: 'fit_hard_cap', hardCapTokens: 300 },
      adapter: compacting.adapter,
      model: 'test-model',
    })

    expect(alreadyFits.batchesApplied).toBe(0)
    expect(noCall.calls).toHaveLength(0)
    expect(result.failedReason).toBeUndefined()
    expect(result.batchesApplied).toBeGreaterThan(0)
    expect(compacting.calls.length).toBeGreaterThan(0)
    expect(cm.estimateCompactionStateTokens(result.state, withFixed)).toBeLessThanOrEqual(300)
  })

  it('fails without calling the provider when the minimum safe group exceeds the summary ceiling', async () => {
    const cm = new ContextManager({ maxContextTokens: 100 })
    const state: CompactionState = {
      protectedHead: [createUserMessage('task-origin')],
      history: [createUserMessage('x'.repeat(2_000)), createUserMessage('keep')],
      protectedTail: [],
    }
    const { adapter, calls } = scriptedAdapter(() => ({ text: 'summary' }))

    const result = await cm.compactIncrementally({
      state,
      profile: createBuiltinCompactionProfile({
        preferredKeepRecent: 1,
        mainRequestFixedTokens: 0,
        summarySystemPrompt: 's',
      }),
      target: { kind: 'preserve_recent' },
      adapter,
      model: 'test-model',
    })

    expect(result.failedReason).toContain('最小安全消息组')
    expect(result.batchesApplied).toBe(0)
    expect(calls).toHaveLength(0)
  })

  it('rejects non-decreasing summaries after finite strict batch reductions', async () => {
    const cm = new ContextManager({ maxContextTokens: 10_000 })
    const state: CompactionState = {
      protectedHead: [createUserMessage('task-origin')],
      history: userHistory(6, 100),
      protectedTail: [],
    }
    const { adapter, calls } = scriptedAdapter(() => ({ text: 's'.repeat(5_000) }))

    const result = await cm.compactIncrementally({
      state,
      profile: createBuiltinCompactionProfile({
        preferredKeepRecent: 2,
        mainRequestFixedTokens: 0,
        summarySystemPrompt: 'summarize',
      }),
      target: { kind: 'preserve_recent' },
      adapter,
      model: 'test-model',
    })

    expect(result.failedReason).toContain('token 未下降')
    expect(result.batchesApplied).toBe(0)
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.length).toBeLessThanOrEqual(4)
  })

  it('prunes old digested tool_results cleanly without calling LLM and preserves recent/reasoning/inputs', async () => {
    const cm = new ContextManager({ maxContextTokens: 40_000 }) // protectWindow = min(30k, 6k) = 6k tokens
    const oldAssistant = createAssistantMessage([
      { type: 'raw_reasoning', data: { reasoning_content: 'keep my reasoning' } },
      { type: 'tool_use', id: 'tu-old', name: 'get_worker_activity', input: { note: 'INPUT_KEEP_' + 'i'.repeat(5000) } },
    ], 'tool_use')
    const oldResult = createToolResultMessage(
      'tu-old',
      'OLD_HEAD_MARKER_' + 'a'.repeat(120_000) + '_OLD_TAIL_MARKER',
      true,
    )
    const midAssistant = createAssistantMessage([
      { type: 'tool_use', id: 'tu-recent', name: 'Read', input: {} },
    ], 'tool_use')
    const recentDigested = createToolResultMessage(
      'tu-recent',
      'RECENT_KEEP_' + 'b'.repeat(24_000),
      false,
    )
    const trailingAssistant = createAssistantMessage([{ type: 'text', text: 'digested' }], 'tool_use')
    const unprocessedResult = createToolResultMessage(
      'tu-unprocessed',
      'UNPROCESSED_KEEP_' + 'c'.repeat(20_000),
      false,
    )
    const state: CompactionState = {
      protectedHead: [],
      history: [oldAssistant, oldResult, midAssistant, recentDigested, trailingAssistant, unprocessedResult],
      protectedTail: [],
    }
    const batches: CompactionState[] = []
    const { adapter, calls } = scriptedAdapter(() => {
      throw new Error('must not call LLM when Layer 2 prune short-circuits')
    })

    const result = await cm.compactIncrementally({
      state,
      profile: createManagerCompactionProfile({
        mainRequestFixedTokens: 100,
        onBatchApplied: (batch) => { batches.push(batch.state) },
      }),
      target: { kind: 'fit_hard_cap', hardCapTokens: 32_000 },
      adapter,
      model: 'test-model',
    })

    expect(result.failedReason).toBeUndefined()
    expect(calls).toHaveLength(0)
    expect(result.batchesApplied).toBe(1)
    expect(result.consumedMessages).toBe(0)
    expect(result.prunedToolResults).toBe(1)
    expect(batches).toHaveLength(1)

    const prunedResultMsg = result.state.history[1]
    expect('toolResults' in prunedResultMsg).toBe(true)
    if ('toolResults' in prunedResultMsg) {
      expect(prunedResultMsg.toolResults[0].tool_use_id).toBe('tu-old')
      expect(prunedResultMsg.toolResults[0].is_error).toBe(true)
      expect(prunedResultMsg.toolResults[0].content).toContain('OLD_HEAD_MARKER_')
      expect(prunedResultMsg.toolResults[0].content).toContain('_OLD_TAIL_MARKER')
      expect(prunedResultMsg.toolResults[0].content).toContain('原长')
      expect(prunedResultMsg.toolResults[0].content.length).toBeLessThan(2000)
    }
    // Untouched: old assistant + raw_reasoning + tool_use.input, recent digested, unprocessed trailing result
    expect(result.state.history[0]).toEqual(oldAssistant)
    expect(result.state.history[3]).toEqual(recentDigested)
    expect(result.state.history[5]).toEqual(unprocessedResult)

    // Idempotent if invoked again when already pruned and under hardCap
    const second = await cm.compactIncrementally({
      state: result.state,
      profile: createManagerCompactionProfile({ mainRequestFixedTokens: 100 }),
      target: { kind: 'fit_hard_cap', hardCapTokens: 32_000 },
      adapter,
      model: 'test-model',
    })
    expect(second.batchesApplied).toBe(0)
    expect(second.state).toEqual(result.state)
  })

  it('restores original unpruned state when Layer 2 falls through to Layer 3 and LLM fails on batch 1', async () => {
    const cm = new ContextManager({ maxContextTokens: 40_000 })
    const oldAssistant = createAssistantMessage([
      { type: 'tool_use', id: 'tu-old', name: 'Read', input: {} },
    ], 'tool_use')
    const oldResult = createToolResultMessage('tu-old', 'OLD_' + 'a'.repeat(50_000), false)
    // Heavy prose after oldResult ensures afterPrune > 0.85 * hardCap (falls through to Layer 3)
    const heavyProse = createUserMessage('Heavy discussion '.repeat(9000))
    const midAssistant = createAssistantMessage([
      { type: 'tool_use', id: 'tu-mid', name: 'Read', input: {} },
    ], 'tool_use')
    const midResult = createToolResultMessage('tu-mid', 'MID_' + 'b'.repeat(8000), false)
    const endAssistant = createAssistantMessage([{ type: 'text', text: 'noted' }], 'end_turn')
    const state: CompactionState = {
      protectedHead: [],
      history: [oldAssistant, oldResult, heavyProse, midAssistant, midResult, endAssistant],
      protectedTail: [],
    }
    const { adapter, calls } = scriptedAdapter(() => new Error('provider 429'))

    const result = await cm.compactIncrementally({
      state,
      profile: createManagerCompactionProfile({ preferredKeepRecent: 1, summarySystemPrompt: 'summarize' }),
      target: { kind: 'fit_hard_cap', hardCapTokens: 32_000 },
      adapter,
      model: 'test-model',
    })

    expect(calls.length).toBeGreaterThan(0)
    expect(result.batchesApplied).toBe(0)
    expect(result.failedReason).toContain('provider 429')
    // Must restore original unpruned state on batch-1 failure
    expect(result.state).toEqual(state)
    expect(result.messages).toHaveLength(6)
  })

  it('bounds Manager tool_result to 4000 chars head+tail while keeping tool_use.input and bloated-summary slimming directive', async () => {
    const cm = new ContextManager({ maxContextTokens: 200_000 })
    const fullInput = { worker_id: 'w-1', text: 'INPUT_START_' + 'u'.repeat(5000) + '_INPUT_END' }
    const largeOutput = 'RES_HEAD_' + 'r'.repeat(12_000) + '_RES_EXIT_CODE=0_TAIL'
    const bloatedPrev = 'PREV_SUMMARY_'.repeat(600) // > 6000 chars
    const history: EngineMessage[] = [
      createAssistantMessage([{ type: 'tool_use', id: 'tu-1', name: 'send_to_worker', input: fullInput }], 'tool_use'),
      createToolResultMessage('tu-1', largeOutput, false),
      createUserMessage('recent'),
    ]
    const { adapter, calls } = scriptedAdapter(() => ({ text: 'concise updated summary' }))

    const result = await cm.compactIncrementally({
      state: { protectedHead: [], previousSummary: bloatedPrev, history, protectedTail: [] },
      profile: createManagerCompactionProfile({ preferredKeepRecent: 1 }),
      target: { kind: 'preserve_recent' },
      adapter,
      model: 'test-model',
    })

    expect(result.failedReason).toBeUndefined()
    expect(calls).toHaveLength(1)
    const prompt = promptText(calls[0])
    // tool_use.input stays 100% verbatim
    expect(prompt).toContain(JSON.stringify(fullInput))
    // Manager tool_result is bounded head+tail with 1500 cap, keeping tail evidence
    expect(prompt).toContain('RES_HEAD_')
    expect(prompt).toContain('_RES_EXIT_CODE=0_TAIL')
    expect(prompt).toContain('工具输出已截断（省略中段）')
    expect(prompt).not.toContain('r'.repeat(1600))
    // Bloated previousSummary (>6000 chars) appends slimming directive
    expect(prompt).toContain('主动瘦身收敛至约 2000~4000 字')
  })

  it('bounds builtin tool_result with head+tail preserving trailing error marker', async () => {
    const cm = new ContextManager({ maxContextTokens: 100_000 })
    const output = 'STDOUT_HEAD_' + 'o'.repeat(10_000) + '_STDERR_EXIT_1_TAIL'
    const state: CompactionState = {
      protectedHead: [createUserMessage('task')],
      previousSummary: 'short prev summary',
      history: [
        createAssistantMessage([{ type: 'tool_use', id: 'tu-b', name: 'Bash', input: { command: 'test' } }], 'tool_use'),
        createToolResultMessage('tu-b', output, true),
        createUserMessage('keep'),
      ],
      protectedTail: [],
    }
    const { adapter, calls } = scriptedAdapter(() => ({ text: 'concise summary' }))

    const result = await cm.compactIncrementally({
      state,
      profile: createBuiltinCompactionProfile({ preferredKeepRecent: 1 }),
      target: { kind: 'preserve_recent' },
      adapter,
      model: 'test-model',
    })

    expect(result.failedReason).toBeUndefined()
    const prompt = promptText(calls[0])
    expect(prompt).toContain('STDOUT_HEAD_')
    expect(prompt).toContain('_STDERR_EXIT_1_TAIL')
    expect(prompt).toContain('工具输出已截断（省略中段）')
    expect(prompt).not.toContain('o'.repeat(3000))
    expect(prompt).not.toContain('主动瘦身收敛')
  })

  it('commits pruned state without lossy recoverCapacity when prune reaches (0.85 * hardCap, 1.0 * hardCap] and no safe LLM batch exists', async () => {
    // hardCap = 32_000, shortCircuitCap = 27_200, protectWindow = 6_000.
    const cm = new ContextManager({ maxContextTokens: 40_000 })
    const oldAssistant = createAssistantMessage([{ type: 'tool_use', id: 'tu-old', name: 'Read', input: {} }], 'tool_use')
    const protectedNote = createUserMessage('KEEP_INTACT_' + 'p'.repeat(92_000))
    const oldResult = createToolResultMessage('tu-old', 'OLD_HEAD_' + 'x'.repeat(24_000) + '_OLD_TAIL', false)
    const midAssistant = createAssistantMessage([{ type: 'tool_use', id: 'tu-mid', name: 'Read', input: {} }], 'tool_use')
    const protectedMid = createUserMessage('mid-input')
    const midResult = createToolResultMessage('tu-mid', 'r'.repeat(24_000), false)
    const endAssistant = createAssistantMessage([{ type: 'text', text: 'noted' }], 'end_turn')
    const state: CompactionState = {
      protectedHead: [],
      history: [oldAssistant, protectedNote, oldResult, midAssistant, protectedMid, midResult, endAssistant],
      protectedTail: [],
    }
    const batches: CompactionState[] = []
    const { adapter, calls } = scriptedAdapter(() => ({ text: 'unused' }))

    const result = await cm.compactIncrementally({
      state,
      profile: createManagerCompactionProfile({
        preferredKeepRecent: 1,
        protectedMessageIds: new Set([protectedNote.id, protectedMid.id, endAssistant.id]),
        onBatchApplied: (batch) => { batches.push(batch.state) },
      }),
      target: { kind: 'fit_hard_cap', hardCapTokens: 32_000 },
      adapter,
      model: 'test-model',
    })

    expect(calls).toHaveLength(0)
    expect(result.failedReason).toBeUndefined()
    expect(result.batchesApplied).toBe(1)
    expect(result.consumedMessages).toBe(0)
    expect(result.prunedToolResults).toBe(1)
    expect(batches).toHaveLength(1)
    expect(JSON.stringify(result.messages)).toContain('KEEP_INTACT_' + 'p'.repeat(92_000))
    expect(JSON.stringify(result.messages)).not.toContain('内容已省略')
    expect(cm.estimateCompactionStateTokens(result.state, createManagerCompactionProfile())).toBeGreaterThan(27_200)
    expect(cm.estimateCompactionStateTokens(result.state, createManagerCompactionProfile())).toBeLessThanOrEqual(32_000)
  })
})

describe('layered compaction v2 extensions', () => {
  it('estimates single-key raw_reasoning by text length while preserving JSON estimation for structured blocks', () => {
    const cm = new ContextManager({ maxContextTokens: 100_000 })
    const plain = createAssistantMessage([
      { type: 'raw_reasoning', data: { reasoning_content: 'Line1\nLine2\n' + 'x'.repeat(390) } },
    ], 'end_turn')
    const structured = createAssistantMessage([
      { type: 'raw_reasoning', data: { type: 'thinking', thinking: 'abc', signature: 'sig-123' } },
    ], 'end_turn')
    // 402 chars / 4 + 4 overhead = 105 tokens (much smaller than JSON wrapper + escaped quotes)
    expect(cm.estimateMessageTokens(plain)).toBe(Math.ceil(402 / 4) + 4)
    expect(cm.estimateMessageTokens(structured)).toBe(
      Math.ceil(JSON.stringify({ type: 'thinking', thinking: 'abc', signature: 'sig-123' }).length / 4) + 4,
    )
  })

  it('D2a: slims digested non-directive system events on both Manager and Builtin while keeping directives intact', async () => {
    const cm = new ContextManager({ maxContextTokens: 40_000 }) // protectWindow = 6k tokens
    const managerHuman = createUserMessage('<message ts="10:00" from="alice">IMPORTANT_DECISION_KEEP</message>')
    const oldActivity = createUserMessage(
      `<crabot-event class="content" kind="activity_available" worker_id="w-1" seq="3">\nworker 最后说:\n${'verbose '.repeat(7500)}\n</crabot-event>`,
    )
    const oldReview = createUserMessage(
      `[后台派工复核结果]\n${JSON.stringify({ review_id: 'rev-1', outcome: 'allowed', review_status: 'settled', padding: 'p'.repeat(60_000) })}\n完成通知`,
    )
    const recentPadding = createAssistantMessage([{ type: 'tool_use', id: 'pad-m', name: 'get_worker_state', input: { worker_id: 'w-2' } }], 'tool_use')
    const recentPadRes = createToolResultMessage('pad-m', 'P'.repeat(24_000), false)
    const afterPad = createAssistantMessage([{ type: 'text', text: 'ok' }], 'end_turn')

    const { adapter, calls } = scriptedAdapter(() => ({ text: 'unused' }))
    const mRes = await cm.compactIncrementally({
      state: {
        protectedHead: [],
        history: [managerHuman, oldActivity, oldReview, recentPadding, recentPadRes, afterPad],
        protectedTail: [],
      },
      profile: createManagerCompactionProfile(),
      target: { kind: 'fit_hard_cap', hardCapTokens: 32_000 },
      adapter,
      model: 'test',
    })
    expect(calls).toHaveLength(0)
    expect(mRes.batchesApplied).toBe(1)
    expect(mRes.consumedMessages).toBe(0)
    expect(mRes.prunedToolResults).toBe(2)
    expect(mRes.state.history[0]).toEqual(managerHuman)
    expect((mRes.state.history[1] as { content: string }).content).toContain('[旧执行器事件已瘦身（kind=activity_available, worker_id=w-1, seq=3')
    expect((mRes.state.history[2] as { content: string }).content).toContain('[旧派工复核事件已瘦身（后台派工复核结果')
    // Must not re-prune once slimmed
    expect((await cm.compactIncrementally({
      state: mRes.state,
      profile: createManagerCompactionProfile(),
      target: { kind: 'fit_hard_cap', hardCapTokens: 32_000 },
      adapter,
      model: 'test',
    })).batchesApplied).toBe(0)

    const builtinInput = createUserMessage('[manager input]\nKEEP_DIRECTIVE_' + 'd'.repeat(200))
    const bgNote = createUserMessage(`<bg-notification>\nshell_1 completed ${'log '.repeat(15_000)}\n</bg-notification>`)
    const subNote = createUserMessage(`<sub_agent_notification>\nagent_2 finished: ${'detail '.repeat(10_000)}\n</sub_agent_notification>`)
    const bPad = createAssistantMessage([{ type: 'tool_use', id: 'pad-b', name: 'Read', input: { file_path: '/a.ts' } }], 'tool_use')
    const bPadRes = createToolResultMessage('pad-b', 'B'.repeat(24_000), false)
    const bAfter = createAssistantMessage([{ type: 'text', text: 'done' }], 'end_turn')
    const bRes = await cm.compactIncrementally({
      state: {
        protectedHead: [createUserMessage('task')],
        history: [builtinInput, bgNote, subNote, bPad, bPadRes, bAfter],
        protectedTail: [],
      },
      profile: createBuiltinCompactionProfile(),
      target: { kind: 'fit_hard_cap', hardCapTokens: 32_000 },
      adapter,
      model: 'test',
    })
    expect(calls).toHaveLength(0)
    expect(bRes.batchesApplied).toBe(1)
    expect(bRes.prunedToolResults).toBe(2)
    expect(bRes.state.history[0]).toEqual(builtinInput)
    expect((bRes.state.history[1] as { content: string }).content).toContain('[旧系统事件已瘦身（bg-notification')
    expect((bRes.state.history[2] as { content: string }).content).toContain('[旧系统事件已瘦身（sub_agent_notification')
  })

  it('D2b: supersedes stale snapshot calls while preserving distinct cursors, file slices, and errored retries', async () => {
    const cm = new ContextManager({ maxContextTokens: 40_000 }) // protectWindow = 6k tokens
    const history: EngineMessage[] = [
      // Superseded: get_worker_state(w-1)
      createAssistantMessage([{ type: 'tool_use', id: 's1', name: 'get_worker_state', input: { worker_id: 'w-1' } }], 'tool_use'),
      createToolResultMessage('s1', 'OLD_STATE_' + 'x'.repeat(110_000), false),
      // Preserved: get_worker_activity page 1 (after=0) vs page 2 (after=10)
      createAssistantMessage([{ type: 'tool_use', id: 'a1', name: 'get_worker_activity', input: { worker_id: 'w-1', after: 0 } }], 'tool_use'),
      createToolResultMessage('a1', 'ACT_PAGE1_' + 'y'.repeat(1800), false),
      createAssistantMessage([{ type: 'tool_use', id: 'a2', name: 'get_worker_activity', input: { worker_id: 'w-1', after: 10 } }], 'tool_use'),
      createToolResultMessage('a2', 'ACT_PAGE2_' + 'z'.repeat(1800), false),
      // Not superseded because newer call is_error=true: get_worker_state(w-err)
      createAssistantMessage([{ type: 'tool_use', id: 'e1', name: 'get_worker_state', input: { worker_id: 'w-err' } }], 'tool_use'),
      createToolResultMessage('e1', 'GOOD_OLD_STATE_KEEP_' + 'k'.repeat(1200), false),
      createAssistantMessage([{ type: 'tool_use', id: 'e2', name: 'get_worker_state', input: { worker_id: 'w-err' } }], 'tool_use'),
      createToolResultMessage('e2', 'transient rpc timeout', true),
      // Recent window padding (> 6k tokens) + newest get_worker_state(w-1)
      createAssistantMessage([{ type: 'tool_use', id: 's2', name: 'get_worker_state', input: { worker_id: 'w-1' } }], 'tool_use'),
      createToolResultMessage('s2', 'NEW_STATE_' + 'n'.repeat(24_000), false),
      createAssistantMessage([{ type: 'text', text: 'ack' }], 'end_turn'),
    ]
    const { adapter } = scriptedAdapter(() => ({ text: 'unused' }))
    const mRes = await cm.compactIncrementally({
      state: { protectedHead: [], history, protectedTail: [] },
      profile: createManagerCompactionProfile(),
      target: { kind: 'fit_hard_cap', hardCapTokens: 32_000 },
      adapter,
      model: 'test',
    })
    expect(mRes.batchesApplied).toBe(1)
    expect((mRes.state.history[1] as any).toolResults[0].content).toContain('[旧 get_worker_state 快照已被更新调用覆盖')
    expect((mRes.state.history[3] as any).toolResults[0].content).toContain('ACT_PAGE1_')
    expect((mRes.state.history[7] as any).toolResults[0].content).toContain('GOOD_OLD_STATE_KEEP_')

    // Builtin: Read(same slice) superseded, Read(different offset) preserved
    const bHistory: EngineMessage[] = [
      createAssistantMessage([{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: '/f.ts', offset: 1, limit: 50 } }], 'tool_use'),
      createToolResultMessage('r1', 'SLICE_1_OLD_' + 'x'.repeat(110_000), false),
      createAssistantMessage([{ type: 'tool_use', id: 'r2', name: 'Read', input: { file_path: '/f.ts', offset: 51, limit: 50 } }], 'tool_use'),
      createToolResultMessage('r2', 'SLICE_2_DIFF_' + 'd'.repeat(1200), false),
      createAssistantMessage([{ type: 'tool_use', id: 'r3', name: 'Read', input: { file_path: '/f.ts', offset: 1, limit: 50 } }], 'tool_use'),
      createToolResultMessage('r3', 'SLICE_1_NEW_' + 'n'.repeat(24_000), false),
      createAssistantMessage([{ type: 'text', text: 'read done' }], 'end_turn'),
    ]
    const bRes = await cm.compactIncrementally({
      state: { protectedHead: [createUserMessage('task')], history: bHistory, protectedTail: [] },
      profile: createBuiltinCompactionProfile(),
      target: { kind: 'fit_hard_cap', hardCapTokens: 32_000 },
      adapter,
      model: 'test',
    })
    expect(bRes.batchesApplied).toBe(1)
    expect((bRes.state.history[1] as any).toolResults[0].content).toContain('[旧 Read 快照已被更新调用覆盖')
    expect((bRes.state.history[3] as any).toolResults[0].content).toContain('SLICE_2_DIFF_')
  })

  it('D3: preserves FIFO keyDirectiveExcerpts across Builtin folds without re-feeding them to LLM', async () => {
    const cm = new ContextManager({ maxContextTokens: 200_000, keepRecentMessages: 1 })
    const ts1 = Date.UTC(2026, 11, 9, 2, 0, 0)
    const ts2 = Date.UTC(2026, 11, 9, 3, 15, 0)
    const d1 = { ...createUserMessage('[manager input]\nOLD_RULE: 必须保留审计日志'), timestamp: ts1 }
    const d2 = { ...createUserMessage('[manager input]\nMID_RULE: 先跑单测再改代码 ' + 'a'.repeat(3500)), timestamp: ts2 }
    const d3 = { ...createUserMessage('[manager input]\nNEW_RULE: 端口固定 29001 ' + 'b'.repeat(3500)), timestamp: ts2 + 60_000 }
    const padA = { ...createAssistantMessage([{ type: 'tool_use', id: 'tu-d', name: 'Read', input: {} }], 'tool_use'), timestamp: ts1 + 1000 }
    const padR = { ...createToolResultMessage('tu-d', 'TOOL_OUT_'.repeat(300), false), timestamp: ts1 + 2000 }
    const { adapter, calls } = scriptedAdapter((_p, idx) => ({ text: `summary-${idx}` }))

    const first = await cm.compactBuiltinMessages({
      messages: [
        createUserMessage('origin task'),
        d1,
        padA,
        padR,
        d2,
        createUserMessage('keep'),
      ],
      adapter,
      model: 'test',
      target: { kind: 'preserve_recent' },
    })
    expect(first.failedReason).toBeUndefined()
    expect(first.state.keyDirectiveExcerpts?.map(e => e.text)).toEqual([d1.content, d2.content])
    expect(first.state.foldedThroughTimestamp).toBe(ts2)
    const headerMsg = (first.messages[1] as { content: string }).content
    expect(headerMsg).toContain('已折叠至 ')
    expect(headerMsg).not.toContain('get_history')
    expect(headerMsg).toContain('OLD_RULE')
    expect(headerMsg).toContain('MID_RULE')

    const padA2 = { ...createAssistantMessage([{ type: 'tool_use', id: 'tu-d2', name: 'Read', input: {} }], 'tool_use'), timestamp: ts2 + 10_000 }
    const padR2 = { ...createToolResultMessage('tu-d2', 'TOOL_OUT_2_'.repeat(300), false), timestamp: ts2 + 20_000 }
    const second = await cm.compactBuiltinMessages({
      messages: [
        ...first.messages.slice(0, -1),
        padA2,
        padR2,
        d3,
        createUserMessage('latest'),
      ],
      adapter,
      model: 'test',
      target: { kind: 'preserve_recent' },
    })
    expect(second.failedReason).toBeUndefined()
    const secondPrompt = promptText(calls[1])
    expect(secondPrompt).toContain('此前摘要:\nsummary-0')
    expect(secondPrompt).not.toContain('OLD_RULE')
    expect(secondPrompt).not.toContain('MID_RULE')
    expect(second.state.keyDirectiveExcerpts?.map(e => e.text)).toEqual([d3.content])
  })

  it('D7a: strips timed event envelope headers in Manager D2a slimming and human directive extraction, retaining turn_id', async () => {
    const cm = new ContextManager({ maxContextTokens: 40_000 })
    const envelope = (body: string, ts = '2026-12-10T00:00:00+08:00') =>
      `[event received_at="${ts}" timezone="Asia/Shanghai"]\n[event occurred_at="2026-12-09T16:00:00.000Z"]\n${body}`
    const wrappedHumanFlush = createUserMessage(
      envelope('[补齐:群聊注意力放行期间累积的人类消息]\n请保持端口 29001 并先跑测试', '2026-12-10T00:01:00+08:00'),
    )
    const wrappedTurnCompleted = createUserMessage(
      envelope(`<crabot-event class="content" kind="turn_completed" worker_id="w-env-1" seq="4" detail=${JSON.stringify({ turn_id: 'turn-xyz-99', incarnation_id: 'inc-1' })}>\nworker 最后说:\n${'report '.repeat(9000)}\n</crabot-event>`),
    )
    const wrappedActivity = createUserMessage(
      envelope(`<crabot-event class="content" kind="activity_available" worker_id="w-env-1" seq="3">\nworker 最后说:\n${'progress '.repeat(9000)}\n</crabot-event>`),
    )
    const wrappedReview = createUserMessage(
      envelope(`[后台派工复核结果]\n${JSON.stringify({ review_id: 'rev-env-1', outcome: 'allowed', review_status: 'settled', pad: 'p'.repeat(40_000) })}`),
    )
    const padA = createAssistantMessage([{ type: 'tool_use', id: 'pad-env', name: 'get_worker_state', input: { worker_id: 'w-2' } }], 'tool_use')
    const padR = createToolResultMessage('pad-env', 'P'.repeat(24_000), false)
    const endA = createAssistantMessage([{ type: 'text', text: 'ack' }], 'end_turn')

    const { adapter } = scriptedAdapter(() => ({ text: 'unused' }))
    const res = await cm.compactIncrementally({
      state: {
        protectedHead: [],
        history: [wrappedHumanFlush, wrappedTurnCompleted, wrappedActivity, wrappedReview, padA, padR, endA],
        protectedTail: [],
      },
      profile: createManagerCompactionProfile(),
      target: { kind: 'fit_hard_cap', hardCapTokens: 32_000 },
      adapter,
      model: 'test',
    })

    expect(res.batchesApplied).toBe(1)
    expect(res.consumedMessages).toBe(0)
    expect(res.prunedToolResults).toBe(3)
    expect(res.state.history[0]).toEqual(wrappedHumanFlush)
    expect((res.state.history[1] as { content: string }).content).toContain('[旧执行器事件已瘦身（kind=turn_completed, worker_id=w-env-1, turn_id=turn-xyz-99, seq=4')
    expect((res.state.history[2] as { content: string }).content).toContain('[旧执行器事件已瘦身（kind=activity_available, worker_id=w-env-1, seq=3')
    expect((res.state.history[3] as { content: string }).content).toContain('[旧派工复核事件已瘦身（后台派工复核结果')

    // Folding wrappedHumanFlush extracts clean directive without duplicated [event ...] header lines
    const { adapter: foldAdapter } = scriptedAdapter(() => ({ text: 'summary' }))
    const folded = await cm.compactIncrementally({
      state: {
        protectedHead: [],
        history: [
          wrappedHumanFlush,
          createAssistantMessage([{ type: 'text', text: '过程日志 '.repeat(400) }], 'end_turn'),
          createUserMessage('最新指令'),
        ],
        protectedTail: [],
      },
      profile: createManagerCompactionProfile({ preferredKeepRecent: 1 }),
      target: { kind: 'preserve_recent' },
      adapter: foldAdapter,
      model: 'test',
    })
    expect(folded.failedReason).toBeUndefined()
    expect(folded.state.keyDirectiveExcerpts?.[0].text).toBe(
      '[补齐:群聊注意力放行期间累积的人类消息]\n请保持端口 29001 并先跑测试',
    )
  })

  it('D7d: gives get_worker_turn 3000-char summary input budget while other tools stay 1500, and round-trips dual recall hint', async () => {
    const cm = new ContextManager({ maxContextTokens: 200_000 })
    const turnBody = 'TURN_HEAD_' + 'a'.repeat(1100) + '_TURN_UNIQUE_MID_' + 'm'.repeat(2500) + '_TURN_TAIL_' + 'z'.repeat(1100)
    const actBody = 'ACT_HEAD_' + 'b'.repeat(900) + '_ACT_OMIT_' + 'n'.repeat(2500) + '_ACT_TAIL_' + 'w'.repeat(900)
    const messages: EngineMessage[] = [
      createAssistantMessage([
        { type: 'tool_use', id: 'tu-turn', name: 'get_worker_turn', input: { worker_id: 'w-1', turn_id: 'turn-1' } },
        { type: 'tool_use', id: 'tu-act', name: 'get_worker_activity', input: { worker_id: 'w-1' } },
      ], 'tool_use'),
      {
        id: 'tr-1',
        role: 'user',
        timestamp: Date.now(),
        toolResults: [
          { tool_use_id: 'tu-turn', content: turnBody, is_error: false },
          { tool_use_id: 'tu-act', content: actBody, is_error: false },
        ],
      },
      createAssistantMessage([{ type: 'text', text: 'recorded' }], 'end_turn'),
    ]
    const { adapter, calls } = scriptedAdapter(() => ({ text: '产物与证据:\n- w-1 / turn-1: P99=412ms' }))
    const profile = createManagerCompactionProfile({ preferredKeepRecent: 1 })
    expect(profile.summarySystemPrompt).toContain('worker_id')
    expect(profile.summarySystemPrompt).toContain('turn_id')
    expect(MANAGER_SUMMARY_RECALL_HINT).toContain('get_history')
    expect(MANAGER_SUMMARY_RECALL_HINT).toContain('list_workers')
    expect(MANAGER_SUMMARY_RECALL_HINT).toContain('get_worker_state')
    expect(MANAGER_SUMMARY_RECALL_HINT).toContain('get_worker_turn')

    const res = await cm.compactIncrementally({
      state: { protectedHead: [], history: messages, protectedTail: [] },
      profile,
      target: { kind: 'preserve_recent' },
      adapter,
      model: 'test',
    })
    expect(res.failedReason).toBeUndefined()
    const summaryPrompt = promptText(calls[0])
    expect(summaryPrompt).toContain('_TURN_UNIQUE_MID_') // present within 3000-char head (around idx 1110..1127)
    expect(summaryPrompt).not.toContain('_ACT_OMIT_') // cut out by 1500-char limit (idx ~910 > 750 head)

    const formatted = formatCompactionSummaryMessage({
      prefix: MANAGER_SUMMARY_MESSAGE_PREFIX,
      summary: 'summary body',
      foldedThroughTimestamp: Date.UTC(2026, 11, 10, 0, 0, 0),
      summaryRecallHint: MANAGER_SUMMARY_RECALL_HINT,
      keyDirectiveExcerpts: [{ timestamp: Date.UTC(2026, 11, 9, 23, 0, 0), text: '规则A' }],
    })
    const parsed = parseCompactionSummaryMessage(formatted, MANAGER_SUMMARY_MESSAGE_PREFIX)
    expect(parsed.previousSummary).toBe('summary body')
    expect(parsed.foldedThroughTimestamp).toBeDefined()
    expect(parsed.keyDirectiveExcerpts?.map(e => e.text)).toEqual(['规则A'])
  })

  it('D7e: shrinks summary batch via shrinkCandidate on token-budget 400 HttpResponseError and succeeds across smaller batches', async () => {
    const cm = new ContextManager({ maxContextTokens: 200_000 })
    const messages: EngineMessage[] = []
    for (let i = 0; i < 16; i++) {
      messages.push(createUserMessage(`U${i}: ` + 'u'.repeat(3000)))
      messages.push(createAssistantMessage([{ type: 'text', text: `A${i}: ` + 'a'.repeat(3000) }], 'end_turn'))
    }
    const maxPromptCharsForMockUpstream = 28_000
    let simulatedBudgetFailures = 0
    const { adapter, calls } = scriptedAdapter((params, idx) => {
      const prompt = promptText(params)
      if (prompt.length > maxPromptCharsForMockUpstream) {
        simulatedBudgetFailures++
        throw new HttpResponseError(
          400,
          JSON.stringify({ error: { message: 'Rendered input exceeds the validated 507904-token budget', type: 'invalid_request_error' } }),
          'openai-adapter',
        )
      }
      return { text: `rolled-summary-${idx}` }
    })

    const res = await cm.compactIncrementally({
      state: { protectedHead: [], history: messages, protectedTail: [] },
      profile: createManagerCompactionProfile({ preferredKeepRecent: 4 }),
      target: { kind: 'fit_hard_cap', hardCapTokens: 10_000 },
      adapter,
      model: 'test',
    })

    expect(res.failedReason).toBeUndefined()
    expect(simulatedBudgetFailures).toBeGreaterThanOrEqual(1)
    expect(res.batchesApplied).toBeGreaterThanOrEqual(2)
    expect(calls.length).toBeGreaterThanOrEqual(res.batchesApplied + 1)
  })

  it('D2/D3: probes with single-shot retryPolicy on unknown 500/400/SSE errors, succeeds when halved, and lowers effective ceiling for later batches', async () => {
    const makeLongHistory = () => {
      const messages: EngineMessage[] = []
      for (let i = 0; i < 16; i++) {
        messages.push(createUserMessage(`U${i}: ` + 'u'.repeat(3000)))
        messages.push(createAssistantMessage([{ type: 'text', text: `A${i}: ` + 'a'.repeat(3000) }], 'end_turn'))
      }
      return messages
    }

    // Case 1: unknown HTTP 500 on oversized batch -> normal retries exhaust, then single-shot probe halves & succeeds, batch 2 respects lowered ceiling
    vi.useFakeTimers()
    try {
      const cm = new ContextManager({ maxContextTokens: 200_000 })
      const seenPolicies: Array<{ promptLen: number; retryPolicy: LLMStreamParams['retryPolicy'] }> = []
      let summaryCount = 0
      const { adapter } = scriptedAdapter((params) => {
        const prompt = promptText(params)
        seenPolicies.push({ promptLen: prompt.length, retryPolicy: params.retryPolicy })
        if (prompt.length > 35_000) {
          throw new HttpResponseError(500, 'internal upstream error', 'openai-adapter')
        }
        summaryCount++
        return { text: `summary-${summaryCount}` }
      })

      const promise = cm.compactIncrementally({
        state: { protectedHead: [], history: makeLongHistory(), protectedTail: [] },
        profile: createManagerCompactionProfile({ preferredKeepRecent: 4 }),
        target: { kind: 'fit_hard_cap', hardCapTokens: 10_000 },
        adapter,
        model: 'test',
      })
      await vi.runAllTimersAsync()
      const res = await promise

      expect(res.failedReason).toBeUndefined()
      expect(res.batchesApplied).toBeGreaterThanOrEqual(2)
      const firstSuccessIdx = seenPolicies.findIndex((p) => p.promptLen <= 35_000)
      expect(firstSuccessIdx).toBeGreaterThan(0)
      expect(seenPolicies[firstSuccessIdx].retryPolicy).toEqual({
        maxRetries: 0,
        disableConnectionRecovery: true,
      })
      const postFirstBatchCalls = seenPolicies.slice(firstSuccessIdx + 1)
      expect(postFirstBatchCalls.length).toBeGreaterThanOrEqual(1)
      expect(postFirstBatchCalls.every((p) => p.promptLen <= 35_000)).toBe(true)
      expect(postFirstBatchCalls[0].retryPolicy).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }

    // Case 2: cryptic 400 "bad request" (transport invalid_request_error) and status-less SSE error also probe & succeed without phrase allowlist
    for (const makeErr of [
      () => new HttpResponseError(400, JSON.stringify({ error: { type: 'invalid_request_error', message: 'bad request' } }), 'openai-adapter'),
      () => new Error('upstream SSE frame aborted unexpectedly'),
    ]) {
      const cm = new ContextManager({ maxContextTokens: 200_000 })
      const policies: Array<LLMStreamParams['retryPolicy']> = []
      const { adapter } = scriptedAdapter((params, idx) => {
        policies.push(params.retryPolicy)
        if (promptText(params).length > 35_000) throw makeErr()
        return { text: `ok-${idx}` }
      })
      const res = await cm.compactIncrementally({
        state: { protectedHead: [], history: makeLongHistory(), protectedTail: [] },
        profile: createManagerCompactionProfile({ preferredKeepRecent: 4 }),
        target: { kind: 'fit_hard_cap', hardCapTokens: 10_000 },
        adapter,
        model: 'test',
      })
      expect(res.failedReason).toBeUndefined()
      expect(res.batchesApplied).toBeGreaterThanOrEqual(2)
      expect(policies[0]).toBeUndefined()
      expect(policies[1]).toEqual({ maxRetries: 0, disableConnectionRecovery: true })
    }
  })

  it('D2: stops after 2 probes with first original error and cause on persistent unknown error without triggering recoverCapacity', async () => {
    const messages: EngineMessage[] = []
    for (let i = 0; i < 12; i++) {
      messages.push(createUserMessage(`U${i}: ` + 'u'.repeat(3000)))
      messages.push(createAssistantMessage([{ type: 'text', text: `A${i}: ` + 'a'.repeat(3000) }], 'end_turn'))
    }
    const { adapter, calls } = scriptedAdapter((_params, idx) =>
      new HttpResponseError(
        400,
        JSON.stringify({ error: { type: 'invalid_request_error', message: `cryptic bad request #${idx}` } }),
        'openai-adapter',
      ),
    )
    const state: CompactionState = { protectedHead: [], history: messages, protectedTail: [] }
    const cm = new ContextManager({ maxContextTokens: 200_000 })

    const res = await cm.compactIncrementally({
      state,
      profile: createManagerCompactionProfile({ preferredKeepRecent: 4 }),
      target: { kind: 'fit_hard_cap', hardCapTokens: 5_000, force: true },
      adapter,
      model: 'test',
    })

    // 1 initial call + 2 probes = 3 calls
    expect(calls).toHaveLength(3)
    expect(calls[0].retryPolicy).toBeUndefined()
    expect(calls[1].retryPolicy).toEqual({ maxRetries: 0, disableConnectionRecovery: true })
    expect(calls[2].retryPolicy).toEqual({ maxRetries: 0, disableConnectionRecovery: true })
    expect(res.batchesApplied).toBe(0)
    expect(res.failedReason).toContain('cryptic bad request #0')
    expect(res.cause).toBeInstanceOf(HttpResponseError)
    expect((res.cause as HttpResponseError).body).toContain('cryptic bad request #0')
    // Must not fall through to lossy recoverCapacity cropping
    expect(res.state).toEqual(state)
    expect(JSON.stringify(res.messages)).not.toContain('内容已省略')
  })

  it('D2: performs 0 probes on blacklisted errors (401/403/404/429/content_filter/quota) or non-shrinkable minimal batch', async () => {
    const messages: EngineMessage[] = []
    for (let i = 0; i < 10; i++) {
      messages.push(createUserMessage(`U${i}: ` + 'u'.repeat(3000)))
      messages.push(createAssistantMessage([{ type: 'text', text: `A${i}: ` + 'a'.repeat(3000) }], 'end_turn'))
    }

    const excludedErrors = [
      new HttpResponseError(401, 'unauthorized', 'openai-adapter'),
      new HttpResponseError(403, 'forbidden', 'openai-adapter'),
      new HttpResponseError(404, 'model not found', 'openai-adapter'),
      new HttpResponseError(429, 'too many requests', 'openai-adapter', 120_000),
      new HttpResponseError(400, JSON.stringify({ error: { code: 'content_filter', message: 'blocked' } }), 'openai-adapter'),
      new HttpResponseError(400, JSON.stringify({ error: { code: 'insufficient_quota', message: 'out of quota' } }), 'openai-adapter'),
      new Error('invalid api key'),
      new Error('provider 429'),
    ]

    for (const err of excludedErrors) {
      const cm = new ContextManager({ maxContextTokens: 200_000 })
      const { adapter, calls } = scriptedAdapter(() => err)
      const res = await cm.compactIncrementally({
        state: { protectedHead: [], history: messages, protectedTail: [] },
        profile: createManagerCompactionProfile({ preferredKeepRecent: 4 }),
        target: { kind: 'fit_hard_cap', hardCapTokens: 5_000, force: true },
        adapter,
        model: 'test',
      })
      expect(calls).toHaveLength(1)
      expect(res.batchesApplied).toBe(0)
      if ((err as HttpResponseError).status === 429) {
        expect((res.cause as Error).cause).toBe(err)
      } else {
        expect(res.cause).toBe(err)
      }
      expect(JSON.stringify(res.messages)).not.toContain('内容已省略')
    }

    // Minimal 1-message batch that cannot shrink further -> 0 probes even on unknown cryptic error
    const cmMin = new ContextManager({ maxContextTokens: 200_000 })
    const minimalErr = new HttpResponseError(
      400,
      JSON.stringify({ error: { type: 'invalid_request_error', message: 'unshrinkable bad request' } }),
      'openai-adapter',
    )
    const { adapter: minAdapter, calls: minCalls } = scriptedAdapter(() => minimalErr)
    const minState: CompactionState = {
      protectedHead: [],
      history: [createUserMessage('single ' + 's'.repeat(4000))],
      protectedTail: [],
    }
    const minRes = await cmMin.compactIncrementally({
      state: minState,
      profile: createManagerCompactionProfile({ preferredKeepRecent: 0 }),
      target: { kind: 'fit_hard_cap', hardCapTokens: 500, force: true },
      adapter: minAdapter,
      model: 'test',
    })
    expect(minCalls).toHaveLength(1)
    expect(minRes.batchesApplied).toBe(0)
    expect(minRes.cause).toBe(minimalErr)
    expect(JSON.stringify(minRes.messages)).not.toContain('内容已省略')
  })

  it('D2: reduceOversizedText probes on unknown 500 to succeed when halved, and surfaces original error without boundText on persistent failure', async () => {
    const largeSingle = [createUserMessage('begin:' + 'huge payload '.repeat(12_000) + ':end')]

    // Case 1: unconsumable-as-whole single batch -> enters recoverCapacity -> reduceOversizedText hits unknown 500 on full chunk, succeeds when halved via single-shot probe
    vi.useFakeTimers()
    try {
      const cm = new ContextManager({ maxContextTokens: 20_000 })
      const seenAfterInitialFailure: Array<{ promptLen: number; retryPolicy: LLMStreamParams['retryPolicy'] }> = []
      const { adapter } = scriptedAdapter((params, idx) => {
        const prompt = promptText(params)
        seenAfterInitialFailure.push({ promptLen: prompt.length, retryPolicy: params.retryPolicy })
        if (prompt.length > 45_000) {
          throw new HttpResponseError(500, 'upstream timeout on giant fragment', 'openai-adapter')
        }
        return { text: `chunk-${idx}` }
      })
      const promise = cm.compactIncrementally({
        state: { protectedHead: [], history: largeSingle, protectedTail: [] },
        profile: createManagerCompactionProfile({ preferredKeepRecent: 0, mainRequestFixedTokens: 100 }),
        target: { kind: 'fit_hard_cap', hardCapTokens: 9_000 },
        adapter,
        model: 'test',
      })
      await vi.runAllTimersAsync()
      const res = await promise
      expect(res.failedReason).toBeUndefined()
      const firstProbeSuccessIdx = seenAfterInitialFailure.findIndex((p) => p.promptLen <= 45_000)
      expect(firstProbeSuccessIdx).toBeGreaterThan(0)
      expect(seenAfterInitialFailure[firstProbeSuccessIdx].retryPolicy).toEqual({
        maxRetries: 0,
        disableConnectionRecovery: true,
      })
      // Subsequent chunks remember converged fragment ceiling and do not re-hit >45k error
      const laterChunks = seenAfterInitialFailure.slice(firstProbeSuccessIdx + 1)
      expect(laterChunks.every((c) => c.promptLen <= 45_000)).toBe(true)
    } finally {
      vi.useRealTimers()
    }

    // Case 2: unconsumable single message enters reduceOversizedText directly; persistent cryptic 400 stops after 2 probes with first original error and does NOT fall through to boundText
    {
      const cm = new ContextManager({ maxContextTokens: 20_000 })
      const callsInRecover: LLMStreamParams[] = []
      const { adapter } = scriptedAdapter((params, idx) => {
        callsInRecover.push(params)
        throw new HttpResponseError(
          400,
          JSON.stringify({ error: { type: 'invalid_request_error', message: `persistent reduce 400 #${idx}` } }),
          'openai-adapter',
        )
      })
      const res = await cm.compactIncrementally({
        state: { protectedHead: [], history: largeSingle, protectedTail: [] },
        profile: createManagerCompactionProfile({ preferredKeepRecent: 0, mainRequestFixedTokens: 100 }),
        target: { kind: 'fit_hard_cap', hardCapTokens: 9_000 },
        adapter,
        model: 'test',
      })
      expect(callsInRecover).toHaveLength(3)
      expect(callsInRecover[0].retryPolicy).toBeUndefined()
      expect(callsInRecover[1].retryPolicy).toEqual({ maxRetries: 0, disableConnectionRecovery: true })
      expect(callsInRecover[2].retryPolicy).toEqual({ maxRetries: 0, disableConnectionRecovery: true })
      expect(res.failedReason).toContain('persistent reduce 400 #0')
      expect(res.cause).toBeInstanceOf(HttpResponseError)
      expect(JSON.stringify(res.messages)).not.toContain('内容已省略')
    }
  })
})
