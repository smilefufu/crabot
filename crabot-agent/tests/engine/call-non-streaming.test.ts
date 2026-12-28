import { describe, it, expect, vi } from 'vitest'
import { callNonStreaming, type LLMAdapter, type LLMStreamParams } from '../../src/engine/llm-adapter'
import { HttpResponseError, OVERLOADED_WITHOUT_RETRY_AFTER_MAX_RETRIES, StreamTimeoutError } from '../../src/engine/retry-utils'
import type { StreamChunk } from '../../src/engine/types'

function makeMockAdapter(chunks: StreamChunk[]): LLMAdapter {
  return {
    async *stream(_params: LLMStreamParams): AsyncGenerator<StreamChunk> {
      for (const chunk of chunks) {
        yield chunk
      }
    },
    updateConfig() {},
  }
}

const defaultParams: LLMStreamParams = {
  messages: [],
  systemPrompt: 'test',
  tools: [],
  model: 'test-model',
}

describe('callNonStreaming', () => {
  it('should collect text from streaming response', async () => {
    const adapter = makeMockAdapter([
      { type: 'message_start', messageId: 'msg_1' },
      { type: 'text_delta', text: 'Hello' },
      { type: 'text_delta', text: ' world' },
      { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } },
    ])

    const result = await callNonStreaming(adapter, defaultParams)

    expect(result.content).toEqual([{ type: 'text', text: 'Hello world' }])
    expect(result.stopReason).toBe('end_turn')
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5 })
  })

  it('should collect tool_use blocks', async () => {
    const adapter = makeMockAdapter([
      { type: 'message_start', messageId: 'msg_1' },
      { type: 'tool_use_start', id: 'tu_1', name: 'reply' },
      { type: 'tool_use_delta', id: 'tu_1', inputJson: '{"text":' },
      { type: 'tool_use_delta', id: 'tu_1', inputJson: '"Hi"}' },
      { type: 'tool_use_end', id: 'tu_1' },
      { type: 'message_end', stopReason: 'tool_use' },
    ])

    const result = await callNonStreaming(adapter, defaultParams)

    expect(result.stopReason).toBe('tool_use')
    expect(result.content).toHaveLength(1)
    expect(result.content[0].type).toBe('tool_use')
    if (result.content[0].type === 'tool_use') {
      expect(result.content[0].name).toBe('reply')
      expect(result.content[0].input).toEqual({ text: 'Hi' })
    }
  })

  it('should collect both text and tool_use blocks', async () => {
    const adapter = makeMockAdapter([
      { type: 'message_start', messageId: 'msg_1' },
      { type: 'text_delta', text: 'Let me think...' },
      { type: 'tool_use_start', id: 'tu_1', name: 'query_tasks' },
      { type: 'tool_use_delta', id: 'tu_1', inputJson: '{}' },
      { type: 'tool_use_end', id: 'tu_1' },
      { type: 'message_end', stopReason: 'tool_use' },
    ])

    const result = await callNonStreaming(adapter, defaultParams)

    expect(result.content).toHaveLength(2)
    expect(result.content[0].type).toBe('text')
    expect(result.content[1].type).toBe('tool_use')
  })

  it('should throw on error chunk', async () => {
    const adapter = makeMockAdapter([
      { type: 'error', error: 'API rate limit exceeded' },
    ])

    await expect(callNonStreaming(adapter, defaultParams)).rejects.toThrow('API rate limit exceeded')
  })

  it('should handle empty response (no text, no tools)', async () => {
    const adapter = makeMockAdapter([
      { type: 'message_start', messageId: 'msg_1' },
      { type: 'message_end', stopReason: 'end_turn' },
    ])

    const result = await callNonStreaming(adapter, defaultParams)

    expect(result.content).toEqual([])
    expect(result.stopReason).toBe('end_turn')
  })

  it('should handle response without usage info', async () => {
    const adapter = makeMockAdapter([
      { type: 'message_start', messageId: 'msg_1' },
      { type: 'text_delta', text: 'OK' },
      { type: 'message_end', stopReason: 'end_turn' },
    ])

    const result = await callNonStreaming(adapter, defaultParams)

    expect(result.usage).toBeUndefined()
  })

  it('retries the whole stream when mid-stream throws a retryable error', async () => {
    let attempt = 0
    const adapter: LLMAdapter = {
      async *stream(): AsyncGenerator<StreamChunk> {
        attempt++
        yield { type: 'message_start', messageId: 'msg' }
        yield { type: 'text_delta', text: 'partial' }
        if (attempt === 1) {
          // 模拟 mid-stream socket drop（material 已 yield，streamWithRetry 救不了）
          // ETIMEDOUT 是 retryable code
          const e = new Error('socket dropped') as Error & { code?: string }
          e.code = 'ETIMEDOUT'
          throw e
        }
        // 第二次 attempt：完整发完
        yield { type: 'text_delta', text: ' rest' }
        yield { type: 'message_end', stopReason: 'end_turn' }
      },
      updateConfig() {},
    }

    const result = await callNonStreaming(adapter, {
      ...defaultParams,
      signal: new AbortController().signal,
    })

    expect(attempt).toBe(2)
    expect(result.content).toEqual([{ type: 'text', text: 'partial rest' }])
    expect(result.stopReason).toBe('end_turn')
  }, 30_000)

  it('does not retry non-retryable errors mid-stream', async () => {
    let attempt = 0
    const adapter: LLMAdapter = {
      async *stream(): AsyncGenerator<StreamChunk> {
        attempt++
        yield { type: 'message_start', messageId: 'msg' }
        throw new Error('400 bad request: invalid params')
      },
      updateConfig() {},
    }
    await expect(callNonStreaming(adapter, defaultParams)).rejects.toThrow('400 bad request')
    expect(attempt).toBe(1)
  })

  it('invokes onRetry callback on mid-stream retry', async () => {
    let attempt = 0
    const adapter: LLMAdapter = {
      async *stream(): AsyncGenerator<StreamChunk> {
        attempt++
        yield { type: 'message_start', messageId: 'msg' }
        yield { type: 'text_delta', text: 'partial' }
        if (attempt === 1) {
          const e = new Error('socket dropped') as Error & { code?: string }
          e.code = 'ETIMEDOUT'
          throw e
        }
        yield { type: 'text_delta', text: ' rest' }
        yield { type: 'message_end', stopReason: 'end_turn' }
      },
      updateConfig() {},
    }

    const retries: Array<{ attempt: number; source: string; error: string }> = []
    await callNonStreaming(adapter, {
      ...defaultParams,
      signal: new AbortController().signal,
      onRetry: (e) => {
        retries.push({ attempt: e.attempt, source: e.source, error: e.error.message })
      },
    })

    expect(retries).toHaveLength(1)
    expect(retries[0].attempt).toBe(1)
    // 重试层扁平化后 source 统一为 'stream'（由 callNonStreaming 单层处理）
    expect(retries[0].source).toBe('stream')
    expect(retries[0].error).toBe('socket dropped')
  }, 30_000)

  it('still retries when the first stream attempt runs longer than the old retry window', async () => {
    vi.useFakeTimers()
    try {
      let attempt = 0
      const adapter: LLMAdapter = {
        async *stream(): AsyncGenerator<StreamChunk> {
          attempt++
          yield { type: 'message_start', messageId: 'msg' }
          yield { type: 'text_delta', text: 'partial' }
          if (attempt === 1) {
            vi.setSystemTime(Date.now() + 301_000)
            const e = new TypeError('terminated') as TypeError & { cause?: Error }
            e.cause = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })
            throw e
          }
          yield { type: 'text_delta', text: ' recovered' }
          yield { type: 'message_end', stopReason: 'end_turn' }
        },
        updateConfig() {},
      }

      const resultPromise = callNonStreaming(adapter, {
        ...defaultParams,
        onRetry: () => undefined,
      })
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersToNextTimerAsync()
      const result = await resultPromise

      expect(attempt).toBe(2)
      expect(result.content).toEqual([{ type: 'text', text: 'partial recovered' }])
      expect(result.diagnostics?.retries).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('caps total attempts at DEFAULT_MAX_RETRIES + 1 (single retry layer)', async () => {
    vi.useFakeTimers()
    try {
      let attempt = 0
      const adapter: LLMAdapter = {
        async *stream(): AsyncGenerator<StreamChunk> {
          attempt++
          yield { type: 'message_start', messageId: 'msg' }
          throw new HttpResponseError(503, 'temporarily unavailable', 'test')
        },
        updateConfig() {},
      }

      // 退避 1+2+4+8+8 = 23s 后耗尽 DEFAULT_MAX_RETRIES
      const expectation = expect(callNonStreaming(adapter, defaultParams)).rejects.toThrow(/次尝试/)
      await vi.advanceTimersByTimeAsync(24_000)
      await expectation
      expect(attempt).toBe(6)
    } finally {
      vi.useRealTimers()
    }
  })

  it('fails fast on quota-class 429 without any retry', async () => {
    let attempt = 0
    const adapter: LLMAdapter = {
      async *stream(): AsyncGenerator<StreamChunk> {
        attempt++
        yield { type: 'message_start', messageId: 'msg' }
        throw new HttpResponseError(429, JSON.stringify({ error: { code: 'insufficient_quota' } }), 'test')
      },
      updateConfig() {},
    }

    await expect(callNonStreaming(adapter, defaultParams)).rejects.toThrow(/insufficient_quota/)
    expect(attempt).toBe(1)
  })

  it('limits generic 429 (no Retry-After) to 3 retries before giving up', async () => {
    vi.useFakeTimers()
    try {
      let attempt = 0
      const adapter: LLMAdapter = {
        async *stream(): AsyncGenerator<StreamChunk> {
          attempt++
          yield { type: 'message_start', messageId: 'msg' }
          throw new HttpResponseError(429, 'Too Many Requests', 'test')
        },
        updateConfig() {},
      }

      const expectation = expect(callNonStreaming(adapter, defaultParams)).rejects.toThrow(/次尝试/)
      await vi.advanceTimersByTimeAsync(10_000)
      await expectation
      expect(attempt).toBe(OVERLOADED_WITHOUT_RETRY_AFTER_MAX_RETRIES + 1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('honors Retry-After delay on 429 retries', async () => {
    vi.useFakeTimers()
    try {
      let attempt = 0
      const delays: number[] = []
      const adapter: LLMAdapter = {
        async *stream(): AsyncGenerator<StreamChunk> {
          attempt++
          yield { type: 'message_start', messageId: 'msg' }
          if (attempt === 1) {
            throw new HttpResponseError(429, 'rate limited', 'test', 7_000)
          }
          yield { type: 'text_delta', text: 'ok' }
          yield { type: 'message_end', stopReason: 'end_turn' }
        },
        updateConfig() {},
      }

      const resultPromise = callNonStreaming(adapter, {
        ...defaultParams,
        onRetry: (e) => delays.push(e.delayMs),
      })
      // Retry-After=7000ms：7s 内不应发起第二次 attempt
      await vi.advanceTimersByTimeAsync(6_999)
      expect(attempt).toBe(1)
      await vi.advanceTimersByTimeAsync(1)
      const result = await resultPromise
      expect(attempt).toBe(2)
      expect(delays).toEqual([7_000])
      expect(result.content).toEqual([{ type: 'text', text: 'ok' }])
    } finally {
      vi.useRealTimers()
    }
  })

  it('wakes retry sleep early on config change and switches adapter/model for the next attempt', async () => {
    vi.useFakeTimers()
    try {
      const configChanged = new AbortController()
      let attempt = 0
      const modelsSeen: string[] = []
      // adapterA 只会失败；成功路径必须真的经过被换上的 adapterB，
      // 断言「adapter 被替换」而不只是 model 透传。
      const adapterA: LLMAdapter = {
        async *stream(params: LLMStreamParams): AsyncGenerator<StreamChunk> {
          attempt++
          modelsSeen.push(params.model)
          yield { type: 'message_start', messageId: 'msg' }
          throw new HttpResponseError(429, 'rate limited', 'test', 60_000)
        },
        updateConfig() {},
      }
      const adapterB: LLMAdapter = {
        async *stream(params: LLMStreamParams): AsyncGenerator<StreamChunk> {
          attempt++
          modelsSeen.push(params.model)
          yield { type: 'message_start', messageId: 'msg' }
          yield { type: 'text_delta', text: 'from-' + params.model }
          yield { type: 'message_end', stopReason: 'end_turn' }
        },
        updateConfig() {},
      }

      const resultPromise = callNonStreaming(adapterA, {
        ...defaultParams,
        model: 'old-model',
        configChangedSignal: configChanged.signal,
        onConfigChanged: async () => ({ adapter: adapterB, model: 'new-model' }),
      })

      // 第一次 attempt 失败后进入 60s Retry-After sleep；1s 时配置落地 → 提前唤醒
      await vi.advanceTimersByTimeAsync(1_000)
      configChanged.abort()
      const result = await resultPromise

      expect(attempt).toBe(2)
      expect(modelsSeen).toEqual(['old-model', 'new-model'])
      expect(result.content).toEqual([{ type: 'text', text: 'from-new-model' }])
    } finally {
      vi.useRealTimers()
    }
  })

  it('consumes a generation change that landed outside the sleep window, then resumes normal backoff (stale-signal regression)', async () => {
    vi.useFakeTimers()
    try {
      // 场景（review 风险 2）：configChangedSignal 在上一轮已被 abort（一次性信号），
      // 且变更代数在 attempt 之间前进。要求：①立即换新配置且跳过一次 sleep；
      // ②之后的退避恢复正常——Retry-After 指定的等待不被归零。
      const configChanged = new AbortController()
      let generation = 1
      let attempt = 0
      const modelsSeen: string[] = []
      const adapterA: LLMAdapter = {
        async *stream(params: LLMStreamParams): AsyncGenerator<StreamChunk> {
          attempt++
          modelsSeen.push(params.model)
          yield { type: 'message_start', messageId: 'msg' }
          throw new HttpResponseError(429, 'rate limited', 'test', 5_000)
        },
        updateConfig() {},
      }
      const adapterB: LLMAdapter = {
        async *stream(params: LLMStreamParams): AsyncGenerator<StreamChunk> {
          attempt++
          modelsSeen.push(params.model)
          // per-model 参数必须随切换一并替换：旧模型显式带 max_tokens=8192，
          // 新模型无该配置 → 请求中不得出现 max_tokens
          expect(params.maxTokens).toBeUndefined()
          expect(params.thinking).toBeUndefined()
          yield { type: 'message_start', messageId: 'msg' }
          if (attempt === 2) {
            // 换到新 provider 后仍被限流（无 Retry-After → 通用 429 路径，1s 退避）
            throw new HttpResponseError(429, 'slow down', 'test')
          }
          yield { type: 'text_delta', text: 'from-' + params.model }
          yield { type: 'message_end', stopReason: 'end_turn' }
        },
        updateConfig() {},
      }

      const resultPromise = callNonStreaming(adapterA, {
        ...defaultParams,
        model: 'old-model',
        maxTokens: 8192,
        thinking: { level: 'high' },
        // 模拟同一次 run 中更早的变更已把信号耗掉
        configChangedSignal: configChanged.signal,
        configGeneration: () => generation,
        onConfigChanged: async () => ({ adapter: adapterB, model: 'new-model', maxTokens: undefined, thinking: undefined }),
      })

      // attempt 1（adapterA）失败：generation 已前进 → 不 sleep，立即换 adapterB
      generation = 2
      await vi.advanceTimersByTimeAsync(0)
      expect(attempt).toBe(2)
      expect(modelsSeen).toEqual(['old-model', 'new-model'])

      // attempt 2（adapterB）失败（通用 429；配置切换不消耗配额，因此仍为 index 0 → 1s 退避）：信号已 aborted、
      // generation 未变，退避必须照常等待——1s 内不得发起第三次 attempt
      await vi.advanceTimersByTimeAsync(999)
      expect(attempt).toBe(2)
      await vi.advanceTimersByTimeAsync(1)
      const result = await resultPromise

      expect(attempt).toBe(3)
      expect(modelsSeen).toEqual(['old-model', 'new-model', 'new-model'])
      expect(result.content).toEqual([{ type: 'text', text: 'from-new-model' }])
    } finally {
      vi.useRealTimers()
    }
  })

  it('gives up immediately when Retry-After exceeds RETRY_AFTER_MAX_MS', async () => {
    vi.useFakeTimers()
    try {
      let attempt = 0
      const adapter: LLMAdapter = {
        async *stream(): AsyncGenerator<StreamChunk> {
          attempt++
          yield { type: 'message_start', messageId: 'msg' }
          throw new HttpResponseError(429, 'come back in an hour', 'test', 3_600_000)
        },
        updateConfig() {},
      }

      const expectation = expect(callNonStreaming(adapter, defaultParams)).rejects.toThrow(/次尝试/)
      // 不推进任何时间：不得发起第二次 attempt
      await expectation
      expect(attempt).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('still switches to the new provider when the change lands on the final failed attempt (review 3rd regression)', async () => {
    vi.useFakeTimers()
    try {
      // 场景：旧 provider 连续失败到第 6 次（配额耗尽边缘），配置变更恰好落在
      // 最后一次失败上 → 必须换新 provider 再试一次，而不是直接放弃。
      const configChanged = new AbortController()
      let generation = 1
      let attempt = 0
      const adapterA: LLMAdapter = {
        async *stream(params: LLMStreamParams): AsyncGenerator<StreamChunk> {
          attempt++
          yield { type: 'message_start', messageId: 'msg' }
          // HTTP 503 使用有限重试预算；ETIMEDOUT 走独立的长连接恢复，
          // 不适用于本用例要验证的最后一次有限重试边界。
          throw new HttpResponseError(503, 'dead provider A', 'test')
        },
        updateConfig() {},
      }
      const adapterB: LLMAdapter = {
        async *stream(params: LLMStreamParams): AsyncGenerator<StreamChunk> {
          attempt++
          yield { type: 'message_start', messageId: 'msg' }
          yield { type: 'text_delta', text: 'saved-by-' + params.model }
          yield { type: 'message_end', stopReason: 'end_turn' }
        },
        updateConfig() {},
      }

      const resultPromise = callNonStreaming(adapterA, {
        ...defaultParams,
        model: 'old-model',
        configChangedSignal: configChanged.signal,
        configGeneration: () => generation,
        onConfigChanged: async () => ({ adapter: adapterB, model: 'new-model' }),
      })

      // 退避 1+2+4+8+8 = 23s：变更落在第 6 次失败（idx5，原配额的最后一次）上
      await vi.advanceTimersByTimeAsync(22_000)
      expect(attempt).toBe(5)
      generation = 2
      await vi.advanceTimersByTimeAsync(1_000)
      const result = await resultPromise

      // 变更被消费 → 授予 1 次额外预算 → 第 7 次调用（新 provider）成功
      expect(attempt).toBe(7)
      expect(result.content).toEqual([{ type: 'text', text: 'saved-by-new-model' }])
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([10, 11])('caps extra retries when config changes through attempt %i', async (changeThroughAttempt) => {
    let generation = 1
    let attempt = 0
    const adapter: LLMAdapter = {
      async *stream(): AsyncGenerator<StreamChunk> {
        if (++attempt > 11) throw new Error('config churn exceeded the 11-attempt budget')
        if (attempt <= changeThroughAttempt) generation++
        yield { type: 'message_start', messageId: 'msg' }
        throw new HttpResponseError(429, 'always failing', 'test')
      },
      updateConfig() {},
    }

    await expect(callNonStreaming(adapter, {
      ...defaultParams,
      configGeneration: () => generation,
      onConfigChanged: async () => undefined,
    })).rejects.toThrow(/11 次尝试/)
    expect(attempt).toBe(11)
  })

  it('switches immediately on retry when initialConfigGeneration lags behind current configGeneration', async () => {
    vi.useFakeTimers()
    try {
      let generation = 2
      let attempt = 0
      const modelsSeen: string[] = []
      const adapterA: LLMAdapter = {
        async *stream(params: LLMStreamParams): AsyncGenerator<StreamChunk> {
          attempt++
          modelsSeen.push(params.model)
          yield { type: 'message_start', messageId: 'msg' }
          throw new HttpResponseError(429, 'rate limited', 'test', 60_000)
        },
        updateConfig() {},
      }
      const adapterB: LLMAdapter = {
        async *stream(params: LLMStreamParams): AsyncGenerator<StreamChunk> {
          attempt++
          modelsSeen.push(params.model)
          yield { type: 'message_start', messageId: 'msg' }
          yield { type: 'text_delta', text: 'from-' + params.model }
          yield { type: 'message_end', stopReason: 'end_turn' }
        },
        updateConfig() {},
      }

      const result = await callNonStreaming(adapterA, {
        ...defaultParams,
        model: 'old-model',
        initialConfigGeneration: 1,
        configGeneration: () => generation,
        onConfigChanged: async () => ({ adapter: adapterB, model: 'new-model' }),
      })

      expect(attempt).toBe(2)
      expect(modelsSeen).toEqual(['old-model', 'new-model'])
      expect(result.content).toEqual([{ type: 'text', text: 'from-new-model' }])
    } finally {
      vi.useRealTimers()
    }
  })

  it('subscribeConfigChanged wakes multiple consecutive retry sleeps and unsubscribes cleanly', async () => {
    vi.useFakeTimers()
    try {
      const listeners = new Set<() => void>()
      const subscribe = (listener: () => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      }
      let generation = 1
      let attempt = 0
      const modelsSeen: string[] = []
      const failAdapter = (label: string): LLMAdapter => ({
        async *stream(params: LLMStreamParams): AsyncGenerator<StreamChunk> {
          attempt++
          modelsSeen.push(`${label}:${params.model}`)
          yield { type: 'message_start', messageId: 'msg' }
          throw new HttpResponseError(429, 'rate limited', 'test', 60_000)
        },
        updateConfig() {},
      })
      const adapterA = failAdapter('A')
      const adapterB = failAdapter('B')
      const adapterC: LLMAdapter = {
        async *stream(params: LLMStreamParams): AsyncGenerator<StreamChunk> {
          attempt++
          modelsSeen.push(`C:${params.model}`)
          yield { type: 'message_start', messageId: 'msg' }
          yield { type: 'text_delta', text: 'ok-' + params.model }
          yield { type: 'message_end', stopReason: 'end_turn' }
        },
        updateConfig() {},
      }

      const resultPromise = callNonStreaming(adapterA, {
        ...defaultParams,
        model: 'model-a',
        initialConfigGeneration: 1,
        configGeneration: () => generation,
        subscribeConfigChanged: subscribe,
        onConfigChanged: async () => generation === 2
          ? { adapter: adapterB, model: 'model-b' }
          : { adapter: adapterC, model: 'model-c' },
      })

      await vi.advanceTimersByTimeAsync(10)
      expect(attempt).toBe(1)
      generation = 2
      for (const listener of [...listeners]) listener()
      await vi.advanceTimersByTimeAsync(10)
      expect(attempt).toBe(2)
      generation = 3
      for (const listener of [...listeners]) listener()
      const result = await resultPromise

      expect(attempt).toBe(3)
      expect(modelsSeen).toEqual(['A:model-a', 'B:model-b', 'C:model-c'])
      expect(result.content).toEqual([{ type: 'text', text: 'ok-model-c' }])
      expect(listeners.size).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('caps StreamTimeoutError and connection errors at maxRetries=1 when disableConnectionRecovery is set', async () => {
    vi.useFakeTimers()
    try {
      let attempt = 0
      const adapter: LLMAdapter = {
        async *stream(): AsyncGenerator<StreamChunk> {
          attempt++
          if (attempt === 1) throw new StreamTimeoutError('idle', 120_000)
          const netErr = new Error('socket reset') as Error & { code?: string }
          netErr.code = 'ECONNRESET'
          throw netErr
        },
        updateConfig() {},
      }

      const promise = callNonStreaming(adapter, {
        ...defaultParams,
        retryPolicy: { maxRetries: 1, disableConnectionRecovery: true },
      }).catch((err) => err)

      await vi.runAllTimersAsync()
      const caught = await promise
      expect(attempt).toBe(2)
      expect(caught).toBeInstanceOf(Error)
      expect((caught as Error).message).toContain('socket reset')
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not retry non-retryable 401 errors even with retryPolicy maxRetries=1', async () => {
    let attempt = 0
    const adapter: LLMAdapter = {
      async *stream(): AsyncGenerator<StreamChunk> {
        attempt++
        throw new HttpResponseError(401, 'unauthorized', 'test')
      },
      updateConfig() {},
    }

    await expect(callNonStreaming(adapter, {
      ...defaultParams,
      retryPolicy: { maxRetries: 1, disableConnectionRecovery: true },
    })).rejects.toMatchObject({ status: 401 })
    expect(attempt).toBe(1)
  })

  it.each([
    ['StreamTimeoutError(ttfb)', () => new StreamTimeoutError('ttfb', 600_000)],
    ['UND_ERR_HEADERS_TIMEOUT', () => Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('Headers Timeout Error'), { code: 'UND_ERR_HEADERS_TIMEOUT' }),
    })],
    ['APIConnectionTimeoutError', () => Object.assign(new Error('Request timed out.'), { name: 'APIConnectionTimeoutError' })],
  ])('fails fast with 0 retries on first-response timeout (%s) when config is unchanged', async (_label, makeError) => {
    let attempt = 0
    const onRetry = vi.fn()
    const adapter: LLMAdapter = {
      async *stream(): AsyncGenerator<StreamChunk> {
        attempt++
        throw makeError()
      },
      updateConfig() {},
    }

    await expect(callNonStreaming(adapter, { ...defaultParams, onRetry })).rejects.toThrow(/1 次尝试/)
    expect(attempt).toBe(1)
    expect(onRetry).not.toHaveBeenCalled()
  })

  it('still swaps immediately on first-response ttfb timeout when configGeneration advances', async () => {
    let generation = 1
    let attempt = 0
    const modelsSeen: string[] = []
    const adapterA: LLMAdapter = {
      async *stream(params: LLMStreamParams): AsyncGenerator<StreamChunk> {
        attempt++
        modelsSeen.push(params.model)
        generation = 2
        throw new StreamTimeoutError('ttfb', 600_000)
      },
      updateConfig() {},
    }
    const adapterB: LLMAdapter = {
      async *stream(params: LLMStreamParams): AsyncGenerator<StreamChunk> {
        attempt++
        modelsSeen.push(params.model)
        yield { type: 'text_delta', text: 'switched' }
        yield { type: 'message_end', stopReason: 'end_turn' }
      },
      updateConfig() {},
    }

    const res = await callNonStreaming(adapterA, {
      ...defaultParams,
      model: 'slow-local',
      initialConfigGeneration: 1,
      configGeneration: () => generation,
      onConfigChanged: async () => ({ adapter: adapterB, model: 'cloud-backup' }),
    })
    expect(attempt).toBe(2)
    expect(modelsSeen).toEqual(['slow-local', 'cloud-backup'])
    expect(res.content).toEqual([{ type: 'text', text: 'switched' }])
  })

  it('retries idle StreamTimeoutError at most once via bounded_retry before giving up', async () => {
    vi.useFakeTimers()
    try {
      let attempt = 0
      const retryEvents: Array<{ retryMode: string; maxAttempts: number }> = []
      const adapter: LLMAdapter = {
        async *stream(): AsyncGenerator<StreamChunk> {
          attempt++
          yield { type: 'text_delta', text: 'partial' }
          throw new StreamTimeoutError('idle', 120_000)
        },
        updateConfig() {},
      }

      const promise = callNonStreaming(adapter, {
        ...defaultParams,
        onRetry: (e) => retryEvents.push({ retryMode: e.retryMode, maxAttempts: e.maxAttempts }),
      }).catch((err) => err)

      await vi.runAllTimersAsync()
      const caught = await promise
      expect(attempt).toBe(2)
      expect(retryEvents).toEqual([{ retryMode: 'bounded_retry', maxAttempts: 2 }])
      expect(caught).toBeInstanceOf(Error)
      expect((caught as Error).message).toContain('2 次尝试')
    } finally {
      vi.useRealTimers()
    }
  })

  it('caps true network connection_recovery at 15 minutes total window and resets timer on config switch', async () => {
    vi.useFakeTimers()
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    try {
      // 1) 持续真断连在累计接近 15 分钟且剩余窗口不足下一次退避时停止
      let attempt = 0
      const retryModes: string[] = []
      const deadAdapter: LLMAdapter = {
        async *stream(): AsyncGenerator<StreamChunk> {
          attempt++
          throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
        },
        updateConfig() {},
      }

      const p1 = callNonStreaming(deadAdapter, {
        ...defaultParams,
        onRetry: (e) => retryModes.push(e.retryMode),
      }).catch((err) => err)
      await vi.runAllTimersAsync()
      const caught1 = await p1
      // 5 + 10 + 20 + 40 + 13*60 = 855s；第 18 次失败剩余 45s < 下次 60s 退避，直接收口
      expect(attempt).toBe(18)
      expect(retryModes.every((m) => m === 'connection_recovery')).toBe(true)
      expect((caught1 as Error).message).toContain('18 次尝试')

      // 2) 在第 14 分钟热切换配置后清零 15 分钟窗口，新 provider 拥有独立 15 分钟窗口
      let generation = 1
      let oldAttempts = 0
      let newAttempts = 0
      const oldProvider: LLMAdapter = {
        async *stream(): AsyncGenerator<StreamChunk> {
          oldAttempts++
          throw Object.assign(new Error('connect ECONNREFUSED old'), { code: 'ECONNREFUSED' })
        },
        updateConfig() {},
      }
      const newProvider: LLMAdapter = {
        async *stream(): AsyncGenerator<StreamChunk> {
          newAttempts++
          throw Object.assign(new Error('connect ECONNREFUSED new'), { code: 'ECONNREFUSED' })
        },
        updateConfig() {},
      }

      const configChanged = new AbortController()
      const p2 = callNonStreaming(oldProvider, {
        ...defaultParams,
        model: 'old-m',
        initialConfigGeneration: 1,
        configGeneration: () => generation,
        configChangedSignal: configChanged.signal,
        onConfigChanged: async () => ({ adapter: newProvider, model: 'new-m' }),
      }).catch((err) => err)

      await vi.advanceTimersByTimeAsync(14 * 60 * 1000)
      expect(oldAttempts).toBe(17)
      expect(newAttempts).toBe(0)
      generation = 2
      configChanged.abort()

      await vi.runAllTimersAsync()
      const caught2 = await p2
      expect(newAttempts).toBe(18)
      expect((caught2 as Error).message).toContain('connect ECONNREFUSED new')
    } finally {
      randomSpy.mockRestore()
      vi.useRealTimers()
    }
  })
})
