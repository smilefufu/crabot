import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  estimateTextTokens,
  estimateLlmCallUsage,
  resolveDualTrackUsage,
} from '../../src/engine/token-estimator.js'
import { callNonStreaming, type LLMAdapter, type LLMStreamParams } from '../../src/engine/llm-adapter-types.js'
import { OpenAIAdapter } from '../../src/engine/openai-adapter.js'
import * as llmFetchModule from '../../src/engine/llm-fetch.js'
import { runWithUsageScope, type ObservedLlmUsageEvent } from '../../src/core/usage-context.js'
import type { StreamChunk } from '../../src/engine/types.js'

afterEach(() => {
  vi.restoreAllMocks()
})

const SAMPLE_PARAMS: LLMStreamParams = {
  systemPrompt: '你是 Crabot 主控，负责组织任务执行。',
  messages: [
    {
      id: 'u1',
      role: 'user',
      content: '帮我查一下最近七天的模型 Token 消耗和活跃时段。',
      timestamp: Date.now(),
    },
  ],
  tools: [
    {
      name: 'inspect_crabot',
      description: '查询 Crabot 只读自省与用量信息',
      inputSchema: {
        type: 'object',
        properties: { view: { type: 'string' }, period: { type: 'string' } },
      },
      isReadOnly: true,
      call: async () => ({ output: '{}', isError: false }),
    },
  ],
  model: 'custom-relay-model',
}

describe('token-estimator & dual-track usage resolution', () => {
  it('estimates CJK and Latin text deterministically', () => {
    expect(estimateTextTokens('')).toBe(0)
    expect(estimateTextTokens('   ')).toBe(0)
    const cjk = estimateTextTokens('人工智能与智能体系统设计方案验证')
    expect(cjk).toBeGreaterThanOrEqual(7)
    expect(cjk).toBeLessThanOrEqual(15)
    const latin = estimateTextTokens('const totalTokens = inputTokens + outputTokens;')
    expect(latin).toBeGreaterThanOrEqual(9)
    expect(latin).toBeLessThanOrEqual(18)
  })

  it('uses provider-reported usage when valid and preserves cache metrics', () => {
    const resolved = resolveDualTrackUsage(
      { inputTokens: 1200, outputTokens: 85, cacheReadTokens: 4500, cacheCreationTokens: 300 },
      SAMPLE_PARAMS,
      { text: '好的，正在查询。', toolUseBlocks: [], reasoningBlocks: [] },
    )
    expect(resolved.usageSource).toBe('provider')
    expect(resolved.usage).toEqual({
      inputTokens: 1200,
      outputTokens: 85,
      cacheReadTokens: 4500,
      cacheCreationTokens: 300,
    })
  })

  it('falls back to deterministic local estimation when provider omits usage or returns dummy 0/0', () => {
    const missing = resolveDualTrackUsage(undefined, SAMPLE_PARAMS, {
      text: '已为你拉取最近七天的用量统计。',
      toolUseBlocks: [{ type: 'tool_use', id: 'c1', name: 'inspect_crabot', input: { view: 'usage', period: '7d' } }],
      reasoningBlocks: [],
    })
    expect(missing.usageSource).toBe('estimated')
    expect(missing.usage.inputTokens).toBeGreaterThan(20)
    expect(missing.usage.outputTokens).toBeGreaterThan(10)

    const dummyZero = resolveDualTrackUsage(
      { inputTokens: 0, outputTokens: 0 },
      SAMPLE_PARAMS,
      { text: '这段回复非空但中转网关返回了全 0 的 usage', toolUseBlocks: [], reasoningBlocks: [] },
    )
    expect(dummyZero.usageSource).toBe('estimated')
    expect(dummyZero.usage.inputTokens).toBeGreaterThan(20)
    expect(dummyZero.usage.outputTokens).toBeGreaterThan(5)
  })

  it('records estimated usage via AsyncLocalStorage scope while keeping raw LLMCallResponse.usage undefined', async () => {
    const events: ObservedLlmUsageEvent[] = []
    const mockAdapter: LLMAdapter = {
      traceIdentity: { providerId: 'prov-relay', format: 'openai' },
      updateConfig: () => {},
      async *stream(): AsyncGenerator<StreamChunk> {
        yield { type: 'message_start', messageId: 'msg-no-usage' }
        yield { type: 'text_delta', text: '这里是没有返回 usage 字段的流式回复。' }
        yield { type: 'message_end', stopReason: 'end_turn' }
      },
    }

    const res = await runWithUsageScope(
      {
        recorder: (ev) => events.push(ev),
        actorKind: 'manager',
        purpose: 'inference',
        managerKey: 'feishu-main::chat-123',
      },
      () => callNonStreaming(mockAdapter, SAMPLE_PARAMS),
    )

    // Raw response contract preserved!
    expect(res.usage).toBeUndefined()
    // Dual-track ledger recorded estimated usage!
    expect(events).toHaveLength(1)
    expect(events[0].usage_source).toBe('estimated')
    expect(events[0].actor_kind).toBe('manager')
    expect(events[0].purpose).toBe('inference')
    expect(events[0].provider_id).toBe('prov-relay')
    expect(events[0].model_id).toBe('custom-relay-model')
    expect(events[0].input_tokens).toBeGreaterThan(20)
    expect(events[0].output_tokens).toBeGreaterThan(5)
  })

  it('OpenAIAdapter automatically strips stream_options on HTTP 400 rejecting stream_options and still estimates tokens', async () => {
    const requestBodies: Array<Record<string, unknown>> = []
    const ssePayload = [
      'data: {"id":"chatcmpl-1","choices":[{"delta":{"content":"Fallback OK"},"finish_reason":null}]}\n\n',
      'data: {"id":"chatcmpl-1","choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ].join('')

    vi.spyOn(llmFetchModule, 'fetchLlm').mockImplementation(async (_url, init) => {
      const parsedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      requestBodies.push(parsedBody)
      if ('stream_options' in parsedBody) {
        return new Response(
          JSON.stringify({ error: { message: 'Extra inputs are not permitted: stream_options' } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        )
      }
      const encoder = new TextEncoder()
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(ssePayload))
          controller.close()
        },
      })
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    })

    const adapter = new OpenAIAdapter({ endpoint: 'http://127.0.0.1:9999/v1', apikey: 'test-key' })
    const events: ObservedLlmUsageEvent[] = []
    const res = await runWithUsageScope(
      { recorder: (ev) => events.push(ev), actorKind: 'builtin_worker', workerId: 'w-test-1' },
      () => callNonStreaming(adapter, SAMPLE_PARAMS),
    )

    expect(requestBodies).toHaveLength(2)
    expect(requestBodies[0]).toHaveProperty('stream_options')
    expect(requestBodies[1]).not.toHaveProperty('stream_options')
    expect(res.content).toEqual([{ type: 'text', text: 'Fallback OK' }])
    expect(events).toHaveLength(1)
    expect(events[0].usage_source).toBe('estimated')
    expect(events[0].actor_kind).toBe('builtin_worker')
    expect(events[0].worker_id).toBe('w-test-1')
    expect(events[0].input_tokens + events[0].output_tokens).toBeGreaterThan(25)

    // Subsequent calls on same adapter skip stream_options immediately without extra 400 roundtrip
    requestBodies.length = 0
    await callNonStreaming(adapter, SAMPLE_PARAMS)
    expect(requestBodies).toHaveLength(1)
    expect(requestBodies[0]).not.toHaveProperty('stream_options')
  })

  it('estimates tool_use blocks and image blocks without scanning base64 payload', () => {
    const est = estimateLlmCallUsage(
      {
        systemPrompt: 'sys',
        messages: [
          {
            id: 'm1',
            role: 'user',
            content: [
              { type: 'text', text: '请看这张截图' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(100_000) } },
            ],
            timestamp: 1,
          },
        ],
        tools: [],
      },
      {
        text: '',
        toolUseBlocks: [{ type: 'tool_use', id: 'tu1', name: 'click', input: { x: 100, y: 200 } }],
        reasoningBlocks: [{ type: 'raw_reasoning', data: { reasoning_content: '先点击按钮' } }],
      },
    )
    // Image is fixed ~258 tokens rather than 100,000 / 4 = 25,000
    expect(est.inputTokens).toBeGreaterThan(250)
    expect(est.inputTokens).toBeLessThan(400)
    expect(est.outputTokens).toBeGreaterThan(5)
  })
})
