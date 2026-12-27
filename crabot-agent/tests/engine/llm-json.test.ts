import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AnthropicAdapter,
  GeminiAdapter,
  OpenAIAdapter,
  OpenAIResponsesAdapter,
  callNonStreaming,
  parseLlmJson,
  resetJsonFormatCapabilityCacheForTests,
} from '../../src/engine/llm-adapter.js'
import { createUserMessage } from '../../src/engine/types.js'

function makeOpenAISSE(text: string): Response {
  const chunks = [
    { id: 'c1', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
    { id: 'c1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ]
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`))
      }
      controller.enqueue(encoder.encode('data: [DONE]\n\n'))
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

function makeGeminiSSE(text: string): Response {
  const event = {
    candidates: [{ index: 0, content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
  }
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

function makeResponsesSSE(text: string): Response {
  const events = [
    { event: 'response.created', data: { response: { id: 'resp_1' } } },
    { event: 'response.output_text.delta', data: { delta: text } },
    { event: 'response.completed', data: { response: { output: [{ type: 'message' }], usage: { input_tokens: 10, output_tokens: 5 } } } },
  ]
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const { event, data } of events) {
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
      }
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

describe('parseLlmJson', () => {
  it('parses clean JSON objects and arrays', () => {
    expect(parseLlmJson('{"verdict":"allow","issues":[]}')).toEqual({ verdict: 'allow', issues: [] })
    expect(parseLlmJson('["a", "b"]')).toEqual(['a', 'b'])
  })

  it('strips think/thinking tags containing broken braces and extracts fenced JSON', () => {
    const raw = '<think>分析一下 {broken draft\n</think>\n好的，结果如下：\n```json\n{"ok":true,"count":2}\n```\n以上。'
    expect(parseLlmJson(raw)).toEqual({ ok: true, count: 2 })
  })

  it('handles JSON strings containing nested markdown code blocks', () => {
    const raw = '```json\n{"summary":"Run ```bash\\necho hi\\n``` first","quotes":[]}\n```'
    expect(parseLlmJson(raw)).toEqual({ summary: 'Run ```bash\necho hi\n``` first', quotes: [] })
  })

  it('repairs unescaped inner quotes, trailing commas, single quotes, unquoted keys, and Python literals', () => {
    expect(parseLlmJson('{"source_quote": "用户说"先检查"再做", "impact": "漏项",}')).toEqual({
      source_quote: '用户说"先检查"再做',
      impact: '漏项',
    })
    expect(parseLlmJson("{verdict: 'allow', uncertain: False, note: None, issues: []}")).toEqual({
      verdict: 'allow',
      uncertain: false,
      note: null,
      issues: [],
    })
  })

  it('skips earlier invalid brace blocks and prose brackets to find valid JSON', () => {
    const raw = '说明：{草稿} 以及 [第1节] 均不完整。\n最终输出：{"verdict":"allow","issues":[]}'
    expect(parseLlmJson(raw)).toEqual({ verdict: 'allow', issues: [] })

    const unclosedPrefix = '说明：{broken {"ok": true,}'
    expect(parseLlmJson(unclosedPrefix)).toEqual({ ok: true })
  })

  it('repairs truncated trailing JSON objects', () => {
    expect(parseLlmJson('{"verdict":"allow","issues":[')).toEqual({ verdict: 'allow', issues: [] })
  })

  it('throws SyntaxError on plain prose, empty strings, or primitive literals', () => {
    for (const invalid of ['', '   ', '<think>only thoughts</think>', 'not JSON', 'I think everything is fine', 'null', '123', '{just words}', 'See {just words} and [section 1]']) {
      expect(() => parseLlmJson(invalid)).toThrow(SyntaxError)
    }
  })
})

describe('adapter responseFormat & 400 downgrade cache', () => {
  const originalFetch = global.fetch

  beforeEach(() => {
    resetJsonFormatCapabilityCacheForTests()
  })

  afterEach(() => {
    global.fetch = originalFetch
  })

  it('OpenAIAdapter sends response_format when hint present, downgrades on 400, and caches capability', async () => {
    const bodies: Array<Record<string, unknown>> = []
    global.fetch = vi.fn(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>
      bodies.push(parsed)
      if (parsed.response_format) {
        return new Response(JSON.stringify({ error: { message: 'response_format is not supported in thinking mode' } }), { status: 400 })
      }
      return makeOpenAISSE('{"ok":true}')
    }) as unknown as typeof fetch

    const adapter = new OpenAIAdapter({ endpoint: 'https://compat.example/v1', apikey: 'k' })
    const params = {
      messages: [createUserMessage('Return JSON')],
      systemPrompt: 'Output JSON only.',
      tools: [],
      model: 'reasoner-x',
      responseFormat: { type: 'json_object' as const },
    }

    const first = await callNonStreaming(adapter, params)
    expect(first.content).toEqual([{ type: 'text', text: '{"ok":true}' }])
    expect(bodies).toHaveLength(2)
    expect(bodies[0].response_format).toEqual({ type: 'json_object' })
    expect(bodies[1].response_format).toBeUndefined()

    // Cached: second call skips response_format on first HTTP request
    const second = await callNonStreaming(adapter, params)
    expect(second.content).toEqual([{ type: 'text', text: '{"ok":true}' }])
    expect(bodies).toHaveLength(3)
    expect(bodies[2].response_format).toBeUndefined()
  })

  it('OpenAIAdapter does not poison cache when downgraded retry fails and does not downgrade context/quota 400s', async () => {
    // 1. Downgraded retry also returns 400 -> cache stays clean
    global.fetch = vi.fn()
      .mockResolvedValueOnce(new Response('unsupported param', { status: 400 }))
      .mockResolvedValueOnce(new Response('still bad request', { status: 400 })) as unknown as typeof fetch
    const adapter = new OpenAIAdapter({ endpoint: 'https://compat.example/v1', apikey: 'k' })
    const params = {
      messages: [createUserMessage('Return JSON')],
      systemPrompt: 'Output JSON.',
      tools: [],
      model: 'm1',
      responseFormat: { type: 'json_object' as const },
      retryPolicy: { maxRetries: 0 },
    }
    await expect(callNonStreaming(adapter, params)).rejects.toThrow(/HTTP 400/)

    // Cache was NOT poisoned: next request tries response_format again
    const seen: Array<Record<string, unknown>> = []
    global.fetch = vi.fn(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>
      seen.push(parsed)
      return makeOpenAISSE('{"ok":true}')
    }) as unknown as typeof fetch
    await callNonStreaming(adapter, params)
    expect(seen[0].response_format).toEqual({ type: 'json_object' })

    // 2. Context-window / quota / content_filter 400 must not trigger downgrade retry
    resetJsonFormatCapabilityCacheForTests()
    for (const errBody of [
      JSON.stringify({ error: { code: 'context_length_exceeded', message: 'maximum context length exceeded' } }),
      JSON.stringify({ error: { code: 'insufficient_quota', message: 'quota exceeded' } }),
      JSON.stringify({ error: { code: 'content_filter', message: 'blocked by content_filter' } }),
    ]) {
      const fetchSpy = vi.fn().mockResolvedValue(new Response(errBody, { status: 400 }))
      global.fetch = fetchSpy as unknown as typeof fetch
      await expect(callNonStreaming(adapter, params)).rejects.toThrow(/HTTP 400/)
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    }
  })

  it('OpenAIAdapter omits response_format if prompt lacks json hint', async () => {
    const bodies: Array<Record<string, unknown>> = []
    global.fetch = vi.fn(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return makeOpenAISSE('{"ok":true}')
    }) as unknown as typeof fetch

    const adapter = new OpenAIAdapter({ endpoint: 'https://api.openai.com/v1', apikey: 'k' })
    await callNonStreaming(adapter, {
      messages: [createUserMessage('hello')],
      systemPrompt: 'Say hi.',
      tools: [],
      model: 'gpt-4o',
      responseFormat: { type: 'json_object' },
    })
    expect(bodies[0].response_format).toBeUndefined()
  })

  it('GeminiAdapter sets responseMimeType and downgrades/caches on 400', async () => {
    const bodies: Array<Record<string, unknown>> = []
    global.fetch = vi.fn(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>
      bodies.push(parsed)
      const genCfg = parsed.generationConfig as { responseMimeType?: string } | undefined
      if (genCfg?.responseMimeType) {
        return new Response(JSON.stringify({ error: { message: 'JSON mode is not enabled for this model' } }), { status: 400 })
      }
      return makeGeminiSSE('{"ok":true}')
    }) as unknown as typeof fetch

    const adapter = new GeminiAdapter({ endpoint: 'https://generativelanguage.googleapis.com/v1beta', apikey: 'gk' })
    const params = {
      messages: [createUserMessage('hi')],
      systemPrompt: 'Return JSON',
      tools: [],
      model: 'gemma-3-27b-it',
      responseFormat: { type: 'json_object' as const },
    }
    const r1 = await callNonStreaming(adapter, params)
    expect(r1.content).toEqual([{ type: 'text', text: '{"ok":true}' }])
    expect((bodies[0].generationConfig as Record<string, unknown>).responseMimeType).toBe('application/json')
    expect((bodies[1].generationConfig as Record<string, unknown> | undefined)?.responseMimeType).toBeUndefined()

    const r2 = await callNonStreaming(adapter, params)
    expect(r2.content).toEqual([{ type: 'text', text: '{"ok":true}' }])
    expect(bodies).toHaveLength(3)
    expect((bodies[2].generationConfig as Record<string, unknown> | undefined)?.responseMimeType).toBeUndefined()
  })

  it('OpenAIResponsesAdapter sets text.format on official endpoint, skips Codex, and downgrades on 400', async () => {
    const bodies: Array<{ url: string; body: Record<string, unknown> }> = []
    global.fetch = vi.fn(async (url, init) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>
      bodies.push({ url: String(url), body: parsed })
      if (parsed.text) {
        return new Response(JSON.stringify({ error: { message: 'text.format unsupported' } }), { status: 400 })
      }
      return makeResponsesSSE('{"ok":true}')
    }) as unknown as typeof fetch

    const official = new OpenAIResponsesAdapter({ endpoint: 'https://api.openai.com/v1', apikey: 'k' })
    const params = {
      messages: [createUserMessage('Return JSON')],
      systemPrompt: 'JSON only',
      tools: [],
      model: 'gpt-5',
      responseFormat: { type: 'json_object' as const },
    }
    await callNonStreaming(official, params)
    expect(bodies[0].body.text).toEqual({ format: { type: 'json_object' } })
    expect(bodies[1].body.text).toBeUndefined()

    await callNonStreaming(official, params)
    expect(bodies).toHaveLength(3)
    expect(bodies[2].body.text).toBeUndefined()

    const codex = new OpenAIResponsesAdapter({
      endpoint: 'https://chatgpt.com/backend-api/codex',
      apikey: 'oauth',
      accountId: 'acc-1',
    })
    await callNonStreaming(codex, params)
    expect(bodies).toHaveLength(4)
    expect(bodies[3].body.text).toBeUndefined()
  })

  it('AnthropicAdapter succeeds with responseFormat without sending unsupported wire fields', async () => {
    const adapter = new AnthropicAdapter({ endpoint: 'https://api.anthropic.com', apikey: 'ak' })
    const createStreamSpy = vi.fn().mockReturnValue({
      async *[Symbol.asyncIterator]() {
        yield { type: 'message_start', message: { id: 'm1' } }
        yield { type: 'content_block_delta', delta: { type: 'text_delta', text: '{"ok":true}' } }
      },
      async finalMessage() {
        return { stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 3 } }
      },
      abort() {},
    })
    ;(adapter as unknown as { client: { messages: { stream: typeof createStreamSpy } } }).client = {
      messages: { stream: createStreamSpy },
    }

    const res = await callNonStreaming(adapter, {
      messages: [createUserMessage('Return JSON')],
      systemPrompt: 'JSON only',
      tools: [],
      model: 'claude-sonnet-4-6',
      responseFormat: { type: 'json_object' },
    })
    expect(res.content).toEqual([{ type: 'text', text: '{"ok":true}' }])
    const sent = createStreamSpy.mock.calls[0]?.[0] as Record<string, unknown>
    expect(sent.response_format).toBeUndefined()
    expect(sent.output_config).toBeUndefined()
  })
})
