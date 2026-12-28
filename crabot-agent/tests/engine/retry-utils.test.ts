import {
  isContextWindowError,
  canProbeShrinkOnCompactionError,
  StreamProtocolError,
  CONNECTION_RECOVERY_MAX_ELAPSED_MS,
  IDLE_STREAM_TIMEOUT_MAX_RETRIES,
  isFirstResponseTimeoutError,
  isIdleStreamTimeoutError,
} from '../../src/engine/retry-utils.js'
import { describe, it, expect, vi } from 'vitest'
import {
  BACKOFF_MAX_DELAY_MS,
  CONNECTION_RECOVERY_MAX_DELAY_MS,
  StreamTimeoutError,
  computeConnectionRecoveryDelayMs,
  HttpResponseError,
  RETRY_AFTER_MAX_MS,
  computeRetryDelayMs,
  isOverloadedError,
  isOverloadedWithoutRetryAfter,
  isRetryableError,
  isConnectionRecoveryError,
  parseRetryAfterMs,
  streamWithRetry,
  withRetry,
} from '../../src/engine/retry-utils'

class SocketError extends Error {
  readonly code = 'UND_ERR_SOCKET'
  constructor() {
    super('other side closed')
    this.name = 'SocketError'
  }
}

function makeRetryableError(): Error {
  const inner = new SocketError()
  return Object.assign(new TypeError('terminated'), { cause: inner })
}

interface Chunk {
  readonly type: 'message_start' | 'text_delta'
  readonly text?: string
}

const isMaterial = (c: Chunk) => c.type !== 'message_start'

describe('streamWithRetry', () => {
  it('classifies connection failures for long recovery and excludes wait timeouts', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    expect(isConnectionRecoveryError(new StreamTimeoutError('ttfb', 600_000))).toBe(false)
    expect(isConnectionRecoveryError(new StreamTimeoutError('idle', 120_000))).toBe(false)
    expect(isConnectionRecoveryError(
      Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('headers timeout'), { code: 'UND_ERR_HEADERS_TIMEOUT' }) }),
    )).toBe(false)
    expect(isConnectionRecoveryError(
      Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('body timeout'), { code: 'UND_ERR_BODY_TIMEOUT' }) }),
    )).toBe(false)
    const apiTimeout = Object.assign(new Error('Request timed out.'), { name: 'APIConnectionTimeoutError' })
    expect(isFirstResponseTimeoutError(apiTimeout)).toBe(true)
    expect(isRetryableError(apiTimeout)).toBe(true)
    expect(isConnectionRecoveryError(apiTimeout)).toBe(false)

    // Simulated Anthropic SDK 0.30 instance where .name === 'Error' and class name is on constructor.name.
    class APIConnectionTimeoutError extends Error {}
    class APIConnectionError extends Error {}
    const sdkTimeout = new APIConnectionTimeoutError('Request timed out.')
    const sdkConn = new APIConnectionError('Connection error.')
    expect(sdkTimeout.name).toBe('Error')
    expect(isFirstResponseTimeoutError(sdkTimeout)).toBe(true)
    expect(isRetryableError(sdkTimeout)).toBe(true)
    expect(isConnectionRecoveryError(sdkTimeout)).toBe(false)
    expect(isFirstResponseTimeoutError(sdkConn)).toBe(false)
    expect(isRetryableError(sdkConn)).toBe(true)
    expect(isConnectionRecoveryError(sdkConn)).toBe(true)

    expect(isIdleStreamTimeoutError(new StreamTimeoutError('idle', 120_000))).toBe(true)
    expect(isIdleStreamTimeoutError(new StreamTimeoutError('ttfb', 600_000))).toBe(false)
    expect(IDLE_STREAM_TIMEOUT_MAX_RETRIES).toBe(1)
    expect(CONNECTION_RECOVERY_MAX_ELAPSED_MS).toBe(900_000)

    expect(isConnectionRecoveryError(makeRetryableError())).toBe(true)
    expect(isConnectionRecoveryError(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))).toBe(true)
    expect(isConnectionRecoveryError(new StreamProtocolError('ended without finish_reason'))).toBe(true)
    expect(isConnectionRecoveryError(new HttpResponseError(401, 'bad key', 'test'))).toBe(false)
    expect(computeConnectionRecoveryDelayMs(0)).toBe(5_000)
    expect(computeConnectionRecoveryDelayMs(99)).toBe(CONNECTION_RECOVERY_MAX_DELAY_MS)
    vi.restoreAllMocks()
  })
  it('retries when only non-material chunks (message_start) were yielded before failure', async () => {
    let attempts = 0
    const collected: Chunk[] = []

    const stream = streamWithRetry<Chunk>(
      'test',
      async function* () {
        attempts += 1
        yield { type: 'message_start' } as Chunk
        if (attempts === 1) throw makeRetryableError()
        yield { type: 'text_delta', text: 'ok' } as Chunk
      },
      { isMaterial, delayMs: 1, maxRetries: 2 },
    )

    for await (const chunk of stream) collected.push(chunk)

    expect(attempts).toBe(2)
    expect(collected.map(c => c.type)).toEqual(['message_start', 'message_start', 'text_delta'])
  })

  it('does NOT retry once a material chunk (text_delta) was yielded', async () => {
    let attempts = 0
    const collected: Chunk[] = []

    const stream = streamWithRetry<Chunk>(
      'test',
      async function* () {
        attempts += 1
        yield { type: 'message_start' } as Chunk
        yield { type: 'text_delta', text: 'partial' } as Chunk
        throw makeRetryableError()
      },
      { isMaterial, delayMs: 1, maxRetries: 5 },
    )

    await expect(async () => {
      for await (const chunk of stream) collected.push(chunk)
    }).rejects.toThrow(/terminated/)

    expect(attempts).toBe(1)
    expect(collected.map(c => c.type)).toEqual(['message_start', 'text_delta'])
  })

  it('defaults isMaterial to true for backward compatibility (any yielded chunk blocks retry)', async () => {
    let attempts = 0

    const stream = streamWithRetry<Chunk>(
      'test',
      async function* () {
        attempts += 1
        yield { type: 'message_start' } as Chunk
        throw makeRetryableError()
      },
      { delayMs: 1, maxRetries: 5 },
    )

    await expect(async () => {
      for await (const _chunk of stream) {
        // drain
      }
    }).rejects.toThrow(/terminated/)

    expect(attempts).toBe(1)
  })

  it('still gives up on non-retryable errors', async () => {
    let attempts = 0

    const stream = streamWithRetry<Chunk>(
      'test',
      async function* () {
        attempts += 1
        yield { type: 'message_start' } as Chunk
        throw new Error('400 bad request')
      },
      { isMaterial, delayMs: 1, maxRetries: 5 },
    )

    await expect(async () => {
      for await (const _chunk of stream) {
        // drain
      }
    }).rejects.toThrow(/bad request/)

    expect(attempts).toBe(1)
  })

  it('treats HTTP 400 with body code "server_is_overloaded" as retryable + backoff', async () => {
    const err = new HttpResponseError(
      400,
      JSON.stringify({ code: 'server_is_overloaded', message: 'overloaded' }),
      'openai-responses-adapter',
    )
    expect(isRetryableError(err)).toBe(true)
    expect(isOverloadedError(err)).toBe(true)
    expect(err.bodyCode).toBe('server_is_overloaded')
  })

  it('treats generic HTTP 400 as retryable (no body code) with fixed-interval delay', async () => {
    // HTTP 4xx 的不可重试白名单仅 401/403/404/405/422，其他 4xx 默认重试，避开错杀
    // 上游把 transient 错（过载/路由抖动/token 过期）伪装成 400 的情况。
    const err = new HttpResponseError(400, 'unknown reason', 'test')
    expect(isRetryableError(err)).toBe(true)
    expect(isOverloadedError(err)).toBe(false)
  })

  it('treats auth-class HTTP errors (401/403/404/422) as non-retryable', async () => {
    for (const status of [401, 403, 404, 422]) {
      const err = new HttpResponseError(status, '', 'test')
      expect(isRetryableError(err)).toBe(false)
      expect(isOverloadedError(err)).toBe(false)
    }
  })

  it('treats body-code blacklist (content_filter / invalid_prompt) as non-retryable even on retryable status', async () => {
    for (const code of ['content_filter', 'invalid_prompt', 'invalid_request_error']) {
      const err = new HttpResponseError(400, JSON.stringify({ code }), 'test')
      expect(isRetryableError(err)).toBe(false)
    }
    // 即便包在 5xx 里也短路 —— 客户端永久错不该被状态码意外救活
    const err500 = new HttpResponseError(500, JSON.stringify({ code: 'content_filter' }), 'test')
    expect(isRetryableError(err500)).toBe(false)
  })

  it('extracts code from nested OpenAI-style error body {error:{code}}', async () => {
    const err = new HttpResponseError(
      400,
      JSON.stringify({ error: { code: 'invalid_api_key', message: 'bad key' } }),
      'openai-adapter',
    )
    expect(err.bodyCode).toBe('invalid_api_key')
    expect(isRetryableError(err)).toBe(false)
  })

  it('treats OpenAI-style {error:{type:invalid_request_error}} (no code) as non-retryable', async () => {
    // 真实形态：mirror/Codex 端点拒绝非兼容模型时返回 error.type 而非 error.code。
    // 旧实现只读 code → 漏判 → HTTP 400 被当可重试，白烧整轮时间预算。
    const err = new HttpResponseError(
      400,
      JSON.stringify({
        error: {
          message: "The 'deepseek-v4-flash' model is not supported when using Codex with a ChatGPT account.",
          type: 'invalid_request_error',
        },
      }),
      'openai-adapter',
    )
    expect(err.bodyCode).toBe('invalid_request_error')
    expect(isRetryableError(err)).toBe(false)
  })

  it('treats DashScope data_inspection_failed (content moderation) as non-retryable', async () => {
    // 阿里云百炼把内容审核拦截塞进 HTTP 400 + `{error:{code:"data_inspection_failed"}}`。
    // 重试 10 次会原样重发被拦的输入 → 必须 fail-fast。
    const err = new HttpResponseError(
      400,
      JSON.stringify({
        error: {
          code: 'data_inspection_failed',
          param: null,
          message: 'Input text data may contain inappropriate content.',
          type: 'data_inspection_failed',
        },
        id: 'chatcmpl-test',
      }),
      'openai-adapter',
    )
    expect(err.bodyCode).toBe('data_inspection_failed')
    expect(isRetryableError(err)).toBe(false)
  })

  it('falls back to top-level body code when error.code is absent', async () => {
    const err = new HttpResponseError(
      400,
      JSON.stringify({ code: 'server_is_overloaded', message: 'overloaded' }),
      'test',
    )
    expect(err.bodyCode).toBe('server_is_overloaded')
  })

  it('treats HTTP 429 without Retry-After as retryable but limited to 3 attempts in callNonStreaming', async () => {
    const err = new HttpResponseError(429, 'Too Many Requests', 'test')
    expect(isRetryableError(err)).toBe(true)
    expect(isOverloadedError(err)).toBe(true)
    expect(isOverloadedWithoutRetryAfter(err)).toBe(true)
  })

  it('treats HTTP 429 with Retry-After as retryable and preserves retryAfterMs', async () => {
    const err = new HttpResponseError(429, 'Too Many Requests', 'test', 5_000)
    expect(isRetryableError(err)).toBe(true)
    expect(isOverloadedWithoutRetryAfter(err)).toBe(false)
    expect(err.retryAfterMs).toBe(5_000)
  })

  it('treats quota/billing body codes as non-retryable even on HTTP 429', async () => {
    for (const code of ['insufficient_quota', 'quota_exceeded', 'balance_exhausted', 'credit_exhausted', 'billing_not_active']) {
      const err = new HttpResponseError(429, JSON.stringify({ code }), 'test')
      expect(isRetryableError(err)).toBe(false)
    }
  })

  it('parseRetryAfterMs: parses seconds and HTTP-date', () => {
    expect(parseRetryAfterMs('5')).toBe(5_000)
    expect(parseRetryAfterMs('120')).toBe(120_000)
    expect(parseRetryAfterMs('0')).toBe(0)
    expect(parseRetryAfterMs('not-a-number')).toBeUndefined()
    const future = new Date(Date.now() + 7_000).toUTCString()
    expect(parseRetryAfterMs(future)).toBeGreaterThanOrEqual(6_000)
    expect(parseRetryAfterMs(future)).toBeLessThanOrEqual(8_000)
  })

  it('computeRetryDelayMs: uses Retry-When present and caps it', () => {
    expect(computeRetryDelayMs(0, 1_000, true, 5_000)).toBe(5_000)
    expect(computeRetryDelayMs(0, 1_000, true, 120_000)).toBe(RETRY_AFTER_MAX_MS)
  })

  it('computeRetryDelayMs: fixed delay when useBackoff=false', () => {
    expect(computeRetryDelayMs(0, 1_000, false)).toBe(1_000)
    expect(computeRetryDelayMs(5, 1_000, false)).toBe(1_000)
  })

  it('computeRetryDelayMs: exponential growth capped at BACKOFF_MAX_DELAY_MS', () => {
    const base = 10_000
    expect(computeRetryDelayMs(0, base, true)).toBe(BACKOFF_MAX_DELAY_MS)
    expect(computeRetryDelayMs(3, base, true)).toBe(BACKOFF_MAX_DELAY_MS)
    expect(computeRetryDelayMs(0, 1_000, true)).toBe(1_000)
    expect(computeRetryDelayMs(1, 1_000, true)).toBe(2_000)
    expect(computeRetryDelayMs(2, 1_000, true)).toBe(4_000)
    expect(computeRetryDelayMs(3, 1_000, true)).toBe(8_000)
    expect(computeRetryDelayMs(4, 1_000, true)).toBe(8_000)
  })

  it('withRetry: surfaces backoff delay via onRetry callback for overloaded errors', async () => {
    const calls: number[] = []
    const baseDelay = 100
    let attempts = 0

    const result = await withRetry(
      'test',
      async () => {
        attempts += 1
        if (attempts < 3) {
          throw new HttpResponseError(
            400,
            JSON.stringify({ code: 'server_is_overloaded' }),
            'test',
          )
        }
        return 'ok'
      },
      {
        delayMs: baseDelay,
        maxRetries: 5,
        onRetry: (e) => calls.push(e.delayMs),
      },
    )

    expect(result).toBe('ok')
    expect(attempts).toBe(3)
    // attempt 0 delay = base; attempt 1 delay = base*2
    expect(calls).toHaveLength(2)
    expect(calls[0]).toBe(baseDelay)
    expect(calls[1]).toBe(baseDelay * 2)
  })

  it('withRetry: uses exponential backoff for non-overloaded retryable (network) errors', async () => {
    // 网络错误（ECONNRESET 等）与过载错误一样走指数退避。
    // attempt 0 delay = base; attempt 1 delay = base*2
    const calls: number[] = []
    const baseDelay = 50
    let attempts = 0

    await withRetry(
      'test',
      async () => {
        attempts += 1
        if (attempts < 3) {
          const inner = Object.assign(new Error('socket'), { code: 'ECONNRESET' })
          throw Object.assign(new TypeError('terminated'), { cause: inner })
        }
        return 'ok'
      },
      {
        delayMs: baseDelay,
        maxRetries: 5,
        onRetry: (e) => calls.push(e.delayMs),
      },
    )

    expect(calls).toHaveLength(2)
    expect(calls[0]).toBe(baseDelay)
    expect(calls[1]).toBe(baseDelay * 2)
  })

  it('honors maxRetries cap when failures keep happening pre-material', async () => {
    let attempts = 0

    const stream = streamWithRetry<Chunk>(
      'test',
      async function* () {
        attempts += 1
        yield { type: 'message_start' } as Chunk
        throw makeRetryableError()
      },
      { isMaterial, delayMs: 1, maxRetries: 2 },
    )

    await expect(async () => {
      for await (const _chunk of stream) {
        // drain
      }
    }).rejects.toThrow(/terminated/)

    expect(attempts).toBe(3)
  })
  it('withRetry: uses capped exponential backoff for network errors', async () => {
    const delays: number[] = []
    let attempts = 0
    await expect(
      withRetry(
        'test',
        async () => { attempts += 1; throw makeRetryableError() },
        {
          delayMs: 20,
          maxRetries: 5,
          onRetry: (e) => delays.push(e.delayMs),
        },
      ),
    ).rejects.toThrow('terminated')
    expect(attempts).toBe(6)
    expect(delays).toEqual([20, 40, 80, 160, 320])
  })
})


describe('Bailian SSE permanent errors', () => {
  it.each(['invalid_parameter_error', 'unknown_provider_code'])('does not retry %s when type is invalid_request_error', (code) => {
    const error = new HttpResponseError(400, `data: ${JSON.stringify({ error: { code, type: 'invalid_request_error', message: 'Range of input length should be [1, 983616]' } })}\n\n`, 'test')
    expect(isRetryableError(error)).toBe(false)
  })
})

it('does not classify empty input range errors as context overflow', () => {
  const error = new Error('Range of input length should be [1, 983616]')
  expect(isContextWindowError(error)).toBe(false)
  expect(isContextWindowError(error, true)).toBe(true)
})

describe('isContextWindowError token-budget overflow detection', () => {
  it.each([
    new Error('Rendered input exceeds the validated 507904-token budget'),
    new HttpResponseError(400, JSON.stringify({
      error: { message: 'Rendered input exceeds the validated 507904-token budget', type: 'invalid_request_error' },
    }), 'openai-adapter'),
    new HttpResponseError(400, JSON.stringify({
      error: {
        metadata: { trace: 'x'.repeat(350) },
        message: 'Rendered input exceeds the validated 507904-token budget',
        type: 'invalid_request_error',
      },
    }), 'openai-adapter'),
    new Error('Input exceeds 128,000 token limit'),
    new Error('Prompt exceeds maximum token budget'),
  ])('detects token-budget overflow: %o', (error) => {
    expect(isContextWindowError(error)).toBe(true)
  })

  it.each([
    new Error('insufficient_quota'),
    new Error('Your monthly account balance exhausted'),
    new Error('Rate limit exceeded: tokens per minute'),
    new Error('Invalid parameter: max_tokens must be <= 8192'),
    new HttpResponseError(400, JSON.stringify({
      error: { code: 'insufficient_quota', message: 'You exceeded your current quota' },
    }), 'openai-adapter'),
  ])('does not misclassify quota/rate/parameter errors: %o', (error) => {
    expect(isContextWindowError(error)).toBe(false)
  })
})

describe('isContextWindowError layered detection (D1)', () => {
  it.each([
    new HttpResponseError(413, 'Request Entity Too Large', 'openai-adapter'),
    new HttpResponseError(400, JSON.stringify({
      error: { type: 'invalid_request_error', code: 'context_length_exceeded', message: 'Model capacity problem' },
    }), 'openai-adapter'),
    new HttpResponseError(400, JSON.stringify({
      error: { type: 'invalid_request_error', code: 'string_above_max_length', message: 'string rejected' },
    }), 'openai-adapter'),
    new HttpResponseError(400, JSON.stringify({
      error: { type: 'prompt_too_long', message: 'rejected by gateway' },
    }), 'openai-adapter'),
    new HttpResponseError(400, JSON.stringify({
      error: { code: 'payload_too_large', message: 'body rejected' },
    }), 'openai-adapter'),
    Object.assign(new Error('400 Bad Request'), {
      status: 400,
      error: {
        type: 'error',
        error: { type: 'invalid_request_error', message: 'prompt is too long: 210000 tokens > 200000 maximum' },
      },
    }),
    new HttpResponseError(400, JSON.stringify({
      error: { message: '输入长度超出模型最大限制' },
    }), 'openai-adapter'),
    new HttpResponseError(400, JSON.stringify({
      error: { message: '请求上下文过长，请精简对话后重试' },
    }), 'openai-adapter'),
    new Error('令牌预算超出上限'),
    new Error('input exceeds max_model_len (131072)'),
    new Error('payload size exceeds limit'),
    new HttpResponseError(400, JSON.stringify({
      error: {
        type: 'invalid_request_error',
        message: "This model's maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens (125000 in the messages, 5000 in max_tokens).",
      },
    }), 'openai-adapter'),
  ])('detects cross-provider capacity overflow: %o', (error) => {
    expect(isContextWindowError(error)).toBe(true)
  })

  it.each([
    new HttpResponseError(429, JSON.stringify({
      error: { message: 'request exceeded your tokens limit per minute', type: 'rate_limit_error' },
    }), 'openai-adapter'),
    new HttpResponseError(401, JSON.stringify({ error: { message: 'invalid api key token budget' } }), 'openai-adapter'),
    new HttpResponseError(403, 'forbidden: input limit access denied', 'openai-adapter'),
    new HttpResponseError(404, 'model not found for prompt length', 'openai-adapter'),
    new HttpResponseError(405, 'method not allowed', 'openai-adapter'),
    new HttpResponseError(500, 'input length exceeds internal buffer', 'openai-adapter'),
    new HttpResponseError(400, JSON.stringify({
      error: { code: 'server_is_overloaded', message: 'input backlog limit exceeded' },
    }), 'openai-adapter'),
    new HttpResponseError(400, JSON.stringify({
      error: { code: 'content_filter', message: 'prompt blocked by safety filter' },
    }), 'openai-adapter'),
    new HttpResponseError(400, JSON.stringify({
      error: { code: 'data_inspection_failed', message: 'Input data may contain inappropriate content' },
    }), 'openai-adapter'),
    new HttpResponseError(400, JSON.stringify({
      error: { message: 'Tool call limit exceeded', type: 'invalid_request_error' },
    }), 'openai-adapter'),
    new Error('access token limit exceeded'),
    new Error('Invalid parameter: max_output_tokens exceeds limit 8192'),
    new Error('max_completion_tokens exceeded'),
    new HttpResponseError(400, JSON.stringify({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: 'max_tokens: 64000 > 32000, which is the maximum allowed number of output tokens for claude-sonnet',
      },
    }), 'anthropic-adapter'),
    Object.assign(new Error('400 Bad Request'), {
      status: 400,
      error: {
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: 'max_tokens: 64000 > 32000, which is the maximum allowed number of output tokens',
        },
      },
    }),
    new HttpResponseError(400, JSON.stringify({
      error: {
        type: 'invalid_request_error',
        message: 'max_tokens is too large: 20000. This model supports at most 16384 completion tokens, whereas you provided 20000.',
      },
    }), 'openai-adapter'),
    new HttpResponseError(400, JSON.stringify({
      error: { message: '请求参数 max_tokens 超过最大限制 8192' },
    }), 'openai-adapter'),
    new Error('Range of input length should be [1, 983616]'),
  ])('excludes non-capacity errors even when deceptive keywords appear: %o', (error) => {
    expect(isContextWindowError(error, false)).toBe(false)
  })
})

describe('canProbeShrinkOnCompactionError (revised D2)', () => {
  it.each([
    new HttpResponseError(400, 'bad request', 'openai-adapter'),
    new HttpResponseError(422, 'unprocessable entity', 'openai-adapter'),
    new HttpResponseError(414, 'URI too long', 'openai-adapter'),
    new HttpResponseError(500, 'internal upstream error', 'openai-adapter'),
    new HttpResponseError(502, 'bad gateway', 'openai-adapter'),
    new HttpResponseError(504, 'gateway timeout', 'openai-adapter'),
    new Error('SSE upstream internal failure'),
    new StreamTimeoutError('idle', 30_000),
    new StreamProtocolError('missing terminal event'),
  ])('allows compaction shrink probe on unexcluded unknown error: %o', (error) => {
    expect(canProbeShrinkOnCompactionError(error)).toBe(true)
  })

  it.each([
    new DOMException('Aborted', 'AbortError'),
    new HttpResponseError(401, 'unauthorized', 'openai-adapter'),
    new HttpResponseError(403, 'forbidden', 'openai-adapter'),
    new HttpResponseError(404, 'model not found', 'openai-adapter'),
    new HttpResponseError(405, 'method not allowed', 'openai-adapter'),
    new HttpResponseError(429, 'rate limit reached', 'openai-adapter'),
    new HttpResponseError(400, JSON.stringify({ error: { code: 'server_is_overloaded' } }), 'openai-adapter'),
    new HttpResponseError(400, JSON.stringify({ error: { code: 'content_filter' } }), 'openai-adapter'),
    new HttpResponseError(400, JSON.stringify({ error: { code: 'data_inspection_failed' } }), 'openai-adapter'),
    new HttpResponseError(400, JSON.stringify({ error: { code: 'insufficient_quota' } }), 'openai-adapter'),
    new HttpResponseError(400, JSON.stringify({ error: { code: 'model_not_found' } }), 'openai-adapter'),
    new Error('invalid api key'),
    new Error('provider 429'),
    Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' }),
    Object.assign(new Error('dns failed'), { cause: Object.assign(new Error('lookup failed'), { code: 'ENOTFOUND' }) }),
  ])('blocks compaction shrink probe on blacklisted non-capacity error: %o', (error) => {
    expect(canProbeShrinkOnCompactionError(error)).toBe(false)
  })
})
