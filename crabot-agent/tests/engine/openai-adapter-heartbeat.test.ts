import { afterEach, describe, expect, it, vi } from 'vitest'
import { createUserMessage, type StreamChunk } from '../../src/engine/types.js'
import { StreamProcessor } from '../../src/engine/stream-processor.js'

describe('OpenAIAdapter streaming heartbeat during <thinking> buffering', () => {
  const originalFetch = global.fetch

  afterEach(() => {
    global.fetch = originalFetch
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it('emits heartbeat while buffering <thinking> and survives short idleMs timeout', async () => {
    vi.stubEnv('CRABOT_STREAM_IDLE_MS', '60')
    vi.stubEnv('CRABOT_STREAM_TTFB_MS', '500')
    vi.resetModules()

    const { OpenAIAdapter } = await import('../../src/engine/openai-adapter.js')
    const encoder = new TextEncoder()
    const events = [
      { id: 'c1', choices: [{ index: 0, delta: { role: 'assistant', content: '<thinking>' }, finish_reason: null }] },
      { id: 'c1', choices: [{ index: 0, delta: { content: 'step 1 ' }, finish_reason: null }] },
      { id: 'c1', choices: [{ index: 0, delta: { content: 'step 2 ' }, finish_reason: null }] },
      { id: 'c1', choices: [{ index: 0, delta: { content: 'step 3 ' }, finish_reason: null }] },
      { id: 'c1', choices: [{ index: 0, delta: { content: 'step 4' }, finish_reason: null }] },
      { id: 'c1', choices: [{ index: 0, delta: { content: '</thinking>{"verdict":"allow","issues":[]}' }, finish_reason: null }] },
      { id: 'c1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    ]

    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (let i = 0; i < events.length; i++) {
          if (i > 0) await new Promise((resolve) => setTimeout(resolve, 25))
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(events[i])}\n\n`))
        }
        controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        controller.close()
      },
    })
    global.fetch = vi.fn().mockResolvedValue(new Response(body, { status: 200 })) as unknown as typeof fetch

    const adapter = new OpenAIAdapter({ endpoint: 'https://mirror.example.ai/v1', apikey: 'k' })
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      messages: [createUserMessage('review')],
      systemPrompt: 'sys',
      tools: [],
      model: 'deepseek-flash',
    })) {
      chunks.push(chunk)
    }

    expect(chunks.some((chunk) => chunk.type === 'heartbeat')).toBe(true)

    const processor = new StreamProcessor()
    for (const chunk of chunks) processor.process(chunk)
    const result = processor.finalize()
    expect(result.reasoningBlocks).toEqual([
      { type: 'raw_reasoning', data: { reasoning_content: 'step 1 step 2 step 3 step 4' } },
    ])
    expect(result.text).toBe('{"verdict":"allow","issues":[]}')
    expect(result.stopReason).toBe('end_turn')
  })

  it('emits heartbeat for unmapped reasoning deltas instead of triggering idle timeout', async () => {
    vi.stubEnv('CRABOT_STREAM_IDLE_MS', '60')
    vi.stubEnv('CRABOT_STREAM_TTFB_MS', '500')
    vi.resetModules()

    const { OpenAIAdapter } = await import('../../src/engine/openai-adapter.js')
    const encoder = new TextEncoder()
    const events = [
      { id: 'c2', choices: [{ index: 0, delta: { role: 'assistant', reasoning: 'part 1 ' }, finish_reason: null }] },
      { id: 'c2', choices: [{ index: 0, delta: { reasoning: 'part 2 ' }, finish_reason: null }] },
      { id: 'c2', choices: [{ index: 0, delta: { reasoning: 'part 3 ' }, finish_reason: null }] },
      { id: 'c2', choices: [{ index: 0, delta: { content: 'done' }, finish_reason: null }] },
      { id: 'c2', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    ]

    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (let i = 0; i < events.length; i++) {
          if (i > 0) await new Promise((resolve) => setTimeout(resolve, 25))
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(events[i])}\n\n`))
        }
        controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        controller.close()
      },
    })
    global.fetch = vi.fn().mockResolvedValue(new Response(body, { status: 200 })) as unknown as typeof fetch

    const adapter = new OpenAIAdapter({ endpoint: 'https://mirror.example.ai/v1', apikey: 'k' })
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      messages: [createUserMessage('hi')],
      systemPrompt: 'sys',
      tools: [],
      model: 'deepseek-flash',
    })) {
      chunks.push(chunk)
    }

    expect(chunks.some((chunk) => chunk.type === 'heartbeat')).toBe(true)
    const processor = new StreamProcessor()
    for (const chunk of chunks) processor.process(chunk)
    expect(processor.finalize().text).toBe('done')
  })

  it('keeps full ttfbMs budget when frame 1 is only an empty role handshake before slow prefill', async () => {
    vi.stubEnv('CRABOT_STREAM_IDLE_MS', '60')
    vi.stubEnv('CRABOT_STREAM_TTFB_MS', '500')
    vi.resetModules()

    const { OpenAIAdapter } = await import('../../src/engine/openai-adapter.js')
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id: 'c3', choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n`))
        await new Promise((resolve) => setTimeout(resolve, 120))
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id: 'c3', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] })}\n\n`))
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id: 'c3', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`))
        controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        controller.close()
      },
    })
    global.fetch = vi.fn().mockResolvedValue(new Response(body, { status: 200 })) as unknown as typeof fetch

    const adapter = new OpenAIAdapter({ endpoint: 'https://mirror.example.ai/v1', apikey: 'k' })
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      messages: [createUserMessage('hi')],
      systemPrompt: 'sys',
      tools: [],
      model: 'local-qwen',
    })) {
      chunks.push(chunk)
    }

    expect(chunks.some((chunk) => chunk.type === 'heartbeat')).toBe(false)
    const processor = new StreamProcessor()
    for (const chunk of chunks) processor.process(chunk)
    expect(processor.finalize().text).toBe('ok')
  })
})
