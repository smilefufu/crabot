import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  estimateTextTokens,
  estimateLlmCallUsage,
  resolveDualTrackUsage,
} from '../../src/engine/token-estimator.js'
import {
  callNonStreaming,
  wrapAdapterWithUsageScope,
  type LLMAdapter,
  type LLMStreamParams,
  type ObservedLlmUsageEvent,
} from '../../src/engine/llm-adapter-types.js'
import {
  isJsonFormatUnsupported,
  isStreamOptionsUnsupported,
  resetJsonFormatCapabilityCacheForTests,
  resetStreamOptionsCapabilityCacheForTests,
} from '../../src/engine/llm-json.js'
import { OpenAIAdapter } from '../../src/engine/openai-adapter.js'
import * as llmFetchModule from '../../src/engine/llm-fetch.js'
import type { StreamChunk } from '../../src/engine/types.js'

afterEach(() => {
  vi.restoreAllMocks()
  resetJsonFormatCapabilityCacheForTests()
  resetStreamOptionsCapabilityCacheForTests()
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

  it('records estimated usage via adapter usageScope while keeping raw LLMCallResponse.usage undefined', async () => {
    const events: ObservedLlmUsageEvent[] = []
    const baseAdapter: LLMAdapter = {
      traceIdentity: { providerId: 'prov-relay', format: 'openai' },
      updateConfig: () => {},
      async *stream(): AsyncGenerator<StreamChunk> {
        yield { type: 'message_start', messageId: 'msg-no-usage' }
        yield { type: 'text_delta', text: '这里是没有返回 usage 字段的流式回复。' }
        yield { type: 'message_end', stopReason: 'end_turn' }
      },
    }
    const wrapped = wrapAdapterWithUsageScope(baseAdapter, {
      recorder: (ev) => events.push(ev),
      actorKind: 'manager',
      purpose: 'inference',
      managerKey: 'feishu-main::chat-123',
    })

    const res = await callNonStreaming(wrapped, SAMPLE_PARAMS)

    // Raw response contract preserved!
    expect(res.usage).toBeUndefined()
    // Stable requestId & modelId exposed on diagnostics even without onRequestLifecycle
    expect(res.diagnostics?.requestId).toBeTruthy()
    expect(res.diagnostics?.modelId).toBe('custom-relay-model')
    // Dual-track ledger recorded estimated usage!
    expect(events).toHaveLength(1)
    expect(events[0].id).toBe(`req:${res.diagnostics?.requestId}`)
    expect(events[0].usage_source).toBe('estimated')
    expect(events[0].actor_kind).toBe('manager')
    expect(events[0].purpose).toBe('inference')
    expect(events[0].provider_id).toBe('prov-relay')
    expect(events[0].model_id).toBe('custom-relay-model')
    expect(events[0].input_tokens).toBeGreaterThan(20)
    expect(events[0].output_tokens).toBeGreaterThan(5)
  })

  it('OpenAIAdapter caches stream_options rejection per (format, endpoint, model) across instances without polluting json_object capability cache', async () => {
    const requestBodies: Array<Record<string, unknown>> = []
    const ssePayload = [
      'data: {"id":"chatcmpl-1","choices":[{"delta":{"content":"{\\"ok\\":true}"},"finish_reason":null}]}\n\n',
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

    const endpoint = 'http://127.0.0.1:9999/v1'
    const jsonParams: LLMStreamParams = {
      ...SAMPLE_PARAMS,
      systemPrompt: 'Return valid JSON only.',
      responseFormat: { type: 'json_object' },
    }
    const events: ObservedLlmUsageEvent[] = []
    const adapter1 = wrapAdapterWithUsageScope(
      new OpenAIAdapter({ endpoint, apikey: 'test-key' }),
      { recorder: (ev) => events.push(ev), actorKind: 'builtin_worker', workerId: 'w-test-1' },
      { providerId: 'prov-1', format: 'openai' },
    )
    const res = await callNonStreaming(adapter1, jsonParams)

    // Only 2 HTTP requests: first rejected on stream_options, second strips stream_options while KEEPING response_format!
    expect(requestBodies).toHaveLength(2)
    expect(requestBodies[0]).toHaveProperty('stream_options')
    expect(requestBodies[0]).toHaveProperty('response_format', { type: 'json_object' })
    expect(requestBodies[1]).not.toHaveProperty('stream_options')
    expect(requestBodies[1]).toHaveProperty('response_format', { type: 'json_object' })
    expect(isStreamOptionsUnsupported('openai', endpoint, SAMPLE_PARAMS.model)).toBe(true)
    expect(isJsonFormatUnsupported('openai', endpoint, SAMPLE_PARAMS.model)).toBe(false)
    expect(res.content).toEqual([{ type: 'text', text: '{"ok":true}' }])
    expect(events).toHaveLength(1)
    expect(events[0].usage_source).toBe('estimated')
    expect(events[0].actor_kind).toBe('builtin_worker')
    expect(events[0].worker_id).toBe('w-test-1')

    // A brand-new OpenAIAdapter instance targeting the same (format, endpoint, model) hits process cache immediately!
    requestBodies.length = 0
    const adapter2 = new OpenAIAdapter({ endpoint, apikey: 'test-key' })
    await callNonStreaming(adapter2, jsonParams)
    expect(requestBodies).toHaveLength(1)
    expect(requestBodies[0]).not.toHaveProperty('stream_options')
    expect(requestBodies[0]).toHaveProperty('response_format', { type: 'json_object' })

    // Switching endpoint on the same instance probes stream_options fresh for the new endpoint!
    requestBodies.length = 0
    adapter2.updateConfig({ endpoint: 'http://127.0.0.1:9998/v1' })
    await callNonStreaming(adapter2, SAMPLE_PARAMS)
    expect(requestBodies).toHaveLength(2)
    expect(requestBodies[0]).toHaveProperty('stream_options')
    expect(requestBodies[1]).not.toHaveProperty('stream_options')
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
    expect(est.inputTokens).toBeGreaterThan(250)
    expect(est.inputTokens).toBeLessThan(400)
    expect(est.outputTokens).toBeGreaterThan(5)
  })
})
