import { afterEach, describe, expect, it, vi } from 'vitest'
import { createUserMessage, type StreamChunk } from '../../src/engine/types.js'

function sseResponse(
  frames: Array<{ readonly delayMs: number; readonly text: string }>,
  signal?: AbortSignal,
): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      let aborted = signal?.aborted ?? false
      let timer: ReturnType<typeof setTimeout> | null = null
      let rejectSleep: ((err: unknown) => void) | null = null

      const onAbort = () => {
        aborted = true
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        const abortErr = new DOMException('Aborted', 'AbortError')
        rejectSleep?.(abortErr)
        try {
          controller.error(abortErr)
        } catch {
          // already errored or closed
        }
      }

      if (signal) {
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }

      try {
        for (const frame of frames) {
          if (aborted) return
          if (frame.delayMs > 0) {
            await new Promise<void>((resolve, reject) => {
              rejectSleep = reject
              timer = setTimeout(() => {
                timer = null
                rejectSleep = null
                resolve()
              }, frame.delayMs)
            })
          }
          if (aborted) return
          controller.enqueue(encoder.encode(frame.text))
        }
        if (!aborted) {
          controller.close()
        }
      } catch {
        // aborted via signal
      } finally {
        signal?.removeEventListener('abort', onAbort)
      }
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function mockFetchSse(frames: Array<{ readonly delayMs: number; readonly text: string }>): typeof fetch {
  return vi.fn((_url: string | URL | Request, init?: RequestInit) =>
    Promise.resolve(sseResponse(frames, init?.signal ?? undefined)),
  ) as unknown as typeof fetch
}

function makeTimedAnthropicStream(
  events: Array<{ readonly delayMs: number; readonly payload: Record<string, unknown> }>,
) {
  const ac = new AbortController()
  const abort = vi.fn(() => {
    ac.abort()
  })
  return {
    abort,
    finalMessage: vi.fn().mockResolvedValue({
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 2 },
    }),
    [Symbol.asyncIterator]: async function* () {
      for (const event of events) {
        if (ac.signal.aborted) throw new DOMException('Aborted', 'AbortError')
        if (event.delayMs > 0) {
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              clearTimeout(timer)
              reject(new DOMException('Aborted', 'AbortError'))
            }
            const timer = setTimeout(() => {
              ac.signal.removeEventListener('abort', onAbort)
              resolve()
            }, event.delayMs)
            ac.signal.addEventListener('abort', onAbort, { once: true })
          })
        }
        if (ac.signal.aborted) throw new DOMException('Aborted', 'AbortError')
        yield event.payload
      }
    },
  }
}

describe('Adapter stream stage timeout and thinking keepalive', () => {
  const originalFetch = global.fetch

  afterEach(() => {
    global.fetch = originalFetch
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it('AnthropicAdapter: aligns client.timeout with STREAM_TTFB_MS and survives slow prefill & thinking_delta while blocking ping keepalive', async () => {
    vi.stubEnv('CRABOT_STREAM_IDLE_MS', '60')
    vi.stubEnv('CRABOT_STREAM_TTFB_MS', '500')
    vi.resetModules()

    const { AnthropicAdapter } = await import('../../src/engine/anthropic-adapter.js')
    const adapter = new AnthropicAdapter({ endpoint: 'https://example.invalid', apikey: 'test-key' })
    expect((adapter as unknown as { client: { timeout: number } }).client.timeout).toBe(500)

    // 1) message_start handshake + slow prefill (120ms > 60ms idle) + thinking_delta keepalive + text
    const streamSpy = vi
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .spyOn((adapter as any).client.messages, 'stream')
      .mockReturnValueOnce(makeTimedAnthropicStream([
        { delayMs: 0, payload: { type: 'message_start', message: { id: 'm1' } } },
        { delayMs: 120, payload: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } },
        { delayMs: 30, payload: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'step 1' } } },
        { delayMs: 30, payload: { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } } },
        { delayMs: 10, payload: { type: 'content_block_stop', index: 0 } },
        { delayMs: 10, payload: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } } },
        { delayMs: 10, payload: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'done' } } },
        { delayMs: 0, payload: { type: 'content_block_stop', index: 1 } },
      ]))

    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      messages: [createUserMessage('hi')],
      systemPrompt: 'sys',
      tools: [],
      model: 'claude',
    })) {
      chunks.push(chunk)
    }
    expect(chunks.some((c) => c.type === 'heartbeat')).toBe(true)
    expect(chunks.some((c) => c.type === 'text_delta' && c.text === 'done')).toBe(true)

    // 2) Pure transport ping events after first text block MUST NOT renew idle timer
    const pingStream = makeTimedAnthropicStream([
      { delayMs: 0, payload: { type: 'message_start', message: { id: 'm2' } } },
      { delayMs: 0, payload: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
      { delayMs: 0, payload: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'start' } } },
      { delayMs: 25, payload: { type: 'ping' } },
      { delayMs: 25, payload: { type: 'ping' } },
      { delayMs: 50, payload: { type: 'ping' } },
      { delayMs: 50, payload: { type: 'content_block_stop', index: 0 } },
    ])
    streamSpy.mockReturnValueOnce(pingStream)

    const pingPromise = (async () => {
      for await (const _ of adapter.stream({
        messages: [createUserMessage('ping')],
        systemPrompt: 'sys',
        tools: [],
        model: 'claude',
      })) {
        // drain
      }
    })()
    await expect(pingPromise).rejects.toMatchObject({ name: 'StreamTimeoutError', phase: 'idle' })
    expect(pingStream.abort).toHaveBeenCalledTimes(1)
  })

  it('OpenAIResponsesAdapter: preserves ttfb across response.created/in_progress and emits heartbeat during reasoning deltas', async () => {
    vi.stubEnv('CRABOT_STREAM_IDLE_MS', '60')
    vi.stubEnv('CRABOT_STREAM_TTFB_MS', '500')
    vi.resetModules()

    const { OpenAIResponsesAdapter } = await import('../../src/engine/openai-responses-adapter.js')
    const adapter = new OpenAIResponsesAdapter({ endpoint: 'https://api.example.invalid/v1', apikey: 'k' })

    // 1) response.created handshake + slow prefill (120ms > 60ms idle) + reasoning deltas > 60ms
    global.fetch = mockFetchSse([
      { delayMs: 0, text: 'event: response.created\ndata: {"response":{"id":"resp_1"}}\n\n' },
      { delayMs: 20, text: 'event: response.in_progress\ndata: {"response":{"id":"resp_1"}}\n\n' },
      { delayMs: 100, text: 'event: response.output_item.added\ndata: {"item":{"type":"reasoning","id":"rs_1"}}\n\n' },
      { delayMs: 30, text: 'event: response.reasoning_summary_text.delta\ndata: {"delta":"thinking 1"}\n\n' },
      { delayMs: 30, text: 'event: response.reasoning_text.delta\ndata: {"delta":"thinking 2"}\n\n' },
      { delayMs: 30, text: 'event: response.output_text.delta\ndata: {"delta":"answer"}\n\n' },
      { delayMs: 0, text: 'event: response.completed\ndata: {"response":{"id":"resp_1","output":[],"usage":{"input_tokens":1,"output_tokens":1}}}\n\n' },
    ])

    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      messages: [createUserMessage('hi')],
      systemPrompt: 'sys',
      tools: [],
      model: 'gpt-test',
    })) {
      chunks.push(chunk)
    }
    expect(chunks.filter((c) => c.type === 'heartbeat')).toHaveLength(3)
    expect(chunks.some((c) => c.type === 'text_delta' && c.text === 'answer')).toBe(true)

    // 2) keepalive events after content delta do NOT renew idle timeout
    global.fetch = mockFetchSse([
      { delayMs: 0, text: 'event: response.created\ndata: {"response":{"id":"resp_2"}}\n\n' },
      { delayMs: 0, text: 'event: response.output_text.delta\ndata: {"delta":"hi"}\n\n' },
      { delayMs: 25, text: 'event: keepalive\ndata: {}\n\n' },
      { delayMs: 25, text: 'event: ping\ndata: {}\n\n' },
      { delayMs: 50, text: 'event: response.completed\ndata: {"response":{"id":"resp_2","output":[]}}\n\n' },
    ])

    await expect((async () => {
      for await (const _ of adapter.stream({
        messages: [createUserMessage('ping')],
        systemPrompt: 'sys',
        tools: [],
        model: 'gpt-test',
      })) {
        // drain
      }
    })()).rejects.toMatchObject({ name: 'StreamTimeoutError', phase: 'idle' })
  })

  it('GeminiAdapter: empty {} handshake frame stays in ttfb across slow prefill and real candidate switches into idle', async () => {
    vi.stubEnv('CRABOT_STREAM_IDLE_MS', '60')
    vi.stubEnv('CRABOT_STREAM_TTFB_MS', '500')
    vi.resetModules()

    const { GeminiAdapter } = await import('../../src/engine/gemini-adapter.js')
    const adapter = new GeminiAdapter({ endpoint: 'https://gemini.example.invalid', apikey: 'k' })

    // 1) Empty {} handshake + 120ms slow prefill (> 60ms idle) + real response
    global.fetch = mockFetchSse([
      { delayMs: 0, text: 'data: {}\n\n' },
      { delayMs: 120, text: 'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"gemini ok"}]},"finishReason":"STOP"}]}\n\n' },
    ])

    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      messages: [createUserMessage('hi')],
      systemPrompt: 'sys',
      tools: [],
      model: 'gemini-test',
    })) {
      chunks.push(chunk)
    }
    expect(chunks.some((c) => c.type === 'text_delta' && c.text === 'gemini ok')).toBe(true)

    // 2) Real candidate part switches phase to idle -> subsequent 100ms stall fails with idle timeout
    global.fetch = mockFetchSse([
      { delayMs: 0, text: 'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"partial"}]}}]}\n\n' },
      { delayMs: 100, text: 'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"late"}]},"finishReason":"STOP"}]}\n\n' },
    ])

    let caught: unknown
    try {
      for await (const _ of adapter.stream({
        messages: [createUserMessage('hi')],
        systemPrompt: 'sys',
        tools: [],
        model: 'gemini-test',
      })) {
        // drain
      }
    } catch (err) {
      caught = err
    }
    expect(caught).toMatchObject({ name: 'StreamTimeoutError', phase: 'idle' })
  })
})
