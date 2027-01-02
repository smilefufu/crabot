import { randomUUID } from 'crypto'
import type { LLMConfigSwap, LLMThinkingConfig } from './llm-adapter-types.js'

// --- Content Blocks ---

export interface TextBlock {
  readonly type: 'text'
  readonly text: string
}

export interface ImageBlock {
  readonly type: 'image'
  readonly source: {
    readonly type: 'base64' | 'url'
    readonly media_type: string
    readonly data: string
  }
}

export interface ToolUseBlock {
  readonly type: 'tool_use'
  readonly id: string
  readonly name: string
  readonly input: Record<string, unknown>
}

export interface ToolResultBlock {
  readonly type: 'tool_result'
  readonly tool_use_id: string
  readonly content: string
  readonly is_error: boolean
}

/**
 * Raw reasoning block for OpenAI Responses API (Codex backend).
 * Stores the full reasoning item JSON so it can be replayed back in subsequent turns.
 * Other adapters ignore this block type.
 */
export interface RawReasoningBlock {
  readonly type: 'raw_reasoning'
  readonly data: Record<string, unknown>
}

export type ContentBlock = TextBlock | ImageBlock | ToolUseBlock | ToolResultBlock | RawReasoningBlock

// --- Token Usage ---

/**
 * LLM 调用的 token 用量。adapter 透传，trace 持久化时聚合到 AgentTrace.total_usage。
 * cache 字段对齐 Anthropic prompt caching；OpenAI cached_tokens 归到 cacheReadTokens。
 */
export interface LLMTokenUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheCreationTokens?: number
  readonly cacheReadTokens?: number
}

// --- Messages ---

export interface EngineUserMessage {
  /** Host-admitted Manager source; audit context only, never an authorization credential. */
  readonly managerHumanSource?: ReadonlyArray<import('../types.js').ChannelMessage>
  readonly id: string
  readonly role: 'user'
  readonly content: string | ContentBlock[]
  readonly timestamp: number
}

/** Opaque native parts retained with their Engine tool-call identities. */
export interface GeminiProviderState {
  readonly format: 'gemini'
  readonly content: { readonly role: 'model'; readonly parts: ReadonlyArray<Record<string, unknown>> }
  readonly toolCalls: ReadonlyArray<{ readonly partIndex: number; readonly toolUseId: string }>
}

export interface EngineAssistantMessage {
  readonly id: string
  readonly role: 'assistant'
  readonly content: ContentBlock[]
  readonly providerState?: GeminiProviderState
  readonly stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | 'stop_sequence' | null
  readonly timestamp: number
  readonly usage?: LLMTokenUsage
}

export interface EngineToolResultMessage {
  readonly id: string
  readonly role: 'user'
  readonly toolResults: ReadonlyArray<{
    readonly tool_use_id: string
    readonly content: string
    readonly images?: ReadonlyArray<{ readonly media_type: string; readonly data: string }>
    readonly is_error: boolean
  }>
  readonly timestamp: number
}

export type EngineMessage = EngineUserMessage | EngineAssistantMessage | EngineToolResultMessage

// --- Tool Permission ---

export type ToolPermissionLevel = 'safe' | 'normal' | 'dangerous'

export type ToolCategory =
  | 'memory'
  | 'messaging'
  | 'task'
  | 'mcp_skill'
  | 'file_io'
  | 'browser'
  | 'shell'
  | 'remote_exec'
  | 'desktop'

export type PermissionMode =
  | 'bypass'       // All tools allowed (for trusted contexts like admin chat)
  | 'allowList'    // Only listed tools allowed
  | 'denyList'     // All except listed tools allowed

export interface ToolPermissionConfig {
  readonly mode: PermissionMode
  /** Tool names for allowList/denyList */
  readonly toolNames?: ReadonlyArray<string>
  /** Optional callback for dynamic permission decisions */
  readonly checkPermission?: (toolName: string, input: Record<string, unknown>) => Promise<PermissionDecision>
}

export type PermissionDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string }

// --- Tool Definition ---

export interface OutputWaitEntry {
  readonly waitMs: number
  readonly readOffset: number
}

export interface ToolCallContext {
  /** Trusted assembly only; never a model argument or cached readiness result. */
  readonly assertExecutionProtectionReady?: () => Promise<void>
  /** Current original business authorization before an on-demand MCP dispatch. */
  readonly authorizeMcpCall?: () => Promise<boolean>
  readonly authorizeManagedFileCall?: () => Promise<boolean>
  readonly managedFile?: import('./managed-file-tool.js').ManagedFileToolAccess
  /** Trusted assembly fields; never part of model tool arguments. */
  readonly computerUseCredential?: string
  readonly computerUseCaller?: { readonly worker_id: string; readonly incarnation_id: string }
  /** Caller-owned missing-tool errors; this callback must never execute a hidden tool. */
  readonly unavailableToolResult?: (name: string) => ToolCallResult
  readonly abortSignal?: AbortSignal
  readonly onProgress?: (message: string) => void
  /** IANA 时区名（如 "Asia/Shanghai"），用于 tool_result 时间戳渲染 */
  readonly timezone?: string
  /** Per-incarnation state survives burst/tool rebuilding; never sent to the model. */
  readonly outputWaitState?: Map<string, OutputWaitEntry>
  /** Trusted lifecycle identity; never taken from model input. */
  readonly toolCallId?: string
  /** Actual Output wait only; undefined clears this invocation's registration. */
  readonly onOutputWait?: (deadlineMs: number | undefined) => void
  /** Injected only while a builtin Worker invokes its child tools. */
  readonly worker_subagent?: {
    readonly worker_id: string
    readonly manager_key?: string
    readonly parent_incarnation_id?: string
    readonly incarnation_id?: string
    /** Includes mainline incarnations without changing their persisted bg owner. */
    readonly caller_instance_id?: string
    readonly parent_trace_id?: string
  }
  /**
   * 外部输入 pending 探针（spec 2026-08-29-worker-input-turn-boundary-delivery）：
   * 长等待工具（Output 的统一等待循环）每次睡醒后查询——源队列有排队输入时
   * 提前返回，让输入在紧接着的 turn 边界被注入。非消费性查询。未接线时为 undefined。
   */
  readonly hasPendingExternalInput?: () => boolean
}

export interface ToolCallResult {
  readonly output: string
  readonly images?: ReadonlyArray<{ readonly media_type: string; readonly data: string }>
  readonly isError: boolean
  /** Local-only execution metadata; never serialized into the provider tool result. */
  readonly traceMetadata?: ToolTraceMetadata
}

/** Non-provider metadata retained for local lifecycle tracing. */
export interface ToolTraceMetadata {
  readonly [key: string]: string | number | boolean | undefined
}

export interface ToolDefinition {
  /** Trusted host policy; not provider schema or external MCP metadata. */
  readonly authorization?: import('../permissions/tool-authorization.js').ToolAuthorization
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
  readonly isReadOnly: boolean
  readonly permissionLevel?: ToolPermissionLevel
  readonly category?: ToolCategory
  readonly traceMetadata?: ToolTraceMetadata
  /** Adapter-local stable tool prefix boundary; not part of JSON Schema. */
  readonly cacheBreakpoint?: boolean
  /** Trusted local search fields, never instructions and never sent as tool schema. */
  readonly searchMetadata?: {
    readonly aliases?: readonly string[]
    readonly tags?: readonly string[]
    readonly namespace?: string
    readonly namespaceDescription?: string
  }
  /**
   * 仅 turn 0 可调用。在 turn ≥ 1 调用此工具时，引擎不真正执行 `call`，
   * 而是返回 error 类工具结果（"Tool 'X' is only callable on turn 0..."），
   * 让 LLM 看到拒绝信号并自行调整。
   *
   * 用于 turn 0 triage 决策工具（如未来可能新增的 turn 0 早退判定）。
   */
  readonly turnZeroOnly?: boolean
  /**
   * 调用后通过可选 validateExit 校验才退出 loop，把工具调用信息写入 EngineResult.exitToolCall。
   * 引擎不调用 `call` 函数（exit 工具本身无需执行），但会为本轮所有 tool_use
   * push 合成 tool_result，确保 finalMessages / checkpoint 可被 LLM API 重放。
   *
   * 用于"调完就走"的早退工具（如 submit_audit_result）。
   */
  readonly exitsLoop?: boolean
  /** 退出前只读校验；undefined 表示通过，错误文本或异常作为工具错误返回并继续原 loop。 */
  readonly validateExit?: (input: Record<string, unknown>, toolCallCount: number) => Promise<string | undefined>
  /**
   * 确定性参数修复（spec 2026-09-03-tool-input-repair）：真实调用前按声明规则修正入参。
   * 只承载确定性规则——规则不适用时必须原样返回入参；引擎额外保证：本函数抛错或
   * 返回非对象时按未修复处理（原样透传），不产生任何错误结果或附加输出。
   */
  readonly repairInput?: (input: Record<string, unknown>) => Promise<Record<string, unknown>>
  readonly call: (input: Record<string, unknown>, context: ToolCallContext) => Promise<ToolCallResult>
}

// --- Stream Chunks ---

export type StreamChunk =
  | { readonly type: 'heartbeat' }
  | { readonly type: 'provider_state'; readonly state: GeminiProviderState }
  | { readonly type: 'text_delta'; readonly text: string }
  | { readonly type: 'tool_use_start'; readonly id: string; readonly name: string }
  | { readonly type: 'tool_use_delta'; readonly id: string; readonly inputJson: string }
  | { readonly type: 'tool_use_end'; readonly id: string }
  | { readonly type: 'raw_reasoning'; readonly data: Record<string, unknown> }
  | { readonly type: 'message_start'; readonly messageId: string }
  | { readonly type: 'message_end'; readonly stopReason: string | null; readonly usage?: LLMTokenUsage }
  | { readonly type: 'error'; readonly error: string }

// --- Engine Options & Result ---

export interface EngineLlmResponseEvent {
  /** Engine-owned stable identity, unique across separate runEngine bursts. */
  readonly responseId: string
  readonly turnNumber: number
  readonly assistantText: string
  readonly stopReason: EngineAssistantMessage['stopReason']
  readonly toolCallsCount: number
  readonly llmCallMs: number
  readonly llmStartedAtMs: number
  readonly forcedSummaryAttempt?: number
  readonly modelId?: string
  readonly usage?: LLMTokenUsage
  readonly diagnostics?: LLMCallDiagnostics
}

export interface EngineTurnEvent {
  /** Shared with the preceding EngineLlmResponseEvent and tool lifecycle events. */
  readonly responseId: string
  readonly turnNumber: number
  readonly assistantText: string
  readonly toolCalls: ReadonlyArray<{
    /** Engine-owned stable correlation id shared with tool lifecycle events. */
    readonly callId: string
    readonly id: string
    readonly name: string
    readonly input: Record<string, unknown>
    readonly traceMetadata?: ToolTraceMetadata
    readonly output: string
    readonly isError: boolean
    /** Per-tool wall-clock duration (ms) */
    readonly durationMs?: number
    /** Per-tool wall-clock start time (ms epoch) */
    readonly startedAtMs?: number
  }>
  readonly stopReason: EngineAssistantMessage['stopReason']
  /** LLM API call wall-clock time this turn (ms) */
  readonly llmCallMs?: number
  /** LLM API call start (ms epoch) */
  readonly llmStartedAtMs?: number
  /**
   * 当前轮是否由"沉默 end_turn 追问"机制触发（1-indexed）。
   * 未触发时 undefined。turnNumber 仍按全局 LLM 调用次数递增；该字段
   * 单独标识"这一轮 user msg 是 engine 注入的强制汇报追问"。
   */
  readonly forcedSummaryAttempt?: number
  /** 本轮 LLM 调用的 token 用量；adapter 透传，无则缺省 */
  readonly usage?: LLMTokenUsage
  /** 本轮 LLM 流式消费诊断（首 chunk 延迟 / chunk 数 / 重试次数）；无则缺省 */
  readonly diagnostics?: LLMCallDiagnostics
}

export type EngineToolLifecycleEvent =
  | {
      readonly type: 'tool_started'
      readonly responseId: string
      readonly callId: string
      readonly turnNumber: number
      readonly toolUseId: string
      readonly name: string
      readonly input: Record<string, unknown>
      readonly traceMetadata?: ToolTraceMetadata
      readonly startedAtMs: number
    }
  | {
      readonly type: 'tool_finished'
      readonly responseId: string
      readonly callId: string
      readonly turnNumber: number
      readonly toolUseId: string
      readonly name: string
      readonly input: Record<string, unknown>
      readonly traceMetadata?: ToolTraceMetadata
      readonly output: string
      readonly isError: boolean
      readonly startedAtMs: number
      readonly endedAtMs: number
      readonly durationMs: number
    }

/** 内部请求事实；与成功响应/工具生命周期分开，不进入 Provider payload。 */
export interface LLMRequestEvent {
  readonly phase?: 'first_response' | 'retry_wait'
  readonly error?: string
  readonly retryMode?: 'bounded_retry' | 'connection_recovery'
  readonly delayMs?: number
  readonly maxAttempts?: number
  readonly observedAtMs?: number
  readonly requestId: string
  readonly callId: string
  readonly attempt: number
  readonly providerId?: string
  readonly format?: string
  readonly model: string
  readonly toolCount: number
  readonly startedAtMs: number
  readonly status: 'running' | 'completed' | 'failed'
  readonly endedAtMs?: number
  readonly firstChunkMs?: number
  readonly chunkCount?: number
  readonly usage?: LLMTokenUsage
  readonly failureKind?: 'aborted' | 'request_failed'
}

/** 流式消费诊断（仅成功路径填充），供 trace/span 观测 */
export interface LLMCallDiagnostics {
  /** 成功前重试了几次（0 = 一次成功） */
  readonly retries: number
  /** 本次成功 attempt 的首 chunk 延迟（ms）；流未出 chunk 即结束时为 undefined */
  readonly firstChunkMs?: number
  /** 本次成功 attempt 收到的 chunk 数 */
  readonly chunkCount: number
  /** 每次成功 attempt 的稳定唯一请求 ID（即使未挂 onRequestLifecycle 也存在，供台账与历史重算幂等去重）。 */
  readonly requestId?: string
  /** 实际执行本次成功 attempt 的模型 ID。 */
  readonly modelId?: string
  /** 启用请求观察时附带实际成功 attempt，供 checkpoint 补漏。 */
  readonly request?: LLMRequestEvent
}

/** 既可传静态值也可传 callback（每轮 resolve） */
export type Resolvable<T> = T | (() => T)

/**
 * 主 loop 对话状态的外部只读 holder（progress digest 等 observer 用）。
 * engine 每轮刷新 `current`；每次 LLM 调用前同步快照该轮实际使用的
 * systemPrompt / tools —— fork 调用逐字节复用这两者，保证与主 loop 最近
 * 一次请求的 prompt cache 前缀完全一致（不依赖 builder 回调的确定性，
 * 也不受 admin push config 热更新 system prompt / tools 的时序影响）。
 */
export interface EngineMessagesRef {
  current: ReadonlyArray<EngineMessage>
  systemPrompt?: string
  tools?: ReadonlyArray<ToolDefinition>
}

/**
 * 实时进度事件（细粒度）。
 *
 * 与 `EngineTurnEvent` 的区别：onTurn 是工具执行完后的干净 checkpoint；
 * `LiveProgressEvent` 在 LLM 返回 / 工具开始 / 工具结束三个时间点发送，
 * 让外部观察者能感知"飞行中"状态。
 */
export type LiveProgressEvent =
  | {
      readonly type: 'turn_assistant'
      readonly turn: number
      readonly text: string
    }
  | {
      readonly type: 'tools_start'
      readonly tools: ReadonlyArray<{ readonly name: string; readonly input_summary: string }>
    }
  | {
      readonly type: 'tools_end'
      readonly results: ReadonlyArray<{
        readonly name: string
        readonly input_summary: string
        readonly is_error: boolean
      }>
    }
  | {
      /** LLM 调用重试触发；用于 admin web 显示"正在重试"状态 */
      readonly type: 'llm_retry'
      readonly retryMode?: 'bounded_retry' | 'connection_recovery'
      readonly elapsedMs?: number
      readonly delayMs?: number
      readonly turn: number          // 当前正在尝试的 turn 编号
      readonly attempt: number       // 第几次失败 (1-indexed)
      readonly maxAttempts: number   // 总配额
      readonly source: 'stream'
      readonly error: string         // 触发 retry 的 error message（截断 200）
    }

/**
 * endTurnGate 的决策结果（见 EngineOptions.endTurnGate 注释）。
 */
export type EndTurnGateResult =
  | string
  | { readonly kind: 'fail'; readonly reason: string }
  | null

export interface ToolBatchContext {
  readonly assertExecutionProtectionReady?: () => Promise<void>
  readonly systemPrompt: string
  readonly messages: ReadonlyArray<EngineMessage>
  readonly tools: ReadonlyArray<ToolDefinition>
  readonly calls: ReadonlyArray<ToolUseBlock>
  readonly callIds: ReadonlyMap<string, string>
  readonly adapter: import('./llm-adapter.js').LLMAdapter
  readonly model: string
  readonly thinking?: import('./llm-adapter-types.js').LLMThinkingConfig
  readonly signal?: AbortSignal
  readonly configChangedSignal?: AbortSignal
  readonly subscribeConfigChanged?: (listener: () => void) => () => void
  readonly configGeneration?: () => number
  readonly initialConfigGeneration?: number
  readonly onConfigChanged?: () => Promise<import('./llm-adapter-types.js').LLMConfigSwap | void>
}

export interface EngineOptions {
  readonly assertExecutionProtectionReady?: () => Promise<void>
  /** Per-run admission hook; replacement tools still pass the original permission/hook pipeline. */
  readonly prepareToolBatch?: (context: ToolBatchContext) => Promise<ReadonlyArray<ToolDefinition>>
  readonly onRequestLifecycle?: (event: LLMRequestEvent, purpose: 'inference' | 'compaction') => void
  readonly unavailableToolResult?: ToolCallContext['unavailableToolResult']
  readonly systemPrompt: Resolvable<string>
  readonly tools: Resolvable<ReadonlyArray<ToolDefinition>>
  readonly model: string
  readonly maxTurns?: number
  readonly maxTokens?: number
  readonly abortSignal?: AbortSignal
  readonly onTurn?: (event: EngineTurnEvent) => void
  /** Synchronous, best-effort observer emitted before any tool started by this response. */
  readonly onLlmResponse?: (event: EngineLlmResponseEvent) => void
  readonly createTextConsumer?: () => import('./llm-adapter-types.js').AssistantTextConsumer
  /** 每次流式 attempt 结束时的原始诊断，用于失败现场持久化。 */
  readonly onStreamDiagnostic?: (event: import('./llm-adapter-types.js').LLMStreamDiagnostic) => void
  /** Synchronous, best-effort observer for individual tool execution boundaries. */
  readonly onToolLifecycle?: (event: EngineToolLifecycleEvent) => void
  /** 实时进度回调（fires LLM 返回 / 工具开始 / 工具结束三处）—— 见 LiveProgressEvent */
  readonly onLiveProgress?: (event: LiveProgressEvent) => void
  readonly permissionConfig?: ToolPermissionConfig
  readonly supportsVision?: boolean
  readonly humanMessageQueue?: HumanMessageQueueLike
  /**
   * turn 边界外部输入源（spec 2026-08-29-worker-input-turn-boundary-delivery）。
   *
   * 每次实际主模型请求发送前调用（包含内部重试），返回待注入的外部输入文本；
   * 取出即从源队列移除（由 caller 负责其 FIFO / 优先级 / receipt 结算）。返回的每条
   * 文本作为 user message 注入当前 burst（worker inbox 的 manager 投递由此在 turn
   * 边界可见，不再等 burst 结束）。
   *
   * 只在准备发出请求时消费；准备错误不进入 Provider 重试。未发送的新输入参与容量
   * 检查且受原文保护。不传时不增加请求准备步骤。
   */
  readonly drainExternalInputs?: () => ReadonlyArray<string> | Promise<ReadonlyArray<string>>
  /**
   * 外部输入 pending 探针（与 drainExternalInputs 同源，非消费性）：engine 经
   * ToolCallContext.hasPendingExternalInput 透传给长等待工具（Output），让它在
   * 源队列有排队输入时提前返回。不传时工具行为与现状一致。
   */
  readonly hasPendingExternalInputs?: () => boolean
  readonly hookRegistry?: import('../hooks/hook-registry').HookRegistry
  readonly lspManager?: import('../hooks/types').LspManagerLike
  /** IANA 时区名（如 "Asia/Shanghai"），用于 tool_result 时间戳渲染 */
  readonly timezone?: string
  /** 当前消息发起人是否 master——CLI permission gate hook 的 master 短路依据 */
  readonly senderIsMaster?: boolean
  /** 发起人 effective permissions（friend ∪ session 并集）——CLI permission gate hook 用（静态兜底） */
  readonly resolvedPermissions?: import('../types.js').ResolvedPermissions
  readonly requestCliAuthorization?: (input: import('../hooks/types.js').HookInput) => Promise<import('../hooks/types.js').HookResult>
  /**
   * 任务权限活值 getter（存在时 hook 优先读它）。由 worker loop 注入 taskState 持有者，
   * supplement/resume 刷新后下一轮 hook 即生效（spec: 2026-07-20-task-permission-hot-refresh-design.md）。
   */
  readonly getResolvedPermissions?: () => import('../types.js').ResolvedPermissions | undefined
  /** 内容审核器——CLI permission gate 在 schedule add 时调用 */
  readonly contentReviewer?: import('../hooks/types.js').ContentReviewer
  /** 当前会话场景，用于拒绝指引文案区分群/私聊 */
  readonly sessionType?: 'private' | 'group'
  /**
   * 在 context-manager compaction 完成后回调，返回最终注入到 messages 的数组。
   * 用于在 compaction 边界注入 per-task 状态（如 worker 的 todo active list），
   * 注入到 user msg 而非 system prompt 以保护 prompt cache。
   * 不传时不做任何处理。
   */
  readonly onAfterCompaction?: (messages: ReadonlyArray<EngineMessage>) => ReadonlyArray<EngineMessage>
  /**
   * 外部只读访问当前 messages 数组的 holder。engine 在每个 turn 完成时浅拷贝赋值
   * `current`。用于 progress digest 等需要从主 loop 上下文 fork 出来做摘要但不能
   * 修改主 loop 的观察者。
   *
   * 不传时 engine 不更新；ref 对象由 caller 维护生命周期。`current` 字段可写但
   * 写入的数组本身是 ReadonlyArray —— 外部只读，不应原地修改。
   */
  readonly messagesRef?: EngineMessagesRef
  /**
   * LLM 重试期间配置热切换（spec 2026-08-30-llm-retry-config-hotreload）。
   *
   * configChangedSignal 是「sleep 期间发生配置变更」的边沿唤醒；configGeneration 是
   * 当前已应用配置代数的探针（callNonStreaming 记账消费，代数前进时立即换新配置并
   * 跳过一次退避）。唤醒/换代后由 onConfigChanged 返回的新 adapter/model 继续
   * 下一次 attempt（attempt 配额不因此消耗）。仅覆盖重试等待阶段：已经开始向下游
   * 交付 chunk 的调用不中断。不传时行为与现状一致（重试始终用调用时的 adapter）。
   */
  readonly configChangedSignal?: AbortSignal
  readonly subscribeConfigChanged?: (listener: () => void) => () => void
  /** Provider concurrency priority selector for main inference calls (defaults to `'high'`). */
  readonly llmPriority?: () => import('./provider-concurrency.js').LLMPriority
  readonly configGeneration?: () => number
  readonly initialConfigGeneration?: number
  readonly onConfigChanged?: () => Promise<LLMConfigSwap | void>
  /** Refresh host authorization before resolving this turn’s tool candidates. */
  readonly prepareTools?: () => void | Promise<void>
  /** 已组装本轮 messages、即将调用 Provider 前的内部准入观察点。 */
  readonly onBeforeLlmCall?: (tools: ReadonlyArray<ToolDefinition>) => void | Promise<void>
  /**
   * 引擎层主动向 loop 注入 user message 时触发（trace 可见性钩子）。
   *
   * 当前 5 类注入：
   * - `supplement` —— humanMessageQueue 实时纠偏注入
   * - `external_input` —— drainExternalInputs 在 turn 边界消费的外部输入（worker inbox）
   * - `forced_summary` —— silent end_turn 兜底要求模型重说
   * - `stop_hook` —— Stop hook block 后注入的引导文本
   * - `assistant_text_end_turn` —— 非空 assistant text + end_turn 走错通道纠偏提醒
   *
   * caller 可把它接到 traceCallback / 日志 / metric——engine 自身不做任何 trace 写入。
   */
  readonly onSystemInjection?: (event: SystemInjectionEvent) => void
  /**
   * 非空 assistant text + end_turn 的收尾处理钩子。unified worker 用它区分：
   * - assistant text 走错通道且当前 epoch 未送达 → caller 可自动交付并返回 complete
   * - 当前 epoch 已送达但仍输出 assistant text → caller 可注入一次纠偏提醒
   *
   * 不传时 engine 保持原行为：assistant text 作为 finalText 返回，不做任何交付假设。
   */
  /** 非空纯文本 end_turn 被并发 humanMessageQueue 事件抢占时通知上层暂存草稿（不自动外发）。 */
  readonly onAssistantTextPreempted?: (event: {
    readonly assistantText: string
    readonly turnNumber: number
  }) => void
  readonly assistantTextEndTurnHandler?: (event: {
    readonly assistantText: string
    readonly turnNumber: number
    readonly preempted?: boolean
  }) => Promise<
    | { readonly kind: 'complete' }
    | { readonly kind: 'inject'; readonly text: string }
  >
  /**
   * 抑制 forced_summary 注入的判定回调。返回 true → engine 跳过 silent end_turn 的
   * forced_summary 兜底机制，直接接受 silent end_turn 作为正常完成态。
   *
   * 设计动机：老 worker 路径下 finalText 是交付，silent end_turn 是异常→需要 forced_summary
   * 兜底。新 unified loop 下交付走 send_message 工具，silent end_turn 是设计预期。caller
   * caller 传 `() => sentInfoMessage || hasGoal || isScheduled` 来表达当前上下文下 silent end_turn 是预期行为。
   *
   * 不传时维持现有行为：始终启用 forced_summary。
   */
  readonly suppressForcedSummary?: () => boolean
  /**
   * end_turn 前的异步决策钩子。engine 在自然退出前调用（suppressForcedSummary=true 的 silent
   * end_turn 路径，以及有文字/forced_summary 耗尽的路径）。
   * - 返回 string → 注入为 user message 继续 loop（NO_DELIVERY 提示等）
   * - 返回 { kind: 'fail' } → gate 判定无法安全收口，engine 以 failed 结束
   * - 返回 null → 正常退出
   * 不传时直接退出。
   */
  readonly endTurnGate?: () => Promise<EndTurnGateResult>
  /**
   * 上下文压缩开始时触发（trace 可见性钩子）。
   * compaction 内部跑一次 LLM call 做摘要，可能耗时几秒——不接 trace 就是黑洞。
   */
  readonly onCompactionStart?: () => void
  /**
   * 上下文压缩结束时触发（成功与失败都触发，失败路径也要关掉 trace span）。
   * `info` 含压缩前后消息数、已应用批次与耗时。`failedReason` 可以与
   * `batchesApplied > 0` 同时存在：表示前序批次已保留，当前批次失败。
   * 值为 'aborted' 时表示任务被中止，非压缩本身故障。
   */
  readonly onCompactionEnd?: (info: {
    readonly beforeCount: number
    readonly afterCount: number
    readonly batchesApplied: number
    readonly consumedMessages: number
    readonly durationMs: number
    readonly failedReason?: string
  }) => void
  /**
   * 禁用所有 compaction 触发路径（既不自动压缩，也不在 max_tokens 静默响应时压缩重试）。
   *
   * 设计动机：subagent 应当是"短命 + 有界 + 独立"的，靠 maxTurns 控制资源消耗，
   * 不让其跑到需要压缩的规模。一旦 subagent 内部 compact，会出现：
   * 1) 父 agent 无感知（trace 黑洞）；
   * 2) 嵌套 LLM call（compaction 摘要也要 LLM），行为不可预测；
   * 3) 返回给父的 finalText 基于压缩后的视角，丢失原始决策依据。
   *
   * 该标志默认 false（主 worker handler 行为不变）；forkEngine 显式传 true。
   * 若 subagent 不幸跑到 max_tokens，直接以 outcome='completed' 空 finalText 退出，
   * 由父 agent 根据 totalTurns + 空 output 判断是否拆任务 / 上调 budget。
   */
  readonly disableCompaction?: boolean

  /** 调用方只装配状态、保护规则和批次持久化；触发与算法仍由 Engine 持有。 */
  readonly prepareCompaction?: (messages: ReadonlyArray<EngineMessage>, fixedTokens: number, adapter: import('./llm-adapter').LLMAdapter) => {
    readonly state: import('./context-manager').CompactionState
    readonly profile: import('./context-manager').CompactionProfile
    readonly adapter?: import('./llm-adapter').LLMAdapter
    readonly wrapAdapter?: (adapter: import('./llm-adapter').LLMAdapter) => import('./llm-adapter').LLMAdapter
  }

  /**
   * 当前模型的 context window（token 数），来自 provider 模型配置的 context_window。
   * 缺失时 engine 回退到内置默认 200000。用于 compaction 触发阈值、hard cap 和摘要
   * 输入上限，不直接写入 Provider 请求参数。
   */
  readonly contextWindowTokens?: number

  /**
   * 槽位思考强度（2026-08）；undefined = 跟随模型默认（请求中不出现任何思考参数）。
   * 来自 provider 槽位配置的 thinking_level/thinking_custom，随 LLMStreamParams 进 adapter。
   */
  readonly thinking?: LLMThinkingConfig
}

export interface HumanMessageQueueLike {
  readonly drainPending: () => Array<string | ContentBlock[]>
  readonly hasPending: boolean
  readonly hasBarrier: boolean
  /** 工具可在执行期间布防，等待人类补充或超时。 */
  readonly setBarrier: (timeoutMs: number, onTimeout?: () => void) => void
  readonly waitBarrier: (signal?: AbortSignal) => Promise<void>
  readonly clearBarrier: () => void
}

/**
 * 引擎主动注入 user message 时的事件描述。详见 EngineOptions.onSystemInjection。
 */
export interface SystemInjectionEvent {
  /**
   * 注入类型：
   * - `supplement`：humanMessageQueue 实时纠偏注入
   * - `external_input`：drainExternalInputs 在 turn 边界消费的外部输入（如 worker inbox 的 manager 投递）
   * - `forced_summary`：silent end_turn 兜底要求模型重说
   * - `stop_hook`：Stop hook block 后注入的引导文本
   * - `assistant_text_end_turn`：非空 assistant text + end_turn 走错通道纠偏提醒
   */
  readonly type: 'supplement' | 'external_input' | 'forced_summary' | 'stop_hook' | 'assistant_text_end_turn'
  /** 注入的文本内容（不含 ContentBlock[] 形态——supplement 的 ContentBlock 注入退化为 type 字符串描述） */
  readonly text: string
  /** 注入发生时的 turn 序号（与 EngineTurnEvent.turnNumber 同口径） */
  readonly turnNumber: number
  /** 注入时刻的墙钟（毫秒） */
  readonly injectedAtMs: number
}

export interface EngineResult {
  readonly outcome: 'completed' | 'failed' | 'max_turns' | 'aborted'
  readonly finalText: string
  readonly totalTurns: number
  readonly usage: LLMTokenUsage
  readonly error?: string
  /** Confirmed at the adapter request boundary; missing provenance is not an LLM failure. */
  readonly llmFailure?: true
  readonly executionProtectionBlocked?: true
  /** Capacity processing stopped; retain the current execution for continuation. */
  readonly contextRecoveryRequired?: true
  readonly finalMessages: ReadonlyArray<EngineMessage>
  /**
   * 早退工具（`exitsLoop=true` 的工具）被调用时填入工具 name + 原始 input。
   * 未触发早退时为 undefined。
   */
  readonly exitToolCall?: { readonly name: string; readonly input: Record<string, unknown> }
  /**
   * 本次 run 累计的 tool_use 块数（每 turn 处理后递增）。
   * 用于 skipReflection 判定"任务复杂度"——步数不够的简单任务跳过反思。
   * Spec: 2026-06-03-dispatcher-immediate-reply-and-overdue-removal-design.md §7.2.1
   */
  readonly tool_call_count: number
  /**
   * 本次 run 期间 worker 是否主动调过 store_memory 或 set_scene_profile。
   * 用于 skipReflection 判定——worker 已主动记了就不需要反思 LLM 兜底补记。
   */
  readonly wrote_memory_or_scene: boolean
}

// --- Factory Functions ---

export function createUserMessage(content: string | ContentBlock[]): EngineUserMessage {
  return {
    id: randomUUID(),
    role: 'user',
    content,
    timestamp: Date.now(),
  }
}

export function createAssistantMessage(
  content: ContentBlock[],
  stopReason: EngineAssistantMessage['stopReason'],
  usage?: LLMTokenUsage
): EngineAssistantMessage {
  return {
    id: randomUUID(),
    role: 'assistant',
    content,
    stopReason,
    timestamp: Date.now(),
    ...(usage !== undefined ? { usage } : {}),
  }
}

export function createToolResultMessage(
  toolUseId: string,
  content: string,
  isError: boolean,
  images?: ReadonlyArray<{ readonly media_type: string; readonly data: string }>,
): EngineToolResultMessage {
  return {
    id: randomUUID(),
    role: 'user',
    toolResults: [{
      tool_use_id: toolUseId,
      content,
      ...(images !== undefined ? { images } : {}),
      is_error: isError,
    }],
    timestamp: Date.now(),
  }
}

export function createBatchToolResultMessage(
  results: ReadonlyArray<{
    tool_use_id: string
    content: string
    images?: ReadonlyArray<{ readonly media_type: string; readonly data: string }>
    is_error: boolean
  }>
): EngineToolResultMessage {
  return {
    id: randomUUID(),
    role: 'user',
    toolResults: results.map(({ tool_use_id, content, images, is_error }) => ({
      tool_use_id, content, is_error,
      ...(images !== undefined ? { images } : {}),
    })),
    timestamp: Date.now(),
  }
}
