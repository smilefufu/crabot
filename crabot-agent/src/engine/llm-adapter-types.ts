/**
 * LLM Adapter 共享类型和工具函数
 */

import { randomUUID } from 'node:crypto'
import { assertExecutionProtection } from './execution-protection.js'
import { StreamProcessor } from './stream-processor.js'
import { type LLMJsonResponseFormat, parseLlmJson } from './llm-json.js'
import { resolveDualTrackUsage } from './token-estimator.js'
import {
  CONNECTION_RECOVERY_MAX_ELAPSED_MS,
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_DELAY_MS,
  IDLE_STREAM_TIMEOUT_MAX_RETRIES,
  OVERLOADED_WITHOUT_RETRY_AFTER_MAX_RETRIES,
  RETRY_AFTER_MAX_MS,
  computeRetryDelayMs,
  computeConnectionRecoveryDelayMs,
  getRetryAfterMs,
  interruptibleSleep,
  isFirstResponseTimeoutError,
  isIdleStreamTimeoutError,
  isOverloadedWithoutRetryAfter,
  isRetryableError,
  isConnectionRecoveryError,
} from './retry-utils.js'
import { capWithMarker } from './byte-cap.js'
import {
  defaultProviderConcurrencyGate,
  type LLMPriority,
  type ProviderConcurrencyGate,
} from './provider-concurrency.js'
import type {
  EngineMessage,
  EngineToolResultMessage,
  ToolDefinition,
  StreamChunk,
  ContentBlock,
  LLMTokenUsage,
  LLMCallDiagnostics,
  LLMRequestEvent,
  GeminiProviderState,
} from './types.js'

// Preserve request provenance without changing SDK errors used by retry classification.
const llmRequestFailures = new WeakSet<object>()

export function isLlmRequestFailure(error: unknown): boolean {
  return error !== null && typeof error === 'object' && llmRequestFailures.has(error)
}

function markLlmRequestFailure(error: unknown): object {
  const failure = error !== null && typeof error === 'object' ? error : new Error(String(error))
  llmRequestFailures.add(failure)
  return failure
}

async function* requestStream(adapter: LLMAdapter, params: LLMStreamParams): AsyncGenerator<StreamChunk> {
  try {
    yield* adapter.stream(params)
  } catch (error) {
    throw markLlmRequestFailure(error)
  }
}

// --- Interfaces ---

export interface LLMRetryEvent {
  readonly retryMode: 'bounded_retry' | 'connection_recovery'
  readonly elapsedMs: number
  readonly attempt: number      // 1-indexed (第 N 次失败正在准备 retry)
  readonly maxAttempts: number  // 总配额
  readonly delayMs: number      // 即将 sleep 多久后 retry
  readonly error: Error         // 触发本次 retry 的错
  readonly source: 'stream'     // 重试统一在 callNonStreaming 层处理
}

/** 槽位思考强度（base-protocol §5.14 thinking_level/thinking_custom 的运行时形态）。 */
export interface LLMThinkingConfig {
  readonly level?: 'off' | 'low' | 'medium' | 'high'
  readonly custom?: string | number
}

/**
 * LLMConnectionInfo.thinking_level/custom → LLMThinkingConfig。
 * 两字段均缺省（跟随默认）时返回 undefined，调用方据此不下发任何思考参数。
 */
export function thinkingParam(
  level: LLMThinkingConfig['level'],
  custom: LLMThinkingConfig['custom'],
): LLMThinkingConfig | undefined {
  if (level === undefined && custom === undefined) return undefined
  return {
    ...(level !== undefined ? { level } : {}),
    ...(custom !== undefined ? { custom } : {}),
  }
}

/**
 * 思考强度 → 枚举型参数值（OpenAI `reasoning_effort` / Responses `reasoning.effort`；
 * Gemini 经 OpenAI 兼容层映射 thinking level）。
 * off → 'none'；low/medium/high 字面量透传；自定义字符串原样透传；
 * 自定义数字是 budget 型参数（仅 anthropic），此处返回 undefined 表示不适用。
 */
export function thinkingEffortValue(thinking: LLMThinkingConfig | undefined): string | undefined {
  if (!thinking) return undefined
  if (thinking.custom !== undefined) {
    return typeof thinking.custom === 'string' ? thinking.custom : undefined
  }
  return thinking.level === 'off' ? 'none' : thinking.level
}

export interface AssistantTextConsumer {
  readonly externallyCommitted: boolean
  write(text: string): Promise<void>
  finish(): Promise<void>
  abort(): Promise<void>
}

export interface LLMStreamParams {
  /** Trusted execution check, outside Provider retry/provenance handling. */
  readonly assertExecutionProtectionReady?: () => Promise<void>
  readonly createTextConsumer?: () => AssistantTextConsumer
  /** Runs outside provider retry handling; may update messages before each actual attempt. */
  readonly beforeAttempt?: (
    adapter: LLMAdapter,
    model: string,
  ) => (LLMConfigSwap & { readonly appliedGeneration?: number }) | void | Promise<(LLMConfigSwap & { readonly appliedGeneration?: number }) | void>
  readonly onRequestLifecycle?: (event: LLMRequestEvent) => void
  readonly messages: EngineMessage[]
  readonly systemPrompt: string
  readonly tools: ToolDefinition[]
  readonly model: string
  readonly maxTokens?: number
  /** 思考强度；undefined = 跟随模型默认（请求中不出现任何思考参数） */
  readonly thinking?: LLMThinkingConfig
  /** Provider concurrency queue priority (default `'high'`). */
  readonly priority?: LLMPriority | (() => LLMPriority)
  /** Optional override concurrency gate (for isolated tests). */
  readonly concurrencyGate?: ProviderConcurrencyGate
  readonly signal?: AbortSignal
  /**
   * 配置变更信号（边沿事件）。仅在重试 sleep **期间**触发时提前唤醒并调用
   * onConfigChanged；入口时已 aborted 不触发任何回调（一次性信号的历史 abort
   * 不是变更事件，否则会永久归零后续退避）。
   */
  readonly configChangedSignal?: AbortSignal
  /** Repeatable config-change subscription scoped to each active retry sleep. */
  readonly subscribeConfigChanged?: (listener: () => void) => () => void
  /**
   * 当前已应用的配置代数 getter（与 configChangedSignal 同源，均来自运行时配置
   * 原子替换通知）。callNonStreaming 自己记账「上次消费到的代数」：本次 attempt
   * 失败时代数已前进 → 立即换新配置重试（跳过本次 sleep）；代数未变 → 正常退避。
   * 这样 sleep 窗口之外的变更也不会丢，且退避只被跳过一次。
   */
  readonly configGeneration?: () => number
  /** Generation at which the initial adapter/model passed to callNonStreaming was resolved. */
  readonly initialConfigGeneration?: number
  /**
   * 配置变更后的刷新回调。返回新配置的 adapter 与 per-attempt 请求参数
   * （model/maxTokens/thinking 是 per-model 字段，换 provider 后必须一并替换——
   * 只换 adapter/model 会把旧模型的 max_tokens/thinking 发给新模型，可能触发
   * 400 invalid_request_error 这类不可重试失败，protocol-agent-v3 §11 3.6.17）。
   * 字段缺省 = 维持原值；显式 undefined = 从请求中移除该参数。
   * callNonStreaming 会在下一次 attempt 使用它们。
   */
  readonly onConfigChanged?: () => Promise<LLMConfigSwap | void>
  /** 可观测性回调：retry 发生时触发；用于 worker → admin web 实时显示"LLM 正在重试" */
  readonly onRetry?: (event: LLMRetryEvent) => void
  /** 原始流诊断；只用于失败现场持久化，不进入模型上下文。 */
  readonly onStreamDiagnostic?: (event: LLMStreamDiagnostic) => void
  /** Optional per-call retry override (e.g. delegation_review: maxRetries=1, disableConnectionRecovery=true). */
  readonly retryPolicy?: {
    readonly maxRetries?: number
    readonly disableConnectionRecovery?: boolean
  }
  /** Optional native structured output constraint (e.g. `{ type: 'json_object' }`). */
  readonly responseFormat?: LLMJsonResponseFormat
}

export { type LLMJsonResponseFormat, parseLlmJson }

export interface LLMStreamDiagnostic {
  readonly status: 'completed' | 'failed'
  readonly rawEvents: ReadonlyArray<string>
  readonly bytes: number
  readonly sawDone: boolean
  readonly finishReason?: string | null
  readonly error?: string
}

/** onConfigChanged 的返回形态（review 2nd：随 model 一并替换 per-model 请求参数）。 */
export interface LLMConfigSwap {
  readonly adapter?: LLMAdapter
  readonly model?: string
  readonly maxTokens?: number
  readonly thinking?: LLMThinkingConfig
}

export type HarnessActorKind =
  | 'manager'
  | 'builtin_worker'
  | 'subagent'
  | 'claude_code_worker'
  | 'codex_worker'
  | 'memory'
  | 'system'

export type HarnessCallPurpose =
  | 'inference'
  | 'compaction'
  | 'delegation_review'
  | 'daily_reflection'
  | 'memory'
  | 'helper'

export interface ObservedLlmUsageEvent {
  readonly id: string
  readonly ts: string
  readonly duration_ms?: number
  readonly actor_kind: HarnessActorKind
  readonly purpose: HarnessCallPurpose
  readonly provider_id?: string
  readonly format?: string
  readonly model_id: string
  readonly manager_key?: string
  readonly worker_id?: string
  readonly input_tokens: number
  readonly output_tokens: number
  readonly cache_read_tokens: number
  readonly cache_creation_tokens: number
  readonly usage_source: 'provider' | 'estimated'
  readonly tool_calls: number
}

export type UsageRecorder = (event: ObservedLlmUsageEvent) => void

export interface UsageExecutionScope {
  readonly recorder?: UsageRecorder
  readonly actorKind?: HarnessActorKind
  readonly purpose?: HarnessCallPurpose
  readonly managerKey?: string
  readonly workerId?: string
}

export interface LLMAdapter {
  /** 调用方从连接快照显式选取的安全标识，不能包含 endpoint 或 credential。 */
  readonly traceIdentity?: { readonly providerId?: string; readonly format?: string }
  /** Harness 用量归属上下文（随 adapter 跨异步边界传递，避免并发串扰）。 */
  readonly usageScope?: UsageExecutionScope
  /** 同步 best-effort 内部观察；未装配时不额外生成请求事实。 */
  onRequestLifecycle?: (event: LLMRequestEvent) => void
  // 统一只暴露 stream()：所有 LLM 调用走流式消费 + 缓冲整流重试（见 callNonStreaming）。
  // 2026-06 起移除了非流式 complete()——静默连接易被链路网关掐断，详见 stream-timeout.ts。
  stream(params: LLMStreamParams): AsyncGenerator<StreamChunk>
  updateConfig(config: Partial<LLMAdapterConfig>): void
}

export interface AdapterDecoration {
  readonly traceIdentity?: { readonly providerId?: string; readonly format?: string }
  readonly usageScope?: UsageExecutionScope
  readonly onRequestLifecycle?: (event: LLMRequestEvent) => void
  readonly stream?: (params: LLMStreamParams) => AsyncGenerator<StreamChunk>
  readonly updateConfig?: (config: Partial<LLMAdapterConfig>) => void
}

function mergeUsageScope(
  base: UsageExecutionScope | undefined,
  override: UsageExecutionScope | undefined,
): UsageExecutionScope | undefined {
  if (!override) return base
  if (!base) return override
  return {
    recorder: override.recorder ?? base.recorder,
    actorKind: override.actorKind ?? base.actorKind,
    purpose: override.purpose ?? base.purpose,
    managerKey: override.managerKey ?? base.managerKey,
    workerId: override.workerId ?? base.workerId,
  }
}

/**
 * 统一 LLMAdapter 装饰入口：确保任何行为包装（日志观察、消息投影、用量作用域叠加）
 * 都确定性透传 traceIdentity、usageScope 与 onRequestLifecycle，杜绝手写对象字面量漏字段。
 */
export function decorateAdapter(adapter: LLMAdapter, decoration: AdapterDecoration): LLMAdapter {
  const mergedScope = mergeUsageScope(adapter.usageScope, decoration.usageScope)
  const mergedTraceIdentity = decoration.traceIdentity ?? adapter.traceIdentity
  let lifecycleOverride = decoration.onRequestLifecycle
  return {
    ...(mergedTraceIdentity ? { traceIdentity: mergedTraceIdentity } : {}),
    ...(mergedScope ? { usageScope: mergedScope } : {}),
    get onRequestLifecycle() {
      return lifecycleOverride ?? adapter.onRequestLifecycle
    },
    set onRequestLifecycle(handler) {
      if (decoration.onRequestLifecycle !== undefined) {
        lifecycleOverride = handler
      } else {
        adapter.onRequestLifecycle = handler
      }
    },
    stream: decoration.stream ?? ((params) => adapter.stream(params)),
    updateConfig: decoration.updateConfig ?? ((config) => adapter.updateConfig(config)),
  }
}

export function wrapAdapterWithUsageScope(
  adapter: LLMAdapter,
  scope: UsageExecutionScope,
  traceIdentity?: { readonly providerId?: string; readonly format?: string },
): LLMAdapter {
  return decorateAdapter(adapter, {
    usageScope: scope,
    ...(traceIdentity ? { traceIdentity } : {}),
  })
}

export interface LLMAdapterConfig {
  readonly endpoint: string
  readonly apikey: string
  readonly accountId?: string
}

export interface LLMCallResponse {
  readonly providerState?: GeminiProviderState
  readonly content: ContentBlock[]
  readonly stopReason: string | null
  readonly usage?: LLMTokenUsage
  /** 流式消费诊断（仅成功路径填充），供 trace/span 观测。定义见 ./types.js */
  readonly diagnostics?: LLMCallDiagnostics
}

// --- Non-streaming convenience ---

export async function callNonStreaming(
  adapter: LLMAdapter,
  params: LLMStreamParams,
): Promise<LLMCallResponse> {
  // 统一走流式消费 + 缓冲整流重试（2026-06 起移除非流式 complete() 路径）：
  //   - 流式让字节持续流动，链路网关 / 反代不易把"静默连接"当死连接掐掉；
  //   - 普通调用只缓冲响应，可以丢弃 partial 后重试；语音 consumer 外发文字后
  //     不再重跑整请求，防止已经播放的内容重复。
  //   - 单次 attempt 的 TTFB / 空闲超时由各 adapter stream() 内的 withStreamTimeout 负责，
  //     超时抛 StreamTimeoutError（可重试）→ 在这里换新连接重发。
  return await withStreamConsumptionRetry(adapter, params)
}

async function withStreamConsumptionRetry(
  adapter: LLMAdapter,
  params: LLMStreamParams,
): Promise<LLMCallResponse> {
  const maxRetries = params.retryPolicy?.maxRetries ?? DEFAULT_MAX_RETRIES
  const delayMs = DEFAULT_RETRY_DELAY_MS
  let startedAt: number | undefined
  const elapsedMs = () => (startedAt !== undefined ? Date.now() - startedAt : 0)

  // 重试期间配置可能热更新：adapter 与 per-attempt 请求参数（model/maxTokens/thinking）
  // 允许被 onConfigChanged 替换——后三者是 per-model 字段，只换 adapter/model 会把旧
  // 模型的参数发给新模型（可能 400 invalid_request_error，不可重试）。
  // configGeneration 自己记账：代数已前进 → 立即换配置并跳过本次 sleep（只跳一次）；
  // 代数未变 → 正常退避。configChangedSignal 只负责「sleep 期间」的边沿唤醒。
  let currentAdapter = adapter
  let currentRequestParams: { model: string; maxTokens?: number; thinking?: LLMThinkingConfig } = {
    model: params.model,
    ...(params.maxTokens !== undefined ? { maxTokens: params.maxTokens } : {}),
    ...(params.thinking !== undefined ? { thinking: params.thinking } : {}),
  }
  let generic429Count = 0
  let idleTimeoutCount = 0
  let appliedGeneration = params.initialConfigGeneration ?? params.configGeneration?.()
  // 每次消费配置变更授予 1 次额外 attempt 预算（封顶 maxRetries）——变更本身不挤占
  // 旧 provider 已消耗的配额（协议 3.6.17「不消耗 attempt 配额」），且配置抖动下
  // 总尝试仍有界（≤ 2×(maxRetries+1)）。新 provider 的 429 计数独立起算。
  let configSwitchBudget = 0
  let recoveryAttempt = 0
  let recoveryStartedAt: number | undefined

  const applySwap = (update: LLMConfigSwap): void => {
    if (update.adapter) currentAdapter = update.adapter
    const next = { ...currentRequestParams } as { model: string; maxTokens?: number; thinking?: LLMThinkingConfig }
    if (update.model !== undefined) next.model = update.model
    // 显式 undefined = 新模型无该配置，从请求中移除；字段缺省 = 维持原值。
    if ('maxTokens' in update) {
      if (update.maxTokens === undefined) delete next.maxTokens
      else next.maxTokens = update.maxTokens
    }
    if ('thinking' in update) {
      if (update.thinking === undefined) delete next.thinking
      else next.thinking = update.thinking
    }
    currentRequestParams = next
  }

  const applyConfigChange = async (grantRetryBudget = true): Promise<void> => {
    const nextGeneration = params.configGeneration?.()
    const update = await params.onConfigChanged?.()
    appliedGeneration = nextGeneration
    if (grantRetryBudget) {
      configSwitchBudget = Math.min(configSwitchBudget + 1, maxRetries)
    }
    generic429Count = 0
    idleTimeoutCount = 0
    recoveryAttempt = 0
    recoveryStartedAt = undefined
    if (update) applySwap(update)
  }

  let lastError: unknown
  let attempt = 0
  const callId = randomUUID()
  let requestAttempt = 0
  for (;;) {
    if (params.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
    if (params.assertExecutionProtectionReady) await assertExecutionProtection(params.assertExecutionProtectionReady)
    if (params.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
    const preparation = params.beforeAttempt?.(currentAdapter, currentRequestParams.model)
    const preparationSwap = preparation ? await preparation : undefined
    if (preparationSwap) {
      applySwap(preparationSwap)
      if (preparationSwap.appliedGeneration !== undefined) appliedGeneration = preparationSwap.appliedGeneration
      generic429Count = 0
      idleTimeoutCount = 0
      recoveryAttempt = 0
      recoveryStartedAt = undefined
    }
    if (params.assertExecutionProtectionReady) await assertExecutionProtection(params.assertExecutionProtectionReady)
    if (params.signal?.aborted) throw new DOMException('Aborted', 'AbortError')

    const providerId = currentAdapter.traceIdentity?.providerId?.trim()
    let releaseSlot: (() => void) | undefined
    if (providerId) {
      const gate = params.concurrencyGate ?? defaultProviderConcurrencyGate
      const resolvedPriority: LLMPriority = typeof params.priority === 'function'
        ? params.priority()
        : (params.priority ?? 'high')
      const lease = await gate.acquire(providerId, {
        priority: resolvedPriority,
        signal: params.signal,
        ...(params.onConfigChanged ? {
          configChangedSignal: params.configChangedSignal,
          subscribeConfigChanged: params.subscribeConfigChanged,
          hasPendingConfigChange: params.configGeneration
            ? () => params.configGeneration!() !== appliedGeneration
            : undefined,
        } : {}),
      })
      if (lease.status === 'config_changed') {
        await applyConfigChange(false)
        continue
      }
      releaseSlot = lease.release
    }

    startedAt ??= Date.now()
    const attemptStart = Date.now()
    requestAttempt++
    const attemptRequestId = randomUUID()
    const observer = currentAdapter.onRequestLifecycle
    const request: LLMRequestEvent | undefined = observer || params.onRequestLifecycle ? {
      requestId: attemptRequestId, callId, attempt: requestAttempt,
      providerId: currentAdapter.traceIdentity?.providerId,
      format: currentAdapter.traceIdentity?.format,
      model: currentRequestParams.model,
      toolCount: params.tools.length,
      startedAtMs: attemptStart, status: 'running',
    } : undefined
    const observe = (event: LLMRequestEvent): void => {
      try {
        // Existing adapter observers receive start/finish only (Manager upserts spans).
        if (!event.phase) {
          const { error: _error, ...safeEvent } = event
          observer?.({ ...safeEvent, ...(event.usage ? { usage: { ...event.usage } } : {}) })
        }
      } catch { /* observation must not affect requests or retries */ }
      try { params.onRequestLifecycle?.({ ...event, ...(event.usage ? { usage: { ...event.usage } } : {}) }) }
      catch { /* observation must not affect requests or retries */ }
    }
    const observeRetry = (error: unknown, retryMode: 'bounded_retry' | 'connection_recovery', delayMs: number, maxAttempts?: number): void => {
      if (request) observe({ ...request, status: 'failed', phase: 'retry_wait', observedAtMs: Date.now(),
        retryMode, delayMs, maxAttempts, error: error instanceof Error ? error.message : String(error) })
    }
    let consumer: AssistantTextConsumer | undefined
    const abortConsumer = () => { void consumer?.abort().catch(() => {}) }
    let firstChunkMs: number | undefined
    let chunkCount = 0
    try {
      const result = await (async () => {
        try {
          if (params.signal?.aborted) {
            throw new DOMException('Aborted', 'AbortError')
          }
          consumer = params.createTextConsumer?.()
          if (consumer) {
            if (params.signal?.aborted) {
              void consumer.abort().catch(() => {})
              throw new DOMException('Aborted', 'AbortError')
            }
            params.signal?.addEventListener('abort', abortConsumer, { once: true })
          }
          if (request) observe(request)
          const processor = new StreamProcessor()
          const { model: _pModel, maxTokens: _pMaxTokens, thinking: _pThinking, ...baseParams } = params
          for await (const chunk of requestStream(currentAdapter, {
            ...baseParams, ...currentRequestParams, messages: [...params.messages],
          })) {
            if (params.signal?.aborted) {
              throw new DOMException('Aborted', 'AbortError')
            }
            if (firstChunkMs === undefined) {
              firstChunkMs = Date.now() - attemptStart
              if (request) observe({ ...request, phase: 'first_response', firstChunkMs, observedAtMs: Date.now() })
            }
            chunkCount++
            if (chunk.type === 'error') {
              throw markLlmRequestFailure(new Error(chunk.error))
            }
            if (consumer && chunk.type === 'text_delta') await consumer.write(chunk.text)
            processor.process(chunk)
          }
          if (consumer) await consumer.finish()
          return processor.finalize()
        } finally {
          releaseSlot?.()
        }
      })()
      const endedAtMs = Date.now()
      const completed: LLMRequestEvent | undefined = request ? {
        ...request, status: 'completed', endedAtMs, firstChunkMs, chunkCount,
        ...(result.usage ? { usage: { ...result.usage } } : {}),
      } : undefined
      if (completed) observe(completed)
      const adpScope = currentAdapter.usageScope
      const usageRecorder = adpScope?.recorder
      if (usageRecorder) {
        try {
          const dual = resolveDualTrackUsage(
            result.usage,
            { systemPrompt: params.systemPrompt, messages: params.messages, tools: params.tools },
            result,
          )
          usageRecorder({
            id: `req:${attemptRequestId}`,
            ts: new Date(endedAtMs).toISOString(),
            duration_ms: Math.max(0, endedAtMs - attemptStart),
            actor_kind: adpScope.actorKind ?? 'system',
            purpose: adpScope.purpose ?? 'inference',
            ...(currentAdapter.traceIdentity?.providerId ? { provider_id: currentAdapter.traceIdentity.providerId } : {}),
            ...(currentAdapter.traceIdentity?.format ? { format: currentAdapter.traceIdentity.format } : {}),
            model_id: currentRequestParams.model,
            ...(adpScope.managerKey ? { manager_key: adpScope.managerKey } : {}),
            ...(adpScope.workerId ? { worker_id: adpScope.workerId } : {}),
            input_tokens: dual.usage.inputTokens,
            output_tokens: dual.usage.outputTokens,
            cache_read_tokens: dual.usage.cacheReadTokens ?? 0,
            cache_creation_tokens: dual.usage.cacheCreationTokens ?? 0,
            usage_source: dual.usageSource,
            tool_calls: result.toolUseBlocks.length,
          })
        } catch { /* usage ledger observation must never affect LLM responses */ }
      }
      return {
        content: [
          // Reasoning items come first so they precede text/tool_use when replayed to Codex
          ...result.reasoningBlocks,
          ...(result.text ? [{ type: 'text' as const, text: result.text }] : []),
          ...result.toolUseBlocks,
        ],
        ...(result.providerState ? { providerState: result.providerState } : {}),
        stopReason: result.stopReason,
        usage: result.usage,
        diagnostics: {
          retries: attempt,
          firstChunkMs,
          chunkCount,
          requestId: attemptRequestId,
          modelId: currentRequestParams.model,
          ...(completed ? { request: completed } : {}),
        },
      }
    } catch (err) {
      if (request) observe({
        ...request, status: 'failed', endedAtMs: Date.now(), firstChunkMs, chunkCount,
        failureKind: params.signal?.aborted ? 'aborted' : 'request_failed',
        error: err instanceof Error ? err.message : String(err),
      })
      if (consumer) await consumer.abort()
      lastError = err
      if (consumer?.externallyCommitted) throw err
      if (params.signal?.aborted) throw err
      if (!isRetryableError(err)) throw err
      // 配置变更消费必须先于所有放弃判定（review 3rd）：变更落在最后一次失败上时，
      // 新 provider 也要拿到尝试机会——旧 provider 的 Retry-After 结论 / 退避结论 /
      // attempt 配额都不应结束本次调用。
      const configChanged = params.configGeneration && params.configGeneration() !== appliedGeneration
      if (configChanged) await applyConfigChange()
      const connectionRecovery = params.retryPolicy?.disableConnectionRecovery ? false : isConnectionRecoveryError(err)
      // 按实际请求数检查有限预算，避免立即换配置跳过退避时漏算请求。
      if (!connectionRecovery && requestAttempt > maxRetries + configSwitchBudget) {
        throw enrichGiveUp(err, requestAttempt, elapsedMs())
      }
      if (configChanged) {
        continue
      }
      if (connectionRecovery) {
        const now = Date.now()
        recoveryStartedAt ??= now
        const remainingRecoveryMs = CONNECTION_RECOVERY_MAX_ELAPSED_MS - (now - recoveryStartedAt)
        if (remainingRecoveryMs <= 0) {
          throw enrichGiveUp(err, requestAttempt, elapsedMs())
        }
        const actualDelay = computeConnectionRecoveryDelayMs(recoveryAttempt++)
        if (actualDelay > remainingRecoveryMs) {
          throw enrichGiveUp(err, requestAttempt, elapsedMs())
        }
        observeRetry(err, 'connection_recovery', actualDelay)
        console.error(
          `[callNonStreaming] connection recovery attempt ${recoveryAttempt} failed, retrying in ${actualDelay}ms:`,
          err,
        )
        try {
          params.onRetry?.({
            retryMode: 'connection_recovery',
            elapsedMs: elapsedMs(),
            attempt: attempt + 1,
            maxAttempts: Number.MAX_SAFE_INTEGER,
            delayMs: actualDelay,
            error: err instanceof Error ? err : new Error(String(err)),
            source: 'stream',
          })
        } catch { /* observability callback must not break retry */ }
        await interruptibleSleep(actualDelay, {
          abortSignal: params.signal,
          configChangedSignal: params.configChangedSignal,
          subscribeConfigChanged: params.subscribeConfigChanged,
          onConfigChanged: () => applyConfigChange(),
        })
        attempt++
        continue
      }
      // 首响应超时（600s TTFB / 底层 headers/body/API 超时）：当前配置 0 次重试直败。
      if (isFirstResponseTimeoutError(err)) {
        throw enrichGiveUp(err, requestAttempt, elapsedMs())
      }
      // 流生成期空闲超时（120s idle）：当前配置最多重试 1 次（受 maxRetries 封顶）。
      const idleTimeout = isIdleStreamTimeoutError(err)
      let idleMaxRetries = 0
      if (idleTimeout) {
        idleMaxRetries = Math.min(maxRetries, IDLE_STREAM_TIMEOUT_MAX_RETRIES)
        idleTimeoutCount++
        if (idleTimeoutCount > idleMaxRetries) {
          throw enrichGiveUp(err, requestAttempt, elapsedMs())
        }
      }
      // Retry-After 超上限：provider 要求等的时间比总预算还长，不再等待，按重试耗尽失败
      // （错误上带尝试次数/总耗时，可诊断）。
      const retryAfterMs = getRetryAfterMs(err)
      if (retryAfterMs !== undefined && retryAfterMs > RETRY_AFTER_MAX_MS) {
        throw enrichGiveUp(err, requestAttempt, elapsedMs())
      }
      // 无 Retry-After 的通用 429 单独限制次数，避免额度耗尽类伪装成通用 429 时无限拖。
      if (isOverloadedWithoutRetryAfter(err)) {
        generic429Count++
        if (generic429Count > OVERLOADED_WITHOUT_RETRY_AFTER_MAX_RETRIES) {
          throw enrichGiveUp(err, requestAttempt, elapsedMs())
        }
      }
      const boundedMaxAttempts = idleTimeout
        ? requestAttempt + (idleMaxRetries - idleTimeoutCount) + 1
        : maxRetries + configSwitchBudget + 1
      const actualDelay = computeRetryDelayMs(attempt, delayMs, true, retryAfterMs)
      observeRetry(err, 'bounded_retry', actualDelay, boundedMaxAttempts)
      console.error(
        `[callNonStreaming] stream attempt ${attempt + 1}/${boundedMaxAttempts} failed, retrying in ${actualDelay}ms (backoff):`,
        err,
      )
      try {
        params.onRetry?.({
          retryMode: 'bounded_retry',
          elapsedMs: elapsedMs(),
          attempt: attempt + 1,
          maxAttempts: boundedMaxAttempts,
          delayMs: actualDelay,
          error: err instanceof Error ? err : new Error(String(err)),
          source: 'stream',
        })
      } catch { /* observability callback must not break retry */ }
      await interruptibleSleep(actualDelay, {
        abortSignal: params.signal,
        configChangedSignal: params.configChangedSignal,
        subscribeConfigChanged: params.subscribeConfigChanged,
        onConfigChanged: () => applyConfigChange(),
      })
      attempt++
      // 下一轮 loop 会用全新 processor + 重新 call adapter.stream()，
      // 服务端生成新 response（partial 浪费，但 task 能完成）
    } finally {
      if (consumer) params.signal?.removeEventListener('abort', abortConsumer)
    }
  }
  // 循环条件耗尽（含 configSwitchBudget 路径）也要给出可诊断的放弃错误
  throw enrichGiveUp(lastError ?? new Error('callNonStreaming: no attempt recorded'), maxRetries + configSwitchBudget + 1, elapsedMs())
}

/** 放弃重试时给错误补上"尝试次数/总耗时"上下文，原错误挂在 cause 上。 */
function enrichGiveUp(err: unknown, attempts: number, elapsedMs: number): Error {
  const base = err instanceof Error ? err : new Error(String(err))
  const elapsedS = Math.round(elapsedMs / 1000)
  const wrapped = new Error(`${base.message}（流式重试放弃：${attempts} 次尝试 / ${elapsedS}s）`)
  wrapped.name = base.name
  ;(wrapped as Error & { cause?: unknown }).cause = base
  if (isLlmRequestFailure(err)) llmRequestFailures.add(wrapped)
  return wrapped
}

// --- Shared Helpers ---

export function isToolResultMessage(msg: EngineMessage): msg is EngineToolResultMessage {
  return msg.role === 'user' && 'toolResults' in msg
}

// Adapter-side hard cap：留 1MB 给 stamp / 序列化 metadata，避开 OpenAI Responses API
// 单字符串 10MB 协议上限。正常路径下 tool-orchestration.ts 的 256KB 软截断会先生效；
// 此处只接住绕过编排层的代码路径（如 sub-agent 直接构造 EngineMessage）。
const TOOL_RESULT_HARD_CAP_BYTES = 9_000_000

export function capToolResultForLLM(content: string): string {
  return capWithMarker(content, TOOL_RESULT_HARD_CAP_BYTES, (originalBytes) =>
    `\n\n[adapter hard cap: ${originalBytes} → ${TOOL_RESULT_HARD_CAP_BYTES} bytes. ` +
    `若触发说明有路径绕过 orchestration 256KB 兜底。]`,
  ).content
}

/** Extract concatenated text from content blocks */
export function extractText(blocks: ReadonlyArray<ContentBlock>): string {
  return blocks
    .filter((b) => b.type === 'text')
    .map((b) => (b as { text: string }).text)
    .join('')
}

/** Build image URL from source (base64 data URI or external URL) */
export function buildImageUrl(source: { type: 'base64' | 'url'; media_type: string; data: string }): string {
  return source.type === 'base64'
    ? `data:${source.media_type};base64,${source.data}`
    : source.data
}

/**
 * Merge consecutive same-role messages by concatenating their content arrays.
 * Required by Anthropic API (alternating user/assistant) and defensive for OpenAI.
 */
export function mergeConsecutiveUserMessages<T extends { role: string; content: unknown }>(
  messages: T[],
  toArray: (content: unknown) => unknown[],
): T[] {
  const merged: T[] = []
  for (const msg of messages) {
    const prev = merged.length > 0 ? merged[merged.length - 1] : undefined
    if (prev && prev.role === 'user' && msg.role === 'user') {
      merged[merged.length - 1] = {
        ...prev,
        content: [...toArray(prev.content), ...toArray(msg.content)],
      }
    } else {
      merged.push(msg)
    }
  }
  return merged
}

// --- SSE Reader ---

export async function* readSSEEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break

      buffer += decoder.decode(value, { stream: true })
      const blocks = buffer.split('\n\n')
      buffer = blocks.pop() ?? ''

      for (const block of blocks) {
        if (!block.trim()) continue
        let event = ''
        let data = ''
        for (const line of block.split('\n')) {
          if (line.startsWith('event: ')) {
            event = line.slice(7).trim()
          } else if (line.startsWith('data: ')) {
            data = line.slice(6)
          }
        }
        if (data) {
          yield { event, data }
        }
      }
    }

    if (buffer.trim()) {
      let event = ''
      let data = ''
      for (const line of buffer.split('\n')) {
        if (line.startsWith('event: ')) {
          event = line.slice(7).trim()
        } else if (line.startsWith('data: ')) {
          data = line.slice(6)
        }
      }
      if (data) {
        yield { event, data }
      }
    }
  } finally {
    reader.releaseLock()
  }
}

/** Convenience wrapper for Chat Completions SSE (ignores event field) */
export async function* readSSELines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  for await (const { data } of readSSEEvents(body)) {
    yield data
  }
}
