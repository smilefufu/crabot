import { afterEach, describe, expect, it, vi } from 'vitest'
import { callNonStreaming, OpenAIAdapter, OpenAIResponsesAdapter } from '../../src/engine/llm-adapter'
import { createAssistantMessage, createBatchToolResultMessage, createUserMessage } from '../../src/engine/types'
import type { LLMRequestEvent } from '../../src/engine/types'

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

afterEach(() => vi.unstubAllGlobals())

describe('Responses tool history compatibility', () => {
  it.each(['chat', 'responses'])('corrects rejected %s history in the same observed call', async (format) => {
    const adapter = format === 'chat' ? new OpenAIAdapter(config) : new OpenAIResponsesAdapter(config)
    const fetch = vi.fn().mockResolvedValueOnce(invalid()).mockResolvedValueOnce(success())
    vi.stubGlobal('fetch', fetch)
    const params = history()
    const before = structuredClone(params.messages)
    const events: LLMRequestEvent[] = []
    const result = await callNonStreaming(adapter, {
      ...params, onRequestLifecycle: event => events.push(event),
    })
    expect(result.content).toEqual([{ type: 'text', text: '21' }])
    expect(result.diagnostics?.retries).toBe(1)
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      config.endpoint + (format === 'chat' ? '/chat/completions' : '/responses'),
      config.endpoint + '/responses',
    ])
    const request = JSON.parse(fetch.mock.calls[1][1].body)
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
    const started = events.filter(event => event.status === 'running' && !event.phase)
    expect(started).toHaveLength(2)
    expect(started[1]).toMatchObject({ callId: started[0].callId, attempt: 2, format: 'openai-responses' })
    expect(started[1].requestId).not.toBe(started[0].requestId)
  })

  it('leaves working endpoints alone, including ones that accept plain call IDs', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(success())
    vi.stubGlobal('fetch', fetch)
    await callNonStreaming(new OpenAIResponsesAdapter(config), history())
    expect(fetch).toHaveBeenCalledTimes(1)
    const { input } = JSON.parse(fetch.mock.calls[0][1].body)
    expect(input.find((i: { call_id?: string }) => i.call_id === 'call_a')).not.toHaveProperty('id')
  })

  it('stops on the second rejection and never leaks compatibility to other calls', async () => {
    const fetch = vi.fn().mockImplementation(() => invalid())
    vi.stubGlobal('fetch', fetch)
    const adapter = new OpenAIAdapter(config)
    for (let i = 0; i < 2; i++) {
      await expect(callNonStreaming(adapter, history())).rejects.toMatchObject({ status: 400 })
    }
    expect(fetch).toHaveBeenCalledTimes(4)
    expect(fetch.mock.calls[0][0]).toBe(fetch.mock.calls[2][0])
    expect(JSON.parse(fetch.mock.calls[1][1].body).input).toEqual(JSON.parse(fetch.mock.calls[3][1].body).input)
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

  it('requires tool history and respects the retry budget', async () => {
    const fetch = vi.fn().mockImplementation(() => invalid())
    vi.stubGlobal('fetch', fetch)
    const adapter = new OpenAIAdapter(config)
    await expect(callNonStreaming(adapter, { ...history(), messages: [createUserMessage('hi')] })).rejects.toMatchObject({ status: 400 })
    await expect(callNonStreaming(adapter, { ...history(), retryPolicy: { maxRetries: 0 } })).rejects.toMatchObject({ status: 400 })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('cancels before sending the corrected request', async () => {
    const fetch = vi.fn().mockImplementation(() => invalid())
    vi.stubGlobal('fetch', fetch)
    const controller = new AbortController()
    await expect(callNonStreaming(new OpenAIAdapter(config), {
      ...history(), signal: controller.signal, onRetry: () => controller.abort(),
    })).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('refuses a corrected request if execution protection failed after the first attempt', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(invalid()).mockResolvedValueOnce(success())
    vi.stubGlobal('fetch', fetch)
    let ready = true
    await expect(callNonStreaming(new OpenAIAdapter(config), {
      ...history(),
      onRetry: () => { ready = false },
      assertExecutionProtectionReady: async () => { if (!ready) throw new Error('backend unavailable') },
    })).rejects.toMatchObject({ name: 'ExecutionProtectionError', code: 'SERVICE_UNAVAILABLE' })
    expect(fetch).toHaveBeenCalledTimes(1)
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

  it('does not keep correcting a rejected tool history as configurations change', async () => {
    let generation = 1
    const fetch = vi.fn().mockImplementation(() => {
      generation++
      return generation > 4 ? invalid('unexpected additional request') : invalid()
    })
    vi.stubGlobal('fetch', fetch)
    await expect(callNonStreaming(new OpenAIAdapter(config), {
      ...history(), configGeneration: () => generation,
      onConfigChanged: async () => ({ adapter: new OpenAIAdapter(config), model: 'alternate' }),
    })).rejects.toMatchObject({ status: 400 })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('counts the correction and immediate config switches against the same request budget', async () => {
    let generation = 1
    const fetch = vi.fn().mockResolvedValueOnce(invalid()).mockImplementation(() => {
      generation++
      if (generation > 3) return invalid('unexpected additional request')
      return new Response('busy', { status: 503 })
    })
    vi.stubGlobal('fetch', fetch)
    await expect(callNonStreaming(new OpenAIAdapter(config), {
      ...history(), retryPolicy: { maxRetries: 1 }, configGeneration: () => generation,
      onConfigChanged: async () => ({ adapter: new OpenAIAdapter(config), model: 'alternate' }),
    })).rejects.toThrow(/3 次尝试/)
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('applies a config switch on the last attempt without transferring the correction', async () => {
    let generation = 1
    const fetch = vi.fn().mockResolvedValueOnce(new Response('busy', { status: 503 }))
      .mockImplementationOnce(() => {
        generation++
        return invalid()
      })
      .mockResolvedValueOnce(new Response(
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      ))
    vi.stubGlobal('fetch', fetch)
    const replacement = new OpenAIAdapter({ ...config, endpoint: 'https://new.test/v1' })
    const result = await callNonStreaming(new OpenAIAdapter(config), {
      ...history(), retryPolicy: { maxRetries: 1 }, configGeneration: () => generation,
      onConfigChanged: async () => ({ adapter: replacement, model: 'replacement' }),
    })
    expect(result.content).toEqual([{ type: 'text', text: 'ok' }])
    expect(fetch.mock.calls[2][0]).toBe('https://new.test/v1/chat/completions')
    expect(JSON.parse(fetch.mock.calls[2][1].body).model).toBe('replacement')
  })

  it('keeps native reasoning, images and fully encoded IDs without resending an unchanged request', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(invalid()).mockResolvedValueOnce(success())
      .mockResolvedValueOnce(invalid())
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
    const { input } = JSON.parse(fetch.mock.calls[1][1].body)
    expect(input[1]).toEqual(native)
    expect(input[2]).toMatchObject({ id: 'fc_x', call_id: 'call_x' })
    expect(input[3]).toMatchObject({ type: 'function_call_output', call_id: 'call_x' })
    expect(input[4].content[1]).toMatchObject({ type: 'input_image', image_url: 'data:image/png;base64,YQ==' })
    await expect(callNonStreaming(adapter, { ...history(), messages })).rejects.toMatchObject({ status: 400 })
    expect(fetch).toHaveBeenCalledTimes(3)
  })
})
