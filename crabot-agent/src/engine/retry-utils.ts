export const DEFAULT_MAX_RETRIES = 5
export const DEFAULT_RETRY_DELAY_MS = 1_000
export const BACKOFF_MAX_DELAY_MS = 8_000
export const CONNECTION_RECOVERY_DELAYS_MS = [5_000, 10_000, 20_000, 40_000, 60_000] as const
export const CONNECTION_RECOVERY_MAX_DELAY_MS = 60_000
export const CONNECTION_RECOVERY_MAX_ELAPSED_MS = 15 * 60 * 1000
export const IDLE_STREAM_TIMEOUT_MAX_RETRIES = 1

/** Retry-After 延迟上限：上游要求等待超过此值时不再等待，按重试耗尽失败处理。 */
export const RETRY_AFTER_MAX_MS = 60_000

/** 无 Retry-After 的通用 429 最多重试次数。 */
export const OVERLOADED_WITHOUT_RETRY_AFTER_MAX_RETRIES = 3

const RETRYABLE_CODES = new Set([
  // POSIX
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE',
  'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ENOTFOUND',
  // undici
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED',
  'UND_ERR_REQ_RETRY',
])

const RETRYABLE_MESSAGE_PATTERNS = [
  'fetch failed', 'terminated', 'socket hang up', 'network error',
]

// 上游 body 里出现这些 code 时视为过载/限流，走指数退避（包括 HTTP 400 的非标准载体）。
// 目前只见过 ChatGPT Codex 后端用 HTTP 400 + server_is_overloaded；其他 provider 后续按样本补。
const OVERLOADED_BODY_CODES = new Set([
  'server_is_overloaded',
  'gateway_concurrency_limit',
])

// HTTP status 黑名单：明确指示客户端永久错误（认证 / 越权 / 不存在 / 方法错误 / 校验失败），
// 重试无意义。其他 4xx（含 400）和所有 5xx 都默认走重试 —— 现实中很多上游把 transient
// 错误（过载 / 路由抖动 / token 过期）伪装成 400，按状态码白名单一刀切会错杀整轮请求。
const NON_RETRYABLE_HTTP_STATUS = new Set([401, 403, 404, 405, 422])

// body code 黑名单：上游把"客户端永久错误"塞进 HTTP 400/429 body 的特殊 code。
// 这类错误重试也不会成功（同输入再发还是被拦），必须在状态码默认重试之前先短路。
const NON_RETRYABLE_BODY_CODES = new Set([
  'content_filter',           // 内容审查命中（OpenAI）
  'data_inspection_failed',   // 内容审查命中（阿里云百炼 / DashScope）
  'DataInspectionFailed',     // 同上，驼峰变体
  'invalid_prompt',           // prompt 结构不合法
  'invalid_parameter_error',
  'invalid_request_error',    // 通用请求错（OpenAI 风格）
  'invalid_api_key',
  'invalid_authentication',
  // 额度 / 计费类：再发多少次都没用，必须 fail-fast 让用户换 provider
  'insufficient_quota',
  'quota_exceeded',
  'balance_exhausted',
  'credit_exhausted',
  'billing_not_active',
])

export class HttpResponseError extends Error {
  private parsedBodyCode: string | null | undefined

  constructor(
    public readonly status: number,
    public readonly body: string,
    label: string,
    /** 上游 Retry-After 头解析后的毫秒数（如有）。 */
    public readonly retryAfterMs?: number,
  ) {
    super(`${label} HTTP ${status}: ${body.slice(0, 300)}`)
    this.name = 'HttpResponseError'
  }

  /** body 中的 `code` 字段（如有），用于识别非标准过载/错误码。结果缓存。 */
  get bodyCode(): string | null {
    if (this.parsedBodyCode === undefined) {
      this.parsedBodyCode = extractBodyCode(this.body)
    }
    return this.parsedBodyCode
  }
}

/**
 * 流式超时错误：首 chunk 超 TTFB 未到（phase='ttfb'）、或相邻 chunk 间隔超过空闲
 * 阈值（phase='idle'）时由 withStreamTimeout 抛出。视为可重试——换一条新连接重发整
 * 请求；与用户主动取消（AbortError，不可重试）严格区分。
 */
export class StreamTimeoutError extends Error {
  constructor(
    public readonly phase: 'ttfb' | 'idle',
    public readonly timeoutMs: number,
  ) {
    super(`stream ${phase} timeout after ${timeoutMs}ms`)
    this.name = 'StreamTimeoutError'
  }
}

/**
 * 上游以 HTTP 200/SSE 正常结束，但缺少协议要求的终态事件/字段。
 * 这类结果不可信，但重发整次 buffered LLM 请求通常可以恢复。
 */
export class StreamProtocolError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StreamProtocolError'
  }
}

/** Provider 正常结束但只有空文本/元数据：可以重试，使用普通有限预算。 */
export class EmptyResponseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EmptyResponseError'
  }
}

// OpenAI 风格错误体把 code 放在 `error.code`（如 `{error:{code,message,type}}`）；
// 仅少数上游用顶层 `code`。优先读嵌套，找不到再回退顶层，保证两种结构都能识别。
function extractBodyCode(body: string): string | null {
  try {
    const payload = body.trim().startsWith('data:')
      ? body.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).find((line) => line.startsWith('{')) ?? body
      : body
    const obj = JSON.parse(payload) as unknown
    if (obj && typeof obj === 'object') {
      const err = (obj as { error?: unknown }).error
      if (err && typeof err === 'object') {
        const nestedCode = (err as { code?: unknown }).code
        const nestedType = (err as { type?: unknown }).type
        if (typeof nestedCode === 'string' && (NON_RETRYABLE_BODY_CODES.has(nestedCode) || OVERLOADED_BODY_CODES.has(nestedCode))) return nestedCode
        if (typeof nestedType === 'string' && NON_RETRYABLE_BODY_CODES.has(nestedType)) return nestedType
        if (typeof nestedCode === 'string') return nestedCode
      }
      const topCode = (obj as { code?: unknown }).code
      if (typeof topCode === 'string') return topCode
      // OpenAI 风格永久错误（如 invalid_request_error）只在 error.type 给判别符，不带 code。
      // 黑名单里就列了 invalid_request_error，必须把 type 也纳入识别——否则 HTTP 400
      // invalid_request_error 会落到状态码默认重试，白烧整轮时间预算（见 deepseek 模型打到
      // Codex 端点的 400 案例）。优先级最低：code 命中时不会走到这里。
      if (err && typeof err === 'object') {
        const nestedType = (err as { type?: unknown }).type
        if (typeof nestedType === 'string') return nestedType
      }
    }
  } catch { /* not JSON */ }
  return null
}

export function isRetryableStatus(status: number): boolean {
  if (status < 400 || status >= 600) return false
  return !NON_RETRYABLE_HTTP_STATUS.has(status)
}

/**
 * 解析 Retry-After 头值为毫秒数。
 *   - 纯秒数（如 "5"）→ 直接 ×1000。
 *   - HTTP-date（如 "Wed, 21 Oct 2026 07:28:00 GMT"）→ 与当前时间差。
 *   - 无法解析 → undefined。
 */
export function parseRetryAfterMs(value: string | null | undefined): number | undefined {
  if (!value) return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const seconds = Number(trimmed)
  if (Number.isFinite(seconds) && Number.isInteger(seconds) && seconds >= 0) {
    return seconds * 1000
  }
  const date = Date.parse(trimmed)
  if (Number.isFinite(date)) {
    return Math.max(0, date - Date.now())
  }
  return undefined
}

/** 从已知错误形态中提取 Retry-After 毫秒数。 */
export function getRetryAfterMs(err: unknown): number | undefined {
  if (err instanceof HttpResponseError) return err.retryAfterMs
  const headers = (err as Error & { headers?: Record<string, string | string[]> }).headers
  if (headers) {
    const value = headers['retry-after'] ?? headers['Retry-After']
    return parseRetryAfterMs(Array.isArray(value) ? value[0] : value)
  }
  return undefined
}

/** 判断是否为「无 Retry-After 的通用 429」，需要单独限制重试次数。 */
export function isOverloadedWithoutRetryAfter(err: unknown): boolean {
  if (err instanceof HttpResponseError) {
    return err.status === 429 && err.retryAfterMs === undefined
  }
  const status = (err as Error & { status?: unknown }).status
  if (status !== 429) return false
  return getRetryAfterMs(err) === undefined
}

/**
 * 是否属于过载/限流类错误，需要走指数退避。包含：
 *   - HTTP 429（标准限流）
 *   - HttpResponseError body code 命中 OVERLOADED_BODY_CODES（如 server_is_overloaded 走 HTTP 400）
 *   - SDK error 自带 status === 429
 *
 * 注意：本函数只做「分类」，不做「是否还应继续重试」的判断。
 * 无 Retry-After 的通用 429 另有次数上限（见 withStreamConsumptionRetry）。
 */
export function isOverloadedError(err: unknown): boolean {
  if (!(err instanceof Error)) return false

  if (err instanceof HttpResponseError) {
    if (err.status === 429) return true
    if (err.bodyCode && OVERLOADED_BODY_CODES.has(err.bodyCode)) return true
    return false
  }

  const sdkStatus = (err as Error & { status?: unknown }).status
  if (sdkStatus === 429) return true

  return false
}

/**
 * 计算单次重试前的等待时间。
 *   - retryAfterMs 有值：优先使用；本函数只做防御性 clamp 到 RETRY_AFTER_MAX_MS，
 *     「超过上限按失败处理」的判定的职责在调用方（withStreamConsumptionRetry）。
 *   - useBackoff=false：固定 baseDelayMs。
 *   - useBackoff=true：base * 2^attempt（cap 在 BACKOFF_MAX_DELAY_MS）。
 *
 * attempt 为 0-indexed —— 第一次失败时 attempt=0，对应 base * 1。
 */
export function computeRetryDelayMs(attempt: number, baseDelayMs: number, useBackoff: boolean, retryAfterMs?: number): number {
  if (retryAfterMs !== undefined) {
    return Math.min(Math.max(retryAfterMs, 0), RETRY_AFTER_MAX_MS)
  }
  if (!useBackoff) return baseDelayMs
  return Math.min(baseDelayMs * Math.pow(2, attempt), BACKOFF_MAX_DELAY_MS)
}

const FIRST_RESPONSE_TIMEOUT_CODES = new Set([
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
])

function isAnthropicTimeoutError(err: Error): boolean {
  return err.name === 'APIConnectionTimeoutError' || err.constructor?.name === 'APIConnectionTimeoutError'
}

function isAnthropicConnectionError(err: Error): boolean {
  return (err.name === 'APIConnectionError' || err.constructor?.name === 'APIConnectionError')
    && !isAnthropicTimeoutError(err)
}

function hasErrorCode(err: Error, codes: ReadonlySet<string>): boolean {
  const seen = new Set<unknown>()
  let cur: unknown = err
  while (cur instanceof Error && !seen.has(cur)) {
    seen.add(cur)
    const code = (cur as Error & { code?: unknown }).code
    if (typeof code === 'string' && codes.has(code)) return true
    cur = (cur as Error & { cause?: unknown }).cause
  }
  return false
}

export function isFirstResponseTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error) || err.name === 'AbortError') return false
  if (err instanceof StreamTimeoutError && err.phase === 'ttfb') return true
  if (isAnthropicTimeoutError(err)) return true
  return hasErrorCode(err, FIRST_RESPONSE_TIMEOUT_CODES)
}

export function isIdleStreamTimeoutError(err: unknown): boolean {
  return err instanceof StreamTimeoutError && err.phase === 'idle'
}

export function isRetryableError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  if (err.name === 'AbortError') return false

  // 流式超时（TTFB / 空闲）保留可重试分类，以便命中配置热切换时先切换新配置重试；
  // 无配置变更时的有限次数限制（ttfb 0 次、idle 最多 1 次）由 callNonStreaming 控制。
  if (err instanceof StreamTimeoutError) return true
  if (err instanceof StreamProtocolError) return true
  if (err instanceof EmptyResponseError) return true

  if (err instanceof HttpResponseError) {
    // 先短路 body code 黑名单（如 content_filter）—— 这类错误即使包在 5xx 里也不该重试
    if (err.bodyCode && NON_RETRYABLE_BODY_CODES.has(err.bodyCode)) return false
    return isRetryableStatus(err.status)
  }

  // SDK errors (@anthropic-ai/sdk, openai sdk) expose .status as a number.
  const sdkStatus = (err as Error & { status?: unknown }).status
  if (typeof sdkStatus === 'number') {
    // status === 0 typically means "no response / connection failure" (retryable)
    if (sdkStatus === 0) return true
    return isRetryableStatus(sdkStatus)
  }

  // SDK connection / timeout errors (Anthropic SDK 0.30 实例 .name 为 'Error'，类名在 constructor.name)
  if (isAnthropicConnectionError(err) || isAnthropicTimeoutError(err)) {
    return true
  }

  // walk cause chain for a known network error code
  if (hasErrorCode(err, RETRYABLE_CODES)) return true

  // Last resort: match generic undici message strings
  return RETRYABLE_MESSAGE_PATTERNS.some((p) => err.message.includes(p))
}

/** Errors for which the request may remain recoverable after the normal retry budget. */
export function isConnectionRecoveryError(err: unknown): boolean {
  if (err instanceof EmptyResponseError) return false
  // 所有响应等待超时（ttfb / idle 及底层 headers/body/API 超时）移出连接恢复，
  // 必须早于 cause code 与 'fetch failed' 字符串匹配先行短路。
  if (isFirstResponseTimeoutError(err) || isIdleStreamTimeoutError(err)) return false
  if (!(err instanceof Error) || err.name === 'AbortError') return false
  if (err instanceof StreamProtocolError) return true
  if (err instanceof HttpResponseError) return false
  const status = (err as Error & { status?: unknown }).status
  if (typeof status === 'number') return status === 0
  if (isAnthropicConnectionError(err)) return true
  if (hasErrorCode(err, RETRYABLE_CODES)) return true
  return RETRYABLE_MESSAGE_PATTERNS.some((p) => err.message.includes(p))
}

export function computeConnectionRecoveryDelayMs(recoveryAttempt: number): number {
  const base = CONNECTION_RECOVERY_DELAYS_MS[Math.min(recoveryAttempt, CONNECTION_RECOVERY_DELAYS_MS.length - 1)]
  const jitter = 0.9 + Math.random() * 0.2
  return Math.min(Math.round(base * jitter), CONNECTION_RECOVERY_MAX_DELAY_MS)
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export interface RetryOptions {
  readonly maxRetries?: number
  readonly delayMs?: number
  readonly abortSignal?: AbortSignal
  /**
   * 可观测性回调：retry 发生（catch 后、sleep 前）触发。
   * 主要用途是 worker → admin web 显示"LLM 正在重试中"。
   */
  readonly onRetry?: (event: { attempt: number; maxAttempts: number; delayMs: number; error: Error }) => void
  /** 配置变更信号；触发时重试 sleep 会提前结束并由 onConfigChanged 刷新配置。 */
  readonly configChangedSignal?: AbortSignal
  /** 配置变更信号触发后调用；调用方应在此刷新 adapter/model 等运行时配置。 */
  readonly onConfigChanged?: () => Promise<void>
}

export interface InterruptibleSleepOptions {
  readonly abortSignal?: AbortSignal
  readonly configChangedSignal?: AbortSignal
  readonly subscribeConfigChanged?: (listener: () => void) => () => void
  readonly onConfigChanged?: () => Promise<void>
}

/**
 * 可被用户取消或配置变更打断的 sleep。
 * - abortSignal 触发 → 抛 AbortError（用户主动取消）。入口已 aborted 同样立即抛。
 * - subscribeConfigChanged / configChangedSignal 在**本次 sleep 期间**触发 → 调用 onConfigChanged 并正常
 *   resolve，让外层继续下一次 attempt。
 *
 * 注意：configChangedSignal 是一次性 AbortSignal（AbortController 不可 reset），因此
 * 它只表达「sleep 期间发生了变更」这一**边沿事件**；入口时已 aborted 不触发任何回调、
 * 照常睡满——「sleep 窗口之外发生的变更」由调用方经 configGeneration 探针消费（见
 * withStreamConsumptionRetry），否则一次变更后本次 run 内所有后续退避都会被永久归零。
 */
export async function interruptibleSleep(ms: number, options: InterruptibleSleepOptions = {}): Promise<void> {
  const { abortSignal, configChangedSignal, subscribeConfigChanged, onConfigChanged } = options
  if (abortSignal?.aborted) {
    throw new DOMException('Aborted', 'AbortError')
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false
    let unsubscribeConfigChanged: (() => void) | undefined
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }, ms)
    const cleanup = (): void => {
      clearTimeout(timer)
      abortSignal?.removeEventListener('abort', onAbort)
      configChangedSignal?.removeEventListener('abort', onConfigChangedAbort)
      unsubscribeConfigChanged?.()
      unsubscribeConfigChanged = undefined
    }
    const onAbort = (): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(new DOMException('Aborted', 'AbortError'))
    }
    const onConfigChangedAbort = async (): Promise<void> => {
      if (settled) return
      settled = true
      cleanup()
      try {
        await onConfigChanged?.()
      } catch (err) {
        reject(err)
        return
      }
      resolve()
    }
    abortSignal?.addEventListener('abort', onAbort, { once: true })
    configChangedSignal?.addEventListener('abort', onConfigChangedAbort, { once: true })
    if (subscribeConfigChanged) {
      try {
        const unsubscribe = subscribeConfigChanged(() => {
          void onConfigChangedAbort()
        })
        if (settled) unsubscribe()
        else unsubscribeConfigChanged = unsubscribe
      } catch (err) {
        if (!settled) {
          settled = true
          cleanup()
          reject(err)
        }
      }
    }
  })
}

export interface StreamRetryOptions<T = unknown> extends RetryOptions {
  /**
   * 判断已 yield 的 chunk 是否对消费者可见。返回 true 后，再次失败将不再重试
   * （避免重复 chunk 送给消费者）。默认：所有 chunk 都视为可见 —— 等同旧行为。
   *
   * 用途：流式 LLM 响应可能先吐元事件（如 `message_start`，仅含 messageId，对
   * 下游 StreamProcessor 是 noop），再吐实质性内容。识别这类元事件后，即便
   * 已 yield 也允许在断流时重试。
   */
  readonly isMaterial?: (chunk: T) => boolean
}

/**
 * Wraps a promise-returning factory with retry semantics. Retries on known
 * network / HTTP 5xx / 429 errors; gives up on AbortError and non-retryable
 * errors immediately.
 */
export async function withRetry<T>(
  label: string,
  fn: () => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
  const delayMs = options.delayMs ?? DEFAULT_RETRY_DELAY_MS
  const abortSignal = options.abortSignal

  for (let attempt = 0; ; attempt++) {
    try {
      return await fn()
    } catch (err) {
      if (abortSignal?.aborted) throw err
      if (!isRetryableError(err)) throw err
      if (attempt >= maxRetries) throw err
      const actualDelay = computeRetryDelayMs(attempt, delayMs, true, getRetryAfterMs(err))
      console.error(
        `[${label}] attempt ${attempt + 1} failed, retrying in ${actualDelay}ms (backoff):`,
        err,
      )
      try {
        options.onRetry?.({
          attempt: attempt + 1,
          maxAttempts: maxRetries + 1,
          delayMs: actualDelay,
          error: err instanceof Error ? err : new Error(String(err)),
        })
      } catch { /* observability callback must not break retry */ }
      await interruptibleSleep(actualDelay, {
        abortSignal,
        configChangedSignal: options.configChangedSignal,
        onConfigChanged: options.onConfigChanged,
      })
    }
  }
}

/**
 * Wraps an async generator factory with retry semantics.
 * Retries are only attempted BEFORE the first *material* chunk is yielded;
 * once a material chunk has been forwarded to the consumer, errors propagate
 * (partial output cannot be safely replayed).
 * Uses capped exponential backoff for all retryable errors.
 */
export async function* streamWithRetry<T>(
  label: string,
  makeStream: () => AsyncGenerator<T>,
  options: StreamRetryOptions<T> = {},
): AsyncGenerator<T> {
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
  const delayMs = options.delayMs ?? DEFAULT_RETRY_DELAY_MS
  const abortSignal = options.abortSignal
  const isMaterial = options.isMaterial ?? (() => true)

  for (let attempt = 0; ; attempt++) {
    let materialYielded = false
    try {
      for await (const chunk of makeStream()) {
        if (!materialYielded && isMaterial(chunk)) {
          materialYielded = true
        }
        yield chunk
      }
      return
    } catch (err) {
      if (materialYielded) throw err
      if (abortSignal?.aborted) throw err
      if (!isRetryableError(err)) throw err
      if (attempt >= maxRetries) throw err
      const actualDelay = computeRetryDelayMs(attempt, delayMs, true, getRetryAfterMs(err))
      console.error(
        `[${label}] attempt ${attempt + 1} failed, retrying in ${actualDelay}ms (backoff):`,
        err,
      )
      try {
        options.onRetry?.({
          attempt: attempt + 1,
          maxAttempts: maxRetries + 1,
          delayMs: actualDelay,
          error: err instanceof Error ? err : new Error(String(err)),
        })
      } catch { /* observability callback must not break retry */ }
      await interruptibleSleep(actualDelay, {
        abortSignal,
        configChangedSignal: options.configChangedSignal,
        onConfigChanged: options.onConfigChanged,
      })
    }
  }
}

const CONTEXT_WINDOW_BODY_CODES = new Set([
  'context_length_exceeded',
  'context_window_exceeded',
  'string_above_max_length',
  'prompt_too_long',
  'input_too_long',
  'request_too_large',
  'payload_too_large',
])

const NON_CAPACITY_BODY_CODES = new Set([
  'content_filter',
  'data_inspection_failed',
  'datainspectionfailed',
  'invalid_api_key',
  'invalid_authentication',
  'authentication_error',
  'permission_error',
  'insufficient_quota',
  'quota_exceeded',
  'balance_exhausted',
  'credit_exhausted',
  'billing_not_active',
  'rate_limit_exceeded',
  'model_not_found',
  'server_is_overloaded',
])

const NON_PROBE_HTTP_STATUS = new Set([401, 403, 404, 405, 429])

const UNREACHABLE_NETWORK_CODES = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH',
])

const NON_CAPACITY_MESSAGE_RE = new RegExp([
  String.raw`rate[ _-]?limit`,
  String.raw`tokens?\s+per\s+minute`,
  String.raw`requests?\s+per\s+minute`,
  String.raw`\btpm\b`,
  String.raw`\brpm\b`,
  String.raw`too\s+many\s+requests`,
  String.raw`(?:http|status|provider|error)\s*[:=]?\s*(?:401|403|404|405|429)\b`,
  String.raw`insufficient[ _-]?quota`,
  String.raw`quota[ _-]?exceeded`,
  String.raw`balance[ _-]?exhausted`,
  String.raw`credit[ _-]?exhausted`,
  String.raw`billing[ _-]?not[ _-]?active`,
  String.raw`account\s+balance`,
  String.raw`invalid[ _-]?api[ _-]?key`,
  String.raw`api[ _-]?key.{0,16}invalid`,
  String.raw`authentication\s+failed`,
  String.raw`\bunauthorized\b`,
  String.raw`\bforbidden\b`,
  String.raw`content[ _-]?filter`,
  String.raw`data[ _-]?inspection[ _-]?failed`,
  String.raw`model.{0,24}not\s+found`,
  String.raw`(?:unknown|invalid)\s+model`,
  String.raw`(?:access|refresh|auth|oauth|bearer|csrf|session)[ _-]?token`,
  String.raw`余额不足`,
  String.raw`额度不足`,
  String.raw`配额超限`,
  String.raw`限流`,
  String.raw`内容安全`,
  String.raw`敏感内容`,
].join('|'), 'i')

const PURE_OUTPUT_TOKEN_PARAM_RE = /\b(?:max_tokens|max_output_tokens|max_completion_tokens)\b/i
const INPUT_OR_CONTEXT_HINT_RE = /\b(?:context|input|prompt|messages)\b|输入|上下文/i

const ENGLISH_CAPACITY_SUBJECT_RE =
  /\b(?:context|tokens?|prompt|input|payload|max_model_len|sequence\s+length|content\s+length|messages\s+length|total\s+length)\b/i
const ENGLISH_CAPACITY_OVERFLOW_RE =
  /\b(?:exceed(?:s|ed|ing)?|too\s+(?:long|large|big|many)|over\s+(?:the\s+)?(?:max|limit|budget)|above\s+(?:the\s+)?(?:max|limit|budget)|overflow(?:ed|s)?|token\s+budget|length\s+limit|maximum\s+(?:allowed|length|tokens?|context|window|size))\b/i
const CHINESE_CAPACITY_SUBJECT_RE = /(?:上下文|输入|提示词?|长度|字数|字符数?|令牌|token|窗口|预算)/i
const CHINESE_CAPACITY_OVERFLOW_RE = /(?:超过|超出|过长|过大|太多|上限|限制|溢出|超限|太大|最大(?:长度|限制|上限|窗口|允许))/i

function isAbortErrorObject(error: unknown): boolean {
  return (error instanceof Error || (typeof error === 'object' && error !== null))
    && (error as { name?: unknown }).name === 'AbortError'
}

function extractErrorStatus(error: unknown): number | undefined {
  if (error instanceof HttpResponseError) return error.status
  if (error && typeof error === 'object') {
    const status = (error as { status?: unknown }).status
    if (typeof status === 'number') return status
  }
  return undefined
}

function collectCodesFromObject(obj: unknown, out: string[]): void {
  if (!obj || typeof obj !== 'object') return
  const rec = obj as { code?: unknown; type?: unknown; error?: unknown }
  if (typeof rec.code === 'string') out.push(rec.code)
  if (typeof rec.type === 'string') out.push(rec.type)
  if (rec.error && typeof rec.error === 'object') {
    collectCodesFromObject(rec.error, out)
  } else if (typeof rec.error === 'string' && rec.error.trim().startsWith('{')) {
    try {
      collectCodesFromObject(JSON.parse(rec.error), out)
    } catch { /* ignore non-JSON nested error string */ }
  }
}

function extractErrorBodyCodes(error: unknown): string[] {
  const codes: string[] = []
  if (error instanceof HttpResponseError) {
    if (error.bodyCode) codes.push(error.bodyCode)
    try {
      const payload = error.body.trim().startsWith('data:')
        ? error.body.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).find((line) => line.startsWith('{')) ?? error.body
        : error.body
      collectCodesFromObject(JSON.parse(payload), codes)
    } catch { /* not JSON */ }
    return codes
  }
  if (error && typeof error === 'object') {
    collectCodesFromObject(error, codes)
  }
  return codes
}

function extractErrorText(error: unknown): string {
  if (error instanceof HttpResponseError) {
    return `${error.message}\n${error.body.slice(0, 2000)}`
  }
  if (error instanceof Error) {
    const inner = (error as Error & { error?: unknown }).error
    if (inner === undefined) return error.message
    try {
      const serialized = typeof inner === 'string' ? inner : JSON.stringify(inner)
      return serialized ? `${error.message}\n${serialized.slice(0, 2000)}` : error.message
    } catch {
      return error.message
    }
  }
  return String(error)
}

function hasUnreachableNetworkCode(error: unknown): boolean {
  const seen = new Set<unknown>()
  let cur: unknown = error
  while (cur instanceof Error && !seen.has(cur)) {
    seen.add(cur)
    const code = (cur as Error & { code?: unknown }).code
    if (typeof code === 'string' && UNREACHABLE_NETWORK_CODES.has(code)) return true
    cur = (cur as Error & { cause?: unknown }).cause
  }
  return false
}

function isHardExcludedFromCapacityOrProbe(
  error: unknown,
  status: number | undefined,
  bodyCodes: ReadonlyArray<string>,
  text: string,
): boolean {
  if (isAbortErrorObject(error)) return true
  if (hasUnreachableNetworkCode(error)) return true
  if (isOverloadedError(error)) return true
  if (status !== undefined && NON_PROBE_HTTP_STATUS.has(status)) return true
  if (bodyCodes.some((code) => NON_CAPACITY_BODY_CODES.has(code.toLowerCase()))) return true
  if (NON_CAPACITY_MESSAGE_RE.test(text)) return true
  return false
}

/**
 * 压缩摘要/超大片段归约阶段的未分类错误试探守卫（纯黑名单）：
 * 排除中止、网络不可达、过载/429、401/403/404/405 及明确鉴权/配额/内容审查/模型不存在等非容量错误后，
 * 允许对其余未知错误（含未知 400/422/5xx 及无状态码流错）执行有限次单枪折半试探。
 */
export function canProbeShrinkOnCompactionError(error: unknown): boolean {
  const status = extractErrorStatus(error)
  const bodyCodes = extractErrorBodyCodes(error)
  const text = extractErrorText(error)
  return !isHardExcludedFromCapacityOrProbe(error, status, bodyCodes, text)
}

/** 仅识别有明确容量含义的错误；百炼范围错误还需调用方证明请求非空。 */
export function isContextWindowError(error: unknown, nonEmptyInput = false): boolean {
  const status = extractErrorStatus(error)
  const bodyCodes = extractErrorBodyCodes(error)
  const text = extractErrorText(error)

  // 第一层：硬排除（非超窗错误、5xx 走常规重试而非直接判定超窗、纯输出参数错误）
  if (isHardExcludedFromCapacityOrProbe(error, status, bodyCodes, text)) return false
  if (status !== undefined && status >= 500) return false
  if (PURE_OUTPUT_TOKEN_PARAM_RE.test(text) && !INPUT_OR_CONTEXT_HINT_RE.test(text)) return false

  // 第二层：协议硬信号
  if (status === 413) return true
  if (bodyCodes.some((code) => CONTEXT_WINDOW_BODY_CODES.has(code.toLowerCase()))) return true

  // 第三层：已有模式 + 中英文跨语言容量超限语义双特征
  if (/(?:maximum\s+)?context.{0,24}(?:length|window|limit|too\s+(?:long|large)|exceed)|prompt.{0,24}too\s+(?:long|large)|too\s+many\s+tokens|token\s+limit.{0,16}(?:exceed|reach)|(?:input|prompt|request|messages?).{0,32}(?:exceed|over|above).{0,32}(?:\d[\d,]*[- ]?)?tokens?\s*(?:budget|limit|window|capacity)/i.test(text)) {
    return true
  }
  if (nonEmptyInput && /Range of input length should be \[1,\s*\d+\]/i.test(text)) {
    return true
  }
  if (ENGLISH_CAPACITY_SUBJECT_RE.test(text) && ENGLISH_CAPACITY_OVERFLOW_RE.test(text)) {
    return true
  }
  if (CHINESE_CAPACITY_SUBJECT_RE.test(text) && CHINESE_CAPACITY_OVERFLOW_RE.test(text)) {
    return true
  }
  return false
}
