import { afterEach, describe, expect, it, vi } from 'vitest'
import { callNonStreaming, createAdapter, OpenAIAdapter, OpenAIResponsesAdapter } from '../../src/engine/llm-adapter'
import { createAssistantMessage, createBatchToolResultMessage, createUserMessage } from '../../src/engine/types'

const config = { endpoint: 'https://example.test/v1', apikey: 'test-only' }
const rejection = 'Invalid JSON data: Failed to deserialize the JSON body into the target type: input: data did not match any variant of untagged enum ResponseInput at line 1 column 406'
const invalid = (message = rejection, status = 400) =>
  new Response(JSON.stringify({ error: { type: 'invalid_request_error', message } }), { status })
const success = () => new Response([
  'event: response.output_text.delta\ndata: {"delta":"21"}\n\n',
  'event: response.completed\ndata: {"response":{"output":[]}}\n\n',
].join(''))

function history() {
  return {
    model: 'test-model', systemPrompt: 'Report the result.', maxTokens: 64, tools: [],
    messages: [
      createUserMessage('Check A and B.'),
      createAssistantMessage([
        { type: 'raw_reasoning', data: { reasoning_content: 'chat only' } },
        { type: 'text', text: 'Checking.' },
        { type: 'tool_use', id: 'call_a', name: 'read', input: { city: 'A' } },
        { type: 'tool_use', id: 'call_b|fc_b', name: 'read', input: { city: 'B' } },
      ], 'tool_use'),
      createBatchToolResultMessage([
        { tool_use_id: 'call_a', content: '21', is_error: false },
        { tool_use_id: 'call_b|fc_b', content: 'failed', is_error: true },
      ]),
    ],
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Responses tool history', () => {
  it('uses Responses from the first turn and replays the ID supplied by the model', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response([
      'event: response.output_item.added\ndata: {"item":{"type":"function_call","id":"fc_native","call_id":"call_1","name":"read"}}\n\n',
      'event: response.function_call_arguments.delta\ndata: {"item_id":"fc_native","delta":"{}"}\n\n',
      'event: response.function_call_arguments.done\ndata: {"item_id":"fc_native"}\n\n',
      'event: response.completed\ndata: {"response":{"output":[]}}\n\n',
    ].join(''))).mockResolvedValueOnce(success())
    vi.stubGlobal('fetch', fetch)
    const adapter = createAdapter({ ...config, format: 'openai-responses' })
    const params = { ...history(), messages: [createUserMessage('Check A.')] }
    const first = await callNonStreaming(adapter, params)
    expect(first.content).toEqual([{ type: 'tool_use', id: 'call_1|fc_native', name: 'read', input: {} }])
    const result = await callNonStreaming(adapter, {
      ...params, messages: [
        ...params.messages, createAssistantMessage(first.content, 'tool_use'),
        createBatchToolResultMessage([{ tool_use_id: 'call_1|fc_native', content: '21', is_error: false }]),
      ],
    })
    expect(result.content).toEqual([{ type: 'text', text: '21' }])
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([config.endpoint + '/responses', config.endpoint + '/responses'])
    expect(JSON.parse(fetch.mock.calls[1][1].body).input.slice(1)).toEqual([
      { type: 'function_call', name: 'read', id: 'fc_native', call_id: 'call_1', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1', output: '21' },
    ])
  })

  it('sends complete tool items on the first request even with no retries', async () => {
    const adapter = createAdapter({ ...config, format: 'openai-responses' })
    const fetch = vi.fn().mockResolvedValueOnce(success())
    vi.stubGlobal('fetch', fetch)
    const params = history()
    const before = structuredClone(params.messages)
    const result = await callNonStreaming(adapter, { ...params, retryPolicy: { maxRetries: 0 } })
    expect(result.content).toEqual([{ type: 'text', text: '21' }])
    expect(result.diagnostics?.retries).toBe(0)
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([config.endpoint + '/responses'])
    const request = JSON.parse(fetch.mock.calls[0][1].body)
    expect(request).toMatchObject({ model: params.model, store: false, max_output_tokens: 64, instructions: params.systemPrompt })
    expect(request.input).toEqual([
      { type: 'message', role: 'user', content: 'Check A and B.' },
      { type: 'message', role: 'assistant', content: 'Checking.' },
      { type: 'function_call', name: 'read', id: expect.stringMatching(/^fc_[a-z0-9]+$/), call_id: 'call_a', arguments: '{"city":"A"}' },
      { type: 'function_call', name: 'read', id: 'fc_b', call_id: 'call_b', arguments: '{"city":"B"}' },
      { type: 'function_call_output', call_id: 'call_a', output: '21' },
      { type: 'function_call_output', call_id: 'call_b', output: 'Error: failed' },
    ])
    expect(params.messages).toEqual(before)
  })

  it('generates distinct stable IDs across calls without a previous rejection', async () => {
    const fetch = vi.fn().mockImplementation(() => success())
    vi.stubGlobal('fetch', fetch)
    const params = history()
    const messages = [
      ...params.messages,
      createAssistantMessage([{ type: 'tool_use', id: 'call_c', name: 'read', input: {} }], 'tool_use'),
      createBatchToolResultMessage([{ tool_use_id: 'call_c', content: '23', is_error: false }]),
    ]
    for (let i = 0; i < 2; i++) {
      await callNonStreaming(new OpenAIResponsesAdapter(config), { ...params, messages })
    }
    const [first, second] = fetch.mock.calls.map(([, init]) => JSON.parse(init.body).input)
    expect(first).toEqual(second)
    const ids = first.filter((item: { type: string }) => item.type === 'function_call')
      .map((item: { id: string }) => item.id)
    expect(ids).toEqual([expect.stringMatching(/^fc_/), 'fc_b', expect.stringMatching(/^fc_/)])
    expect(new Set(ids).size).toBe(3)
  })

  it('sends the same complete Responses history on all six attempts after five 502s', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn()
    for (let i = 0; i < 5; i++) fetch.mockResolvedValueOnce(new Response('busy', { status: 502 }))
    fetch.mockResolvedValueOnce(success())
    vi.stubGlobal('fetch', fetch)
    const pending = callNonStreaming(new OpenAIResponsesAdapter(config), history())
    await vi.advanceTimersByTimeAsync(24_000)
    const result = await pending
    expect(result.diagnostics?.retries).toBe(5)
    expect(fetch).toHaveBeenCalledTimes(6)
    for (const [url, init] of fetch.mock.calls) {
      expect(url).toBe(config.endpoint + '/responses')
      expect(init.body).toBe(fetch.mock.calls[0][1].body)
      expect(JSON.parse(init.body).input).toContainEqual(expect.objectContaining({
        type: 'function_call', call_id: 'call_a', id: expect.stringMatching(/^fc_/),
      }))
    }
  })

  it.each(['openai', 'openai-responses'] as const)('keeps the configured %s protocol on HTTP 400', async format => {
    const fetch = vi.fn().mockImplementation(() => invalid())
    vi.stubGlobal('fetch', fetch)
    await expect(callNonStreaming(createAdapter({ ...config, format }), history())).rejects.toMatchObject({ status: 400 })
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      config.endpoint + (format === 'openai' ? '/chat/completions' : '/responses'),
    ])
    if (format === 'openai') {
      const { messages } = JSON.parse(fetch.mock.calls[0][1].body)
      expect(messages[2]).toMatchObject({ role: 'assistant', reasoning_content: 'chat only' })
      expect(messages[3]).toMatchObject({ role: 'tool', tool_call_id: 'call_a', content: '21' })
    }
  })

  it.each([
    ['ordinary invalid input', 'invalid model', 400],
    ['auth failure', rejection, 401],
    ['other schema', rejection.replace('ResponseInput', 'OtherInput'), 400],
  ] as const)('does not switch protocols on %s', async (_, message, status) => {
    const fetch = vi.fn().mockImplementation(() => invalid(message, status))
    vi.stubGlobal('fetch', fetch)
    await expect(callNonStreaming(new OpenAIAdapter(config), history())).rejects.toMatchObject({ status })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('cancels before a transient retry', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response('busy', { status: 502 }))
    vi.stubGlobal('fetch', fetch)
    const controller = new AbortController()
    await expect(callNonStreaming(new OpenAIAdapter(config), {
      ...history(), signal: controller.signal, onRetry: () => controller.abort(),
    })).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it.each(['openai', 'openai-responses'] as const)('blocks a %s retry if execution protection failed after HTTP 502', async format => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response('busy', { status: 502 })).mockResolvedValueOnce(success())
    vi.stubGlobal('fetch', fetch)
    let ready = true
    await expect(callNonStreaming(createAdapter({ ...config, format }), {
      ...history(),
      onRetry: () => { ready = false },
      assertExecutionProtectionReady: async () => { if (!ready) throw new Error('backend unavailable') },
    })).rejects.toMatchObject({ name: 'ExecutionProtectionError', code: 'SERVICE_UNAVAILABLE' })
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      config.endpoint + (format === 'openai' ? '/chat/completions' : '/responses'),
    ])
  })

  it('does not switch protocols on an SSE error or mistake a non-JSON body for JSON', async () => {
    const body = JSON.stringify({ error: { type: 'invalid_request_error', status: 400, message: rejection } })
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response('data: ' + body + '\n\n'))
      .mockResolvedValueOnce(new Response('data: ' + body + '\n\n', { status: 400 }))
    vi.stubGlobal('fetch', fetch)
    for (let n = 0; n < 2; n++) {
      await expect(callNonStreaming(new OpenAIAdapter(config), history())).rejects.toMatchObject({ status: 400 })
    }
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('counts immediate config switches against the request budget', async () => {
    let generation = 1
    const fetch = vi.fn().mockImplementation(() => {
      generation++
      if (generation > 4) return invalid('unexpected additional request')
      return new Response('busy', { status: 503 })
    })
    vi.stubGlobal('fetch', fetch)
    await expect(callNonStreaming(new OpenAIAdapter(config), {
      ...history(), retryPolicy: { maxRetries: 1 }, configGeneration: () => generation,
      onConfigChanged: async () => ({ adapter: new OpenAIAdapter(config), model: 'alternate' }),
    })).rejects.toThrow(/3 次尝试/)
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('uses the new protocol after a config switch on the last attempt', async () => {
    let generation = 1
    const fetch = vi.fn().mockResolvedValueOnce(new Response('busy', { status: 503 }))
      .mockImplementationOnce(() => {
        generation++
        return new Response('busy', { status: 503 })
      })
      .mockResolvedValueOnce(new Response(
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      ))
    vi.stubGlobal('fetch', fetch)
    const replacement = new OpenAIAdapter({ ...config, endpoint: 'https://new.test/v1' })
    const result = await callNonStreaming(new OpenAIResponsesAdapter(config), {
      ...history(), retryPolicy: { maxRetries: 1 }, configGeneration: () => generation,
      onConfigChanged: async () => ({ adapter: replacement, model: 'replacement' }),
    })
    expect(result.content).toEqual([{ type: 'text', text: 'ok' }])
    expect(fetch.mock.calls[0][0]).toBe(config.endpoint + '/responses')
    expect(fetch.mock.calls[2][0]).toBe('https://new.test/v1/chat/completions')
    expect(JSON.parse(fetch.mock.calls[2][1].body).model).toBe('replacement')
  })

  it('keeps native reasoning, images and fully encoded IDs alongside plain ones', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(success())
    vi.stubGlobal('fetch', fetch)
    const native = { type: 'reasoning', id: 'rs_1', encrypted_content: 'opaque' }
    const messages = [
      createUserMessage('Inspect.'),
      createAssistantMessage([
        { type: 'raw_reasoning', data: native },
        { type: 'tool_use', id: 'call_x|fc_x', name: 'inspect', input: {} },
      ], 'tool_use'),
      createBatchToolResultMessage([{ tool_use_id: 'call_x|fc_x', content: 'image', is_error: false,
        images: [{ media_type: 'image/png', data: 'YQ==' }] }]),
    ]
    const adapter = new OpenAIResponsesAdapter(config)
    await callNonStreaming(adapter, { ...history(), messages: [...messages, ...history().messages] })
    const { input } = JSON.parse(fetch.mock.calls[0][1].body)
    expect(input[1]).toEqual(native)
    expect(input[2]).toMatchObject({ id: 'fc_x', call_id: 'call_x' })
    expect(input[3]).toMatchObject({ type: 'function_call_output', call_id: 'call_x' })
    expect(input[4].content[1]).toMatchObject({ type: 'input_image', image_url: 'data:image/png;base64,YQ==' })
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})
