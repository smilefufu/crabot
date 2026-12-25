import { describe, expect, it, vi } from 'vitest'
import {
  ProviderConcurrencyGate,
  DEFAULT_PROVIDER_MAX_CONCURRENCY,
} from '../../src/engine/provider-concurrency.js'
import { callNonStreaming, createAdapter, type LLMAdapter } from '../../src/engine/llm-adapter.js'
import { createUserMessage } from '../../src/engine/types.js'
import { isOverloadedError, isRetryableError } from '../../src/engine/retry-utils.js'
import { withStreamTimeout } from '../../src/engine/stream-timeout.js'

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('ProviderConcurrencyGate', () => {
  it('defaults to limit 3 and supports per-provider dynamic overrides via configureProvider', async () => {
    const gate = new ProviderConcurrencyGate()
    expect(gate.getLimit('p-default')).toBe(DEFAULT_PROVIDER_MAX_CONCURRENCY)

    const l1 = await gate.acquire('p-default', { priority: 'high' })
    const l2 = await gate.acquire('p-default', { priority: 'high' })
    const l3 = await gate.acquire('p-default', { priority: 'high' })
    expect(l1.status).toBe('acquired')
    expect(gate.getSnapshot('p-default').activeTotal).toBe(3)

    let acquired4 = false
    const p4 = gate.acquire('p-default', { priority: 'high' }).then((lease) => {
      acquired4 = true
      return lease
    })
    await Promise.resolve()
    expect(acquired4).toBe(false)
    expect(gate.getSnapshot('p-default').queuedHigh).toBe(1)

    // Raising limit dynamically wakes queued waiter immediately without releasing active slots
    gate.configureProvider('p-default', 4)
    const l4 = await p4
    expect(acquired4).toBe(true)
    expect(l4.status).toBe('acquired')

    // Isolated bucket for another provider
    const other = await gate.acquire('p-other', { priority: 'high' })
    expect(other.status).toBe('acquired')

    if (l1.status === 'acquired') l1.release()
    if (l2.status === 'acquired') l2.release()
    if (l3.status === 'acquired') l3.release()
    if (l4.status === 'acquired') l4.release()
    if (other.status === 'acquired') other.release()
  })

  it('caps low priority at 1 concurrent slot when limit >= 2 and preempts with high FIFO', async () => {
    const gate = new ProviderConcurrencyGate()
    gate.configureProvider('p-1', 3)
    const order: string[] = []

    const low1 = await gate.acquire('p-1', { priority: 'low' })
    expect(low1.status).toBe('acquired')
    const low2Promise = gate.acquire('p-1', { priority: 'low' }).then((lease) => {
      order.push('low2')
      return lease
    })
    await Promise.resolve()
    // Even though 2 slots remain free, second low-priority request must wait
    expect(gate.getSnapshot('p-1')).toMatchObject({ activeLow: 1, activeTotal: 1, queuedLow: 1 })
    expect(order).toEqual([])

    // Fill remaining 2 slots with high-priority requests
    const high1 = await gate.acquire('p-1', { priority: 'high' })
    const high2 = await gate.acquire('p-1', { priority: 'high' })
    expect(gate.getSnapshot('p-1')).toMatchObject({ activeTotal: 3, activeHigh: 2, activeLow: 1 })

    const high3Promise = gate.acquire('p-1', { priority: 'high' }).then((lease) => {
      order.push('high3')
      return lease
    })
    await Promise.resolve()

    if (high1.status === 'acquired') high1.release()
    const high3 = await high3Promise
    expect(order).toEqual(['high3'])

    // Release low1 -> low2 can now enter even while high2/high3 run
    if (low1.status === 'acquired') low1.release()
    const low2 = await low2Promise
    expect(order).toEqual(['high3', 'low2'])

    if (high2.status === 'acquired') high2.release()
    if (high3.status === 'acquired') high3.release()
    if (low2.status === 'acquired') low2.release()
  })

  it('allows low priority when limit === 1 is idle (anti-starvation) and grants high ahead of queued low', async () => {
    const gate = new ProviderConcurrencyGate()
    gate.configureProvider('p-single', 1)

    const low1 = await gate.acquire('p-single', { priority: 'low' })
    expect(low1.status).toBe('acquired')
    expect(gate.getSnapshot('p-single')).toMatchObject({ activeLow: 1, activeTotal: 1 })

    const order: string[] = []
    const low2Promise = gate.acquire('p-single', { priority: 'low' }).then((lease) => {
      order.push('low2')
      return lease
    })
    const highPromise = gate.acquire('p-single', { priority: 'high' }).then((lease) => {
      order.push('high')
      return lease
    })

    if (low1.status === 'acquired') low1.release()
    const high = await highPromise
    expect(order).toEqual(['high'])
    expect(gate.getSnapshot('p-single').queuedLow).toBe(1)

    if (high.status === 'acquired') high.release()
    const low2 = await low2Promise
    expect(order).toEqual(['high', 'low2'])
    if (low2.status === 'acquired') low2.release()
  })

  it('aborts queued waiter cleanly on AbortSignal without leaking slots', async () => {
    const gate = new ProviderConcurrencyGate()
    gate.configureProvider('p-abort', 1)
    const holder = await gate.acquire('p-abort', { priority: 'high' })

    const controller = new AbortController()
    const queued = gate.acquire('p-abort', { priority: 'high', signal: controller.signal })
    controller.abort()
    await expect(queued).rejects.toMatchObject({ name: 'AbortError' })
    expect(gate.getSnapshot('p-abort').queuedHigh).toBe(0)

    if (holder.status === 'acquired') holder.release()
    expect(gate.getSnapshot('p-abort').activeTotal).toBe(0)
  })
})

describe('callNonStreaming concurrency gate integration & retry classification', () => {
  it('recognizes gateway_concurrency_limit as overloaded and retryable', () => {
    const err = Object.assign(new Error('429'), {
      status: 429,
      error: { code: 'gateway_concurrency_limit', message: 'too many requests' },
    })
    expect(isOverloadedError(err)).toBe(true)
    expect(isRetryableError(err)).toBe(true)
  })

  it('releases provider slot before retry backoff sleep and excludes queue time from connection_recovery elapsedMs', async () => {
    vi.useFakeTimers()
    try {
      const gate = new ProviderConcurrencyGate()
      gate.configureProvider('prov-retry', 1)

      const events: string[] = []
      const retryEvents: Array<{ elapsedMs: number; retryMode: string }> = []
      const holder = await gate.acquire('prov-retry', { priority: 'high' })

      const adapter: LLMAdapter = {
        traceIdentity: { providerId: 'prov-retry', format: 'openai' },
        stream: async function* () {
          events.push('stream-start')
          if (events.filter(e => e === 'stream-start').length === 1) {
            throw Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' })
          }
          yield { type: 'text_delta', text: 'ok' }
          yield { type: 'message_end', stopReason: 'end_turn' }
        },
        updateConfig: () => {},
      }

      const callPromise = callNonStreaming(adapter, {
        messages: [createUserMessage('hi')],
        systemPrompt: 'sys',
        tools: [],
        model: 'm1',
        concurrencyGate: gate,
        onRetry: (event) => {
          retryEvents.push({ elapsedMs: event.elapsedMs, retryMode: event.retryMode })
          // Slot MUST already be released when entering retry sleep
          expect(gate.getSnapshot('prov-retry').activeTotal).toBe(0)
        },
      })

      // Hold slot for 60s before callNonStreaming starts attempt #1 (must NOT inflate elapsedMs)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(events).toEqual([])
      if (holder.status === 'acquired') holder.release()
      await vi.advanceTimersByTimeAsync(0)

      // While callNonStreaming is sleeping for retry, another high-priority caller must be able to acquire
      const concurrentOther = await gate.acquire('prov-retry', { priority: 'high' })
      expect(concurrentOther.status).toBe('acquired')
      if (concurrentOther.status === 'acquired') concurrentOther.release()

      await vi.advanceTimersByTimeAsync(10_000)
      const response = await callPromise
      expect(response.content[0]).toEqual({ type: 'text', text: 'ok' })
      expect(retryEvents).toHaveLength(1)
      expect(retryEvents[0].retryMode).toBe('connection_recovery')
      expect(retryEvents[0].elapsedMs).toBeLessThan(50)
      expect(gate.getSnapshot('prov-retry').activeTotal).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('excludes queue wait time from withStreamTimeout inside adapter.stream', async () => {
    vi.useFakeTimers()
    try {
      const gate = new ProviderConcurrencyGate()
      gate.configureProvider('prov-timeout', 1)
      const blocker = await gate.acquire('prov-timeout', { priority: 'high' })
      let streamEntered = false

      const adapter: LLMAdapter = {
        traceIdentity: { providerId: 'prov-timeout', format: 'openai' },
        stream: (params) => withStreamTimeout(async function* () {
          streamEntered = true
          yield { type: 'text_delta', text: 'after-long-queue' }
          yield { type: 'message_end', stopReason: 'end_turn' }
        }, params.signal, { ttfbMs: 120_000, idleMs: 120_000 }),
        updateConfig: () => {},
      }

      const pending = callNonStreaming(adapter, {
        messages: [createUserMessage('hi')],
        systemPrompt: 'sys',
        tools: [],
        model: 'm1',
        concurrencyGate: gate,
      })

      // Queue for 150s (> 120s ttfbMs): stream has not started, so withStreamTimeout never starts/trips
      await vi.advanceTimersByTimeAsync(150_000)
      expect(streamEntered).toBe(false)

      if (blocker.status === 'acquired') blocker.release()
      await vi.advanceTimersByTimeAsync(0)
      const res = await pending
      expect(streamEntered).toBe(true)
      expect(res.content[0]).toEqual({ type: 'text', text: 'after-long-queue' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('wakes queued waiter on config change without consuming requestAttempt budget', async () => {
    const gate = new ProviderConcurrencyGate()
    gate.configureProvider('prov-old', 1)
    gate.configureProvider('prov-new', 1)

    const blocker = await gate.acquire('prov-old', { priority: 'high' })
    const oldStreams = vi.fn()
    const newAdapter: LLMAdapter = {
      traceIdentity: { providerId: 'prov-new', format: 'openai' },
      stream: async function* () {
        yield { type: 'text_delta', text: 'switched' }
        yield { type: 'message_end', stopReason: 'end_turn' }
      },
      updateConfig: () => {},
    }
    const oldAdapter: LLMAdapter = {
      traceIdentity: { providerId: 'prov-old', format: 'openai' },
      stream: async function* () {
        oldStreams()
        yield { type: 'message_end', stopReason: 'end_turn' }
      },
      updateConfig: () => {},
    }

    let generation = 1
    let configListener: (() => void) | undefined
    const p = callNonStreaming(oldAdapter, {
      messages: [createUserMessage('hi')],
      systemPrompt: 'sys',
      tools: [],
      model: 'old-m',
      concurrencyGate: gate,
      subscribeConfigChanged: (listener) => {
        configListener = listener
        return () => { if (configListener === listener) configListener = undefined }
      },
      configGeneration: () => generation,
      initialConfigGeneration: 1,
      onConfigChanged: async () => ({ adapter: newAdapter, model: 'new-m' }),
    })

    await Promise.resolve()
    expect(gate.getSnapshot('prov-old').queuedHigh).toBe(1)

    generation = 2
    configListener?.()

    const res = await p
    expect(res.content[0]).toEqual({ type: 'text', text: 'switched' })
    expect(oldStreams).not.toHaveBeenCalled()
    expect(res.diagnostics?.retries).toBe(0)
    expect(gate.getSnapshot('prov-old').queuedHigh).toBe(0)
    if (blocker.status === 'acquired') blocker.release()
  })

  it('createAdapter attaches safe traceIdentity without credential leaks and configures gate', () => {
    const gate = new ProviderConcurrencyGate()
    gate.configureProvider('p-safe', 5)
    const adapter = createAdapter({
      endpoint: 'https://secret-relay.example/v1',
      apikey: 'sk-super-secret',
      format: 'openai',
      providerId: 'p-safe',
      maxConcurrency: 7,
    })
    expect(adapter.traceIdentity).toEqual({ providerId: 'p-safe', format: 'openai' })
    expect(JSON.stringify(adapter.traceIdentity)).not.toContain('sk-super-secret')
    expect(JSON.stringify(adapter.traceIdentity)).not.toContain('secret-relay.example')
  })
})
