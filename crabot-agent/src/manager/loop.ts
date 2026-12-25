import {
  attachManagerHumanSources,
  DelegationReviewCoordinator,
  type DelegationReviewGate,
  type DelegationReviewWakePayload,
  type PendingDelegationSnapshot,
  type SettledDelegationReceipt,
} from './delegation-review.js'
import { requestInputsForMessages, type TrustedHumanInput } from './trusted-human-input.js'
import { findVoiceDelivery, TaggedVoiceOutput, type VoiceOutputPort } from './voice-output.js'
/**
 * ManagerLoop —— episode 生命周期(protocol-agent-v3.md §4.1/§4.2)。
 *
 * 逻辑长驻:manager session 永不 finalize、无终态;无活跃 episode 时不占内存,状态全在盘上
 * (ManagerSessionStore)。`wakeUp` 是唯一入口——被唤醒→跑一个 episode(一次完整的
 * runEngine 往返)→回睡,同一 loop 内串行(AsyncMutex),不同 loop 相互独立、可并行。
 *
 * ## 上下文压缩
 * Engine 在每轮主请求前检查容量并执行共享自适应压缩；Manager 只装配保护尾部、摘要
 * 和逐批持久化。超限恢复保留当前工具结果，不退回 episode 起点。
 *
 * ## episode 失败语义(protocol §4.1)
 *
 * LLM 重试耗尽 → 放弃 episode:未提交的人类输入和非人类邮箱事件不消费(`consumedEvents: false`),
 * 下次唤醒重投(至少一次投递);已提交人类输入留在会话历史，已经落盘的东西(如折叠产生的新摘要)
 * 也不回滚。
 *
 * ## 摘要块在 initialMessages 里的表达形式
 *
 * EngineMessage 没有 system 角色,滚动摘要因此借道一条打了明确标记的 user message
 * (`SUMMARY_MESSAGE_PREFIX`)置于 initialMessages 最前——protocol §4.2"滚动摘要块"在上下文
 * 里排第二位(仅次于静态身份段,后者由 system prompt 承载),这里摘要与"最近 K 条原始消息"
 * 都放进 messages 数组,不进 system prompt(与 compaction.ts/prompt.ts 的既定分工一致)。
 */

import { renderGuidance, type GuidanceName } from '../guidance/catalog.js'
import { randomUUID } from 'crypto'
import type { ManagerEpisodeTrigger, ManagerEpisodeUsage, ManagerTraceWriter } from './trace-types.js'
import {
  runEngine,
  createUserMessage,
  type EngineMessage,
  type EngineResult,
  type EngineLlmResponseEvent,
  type EngineOptions,
  type EngineToolLifecycleEvent,
  type ToolDefinition,
  type LLMAdapter,
  type ContentBlock,
} from '../engine/index.js'
import type { EngineUserMessage, HumanMessageQueueLike, LLMRequestEvent } from '../engine/types.js'
import { ExecutionProtectionError } from '../engine/execution-protection.js'
import { AsyncMutex } from '../workers/async-mutex'
import type { LedgerWorker, TaskPriority } from '../workers/harness/ledger-types.js'
import { formatChannelMessageLine, type QuotedMessageEntry } from '../prompt-manager.js'
import { prefetchQuotedMessages, type PrefetchQuotedDeps } from '../utils/quoted-message-prefetcher.js'
import { splitManagerKey } from './principal.js'
import {
  createManagerToolFaceState,
  toolSearchQueryStats,
  serializedToolBytes,
  serializedToolSetBytes,
  managerToolProfileForSchedule,
  MANAGER_TOOL_CATALOG_REVISION,
  type ManagerToolFaceState,
  type ManagerToolProfile,
} from './tools/tool-catalog.js'
import { resolveSenderIdentity } from '../utils/sender-identity.js'
import { formatChannelMessageTime, formatOffsetIso, resolveTimezone } from '../utils/time.js'
import { decideCompaction, managerPolicyForWindow, type CompactionPolicy, type CompactionDecision } from './compaction.js'
import {
  CompactionFailedError,
  ContextManager,
  MANAGER_SUMMARY_MESSAGE_PREFIX as SUMMARY_MESSAGE_PREFIX,
  MANAGER_SUMMARY_RECALL_HINT,
  createManagerCompactionProfile,
  formatCompactionSummaryMessage,
  type CompactionProfile,
  type CompactionRetryOptions,
  type CompactionState,
  type CompactionTarget,
  type IncrementalCompactionResult,
} from '../engine/context-manager.js'
import { formatError } from '../engine/error-utils.js'
import { DEFAULT_MAX_CONTEXT_TOKENS } from '../engine/query-loop.js'
import { REMOTE_IMAGE_PREFETCH_TIMEOUT_MS, GroupInboundImageProjection, collectInboundImages, injectInboundImages, pruneImageRefs, readImageFileSync, stripToolResultImages, toImageBlock, type ManagerImageRef } from './image-vision.js'
import { fetchRemoteImage } from '../agent/media-resolver.js'
import type { ImageBlock } from '../engine/index.js'
import { assembleManagerSystemPrompt, VOICE_PENDING_RESULTS_PROMPT, VOICE_MANAGEMENT_RESULT_PROMPT } from './prompt.js'
import { summarizeSpanInput, summarizeSpanOutput } from './span-summary.js'
import type { ManagerSessionStore } from './session-store.js'
import { dailyReflectionResultForTrace } from './daily-reflection.js'
import type { ManagerSessionState, ManagerKey } from './types.js'
import type { WorkerHarness } from '../workers/harness/harness'
import type { ActivityContextAdmissionReceipt, HarnessEvent } from '../workers/harness/worker-events'
import type { ChannelMessage, Friend, ResolvedPermissions } from '../types'
import type { SessionTarget } from '../mcp/crab-messaging.js'
import { messagePreview, type ManagerInboundMessageFact } from './inbound-status.js'
import type { ManagerEpisodeHumanInput } from './trace-types.js'
import { resumeManagerMessages, settleInterruptedManagerTools, type ManagerResumeCheckpoint } from './resume-checkpoint.js'
import type { WorkboardIdleReviewSummary } from './idle-review.js'

const ASSISTANT_TEXT_END_TURN_REMINDER = '[系统提醒] 你刚才直接输出了一段文字、没有调用 send_message，然后结束了回复。\n'
  + '请注意：直接输出的文字只留在系统内部，人类看不到；只有 send_message 发送的内容才能送达人类。\n'
  + '请据此判断刚才那段文字：\n'
  + '- 如果它是希望让人类看到的新内容，且与你已经发送的内容不重复 → 调用 send_message 发送一次，然后直接结束，不要再输出任何文字；\n'
  + '- 如果它只是内部总结，或与你已经发送的内容重复 → 不需要任何操作，直接结束即可，不要重复发送。'

const ASSISTANT_TEXT_ZERO_DELIVERY_REMINDER = '[系统提醒] 你刚才直接输出了一段文字、没有调用 send_message（本轮尚未向当前会话发送过任何消息），然后结束了回复。\n'
  + '请注意：直接输出的文字只留在系统内部，人类看不到；只有 send_message 发送的内容才能送达人类。\n'
  + '请据此判断刚才那段文字：\n'
  + '- 如果它是希望让人类看到的内容 → 立即调用 send_message 发送给人类，然后直接结束，不要再输出任何文字；\n'
  + '- 仅当它明确只是无需让人类看到的内部备忘，且当前确实不需要回复人类时 → 直接结束，不要再输出任何文字。'

const VOICE_ASSISTANT_TEXT_END_TURN_REMINDER = '[系统提醒] 刚才标签外的普通文字不会播报。\n'
  + '若当前人类需要听到新的答复，请用完整的 <voice_reply>...</voice_reply> 输出简短口语，再结束本轮。\n'
  + '若只是内部说明、无需回应或内容已经播报，直接结束，不重复输出。\n'
  + '回复当前语音会话不要调用 send_message；向其它渠道投递仍使用通讯工具。'

const DAILY_REFLECTION_ASSISTANT_TEXT_END_TURN_REMINDER = '[系统提醒] 你刚才直接输出的文字只留在系统内部；需要人类看到的新摘要通过 send_daily_reflection_summary 发送到 Admin Web 系统任务线程。内部总结或已成功发送的摘要不再发送。\n'
  + '摘要投递不代表周期完成。有可推进事项就继续；没有其他可推进事项、只缺已派分析结果时，直接结束本轮，不再调用工具；系统会在结果到达后自动恢复执行。周期处理结束时单独调用 finish_daily_reflection，按真实结果申报 completed 或 partial，列明未完成事项。'
const POST_SEND_ACTION_RECHECK_PROMPT = '[系统复核] 你刚才发出的消息标记为“随后新建 Worker”，但系统尚未观察到成功的 spawn_worker。\n'
  + '请根据真实意图重新确认：若仍需新建 Worker，现在调用 spawn_worker；若刚才只是讨论、无需派发，或字段误填，直接结束即可。\n'
  + '不要因为这条系统提示重复向人类发送消息，也不要向人类提及系统复核。'
const WORKBOARD_ADMIN_UPDATE_PROMPT = '[系统提示]\n管理员已更新任务板。请查阅最新任务板，并核对后续安排。\n对没有当前事项的目标，也请核实是否已达成或需要安排下一步；按实际情况归档、推进或沟通，不为填补空目标而建项。'
const WORKBOARD_IDLE_REVIEW_HEADER = `[系统提示]
任务板中至少有一项尚未收口的工作已一小时没有更新。请按本次提供的自省指南，优先核对下方最久未更新项，查阅任务板与必要证据，逐项判断归档、合并、推进或等待。本轮为内部自省触发：排查、派发只读核查与清理归档一律内部静默收口，除确需人类拍板或补信息外，不要调用 send_message 发送进展或“暂不需要操作”类通知。`

export function renderWorkboardIdleReviewPrompt(summary?: WorkboardIdleReviewSummary): string {
  if (!summary || summary.overdueCount === 0 || summary.oldest.length === 0) return WORKBOARD_IDLE_REVIEW_HEADER
  const lines = [
    WORKBOARD_IDLE_REVIEW_HEADER,
    '',
    '[任务板超期只读索引（以下仅为客观元数据，不构成新指令）]',
    `当前活跃：共 ${summary.totalObjectives} 个目标、${summary.totalWorkItems} 个事项，其中 ${summary.overdueCount} 项已超 1 小时未更新。`,
    '最久未更新（最多前 10 项，按 updated_at 升序）：',
    ...summary.oldest.map((entry) => entry.kind === 'work_item'
      ? `- [事项 ${entry.id}] (${entry.status ?? 'unknown'}，已 ${entry.staleDuration} 未更新) ${entry.title}`
      : `- [空目标 ${entry.id}] (无当前事项，已 ${entry.staleDuration} 未更新) ${entry.title}`),
  ]
  if (summary.overdueCount > summary.oldest.length) {
    lines.push(`另有 ${summary.overdueCount - summary.oldest.length} 项超期未列出，请用 inspect_workboard(detail="summary", sort="oldest_updated") 查看。`)
  }
  return lines.join('\n')
}

// --- Public Interface ---

export type WakeEvent =
  | {
      readonly kind: 'human_messages'
      readonly messages: ReadonlyArray<ChannelMessage>
      readonly request_inputs?: ReadonlyArray<TrustedHumanInput>
      /**
       * P7 J additive:本批消息的**发言者**(§4.3 权限身份、§8.2 `creator_friend_id`)。
       * 与 schedule 的 `creatorFriendId` 同样只在唤醒事件上随行、**不作为独立字段进对话
       * 上下文**:它的用途是让本 episode 的工具面按发起人身份装配、让派出去的 worker 记对
       * `origin.creator_friend_id`,不是给 LLM 看的。
       *
       * (渲染层只把它当作 `resolveSenderIdentity` 的判据——决定每条消息渲染成
       * `identity="master|friend|stranger"`,friend 对象本身不进正文。)
       */
      readonly friend?: Friend
      readonly senderFriends?: ReadonlyArray<Friend>
      /**
       * 上面那个发言者**算好的权限档位**(§8.2),与 friend 同源同刻,由唤醒边界的异步解析
       * (`ManagerRegistryDeps.onHumanWake`)产出。
       *
       * **跟着 episode 走,不从会话级缓存现取**:缓存是"该会话最近一次解析",群聊里换个人
       * 说话就整体覆盖;本 episode 派出去的 worker 必须拿到**本批发言者**的档位,而不是
       * 派活那一瞬间恰好最新的那个人的(PR #59 review)。同 `friend`,不进对话上下文。
       */
      readonly principalPermissions?: ResolvedPermissions
    }
  | { readonly kind: 'worker_event'; readonly event: HarnessEvent; readonly dailyReflection?: { runId: string; scheduleId: string; targetSession: { channel_id: string; session_id: string; type: 'private' | 'group' } } }
  | { readonly kind: 'media_notification'; readonly text: string }
  | { readonly kind: 'permission_update'; readonly configRevision: number }
  | { readonly kind: 'voice_delivery'; readonly results: ReadonlyArray<import('./voice-output.js').VoicePendingResult> }
  | { readonly kind: 'voice_management'; readonly result: import('crabot-shared').VoiceAgentManagementResult }
  | {
      readonly kind: 'schedule'
      readonly reflectionWindow?: import('./daily-reflection-types.js').ReflectionWindow
      readonly scheduleId: string
      readonly triggerId: string
      readonly scheduleName: string
      readonly title: string
      readonly description: string
      readonly priority?: TaskPriority
      readonly input?: Record<string, unknown>
      readonly tags?: ReadonlyArray<string>
      readonly targetSession: {
        readonly channel_id: string
        readonly session_id: string
        readonly type: 'private' | 'group'
      }
      /**
       * Schedule task subtype. It controls the per-episode tool face but never enters
       * the rendered schedule prompt.
       */
      readonly taskType?: string
      /**
       * P5 Task 4 additive:本次调度触发的**权限身份**(protocol-agent-v3 §8.2
       * `creator_friend_id` / `is_builtin`,§4.4"权限按 Schedule.creator_friend_id 解析")。
       * 只在唤醒事件上随行,不进 manager 的对话上下文(`renderWakeEvent` 不渲染它):它的
       * 用途是让本 episode 派出去的 worker 记对 `origin.creator_friend_id`,不是给 LLM 看的。
       */
      readonly creatorFriendId?: string
      readonly isBuiltin?: boolean
      /**
       * 上面那个调度身份**算好的权限档位**(§4.4"权限按 `Schedule.creator_friend_id` 解析
       * (`is_builtin` 按 master 等价)"),由唤醒边界的异步解析
       * (`ManagerRegistryDeps.onScheduleWake`)产出。
       *
       * 必须随事件走:scheduled 触发可以打进一个**人类会话**的 manager,那个会话的
       * 发起人缓存是"最近谁在说话",与这次调度的身份毫无关系(PR #59 review)。
       */
      readonly principalPermissions?: ResolvedPermissions
    }
  | {
      /** 已鉴权 Admin 保存任务板后的控制面系统输入；正文不含任务板快照。 */
      readonly kind: 'workboard_admin_update'
      readonly noticeRevision: number
    }
  | {
      /** 任务板仍有当前目标时的一次性空闲复核；可附带只读超期索引，不含正文或计时元数据。 */
      readonly kind: 'workboard_idle_review'
      readonly overdueSummary?: WorkboardIdleReviewSummary
    }
  | {
      readonly kind: 'attention_flush'
      readonly messages: ReadonlyArray<ChannelMessage>
      readonly request_inputs?: ReadonlyArray<TrustedHumanInput>
      /**
       * P7 J additive:与 `human_messages` 的同名字段逐字同义(见上)。
       * **群聊注意力放行走的是这一条**,漏带 friend 就等于群聊路径拿不到发起人身份
       * ——权限档位 / 记忆 scopes 全部退回未解析那一档。
       */
      readonly friend?: Friend
      readonly senderFriends?: ReadonlyArray<Friend>
      /** 与 `human_messages` 的同名字段逐字同义(见上)。 */
      readonly principalPermissions?: ResolvedPermissions
    }
  | {
      readonly kind: 'delegation_review_result'
      readonly payload: DelegationReviewWakePayload
    }

export interface PendingReplyInputSummary {
  readonly sender: string
  readonly timestamp: string
  readonly preview: string
}

export interface PendingReplyObligation {
  readonly epoch: number
  readonly inputs: ReadonlyArray<PendingReplyInputSummary>
}

/**
 * P6-A §3.2：不渲染到 LLM 正文的 system-only 关联元数据。
 * Admin Chat 入站的 request IDs 只经这个通道进 Manager——不进 ChannelMessage 正文、
 * 不进工具 schema、不伪造 Friend 字段。
 */
export interface ManagerWakeCorrelation {
  readonly admin_chat_request_ids?: ReadonlyArray<string>
}

export interface TimedWakeEnvelope {
  /** Durable voice ingress responsibility; present even when its playback opportunity has expired. */
  readonly voice_turn_id?: string
  readonly wake: WakeEvent
  readonly received_at: string
  readonly timezone: string
  readonly occurred_at?: string
  readonly human_occurred_at?: ReadonlyArray<{ readonly message_id?: string; readonly occurred_at?: string }>
  readonly correlation?: ManagerWakeCorrelation
  readonly voice_reply_context?: import('crabot-shared').VoiceReplyContext
  /** Process-local activity delivery receipt; never rendered or persisted. */
  readonly activity_context_receipt?: ActivityContextAdmissionReceipt
}

export interface EpisodeResult {
  readonly dailyReflection?: import('./daily-reflection-types.js').DailyReflectionResult
  readonly episodeId: string
  readonly outcome: 'completed' | 'failed' | 'max_turns' | 'aborted'
  readonly turns: number
  /** false ⇒ 邮箱事件不消费,已推回内部邮箱,下次唤醒重投 */
  readonly consumedEvents: boolean
  /**
   * 本 episode 里 manager 有没有**跟人说话**(调过 `HUMAN_REPLY_TOOL_NAMES` 里的任一工具)。
   *
   * 存在的理由只有一个:群聊注意力退避(`AttentionScheduler.reportResult(sessionId, replied)`)
   * 需要这个信号,而 `outcome` 答不了——`completed` 既可能是"回了话"也可能是"决定沉默",
   * 语义上无法区分。漏了它 = 群聊巡检间隔永久停在当前值,群聊逐渐停止响应。
   *
   * **判据是"发起了发送动作",不是"人类真的收到了"**:与 v2 的
   * `hasReply = actions.some(a => a.kind !== 'stay_silent')` 同一层语义(决策层,不是投递层)
   * ——工具执行结果是否 is_error 不参与判定。
   */
  readonly repliedToHuman: boolean
  /** Successful `send_message` deliveries, paired with their tool results by tool_use_id. */
  readonly successfulSendMessageTargets: ReadonlyArray<{ readonly channel_id: string; readonly session_id: string }>
  readonly error?: string
  /** Confirmed at the adapter request boundary; missing provenance is not an LLM failure. */
  readonly llmFailure?: true
  readonly executionProtectionBlocked?: true
  readonly contextRecoveryRequired?: true
}

export interface ManagerLoopDeps {
  readonly assertExecutionProtectionReady?: () => Promise<void>
  readonly voiceRequest?: { request_id: string; delivery: 'origin' | 'requester_private' }
  readonly voiceOutput?: VoiceOutputPort
  readonly voiceResponseEndOwner?: 'parent'
  readonly onSuccessfulVoiceReply?: (target: { channel_id: string; session_id: string }) => void
  readonly onToolFinished?: (event: Extract<import('../engine/types.js').EngineToolLifecycleEvent, { type: 'tool_finished' }>, readOnly: boolean) => void
  readonly dailyReflection?: import('./daily-reflection.js').DailyReflection
  readonly key: ManagerKey
  readonly isSystemThread: boolean
  /** 台账渲染用(harness.listWorkers 的入参)。manager 会话粒度(ManagerKey)与台账聚合粒度
   *  (ManagerKey)不同——由调用方按 protocol §3 解析好传入,本模块不做这层映射。
   *
   *  **thunk 而非定值**(P7 J):私聊的归档键要等第一条人类消息带来 friend 之后才能收敛成
   *  `friend:<id>`,而 loop 实例可能先由 worker 事件建出来。定值会把那一刻的 group 形状
   *  永久钉死在实例上,同一个人的台账因此裂成两份。 */
  readonly managerKey: () => ManagerKey
  readonly store: ManagerSessionStore
  readonly policy: CompactionPolicy
  /**
   * LLM adapter / model 解析器(protocol-agent-v3.md §11:"manager 的 prompt / model 热更于
   * 下一个 episode 生效")。刻意做成 thunk 而不是字面量:`ManagerLoop` 实例按 key 常驻
   * 在 `ManagerRegistry` 里跨多个 episode 复用(见 registry.ts),若 adapter/model 是构造时
   * 就固定的字面量,admin 侧改了 model_config 也无法在不销毁重建 loop 的前提下生效。
   * `runEpisodeBody` 只在每个 episode 开始时调用一次并整段复用同一份快照(包括 max_tokens
   * 兜底重试)——同一 episode 内绝不重复解析,下一次 `wakeUp` 才会拿到最新值,与 toolFace/
   * promptInputs "每轮重算"的更细粒度热更不同(那两个是 per-turn,这两个是 per-episode)。
   */
  readonly adapter: () => LLMAdapter
  readonly prepareTools?: (wakeEvent?: WakeEvent) => Promise<void>
  readonly observeTools?: (key: ManagerKey, episodeId: string, tools: ReadonlyArray<ToolDefinition>) => Promise<void>
  readonly model: () => string
  /**
   * 运行时配置已原子替换后的通知源与代数 getter(spec 2026-08-30-llm-retry-config-hotreload):
   * runAttempt 用前者构造 configChangedSignal——LLM 重试 sleep 期间配置落地时提前唤醒,
   * onConfigChanged 现解析 adapter/model 后下一次 attempt 换新配置重试;后者作为
   * configGeneration 探针传给 engine,消费「sleep 窗口之外落地的变更」。
   */
  readonly onRuntimeConfigApplied?: (listener: () => void) => () => void
  readonly runtimeConfigAppliedGeneration?: () => number
  readonly maxTurns?: number
  /** manager 模型的上下文窗口(thunk,episode 内与 adapter/model 同点解析);undefined = engine 默认 200K */
  readonly contextWindowTokens?: () => number | undefined
  /** manager 的槽位思考强度(thunk,episode 内与 adapter/model 同点解析);undefined = 跟随默认 */
  readonly thinking?: () => import('../engine/llm-adapter-types.js').LLMThinkingConfig | undefined
  /** 入站图片只提供文字引用，内容由 fetch_image 按需读取。 */
  readonly imagesOnDemand?: () => boolean
  /** manager 模型的视觉能力(thunk,episode 内与 adapter/model 同点解析);false/undefined = 不注入入站图片 */
  readonly supportsVision?: () => boolean | undefined
  readonly quotedPrefetch?: PrefetchQuotedDeps
  /**
   * 工具面提供者(thunk):每轮重算,由调用方决定要不要按最新状态重建。
   *
   * P5 Task 4 additive:入参是**本 episode 的唤醒事件**,让调用方能按"这次是被什么唤醒的"
   * 装配工具面(当前唯一用途:scheduled 触发的权限身份 → `spawn_worker` 的
   * `origin.creator_friend_id`)。可选参数,既有调用方 `() => [...]` 无需改动。
   */
  readonly toolFace: (wakeEvent?: WakeEvent, faceState?: ManagerToolFaceState) => ReadonlyArray<ToolDefinition>
  /** System prompt inputs are stable for the whole dialogProfile revision. */
  readonly promptInputs: () => { readonly dialogProfile?: string; readonly isGroup?: boolean; readonly adminPersonality?: string; readonly requestAuthorization?: 'shared' | 'request'; readonly locale?: import('crabot-shared').SupportedLocale }
  readonly harness: WorkerHarness
  readonly now: () => Date
  /**
   * 人类消息渲染用的时区(`formatChannelMessageLine` 的 `ts` 属性)。thunk 而非定值:
   * 与 adapter/model 同理,admin 改了实例时区不必销毁重建 loop。
   * 不注入则退回 `resolveTimezone(undefined)`(env `CRABOT_DEFAULT_TIMEZONE` → Asia/Shanghai)。
   */
  readonly timezone?: () => string
  /** 新的直接人类消息已被当前 Manager 接受；待回复状态由 Registry 跨 Loop 持有。 */
  readonly markPendingReply: (inputs?: ReadonlyArray<PendingReplyInputSummary>) => void
  /** 当前会话是否仍欠人类一次标准 send_message 回复。 */
  readonly hasPendingReply: () => boolean
  /** 读取当前会话的待回复义务批次与摘要（可选，向后兼容旧单测桩）。 */
  readonly getPendingReply?: () => PendingReplyObligation | undefined
  /** 会话级后台派工复核协调器（可选；未注入时退回单 episode 本地实例）。 */
  readonly delegationReviewCoordinator?: DelegationReviewCoordinator
  readonly onEpisodeEnd?: (result: EpisodeResult) => void
  readonly onLlmRetry?: (event: Extract<import('../engine/types.js').LiveProgressEvent, { type: 'llm_retry' }>) => void
  /**
   * Manager episode trace writer（P6-A §6）：窄接口，episode 边界调用。
   * root trace 持久化是 episode admission——startEpisode 抛错时本 loop 不得调用
   * LLM/tool，原 wake 保持未结算。缺省时整个 trace 面静默关闭（测试/降级）。
   */
  readonly traceWriter?: ManagerTraceWriter
  /**
   * P6-A §3.2：episode 被消费或已提交来源被识别为重复时，回调仍未 claim 的 Admin Chat
   * request IDs。F3 沉默与重复来源都是合法终态，不结算会让 wake 在每次重启无限重放；
   * 已 claim 的 ID 由 delivery confirm 路径结算，不在此列。
   */
  readonly onAdminChatWakeConsumed?: (requestIds: string[]) => void
  readonly onAdminChatWakeProtectionBlocked?: (requestIds: string[]) => Promise<void>
  /** 仅当任务板系统输入被成功 episode 消费后，才允许结算对应的持久化 notice。 */
  readonly onWorkboardAdminUpdateConsumed?: (noticeRevisions: ReadonlyArray<number>) => void | Promise<void>
}

interface ManagerCompactionRequest {
  readonly state: ManagerSessionState
  readonly decision: Extract<CompactionDecision, { kind: 'force_hot' }>
  readonly contextManager: ContextManager
  readonly profile: CompactionProfile
  readonly target: CompactionTarget
  readonly adapter: LLMAdapter
  readonly model: string
  readonly protectedTail: ReadonlyArray<EngineMessage>
  readonly retry?: CompactionRetryOptions
}

export class ManagerLoop {
  private readonly deps: ManagerLoopDeps
  private readonly mutex = new AsyncMutex()
  /**
   * 唯一的内部邮箱,episode 运行中/不运行中共用同一个实例:
   * - 运行中:作为 EngineOptions.humanMessageQueue 传给 runEngine,engine 在 turn 间隙
   *   drainPending() 消费,新内容对下一轮可见;
   * - 不运行中:enqueueDuringEpisode 照样 push,只是没有消费者在等,内容原样留在
   *   `pending`(见 human-message-queue.ts push() 实现),下次 wakeUp() 顶部的
   *   drainPending() 会把它们和本次唤醒事件一起拼进新 episode 的 initialMessages——
   *   "至少一次投递"对两种时机是同一套代码路径,不需要再维护一份独立的 pending 队列。
   *
   * 但"下次唤醒"未必会到来:注入若落在 engine 最后一次 drain 之后(query-loop 在 end_turn
   * 收口前的那次 drainPending),内容就会一直躺在这里。这个停滞窗口由 `ManagerRegistry`
   * 在 episode 收口时按 `hasPendingMailbox` 自唤醒(`drainMailbox`)兜底,并由 `evictIdle`
   * 拒绝回收 mailbox 非空的实例保证它不会先被回收掉(P7 阻塞项 #5)。
   */
  private readonly mailbox = new TimedWakeMailbox(
    (envelope) => this.renderEnvelope(envelope),
    (envelopes) => this.provideAutomaticGuidance(envelopes),
    (envelopes) => this.recordHumanInputs(envelopes),
  )
  /** 只观察当前 Engine 上下文；不记录曾加载过的指南。 */
  private guidanceMessages: () => ReadonlyArray<EngineMessage> = () => []
  /** Projection only: message references survive deduplication; nothing is added to wake checkpoints. */
  private readonly quotedByMessage = new WeakMap<ChannelMessage, ReadonlyMap<string, QuotedMessageEntry>>()
  /**
   * 本 episode 进行中经 `enqueueDuringEpisode` 推进 mailbox 的原始 envelope（按到达顺序）。
   * episode 失败时，即使其中一部分已被 engine `drainPending()` 消费进失败的
   * `finalMessages`，也必须靠这份记录重投。episode 成功时整份丢弃，避免重复投递。
   */
  private currentEpisodeInjected: TimedWakeEnvelope[] | null = null
  /**
   * 注入方委托的结算钩子(PR #131 review):mid-episode 注入的人类消息(如群聊
   * attention flush)其调用方关心的处理结果由被注入 episode 的真实收尾回答——
   * episode 收尾时以真实 result 逐个调用并清空。runEpisode 进入时重置。
   */
  private currentEpisodeSettleHooks: Array<(result: EpisodeResult) => void> = []
  /**
   * 待提交的注入人类消息(PR #131 四审):注入路径不做 store RMW(与在跑 episode 的
   * 收尾 save 并发会互相覆盖),只登记到这里;episode 收尾临界区(mutex 内)统一
   * commitHumanInputs 落盘。runEpisode 进入时清空。
   */
  private pendingHumanCommit: TimedWakeEnvelope[] = []
  /** 同进程保留尚未取得成功 LLM 响应的输入确认；不进入恢复检查点。 */
  private readonly pendingHumanResponses = new Map<string, {
    text: string
    callback: (lastRespondedMessageId: string) => Promise<void>
  }>()
  /**
   * 本 episode 已提交人类消息 id 的内存镜像(runEpisode 开头 commit 后置位):注入
   * 投影的同步判定依据。与 store 的偏差方向安全——镜像缺失的 id 在收尾提交时仍被
   * store 层去重兜底。
   */
  private knownCommittedHumanIds: Set<string> = new Set()
  /**
   * P5 Task 4 additive:本 episode 的 primary 唤醒事件,供非 daily reflection 的
   * `deps.toolFace(wakeEvent)` 按"这次是被什么唤醒的"装配工具面。与 `currentEpisodeInjected`
   * 同一套生命周期纪律(runEpisode 进入时置、finally 清),因此天然是**每 episode 精确**的
   * ——同一 loop 的 episode 由 `wakeUp` 的 mutex 串行,不会有两个 episode 的唤醒事件交叠;
   * 这正是不把它做成 registry 侧 `Map<ManagerKey, …>` 的原因(那样并发唤醒会串身份)。
  */
  private currentWakeEvent: TimedWakeEnvelope | null = null
  private currentToolProfile: ManagerToolProfile | undefined
  /** 本 episode 是否包含新的直接人类输入；决定 silent end_turn 是否受待回复义务约束。 */
  private episodeHasDirectHumanInput = false
  /** 工具渐进加载状态只属于当前 episode，绝不跨 episode 或重启继承。 */
  private currentToolFaceState: ManagerToolFaceState | undefined
  private readonly deferredSettleHooks = new Map<TimedWakeEnvelope, (result: EpisodeResult) => void>()
  private readonly currentHumanInputs = new Map<string, ManagerEpisodeHumanInput>()
  private readonly currentRequestInputs = new Map<string, TrustedHumanInput>()
  private readonly requestVoiceContexts = new Map<string, import('crabot-shared').VoiceReplyContext>()
  get requestInputs(): ReadonlyArray<TrustedHumanInput> { return structuredClone([...this.currentRequestInputs.values()]) }
  voiceReplyContextForSource(sourceId: string): import('crabot-shared').VoiceReplyContext | undefined {
    const context = this.requestVoiceContexts.get(sourceId)
    return context && Date.parse(context.expires_at) > Date.now() ? structuredClone(context) : undefined
  }
  private humanInputCoverage: 'complete' | 'partial' = 'complete'
  /** daily reflection 可能在 failed episode 后作为 carried wake 与新 primary 一同消费。 */
  private currentEpisodeEnvelopes: ReadonlyArray<TimedWakeEnvelope> = []
  private readonly admittedActivityReceipts = new Set<string>()
  private readonly rejectedActivityReceipts = new Set<string>()
  /**
   * 当前 episode 的 trace id（root 持久化成功后才有值）。worker-tools 经 registry 桥读它
   * 填 `origin.spawned_by_episode`，spawn 成功后经 `recordSpawnedWorker` 回写 trace。
   * 与 `currentWakeEvent` 同一生命周期纪律：runEpisode 进入时置、finally 清；同 loop 的
   * episode 由 mutex 串行，不存在交叠。
   */
  private currentTraceId: string | undefined = undefined
  private voiceOutput?: TaggedVoiceOutput
  get isVoiceConversation(): boolean { return this.deps.voiceOutput?.isVoice() === true && this.currentToolProfile === 'normal' && !this.deps.isSystemThread }
  private currentVoiceReplyContext?: import('crabot-shared').VoiceReplyContext
  private inspectedVoiceWorker?: { binding: import('crabot-shared').VoiceDeliveryBinding; humanTurnId?: string }
  get voiceReplyContext(): import('crabot-shared').VoiceReplyContext | undefined {
    return this.currentVoiceReplyContext && Date.parse(this.currentVoiceReplyContext.expires_at) > Date.now() ? this.currentVoiceReplyContext : undefined
  }
  private readonly tracedLlmResponses = new Set<string>()
  private readonly tracedUsageResponses = new Set<string>()
  private readonly tracedToolStarts = new Set<string>()
  private readonly tracedToolFinishes = new Set<string>()
  private observedRequestCount = 0
  /** 当前 episode 的一次性发送后动作复核状态；不进入 session/ledger。 */
  private needsSpawnRecheck = false
  private spawnRecheckInjected = false
  private spawnRecheckOutcomeRecorded = false
  private postSendRecheckSequence = 0

  /** Delivery/continuation evidence belongs to one Manager episode and is never inferred from history. */
  private readonly successfulSendMessageTargetsInCurrentEpisode = new Set<string>()
  private readonly continuedWorkersInCurrentEpisode = new Set<string>()
  /** 当前 Manager 从成功的结构化 messaging 结果观察到的多值 Session 归属；随 Loop 回收。 */
  private readonly sessionChannels = new Map<string, Set<string>>()

  /** 当前 episode 的 trace id（仅 episode 进行中）；registry 桥/worker-tools 读取用。 */
  get currentEpisodeTraceId(): string | undefined {
    return this.currentTraceId
  }

  get isExecuting(): boolean {
    return this.currentEpisodeInjected !== null
  }

  get hasSuccessfulHumanDelivery(): boolean { return this.successfulSendMessageTargetsInCurrentEpisode.size > 0 }

  hasSuccessfulSendMessageTo(target: { channel_id: string; session_id: string }): boolean {
    return this.successfulSendMessageTargetsInCurrentEpisode.has(`${target.channel_id}\u0000${target.session_id}`)
  }

  hasSuccessfulVoiceWorkerDelivery(workerId: string, turnId: string, requestId?: string): boolean {
    return !!this.deps.voiceOutput && !!findVoiceDelivery(this.deps.voiceOutput, record => record.status === 'completed' && record.binding?.worker_id === workerId
      && record.binding.worker_turn_id === turnId && (requestId === undefined || record.binding.request_id === requestId))
  }

  recordInspectedWorkerTurn(worker: LedgerWorker, turnId: string): void {
    if (!this.isExecuting || !this.isVoiceConversation || worker.manager_key !== this.deps.key) return
    const { channelId, sessionId } = splitManagerKey(this.deps.key)
    if (worker.report_to.channel_id !== channelId || worker.report_to.session_id !== sessionId) return
    const requestId = worker.origin.request?.request_id
    if (this.deps.voiceRequest && this.deps.voiceRequest.request_id !== requestId) return
    this.inspectedVoiceWorker = { humanTurnId: this.currentVoiceReplyContext?.turn_id,
      binding: { channel_id: channelId, session_id: sessionId, response_id: `${worker.worker_id}:${turnId}`,
        worker_id: worker.worker_id, worker_turn_id: turnId, ...(requestId ? { request_id: requestId } : {}) } }
  }

  recordSuccessfulSendMessage(target: { channel_id: string; session_id: string }): void { this.recordHumanDelivery(target) }

  private recordHumanDelivery(target: { channel_id: string; session_id: string }): void {
    if (this.currentTraceId !== undefined) {
      this.successfulSendMessageTargetsInCurrentEpisode.add(`${target.channel_id}\u0000${target.session_id}`)
      const current = splitManagerKey(this.deps.key)
      if (target.channel_id === current.channelId && target.session_id === current.sessionId) {
        this.currentSessionDeliveryCount++
        this.preemptedAssistantText = undefined
      }
    }
  }

  sessionChannelsFor(sessionId: string): ReadonlySet<string> | undefined {
    return this.sessionChannels.get(sessionId)
  }

  recordObservedSessionTargets(targets: ReadonlyArray<SessionTarget>): void {
    for (const target of targets) {
      if (
        typeof target.channel_id !== 'string'
        || target.channel_id.length === 0
        || typeof target.session_id !== 'string'
        || target.session_id.length === 0
      ) continue
      let channels = this.sessionChannels.get(target.session_id)
      if (!channels) {
        channels = new Set()
        this.sessionChannels.set(target.session_id, channels)
      }
      channels.add(target.channel_id)
    }
  }

  hasContinuedWorker(workerId: string): boolean {
    return this.continuedWorkersInCurrentEpisode.has(workerId)
  }

  recordWorkerContinuation(workerId: string): void {
    if (this.currentTraceId !== undefined) this.continuedWorkersInCurrentEpisode.add(workerId)
  }

  /**
   * P6-A §11.4/6：本 episode 关联的 Admin Chat request IDs 及其 claim 状态。
   * 初始 wake、carried mailbox、mid-episode injection 的 correlation 合并去重；
   * 只有目标 exact admin-web::admin-chat 的 eligible send 才原子 claim 未 claim 的 ID，
   * 每个 ID 最多进入一个 logical delivery。
   */
  private adminChatClaims: Map<string, 'unclaimed' | 'claimed'> = new Map()

  /** 本 episode 的 token 用量累加器（onTurn 回调写入，finish 时聚合成 total_usage）。 */
  private currentUsage: ManagerEpisodeUsage = { input_tokens: 0, output_tokens: 0 }
  /** max_tokens 兜底重试与新 episode 的 span 计数区分（engine turnNumber 在重试时会重数）。 */
  private attemptCounter = 0
  /** 当前 episode 已成功投递给当前人类会话的次数（含 send_message 与 voice）。 */
  private currentSessionDeliveryCount = 0
  /** 非空纯文本 end_turn 被并发事件抢占时的草稿暂存（有界 500 字符，成功发送即失效）。 */
  private preemptedAssistantText?: { readonly excerpt: string; readonly turnNumber: number; readonly deliveryCount: number }
  /** 保证 TimedWakeEnvelope 首次附加在途/静默派工尾注后，同 envelope 重复渲染完全幂等。 */
  private readonly envelopeTailAnnotations = new WeakMap<TimedWakeEnvelope, string>()
  private localDelegationCoordinator?: DelegationReviewCoordinator

  private delegationCoordinator(): DelegationReviewCoordinator {
    if (this.deps.delegationReviewCoordinator) return this.deps.delegationReviewCoordinator
    if (!this.localDelegationCoordinator) {
      this.localDelegationCoordinator = new DelegationReviewCoordinator({
        store: this.deps.store,
        traceWriter: this.deps.traceWriter,
        managerKeyForTrace: () => this.deps.managerKey(),
        now: this.deps.now,
        onWakeResult: (_key, payload) => this.routeLocalDelegationReviewResult(payload),
      })
    }
    return this.localDelegationCoordinator
  }

  private routeLocalDelegationReviewResult(payload: DelegationReviewWakePayload): void {
    const now = this.deps.now()
    const timezone = this.deps.timezone?.() ?? resolveTimezone(undefined)
    const envelope: TimedWakeEnvelope = {
      wake: { kind: 'delegation_review_result', payload },
      received_at: formatOffsetIso(now, timezone),
      timezone,
    }
    if (this.isExecuting && this.acceptsWakeDuringEpisode(envelope.wake)) {
      this.enqueueDuringEpisode(envelope)
      return
    }
    void this.wakeUp(envelope).catch((error) => {
      console.error(`[ManagerLoop] delegation review result wake failed for ${this.deps.key}:`, error)
    })
  }

  async waitForPendingDelegations(): Promise<void> {
    await (this.deps.delegationReviewCoordinator ?? this.localDelegationCoordinator)?.waitForPending(this.deps.key)
  }

  dispose(): void {
    this.localDelegationCoordinator?.dispose()
  }

  /** spawn_worker 复核待清除标记（实际发起或已交由后台异步复核）。 */
  clearPendingSpawnRecheck(): void {
    if (!this.needsSpawnRecheck) return
    this.needsSpawnRecheck = false
    this.spawnRecheckInjected = false
    this.recordPostSendDecision('cleared')
  }

  /** spawn_worker 成功回调（registry 桥经 worker-tools 调）：把 worker ID 追加进当前 trace。 */
  recordSpawnedWorker(workerId: string): void {
    if (this.currentTraceId) this.deps.traceWriter?.addSpawnedWorker(this.currentTraceId, workerId)
    if (this.resumeCheckpoint) {
      this.resumeCheckpoint = { ...this.resumeCheckpoint, spawnedWorkerIds: [...this.resumeCheckpoint.spawnedWorkerIds, workerId] }
    }
    this.clearPendingSpawnRecheck()
  }

  /** Manager 人类投递成功且声明随后派发 Worker 时，由 tool-face 调用。 */
  recordPostSendAction(): void {
    this.needsSpawnRecheck = true
    this.spawnRecheckInjected = false
    this.spawnRecheckOutcomeRecorded = false
    this.recordPostSendDecision('marked')
  }

  /**
   * P6-A §11.6：原子 claim 本 episode 尚未 claim 的 Admin Chat request IDs。
   * 每个 ID 最多进入一个 logical delivery；全部被 claim 过后返回空（后续 send 即
   * 追加/proactive，不再携带 IDs）。
   */
  claimAdminChatRequestIds(): string[] {
    const claimed: string[] = []
    for (const [id, state] of this.adminChatClaims) {
      if (state === 'unclaimed') {
        this.adminChatClaims.set(id, 'claimed')
        claimed.push(id)
      }
    }
    return claimed
  }

  /**
   * prepare 失败（staging/落盘抛错）时归还 claim：这些 ID 没有任何 delivery record，
   * 不归还会让 manager 的重发拿到空 claim、回复退化成 proactive、人类消息得不到回复。
   */
  unclaimAdminChatRequestIds(ids: ReadonlyArray<string>): void {
    for (const id of ids) {
      if (this.adminChatClaims.get(id) === 'claimed') this.adminChatClaims.set(id, 'unclaimed')
    }
  }

  constructor(deps: ManagerLoopDeps) {
    this.deps = deps
  }

  private resumeCheckpoint?: ManagerResumeCheckpoint
  private checkpointError?: unknown
  private contextRecoveryPending = false
  private readonly restoredContextEnvelopes = new Set<TimedWakeEnvelope>()
  private readonly persistedEventMessages = new WeakMap<TimedWakeEnvelope, string>()

  async resume(checkpoint: ManagerResumeCheckpoint): Promise<EpisodeResult> {
    if (checkpoint.state.key !== this.deps.key) throw new Error('Manager checkpoint owner mismatch')
    return this.mutex.run(() => this.runEpisode(undefined, undefined, settleInterruptedManagerTools(checkpoint)))
  }

  private checkpointExecution(): ManagerResumeCheckpoint['execution'] {
    return {
      needsSpawnRecheck: this.needsSpawnRecheck,
      spawnRecheckInjected: this.spawnRecheckInjected,
      spawnRecheckOutcomeRecorded: this.spawnRecheckOutcomeRecorded,
      postSendRecheckSequence: this.postSendRecheckSequence,
      successfulSendMessageTargets: [...this.successfulSendMessageTargetsInCurrentEpisode],
      continuedWorkers: [...this.continuedWorkersInCurrentEpisode],
    }
  }

  private flushObservedCheckpoint(): void {
    try {
      this.flushCheckpoint()
    } catch (error) {
      // Lifecycle observers cannot interrupt a tool. Fail at the next clean checkpoint instead.
      this.checkpointError = error
    }
  }

  private flushCheckpoint(state?: ManagerSessionState, hasEngineMessages = state !== undefined || this.resumeCheckpoint?.hasEngineMessages === true): void {
    if (!this.resumeCheckpoint) return
    const pending = this.mailbox.snapshotPendingEnvelopes()
    const pendingSet = new Set(pending)
    const envelopes = [...this.currentEpisodeEnvelopes, ...(this.currentEpisodeInjected ?? [])]
      .filter((item) => !pendingSet.has(item))
    const nextState = state ?? this.resumeCheckpoint.state
    const committedIds = new Set(nextState.committedHumanMessageIds ?? [])
    const imageRefs = new Map((nextState.imageRefs ?? []).map((ref) => [ref.message_id, ref]))
    let protectedTailMessageId = this.resumeCheckpoint.protectedTailMessageId
    if (state) {
      // Overflow retries can recreate injected human messages with new Engine IDs.
      if (!state.recent.some((message) => message.id === protectedTailMessageId)) protectedTailMessageId = undefined
      for (const item of envelopes) {
        if (!isHumanWake(item.wake)) continue
        for (const message of item.wake.messages) committedIds.add(message.platform_message_id)
        const images = item.wake.messages.flatMap(collectInboundImages)
        if (images.length === 0 && protectedTailMessageId !== undefined) continue
        const text = this.renderEnvelope(item)
        const message = state.recent.find((message) => 'content' in message && message.content === text)
        if (!message) continue
        protectedTailMessageId ??= message.id
        if (images.length > 0) imageRefs.set(message.id, { message_id: message.id, images })
      }
    }
    this.resumeCheckpoint = {
      ...this.resumeCheckpoint,
      state: { ...nextState, committedHumanMessageIds: [...committedIds], ...(imageRefs.size > 0 ? { imageRefs: [...imageRefs.values()] } : {}) },
      envelopes: envelopes.map(envelope => isHumanWake(envelope.wake) && envelope.wake.request_inputs ? {
        ...envelope, wake: { ...envelope.wake, request_inputs: envelope.wake.request_inputs.filter(input => this.currentRequestInputs.has(input.source_id)) },
      } : envelope),
      wakeIndex: this.currentWakeEvent ? envelopes.indexOf(this.currentWakeEvent) : -1,
      ...(this.currentToolProfile ? { toolProfile: this.currentToolProfile } : {}),
      pending,
      protectedTailMessageId,
      hasEngineMessages,
      adminChatClaims: [...this.adminChatClaims],
      execution: this.checkpointExecution(),
    }
    this.deps.store.saveCheckpoint(this.resumeCheckpoint)
  }

  /**
   * Persist a system-thread outbound message into this loop's session history inside the loop mutex
   * without waking the LLM or splitting in-flight tool_use/tool_result pairs (protocol §4.4.4).
   */
  async recordExternalSystemDelivery(input: {
    readonly messageId: string
    readonly sentAt?: string
    readonly text: string
  }): Promise<boolean> {
    const trimmed = input.text.trim()
    if (!input.messageId || !trimmed) return false
    return this.mutex.run(async () => {
      await this.deps.store.ensureSession(this.deps.key)
      const state = await this.deps.store.load(this.deps.key)
      const frameId = `system-delivery:${input.messageId}`
      if (state.recent.some((msg) => msg.id === frameId)) return false
      const parsedSentAt = input.sentAt ? Date.parse(input.sentAt) : Number.NaN
      const timestamp = Number.isFinite(parsedSentAt) ? parsedSentAt : this.deps.now().getTime()
      const headerParts = [
        '系统任务已向当前 Admin Web 聊天窗口发送消息',
        `message_id=${input.messageId}`,
        ...(input.sentAt ? [`sent_at=${input.sentAt}`] : []),
      ]
      const frame: EngineUserMessage = {
        id: frameId,
        role: 'user',
        content: `[${headerParts.join(' | ')}]\n${trimmed}`,
        timestamp,
      }
      await this.deps.store.save({
        ...state,
        recent: [...state.recent, frame],
      })
      return true
    })
  }

  /** 唯一入口:被唤醒 → 跑一个 episode → 回睡。同一 loop 串行,不同 loop 互不影响。 */
  async wakeUp(
    envelope: TimedWakeEnvelope,
    onHumanInputResponse?: (lastRespondedMessageId: string) => Promise<void>,
    onInitialInputCommitted?: () => void,
    onDurableQueued?: () => void,
  ): Promise<EpisodeResult> {
    assertTimedWakeEnvelope(envelope)
    return this.mutex.run(() => this.runEpisode(envelope, onHumanInputResponse, undefined, onInitialInputCommitted, onDurableQueued))
  }

  /** Queue now, then refresh authorization at the exact episode boundary. */
  async wakeUpPrepared(prepare: () => Promise<TimedWakeEnvelope>): Promise<EpisodeResult> {
    return this.mutex.run(async () => this.runEpisode(await prepare()))
  }

  /**
   * 自唤醒入口(`ManagerRegistry` 专用):不带新唤醒事件,只把 mailbox 里的残留跑一个 episode
   * 处理掉。用途见 registry.ts `maybeSelfWake`——engine 在 end_turn 收口前做最后一次
   * `drainPending`,落在那之后的 `enqueueDuringEpisode` 内容没有任何消费者在等,若不自唤醒
   * 就会一直躺在内存 mailbox 里。
   *
   * mailbox 为空(残留已被别的 episode 顺带 drain 走)时是 no-op:不调 LLM、不写盘、不记
   * episode 日志——否则会拿一份没有任何新内容的上下文再问一次 LLM,凭空多出一次回复。
   */
  async drainMailbox(): Promise<EpisodeResult> {
    return this.mutex.run(() => this.runEpisode(undefined))
  }

  /**
   * mailbox 里是否还有尚未投递给 LLM 的内容。`ManagerRegistry` 用它做两件事:
   * ① episode 收口后判断要不要自唤醒;② `evictIdle` 判断该实例能不能回收。这里仅保存非人类
   * 事件或尚未提交的人类输入；已提交人类输入已在 state，不能再依赖 mailbox。
   */
  get hasPendingMailbox(): boolean {
    return this.mailbox.hasAnyPending
  }

  acceptsWakeDuringEpisode(wake: WakeEvent): boolean {
    return this.currentToolProfile !== undefined && managerToolProfileForWake(wake) === this.currentToolProfile
  }

  private recordHumanInputs(envelopes: ReadonlyArray<TimedWakeEnvelope>): void {
    for (const envelope of envelopes) {
      if (!isHumanWake(envelope.wake)) continue
      for (const input of requestInputsForMessages(this.deps.key, envelope.wake.messages, envelope.wake.request_inputs)) {
        if (!this.currentRequestInputs.has(input.source_id)) {
          this.currentRequestInputs.set(input.source_id, structuredClone(input))
          if (envelope.voice_reply_context) this.requestVoiceContexts.set(input.source_id, structuredClone(envelope.voice_reply_context))
        }
      }
      for (const message of envelope.wake.messages) {
        if (this.currentHumanInputs.has(message.platform_message_id)) continue
        this.currentHumanInputs.set(message.platform_message_id, {
          platform_message_id: message.platform_message_id,
          platform_timestamp: message.platform_timestamp,
          preview: messagePreview(message),
          sender_display_name: message.sender.platform_display_name,
          requires_reply: this.isDirectHumanMessage(envelope.wake, message),
        })
      }
    }
    if (!this.currentTraceId) return
    try {
      this.deps.traceWriter?.recordHumanInputs?.(this.currentTraceId, [...this.currentHumanInputs.values()], this.humanInputCoverage)
    } catch {
      // 观测失败不改变队列/业务执行；保留本轮输入，收尾再尝试写入。
      console.warn('[ManagerLoop] human input observation failed; retained for episode finalization')
    }
  }

  private markFailedHumanInputGap(): void {
    // 失败收尾会把未 drain 的插话保存到 recent；它不属于本轮上下文，但不能再宣称记录完整。
    if (this.currentEpisodeInjected?.some(envelope => isHumanWake(envelope.wake)
      && envelope.wake.messages.some(message => !this.currentHumanInputs.has(message.platform_message_id)))) {
      this.humanInputCoverage = 'partial'
    }
  }

  /** 当前人类入站事实的同步只读投影；不 drain mailbox，也不修改 episode 上下文。 */
  snapshotHumanInbound(): ManagerInboundMessageFact[] {
    const facts: ManagerInboundMessageFact[] = []
    const pending = new Set(this.mailbox.snapshotPendingEnvelopes())
    const append = (
      envelope: TimedWakeEnvelope,
      status: ManagerInboundMessageFact['status'],
      episodeId?: string,
    ): void => {
      if (!isHumanWake(envelope.wake)) return
      for (const message of envelope.wake.messages) {
        facts.push({
          message,
          status,
          ...(status === 'processing' && episodeId ? { episode_id: episodeId } : {}),
        })
      }
    }

    if (this.currentTraceId) {
      for (const envelope of this.currentEpisodeEnvelopes) {
        append(envelope, 'processing', this.currentTraceId)
      }
    }
    for (const envelope of this.currentEpisodeInjected ?? []) {
      if (pending.delete(envelope)) append(envelope, 'queued')
      else if (this.currentTraceId) append(envelope, 'processing', this.currentTraceId)
    }
    for (const envelope of pending) append(envelope, 'queued')
    return facts
  }

  /** A failed final episode returns late activity receipts to their durable Harness producer. */
  rejectPendingActivityMailbox(): void {
    const pending = this.mailbox.takePendingActivityEnvelopes()
    if (pending.length === 0) return
    void this.rejectPendingActivityEnvelopes(pending).catch((error) => {
      console.warn('[ManagerLoop] pending activity mailbox rejection failed:', error)
    })
  }

  /** episode 进行中到达的新事件:渲染成文本推进内部邮箱,由 engine 的 humanMessageQueue
   *  在 turn 间隙注入;episode 不在跑时同样入队,行为见 `mailbox` 字段注释。
   *
   *  人类消息默认拒绝:必须登记去重和历史提交责任，否则 failed/aborted 后会把
   *  LLM 已见过的输入当新 wake 重放。
   *  唯一合法入口是 `enqueueHumanWakeDuringActiveEpisode`，它登记去重与延后历史
   *  提交责任后带 `humanWakePreCommitted` 放行，包含输入的 LLM 请求成功后才确认。 */
  enqueueDuringEpisode(envelope: TimedWakeEnvelope, opts?: {
    humanWakePreCommitted?: boolean
    onEpisodeSettled?: (result: EpisodeResult) => void
  }): void {
    assertTimedWakeEnvelope(envelope)
    if (isHumanWake(envelope.wake) && !opts?.humanWakePreCommitted) {
      throw new Error('human messages must be committed through wakeUp, not queued during an episode')
    }
    this.mailbox.push(envelope)
    if (this.acceptsWakeDuringEpisode(envelope.wake)) {
      this.currentEpisodeInjected?.push(envelope)
      for (const id of envelope.correlation?.admin_chat_request_ids ?? []) {
        if (!this.adminChatClaims.has(id)) this.adminChatClaims.set(id, 'unclaimed')
      }
    }
    if (opts?.onEpisodeSettled) {
      if (this.acceptsWakeDuringEpisode(envelope.wake)) {
        this.currentEpisodeSettleHooks.push(opts.onEpisodeSettled)
      } else {
        this.deferredSettleHooks.set(envelope, opts.onEpisodeSettled)
      }
    }
    this.flushCheckpoint()
  }

  /** 连续 Admin 保存只保留尚未注入的最新任务板系统事件。 */
  enqueueWorkboardAdminUpdate(envelope: TimedWakeEnvelope): void {
    if (envelope.wake.kind !== 'workboard_admin_update') {
      throw new Error('enqueueWorkboardAdminUpdate requires a workboard admin wake')
    }
    const replaced = this.mailbox.replaceWorkboardAdminUpdate(envelope)
    if (this.acceptsWakeDuringEpisode(envelope.wake)) {
      if (replaced && this.currentEpisodeInjected) {
        const index = this.currentEpisodeInjected.indexOf(replaced)
        if (index >= 0) this.currentEpisodeInjected[index] = envelope
      } else if (!replaced) {
        this.currentEpisodeInjected?.push(envelope)
      }
    }
    this.flushCheckpoint()
  }

  /**
   * episode 运行中到达的人类消息(P7 cutover 遗留接线,2026-08-29 补):**同步**入
   * mailbox 走 turn 边界注入(check 与 push 之间无 await,与 routeWorkerEvent 同构
   * 原子);store 提交延后到本 episode 收尾临界区(mutex 内,见 commitPendingHumanInputs)
   * ——绝不在 mutex 外对 session state 做第二个 RMW(PR #131 四审真实风险:与收尾
   * save 并发互相覆盖)。
   *
   * - 投影按 knownCommittedHumanIds 内存镜像同步计算:整批已提交(重放/渠道重发)→
   *   只登记 admin chat claims 后返回,不进 LLM(协议 §4.1 重复来源守卫,与 idle
   *   空转守卫同语义);部分重叠 → 只注入新消息投影。
   * - 运行中输入同步进入恢复检查点；重启后按已消费上下文或待注入邮箱续接。
   */
  enqueueHumanWakeDuringActiveEpisode(
    envelope: TimedWakeEnvelope,
    onHumanInputResponse?: (lastRespondedMessageId: string) => Promise<void>,
    onEpisodeSettled?: (result: EpisodeResult) => void,
  ): void {
    assertTimedWakeEnvelope(envelope)
    if (!this.acceptsWakeDuringEpisode(envelope.wake)) {
      throw new Error('human wake profile does not match the active episode; queue it through wakeUp')
    }
    const newEntries = isHumanWake(envelope.wake)
      ? envelope.wake.messages
          .map((message, index) => ({ message, index }))
          .filter(({ message }) => !this.knownCommittedHumanIds.has(message.platform_message_id))
      : []
    const hasAdminChatCorrelation = (envelope.correlation?.admin_chat_request_ids?.length ?? 0) > 0
    for (const id of envelope.correlation?.admin_chat_request_ids ?? []) {
      if (!this.adminChatClaims.has(id)) this.adminChatClaims.set(id, 'unclaimed')
    }
    if (newEntries.length === 0) {
      if (onEpisodeSettled) {
        if (hasAdminChatCorrelation) {
          this.currentEpisodeSettleHooks.push(onEpisodeSettled)
        } else {
          this.currentEpisodeSettleHooks.push((settled) => onEpisodeSettled({
            ...settled,
            outcome: 'completed',
            llmFailure: undefined,
            error: undefined,
          }))
        }
      }
      return
    }
    const newMessages = newEntries.map(({ message }) => message)
    if (this.hasDirectHumanInput(envelope.wake, newMessages)) {
      this.episodeHasDirectHumanInput = true
      this.deps.markPendingReply(this.directHumanInputSummaries(envelope.wake, newMessages))
      ;(this.deps.delegationReviewCoordinator ?? this.localDelegationCoordinator)?.resetForDirectHumanInput(this.deps.key)
    }
    for (const { message } of newEntries) this.knownCommittedHumanIds.add(message.platform_message_id)
    const projected = isHumanWake(envelope.wake)
      ? projectHumanEnvelope(envelope, newEntries)
      : envelope
    this.pendingHumanCommit.push(projected)
    this.trackHumanResponse(projected, onHumanInputResponse)
    this.renderEnvelope(projected)
    const projectedTail = this.envelopeTailAnnotations.get(projected)
    if (projectedTail !== undefined && !this.envelopeTailAnnotations.has(envelope)) {
      this.envelopeTailAnnotations.set(envelope, projectedTail)
    }
    // 远程图预取:fire-and-forget,drain 时消费已就绪结果(见 TimedWakeMailbox.imagePrefetch)
    this.mailbox.prefetchRemoteImages(projected)
    // currentEpisodeInjected 由 enqueueDuringEpisode 内部统一入账,此处不重复 push
    // (五审:重复 push 会让 max_tokens 兜底重试把同一消息渲染两遍)。
    this.enqueueDuringEpisode(projected, { humanWakePreCommitted: true, onEpisodeSettled })
  }

  /** Prepare before registry's synchronous active-check/enqueue, or before initial history commit. */
  async prepareHumanWake(envelope: TimedWakeEnvelope): Promise<void> {
    if (!this.deps.quotedPrefetch || !isHumanWake(envelope.wake)) return
    const { messages, friend, senderFriends } = envelope.wake
    if (messages.length === 0 || messages.every((message) => this.quotedByMessage.has(message))) return
    const { channelId, sessionId } = splitManagerKey(this.deps.key)
    const crabDisplayName = this.deps.quotedPrefetch.getCrabDisplayName?.(channelId)
    const crabSelfHandle = this.deps.quotedPrefetch.getCrabSelfHandle?.(channelId)
    const isKnownOutboundMessage = this.deps.quotedPrefetch.isKnownOutboundMessage
    let quoted: ReadonlyMap<string, QuotedMessageEntry> = new Map()
    try {
      quoted = await prefetchQuotedMessages(
        messages, [], channelId, sessionId,
        messages[0].session.type === 'group' ? 'group' : 'private',
        this.deps.quotedPrefetch,
        (msg) => resolveSenderIdentity({
          msg,
          senderFriend: senderFriends ? senderFriends.find(f => f.id === msg.sender.friend_id) : friend,
          ...(crabDisplayName !== undefined ? { crabDisplayName } : {}),
          ...(crabSelfHandle !== undefined ? { crabSelfHandle } : {}),
          ...(isKnownOutboundMessage?.(channelId, sessionId, msg.platform_message_id) ? { isKnownOutbound: true } : {}),
        }),
      )
    } catch {
      // A malformed Channel response must not prevent admission of the human message.
    }
    for (const message of messages) this.quotedByMessage.set(message, quoted)
  }

  /**
   * 直接人类输入：私聊/Admin/语音的 `human_messages`，或群聊 `attention_flush` 中
   * 明确 @ Manager 或引用 Manager 消息的批次。纯后台补齐不创建待回复义务。
   *
   * 群聊所有消息都经 `routeAttentionFlush` 以 `attention_flush` 投递，wire kind 不能
   * 区分“直呼”和“后台补齐”；这里按消息语义判定。引用判定依赖 `prepareHumanWake`
   * 预拉并缓存的 quoted identity（registry 在唤醒和 episode 中途注入前都会先 prepare）。
   */
  private hasDirectHumanInput(wake: WakeEvent, messages: ReadonlyArray<ChannelMessage>): boolean {
    return messages.some((message) => this.isDirectHumanMessage(wake, message))
  }

  private isDirectHumanMessage(wake: WakeEvent, message: ChannelMessage): boolean {
    if (wake.kind === 'human_messages') return true
    if (wake.kind !== 'attention_flush') return false
    if (message.features.is_mention_crab) return true
    const quotedId = message.features.quote_message_id ?? message.features.reply_to_message_id
    if (quotedId === undefined) return false
    if (this.quotedByMessage.get(message)?.get(quotedId)?.identity === 'assistant') return true
    const { channelId, sessionId } = splitManagerKey(this.deps.key)
    return this.deps.quotedPrefetch?.isKnownOutboundMessage?.(channelId, sessionId, quotedId) ?? false
  }

  private directHumanInputSummaries(
    wake: WakeEvent,
    messages: ReadonlyArray<ChannelMessage>,
  ): PendingReplyInputSummary[] {
    const timezone = this.deps.timezone?.() ?? resolveTimezone(undefined)
    const now = this.deps.now()
    return messages
      .filter((message) => this.isDirectHumanMessage(wake, message))
      .map((message) => ({
        sender: message.sender.platform_display_name?.trim() || message.sender.platform_user_id || '未知发送者',
        timestamp: formatChannelMessageTime(message.platform_timestamp, timezone, now) || message.platform_timestamp,
        preview: messagePreview(message),
      }))
  }

  private getOrComputeEnvelopeTail(envelope: TimedWakeEnvelope): string {
    const cached = this.envelopeTailAnnotations.get(envelope)
    if (cached !== undefined) return cached
    const coordinator = this.deps.delegationReviewCoordinator ?? this.localDelegationCoordinator
    if (!coordinator) {
      this.envelopeTailAnnotations.set(envelope, '')
      return ''
    }
    const sections: string[] = []
    const inFlight = coordinator.listInFlight(this.deps.key)
    if (inFlight.length > 0) {
      sections.push(formatInFlightDelegationsTail(inFlight))
    }
    const receipts = coordinator.takeSilentReceipts(this.deps.key)
    if (receipts.length > 0) {
      sections.push(formatSilentDelegationReceiptsTail(receipts))
    }
    const tail = sections.join('\n\n')
    this.envelopeTailAnnotations.set(envelope, tail)
    return tail
  }

  /** Frozen quote projection and ingress time keep mailbox/retry rendering deterministic. */
  private renderEnvelope(envelope: TimedWakeEnvelope): string {
    const quoted = new Map<string, QuotedMessageEntry>()
    if (isHumanWake(envelope.wake)) {
      for (const message of envelope.wake.messages) {
        for (const [id, entry] of this.quotedByMessage.get(message) ?? []) quoted.set(id, entry)
      }
    }
    const base = renderTimedWakeEnvelope(envelope, quoted)
    if (transientSystemPromptForWake(envelope.wake)) return base
    const tail = this.getOrComputeEnvelopeTail(envelope)
    return tail ? `${base}\n\n${tail}` : base
  }

  /** 注入结算钩子的统一出口(PR #131):正常收口 / 失败收口 / throw 三条路径都以各自
   *  的真实 result 调用注册方(见 enqueueHumanWakeDuringActiveEpisode),调用后清空。 */
  private settleInjectedHooks(result: EpisodeResult): void {
    const hooks = this.currentEpisodeSettleHooks
    this.currentEpisodeSettleHooks = []
    for (const hook of hooks) {
      try {
        hook(result)
      } catch (error) {
        console.warn('[ManagerLoop] episode settle hook failed (ignored):', error instanceof Error ? error.message : String(error))
      }
    }
  }

  /** `event === undefined` ⇒ 自唤醒(见 `drainMailbox`):只处理 mailbox 残留,不渲染唤醒事件。 */
  private async runEpisode(
    envelope: TimedWakeEnvelope | undefined,
    onHumanInputResponse?: (lastRespondedMessageId: string) => Promise<void>,
    recovery?: ManagerResumeCheckpoint,
    onInitialInputCommitted?: () => void,
    onDurableQueued?: () => void,
  ): Promise<EpisodeResult> {
    if (this.contextRecoveryPending && !recovery) throw new CompactionFailedError('原执行等待上下文容量恢复')
    this.contextRecoveryPending = false
    const episodeId = recovery?.episodeId ?? randomUUID()
    this.currentHumanInputs.clear()
    this.currentRequestInputs.clear()
    this.requestVoiceContexts.clear()
    this.humanInputCoverage = recovery ? 'partial' : 'complete'
    if (recovery) envelope = recovery.envelopes[recovery.wakeIndex]
    this.mailbox.clearContextAdmissions()
    this.admittedActivityReceipts.clear()
    this.rejectedActivityReceipts.clear()
    const toolProfile = recovery?.toolProfile ?? managerToolProfileForWake(
      recovery?.envelopes[recovery.wakeIndex]?.wake ?? envelope?.wake ?? this.mailbox.peekPendingEnvelope()?.wake,
    )
    const carriedEnvelopes = recovery
      ? recovery.envelopes.filter((_, index) => index !== recovery.wakeIndex)
      : this.mailbox.drainEnvelopesForProfile(toolProfile)
    const episodeEnvelopes = recovery ? [...recovery.envelopes] : [...carriedEnvelopes, ...(envelope ? [envelope] : [])]
    if (!recovery && envelope === undefined && carriedEnvelopes.length === 0) {
      // 自唤醒但 mailbox 已空(残留被排在前面的另一个 episode 顺带 drain 走了)——
      // 没有任何新内容,直接空转返回,不开 episode(见 drainMailbox 注释)。
      return {
        episodeId,
        outcome: 'completed',
        turns: 0,
        consumedEvents: true,
        repliedToHuman: false,
        successfulSendMessageTargets: [],
      }
    }
    this.currentEpisodeInjected = []
    this.currentEpisodeSettleHooks = []
    this.pendingHumanCommit = []
    this.knownCommittedHumanIds = new Set()
    this.currentWakeEvent = envelope ?? null
    if (recovery) this.currentVoiceReplyContext = undefined
    else if (envelope && isHumanWake(envelope.wake)) this.currentVoiceReplyContext = envelope.voice_reply_context
    this.currentEpisodeEnvelopes = episodeEnvelopes
    this.inspectedVoiceWorker = undefined
    this.currentToolProfile = toolProfile
    this.episodeHasDirectHumanInput = false
    this.mailbox.setActiveProfile(toolProfile)
    this.currentToolFaceState = createManagerToolFaceState()
    this.needsSpawnRecheck = false
    this.spawnRecheckInjected = false
    this.spawnRecheckOutcomeRecorded = false
    this.postSendRecheckSequence = 0
    this.adminChatClaims = new Map()
    this.checkpointError = undefined
    const pendingVoice = envelope?.wake.kind === 'voice_delivery' ? envelope.wake.results.filter(item => item.status !== 'completed') : undefined
    let pendingVoiceIndex = 0
    const ownedVoiceContext = () => {
      const context = this.voiceReplyContext
      if (!context) return undefined
      const owned = [...this.currentEpisodeEnvelopes, ...(this.currentEpisodeInjected ?? [])]
        .some(item => isHumanWake(item.wake) && item.voice_reply_context?.turn_id === context.turn_id)
      return owned ? context : undefined
    }
    this.voiceOutput = this.isVoiceConversation && this.deps.voiceOutput ? new TaggedVoiceOutput(this.deps.voiceOutput, ownedVoiceContext, record => {
      this.recordHumanDelivery(record)
      if (!record.binding || !record.binding.worker_id && ownedVoiceContext()?.turn_id === record.turn_id) this.deps.onSuccessfulVoiceReply?.(record)
    }, this.deps.voiceOutput.prepare ? () => {
      if (this.deps.voiceRequest?.delivery === 'requester_private') return undefined
      if (pendingVoice) return pendingVoice[0]?.binding
      if (envelope?.wake.kind === 'voice_delivery') return undefined
      const inspected = this.inspectedVoiceWorker
      if (inspected && inspected.humanTurnId === this.currentVoiceReplyContext?.turn_id) return inspected.binding
      const { channelId, sessionId } = splitManagerKey(this.deps.key)
      const worker = [...this.currentEpisodeEnvelopes, ...(this.currentEpisodeInjected ?? [])].map(item => item.wake)
        .filter((wake): wake is Extract<WakeEvent, { kind: 'worker_event' }> => wake.kind === 'worker_event')
        .map(wake => wake.event).reverse().find(event => event.kind === 'turn_completed' && typeof event.detail?.turn_id === 'string')
      const requestId = this.deps.voiceRequest?.request_id ?? (typeof worker?.detail?.request_id === 'string' ? worker.detail.request_id : undefined)
      return { channel_id: channelId, session_id: sessionId,
        response_id: worker ? `${worker.worker_id}:${worker.detail!.turn_id}` : this.currentVoiceReplyContext?.turn_id ?? episodeId,
        ...(requestId ? { request_id: requestId } : {}),
        ...(worker ? { worker_id: worker.worker_id, worker_turn_id: worker.detail!.turn_id as string } : {}) }
    } : undefined, pendingVoice ? () => {
      const item = pendingVoice[pendingVoiceIndex++]
      return item ? findVoiceDelivery(this.deps.voiceOutput!, record => record.playback_id === item.delivery_id && record.status === 'queued') : undefined
    } : undefined) : undefined
    this.successfulSendMessageTargetsInCurrentEpisode.clear()
    this.currentSessionDeliveryCount = 0
    this.preemptedAssistantText = undefined
    for (const item of episodeEnvelopes) {
      const hook = this.deferredSettleHooks.get(item)
      if (hook) {
        this.currentEpisodeSettleHooks.push(hook)
        this.deferredSettleHooks.delete(item)
      }
    }
    this.continuedWorkersInCurrentEpisode.clear()
    for (const item of episodeEnvelopes) {
      for (const id of item.correlation?.admin_chat_request_ids ?? []) {
        if (!this.adminChatClaims.has(id)) this.adminChatClaims.set(id, 'unclaimed')
      }
    }

    // 人类输入先进入会话历史，才允许 LLM/工具/trace admission 继续。失败重投只适用于
    // 还没完成此提交的输入；提交后的模型或 trace 失败不能把原文当成新 wake 重放。
    let humanInputsCommitted = false
    let state: ManagerSessionState
    let committedHumanMessages = 0
    let traceStarted = false
    try {
      await this.deps.store.ensureSession(this.deps.key)
      const restoredRecent = recovery
        ? resumeManagerMessages(recovery).filter((message) => !recovery.transientMessageIds.includes(message.id))
        : []
      const protectedTailStart = restoredRecent.findIndex((message) => message.id === recovery?.protectedTailMessageId)
      const committed = recovery ? {
        state: { ...recovery.state, recent: restoredRecent },
        humanInputEnvelopes: episodeEnvelopes,
        messageCount: 0,
        humanMessages: protectedTailStart < 0 ? [] : restoredRecent.slice(protectedTailStart),
        hasNewDirectHumanMessages: false,
        directInputSummaries: [],
        currentHumanEnvelope: undefined,
      } : await this.commitHumanInputs(
        await this.deps.store.load(this.deps.key),
        [...carriedEnvelopes, ...(envelope ? [envelope] : [])],
        envelope,
      )
      state = committed.state
      if (toolProfile !== 'daily_reflection' && state.dailyReflection?.confirmation_pending) {
        await this.deps.dailyReflection?.recover()
      }
      let skipDailyModel = false
      if (toolProfile === 'daily_reflection' && this.deps.dailyReflection) {
        const wake = this.effectiveWakeForCurrentEpisode()
        const admission = wake?.kind === 'schedule' && wake.reflectionWindow ? {
          schedule_id: wake.scheduleId, trigger_id: wake.triggerId, ...wake.reflectionWindow, target_session: wake.targetSession,
        } : undefined
        const durable = (await this.deps.store.load(this.deps.key)).dailyReflection
        const staleWorkerWake = wake?.kind === 'worker_event' && wake.dailyReflection?.runId !== durable?.run_id
        skipDailyModel = staleWorkerWake || !await this.deps.dailyReflection.admit(admission, episodeId)
        state = { ...state, dailyReflection: (await this.deps.store.load(this.deps.key)).dailyReflection }
      }
      if (recovery) {
        await this.deps.store.save(state)
        if (recovery.hasEngineMessages) {
          for (const item of episodeEnvelopes) {
            if (!transientSystemPromptForWake(item.wake)) this.restoredContextEnvelopes.add(item)
          }
        }
        this.adminChatClaims = new Map(recovery.adminChatClaims)
        this.needsSpawnRecheck = recovery.execution.needsSpawnRecheck
        this.spawnRecheckInjected = recovery.execution.spawnRecheckInjected
        this.spawnRecheckOutcomeRecorded = recovery.execution.spawnRecheckOutcomeRecorded
        this.postSendRecheckSequence = recovery.execution.postSendRecheckSequence
        for (const target of recovery.execution.successfulSendMessageTargets) this.successfulSendMessageTargetsInCurrentEpisode.add(target)
        for (const worker of recovery.execution.continuedWorkers) this.continuedWorkersInCurrentEpisode.add(worker)
      }
      committedHumanMessages = committed.messageCount
      humanInputsCommitted = true
      this.recordHumanInputs(committed.humanInputEnvelopes)
      if (committed.hasNewDirectHumanMessages || envelope?.voice_turn_id) {
        this.deps.markPendingReply(committed.directInputSummaries)
        if (committed.hasNewDirectHumanMessages) {
          ;(this.deps.delegationReviewCoordinator ?? this.localDelegationCoordinator)?.resetForDirectHumanInput(this.deps.key)
        }
      }
      // 已提交人类消息 id 的内存镜像:mid-episode 注入的投影判定用它(同步、无 store I/O)
      this.knownCommittedHumanIds = new Set(state.committedHumanMessageIds ?? [])
      if (committed.currentHumanEnvelope) {
        this.trackHumanResponse(committed.currentHumanEnvelope, onHumanInputResponse)
        try {
          onInitialInputCommitted?.()
        } catch (err) {
          console.warn('[ManagerLoop] initial input committed callback failed (ignored):', err)
        }
      }
      // 失败收尾保存的输入可在本次请求中再次出现；只清理已不在历史或 mailbox 的责任。
      if (this.pendingHumanResponses.size > 0) {
        const pendingTexts = new Set(this.mailbox.snapshotPendingEnvelopes().map((item) => this.renderEnvelope(item)))
        for (const [id, pending] of this.pendingHumanResponses) {
          if (!pendingTexts.has(pending.text) && !state.recent.some((message) =>
            'content' in message && message.content === pending.text,
          )) this.pendingHumanResponses.delete(id)
        }
      }
      this.episodeHasDirectHumanInput = recovery
        ? [...recovery.envelopes, ...recovery.pending].some(item =>
            this.hasDirectHumanInput(item.wake, isHumanWake(item.wake) ? item.wake.messages : []))
        : committed.hasNewDirectHumanMessages

      const restoredMessages = recovery?.hasEngineMessages === true
      const carriedTexts = carriedEnvelopes
        .filter((item) => restoredMessages
          ? transientSystemPromptForWake(item.wake) !== undefined
          : !isHumanWake(item.wake) || isEmptyHumanWake(item.wake))
        .map((item) => this.renderEnvelope(item))
      const eventText = envelope && (!restoredMessages || transientSystemPromptForWake(envelope.wake) !== undefined)
        && (!isHumanWake(envelope.wake) || isEmptyHumanWake(envelope.wake))
        ? this.renderEnvelope(envelope)
        : undefined
      if (!recovery && !envelope?.voice_turn_id && committedHumanMessages === 0 && carriedTexts.length === 0 && eventText === undefined) {
        await this.settleUnclaimedAdminChatWakes()
        return {
          episodeId,
          outcome: 'completed',
          turns: 0,
          consumedEvents: true,
          repliedToHuman: false,
          successfulSendMessageTargets: [],
        }
      }

      if (recovery) {
        for (const pending of recovery.pending) {
          await this.prepareHumanWake(pending)
          if (!this.acceptsWakeDuringEpisode(pending.wake)) this.mailbox.push(pending)
          else if (isHumanWake(pending.wake)) this.enqueueHumanWakeDuringActiveEpisode(pending)
          else this.enqueueDuringEpisode(pending)
        }
      }
      this.resumeCheckpoint = recovery
        ? { ...recovery, state, pendingToolCallIds: [], transientMessageIds: [] }
        : {
            episodeId, state, envelopes: episodeEnvelopes, wakeIndex: envelope ? episodeEnvelopes.indexOf(envelope) : -1,
            pending: [], hasEngineMessages: false, turns: [], responses: [], tools: [],
            pendingToolCallIds: [], protectedTailMessageId: committed.humanMessages[0]?.id,
            toolProfile,
            adminChatClaims: [...this.adminChatClaims], transientMessageIds: [], spawnedWorkerIds: [],
            execution: this.checkpointExecution(),
          }
      this.flushCheckpoint()
      onDurableQueued?.()

      // 人类提交成功后，trace admission 的失败也不得倒回已提交输入。
      this.deps.traceWriter?.startEpisode(
        episodeId,
        this.deps.managerKey(),
        managerTriggerFromWake(envelope ?? carriedEnvelopes[0], episodeEnvelopes.length),
        recovery !== undefined,
      )
      this.currentTraceId = episodeId
      traceStarted = true
      this.recordHumanInputs([])
      const initialTools = !recovery
        ? this.deps.toolFace(this.effectiveWakeForCurrentEpisode(), this.currentToolFaceState)
        : undefined
      const toolFaceDetails = initialTools
        ? {
            tool_loading_mode: this.currentToolFaceState?.mode ?? 'progressive',
            catalog_revision: this.currentToolFaceState?.catalog?.catalogRevision ?? MANAGER_TOOL_CATALOG_REVISION,
            initial_tool_names: initialTools.map((tool) => tool.name),
            initial_visible_count: initialTools.length,
            initial_schema_bytes: serializedToolSetBytes(initialTools),
          }
        : undefined
      // root agent_loop span 覆盖整个 episode；finishEpisode 会按 episode 状态收口它。
      this.deps.traceWriter?.appendSpan(episodeId, {
        span_id: `root-${episodeId}`,
        type: 'agent_loop',
        started_at: new Date().toISOString(),
        status: 'running',
        details: {
          request_observation_version: 1,
          merged_envelopes: episodeEnvelopes.length,
          capability_profile: toolProfile,
          ...(toolFaceDetails ?? {}),
        },
      })
      this.deps.traceWriter?.appendSpan(episodeId, {
        span_id: `episode-log-${randomUUID()}`, type: 'decision', status: 'completed',
        started_at: new Date().toISOString(), ended_at: new Date().toISOString(),
        details: { kind: 'episode_log', mode: this.deps.store.debugEpisodeLogs ? 'debug_full' : 'incremental' },
      })
      if (recovery) {
        for (const response of recovery.responses) this.recordLlmResponse(episodeId, response)
        for (const turn of recovery.turns) this.recordTurnSpans(episodeId, turn)
        for (const event of recovery.tools) this.recordToolLifecycle(episodeId, event)
        for (const workerId of recovery.spawnedWorkerIds) this.deps.traceWriter?.addSpawnedWorker(episodeId, workerId)
      }
      const result: EpisodeResult = skipDailyModel ? {
        episodeId, outcome: 'completed', turns: 0, consumedEvents: true, repliedToHuman: false,
        successfulSendMessageTargets: [], dailyReflection: dailyReflectionResultForTrace(state.dailyReflection),
      } : await this.runEpisodeBody(
        episodeId,
        state,
        committed.humanMessages,
        carriedTexts,
        eventText,
        carriedEnvelopes,
        envelope,
      )
      // completed/max_turns → completed；failed/aborted → failed（plan §5.5）。
      const failed = result.outcome === 'failed' || result.outcome === 'aborted'
      if (failed) this.markFailedHumanInputGap()
      // 终态标记必须先于 trace finish：若进程在 trace 收尾与 checkpoint 删除之间崩溃，
      // 下次启动仍能识别该 checkpoint 已终态，不重放 episode。
      if (result.contextRecoveryRequired !== true) {
        this.deps.store.markCheckpointFinished(this.deps.key, episodeId)
      }
      if (traceStarted) {
        this.recordHumanInputs([])
        this.recordRequestCoverage(episodeId, recovery !== undefined)
        this.deps.traceWriter?.finishEpisode(episodeId, {
          status: failed ? 'failed' : 'completed',
          outcome: {
            summary: `outcome=${result.outcome}; turns=${result.turns}; replied=${result.repliedToHuman ? 'yes' : 'no'}`,
            ...(result.dailyReflection ? { daily_reflection: result.dailyReflection } : {}),
            ...(failed ? { error: result.error ?? `manager episode ${result.outcome}` } : {}),
          },
          ...(this.currentUsage.input_tokens > 0 || this.currentUsage.output_tokens > 0 ? { total_usage: { ...this.currentUsage } } : {}),
        })
      }
      // P6-A §3.2：episode 被消费（含 F3 沉默终态）即结算未 claim 的 request IDs——
      // 否则 wake 永不 settled，每次 Agent 重启都重放历史消息。已 claim 的由 delivery
      // confirm 结算；失败（consumedEvents=false）的整批重投不结算。
      if (result.consumedEvents) await this.settleUnclaimedAdminChatWakes()
      this.settleInjectedHooks(result)
      this.contextRecoveryPending = result.contextRecoveryRequired === true
      if (result.contextRecoveryRequired) {
        this.flushCheckpoint()
        this.mailbox.drainEnvelopes()
      } else this.deps.store.clearCheckpoint(this.deps.key, episodeId)
      return result
    } catch (err) {
      if (err instanceof CompactionFailedError) {
        this.contextRecoveryPending = true
        this.flushCheckpoint()
        this.mailbox.drainEnvelopes()
        const error = `上下文压缩失败：${err.message}`
        this.deps.traceWriter?.finishEpisode(episodeId, { status: 'failed', outcome: { error, summary: error } })
        const result: EpisodeResult = { episodeId, outcome: 'failed', turns: 0, consumedEvents: false,
          repliedToHuman: false, successfulSendMessageTargets: [], error, contextRecoveryRequired: true }
        this.settleInjectedHooks(result)
        return result
      }
      // admission 与直接 throw 都在这里收口。人类提交一旦完成，仅重投非人类事件；否则保留
      // 原输入，下一次 wake 再试提交。
      this.markFailedHumanInputGap()
      if (traceStarted) {
        this.recordHumanInputs([])
        this.recordRequestCoverage(episodeId, recovery !== undefined)
        this.deps.traceWriter?.finishEpisode(episodeId, {
          status: 'failed',
          outcome: { summary: '[episode threw]', error: err instanceof Error ? err.message : String(err) },
        })
      }
      const injectedEnvelopes = this.currentEpisodeInjected ?? []
      // 注入的人类消息先补提交(PR #131 五审真实风险:catch 分支原来没有这一步,
      // pendingHumanCommit 里的注入既不在 store、又被 settleFailedEpisodeEnvelopes
      // drain+按主 wake 提交状态跳过重投 → 永久丢失)。与放弃分支同语义:throw 已
      // 丢弃 finalMessages 副本,必须以 recent 形式保留。提交失败(往往就是 store
      // 故障与本 err 同源)只记日志、不掩盖原 err;injectedHumansCommitted=false 时
      // settleFailedEpisodeEnvelopes 把注入人类 wake requeue 回 mailbox,自唤醒按
      // 正常路径重新提交,消息仍不丢。
      let injectedHumansCommitted = false
      try {
        await this.commitPendingHumanInputs(false)
        injectedHumansCommitted = true
      } catch (commitErr) {
        console.error('[ManagerLoop] episode throw 后注入人类消息补提交失败:', commitErr)
      }
      const executionProtectionBlocked = err instanceof ExecutionProtectionError
      await this.settleFailedEpisodeEnvelopes(carriedEnvelopes, envelope, injectedEnvelopes, {
        humanInputsCommitted, injectedHumansCommitted, executionProtectionBlocked,
      })
      this.currentEpisodeInjected = null
      this.currentWakeEvent = null
      this.currentToolProfile = undefined
      this.currentToolFaceState = undefined
      this.mailbox.clearActiveProfile()
      this.currentEpisodeEnvelopes = []
      this.mailbox.clearContextAdmissions()
      this.admittedActivityReceipts.clear()
      this.rejectedActivityReceipts.clear()
      this.settleInjectedHooks({
        episodeId,
        outcome: 'failed',
        turns: 0,
        consumedEvents: false,
        repliedToHuman: false,
        successfulSendMessageTargets: [],
        ...(executionProtectionBlocked ? { executionProtectionBlocked: true } : {}),
      })
      // 失败输入已 requeue 落定后再标终态：若在标记前崩溃，仍沿原路径恢复；
      // 若标记成功但删除失败，下次启动不会重放本 episode。
      this.deps.store.markCheckpointFinished(this.deps.key, episodeId)
      this.deps.store.clearCheckpoint(this.deps.key, episodeId)
      throw err
    } finally {
      if (this.deps.voiceResponseEndOwner !== 'parent') await this.voiceOutput?.finishResponse()
      this.voiceOutput = undefined
      this.currentVoiceReplyContext = undefined
      this.guidanceMessages = () => []
      this.currentEpisodeInjected = null
      this.currentWakeEvent = null
      this.currentToolProfile = undefined
      this.currentToolFaceState = undefined
      this.mailbox.clearActiveProfile()
      this.currentEpisodeEnvelopes = []
      this.currentTraceId = undefined
      this.currentHumanInputs.clear()
      this.currentRequestInputs.clear()
      this.requestVoiceContexts.clear()
      this.tracedLlmResponses.clear()
      this.tracedUsageResponses.clear()
      this.tracedToolStarts.clear()
      this.tracedToolFinishes.clear()
      this.observedRequestCount = 0
      this.successfulSendMessageTargetsInCurrentEpisode.clear()
      this.continuedWorkersInCurrentEpisode.clear()
      this.currentSessionDeliveryCount = 0
      this.preemptedAssistantText = undefined
      this.needsSpawnRecheck = false
      this.spawnRecheckInjected = false
      this.spawnRecheckOutcomeRecorded = false
      this.postSendRecheckSequence = 0
      this.currentUsage = { input_tokens: 0, output_tokens: 0 }
      this.attemptCounter = 0
      this.resumeCheckpoint = undefined
      this.checkpointError = undefined
      this.restoredContextEnvelopes.clear()
    }
  }

  private async runEpisodeBody(
    episodeId: string,
    initialState: ManagerSessionState,
    protectedTail: ReadonlyArray<EngineMessage>,
    carriedTexts: ReadonlyArray<string>,
    eventText: string | undefined,
    carriedEnvelopes: ReadonlyArray<TimedWakeEnvelope>,
    envelope: TimedWakeEnvelope | undefined,
  ): Promise<EpisodeResult> {
    // §11 热更语义:整个 episode(含下面的 max_tokens 兜底重试)只在这里解析一次 adapter/
    // model,固定用这份快照——即使两次解析之间 admin config 已经变了,当前 episode 也不换。
    const initialConfigGeneration = this.deps.runtimeConfigAppliedGeneration?.()
    const adapter = this.deps.adapter()
    const model = this.deps.model()
    const thinking = this.deps.thinking?.()
    // 上下文窗口与折叠策略同点快照（§11 热更语义：下一 episode 生效）：
    // hardCap 按模型窗口推导（spec 2026-08-29），keepRecent 保持原策略。
    const contextWindowTokens = this.deps.contextWindowTokens?.()
    const policy = managerPolicyForWindow(this.deps.policy, contextWindowTokens)
    const contextManager = new ContextManager({
      assertExecutionProtectionReady: this.deps.assertExecutionProtectionReady,
      maxContextTokens: contextWindowTokens ?? DEFAULT_MAX_CONTEXT_TOKENS,
    })
    const effectiveWake = this.effectiveWakeForCurrentEpisode()
    const currentInputEnvelopes = [
      ...carriedEnvelopes.filter((item) => !isHumanWake(item.wake) || isEmptyHumanWake(item.wake)),
      ...(envelope && (!isHumanWake(envelope.wake) || isEmptyHumanWake(envelope.wake)) ? [envelope] : []),
    ]
    // 失败事件仍需再处理，但已保存的输入只复用一次，不重新追加或折入摘要。
    const replyEvidence = protectedTail
    const reusedTexts = new Map<string, number>()
    let protectedStart = initialState.recent.length - protectedTail.length
    for (const item of currentInputEnvelopes) {
      const id = this.persistedEventMessages.get(item)
      const index = id ? initialState.recent.findIndex((message) => message.id === id) : -1
      if (index < 0) continue
      protectedStart = Math.min(protectedStart, index)
      const text = this.renderEnvelope(item)
      reusedTexts.set(text, (reusedTexts.get(text) ?? 0) + 1)
    }
    const episodeHistoryIds = new Set(initialState.recent.slice(0, protectedStart).map(message => message.id))
    protectedTail = initialState.recent.slice(protectedStart)
    if (this.resumeCheckpoint && protectedTail.length > 0) {
      this.resumeCheckpoint = { ...this.resumeCheckpoint, protectedTailMessageId: protectedTail[0].id }
    }
    // 当前事件正文在 runAttempt 中参与完整容量检查；它不是不可压缩的系统固定开销。
    const compactionProfile = createManagerCompactionProfile({
      preferredKeepRecent: policy.keepRecent,
      mainRequestFixedTokens: contextManager.estimateStaticPromptTokens(
        this.managerSystemPrompt(effectiveWake),
        this.deps.toolFace(effectiveWake, this.currentToolFaceState),
      ),
    })

    let state = initialState
    let historyState = withoutProtectedTail(state, protectedTail.length)
    let episodeModel: {
      readonly adapter: LLMAdapter
      readonly model: string
      readonly thinking?: import('../engine/llm-adapter-types.js').LLMThinkingConfig
      readonly configGeneration?: number
    } = { adapter, model, thinking, configGeneration: initialConfigGeneration }

    const wakeDecision = decideCompaction({
      policy,
      mainRequestTokens: contextManager.estimateCompactionStateTokens(
        toManagerCompactionState(historyState, protectedTail),
        compactionProfile,
      ),
    })
    if (wakeDecision.kind !== 'none') {
      state = await this.applyFoldWithSpan({
        episodeId,
        state: historyState,
        decision: wakeDecision,
        contextManager,
        profile: compactionProfile,
        target: { kind: 'fit_hard_cap', hardCapTokens: policy.hardCapTokens },
        adapter: episodeModel.adapter,
        model: episodeModel.model,
        protectedTail,
        initialConfigGeneration: episodeModel.configGeneration,
        onModelSwapped: (next) => { episodeModel = next },
      })
      historyState = withoutProtectedTail(state, protectedTail.length)
    }

    const currentTailMessages: EngineMessage[] = [
      ...this.provideAutomaticGuidance(this.currentEpisodeEnvelopes, state.recent),
      ...carriedTexts,
      ...(eventText === undefined ? [] : [eventText]),
    ].filter((text) => {
      const count = reusedTexts.get(text) ?? 0
      if (count === 0) return true
      reusedTexts.set(text, count - 1)
      return false
    }).map((text) => createUserMessage(text))

    // 入站图片视觉注入:窗口内 human 消息引用的图片读盘转 ImageBlock(VLM 模型才有)。
    // episode 内与 adapter/model 同点解析一次;文件不可读的引用在变换里改写文本标记。
    // 无图可注入时走同步路径——await 会多让出一个 microtask,打乱既有
    // "manager 提交 → LLM ↔ reaction"时序(变异靶锚定,见 process-direct-batch)。
    // 注入只作 LLM 请求投影:originalsById 保留注入前消息,收尾持久化前按 id 还原,
    // 否则 base64 会随 finalMessages 回写进 recent 与 episode log(codex review P1)。
    const supportsVision = !this.deps.imagesOnDemand?.() && (this.deps.supportsVision?.() ?? false)
    // 插话 drain 注入的开关:episode 内与 adapter/model 同点快照(§11 热更语义)
    const groupImages = this.deps.promptInputs().isGroup === true
    this.mailbox.setVisionEnabled(supportsVision && !groupImages)
    const imageRefs = state.imageRefs ?? []
    const injectable = supportsVision && !groupImages && imageRefs.length > 0
    const baseTailMessages: EngineMessage[] = [...state.recent, ...currentTailMessages]
    const injectedTail = injectable
      ? await injectInboundImages(baseTailMessages, { supportsVision, imageRefs })
      : undefined
    const tailMessages: EngineMessage[] = injectedTail?.messages ?? baseTailMessages
    const originalsById: ReadonlyMap<string, EngineMessage> = injectedTail?.originals ?? new Map()

    const delegationReview = this.createEpisodeDelegationReview(episodeId)
    let attempt = await this.runAttempt(episodeId, state, tailMessages, episodeModel.adapter, episodeModel.model, {
      thinking: episodeModel.thinking,
      contextWindowTokens,
      contextEnvelopes: currentInputEnvelopes,
      delegationReview,
      initialConfigGeneration: episodeModel.configGeneration,
      onModelSwapped: (next) => { episodeModel = next },
    })
    let totalTurnsUsed = attempt.result.totalTurns
    state = attempt.state
    // 回复证据按本次执行消息 ID 保留，不依赖压缩前的数组长度。
    // protectedTail 在重启续跑时含本 episode 已执行的消息；普通唤醒时只有本次人类输入。
    let repliedToHuman = this.voiceOutput?.completed === true || detectRepliedToHuman(replyEvidence)
      || detectRepliedToHuman(attempt.executedMessages)
    let successfulSendMessageTargets = successfulSendMessageTargetsOf(
      attempt.executedMessages,
    )

    // end_turn / stop_sequence 经 Engine gate 复核；预算收场最多补一次 continuation。
    if (
      this.needsSpawnRecheck
      && !this.spawnRecheckInjected
      && (attempt.result.outcome === 'completed' || attempt.result.outcome === 'max_turns')
    ) {
      this.spawnRecheckInjected = true
      this.recordPostSendDecision('recheck_injected')
      const continuationInitial = [
        ...attempt.result.finalMessages,
        createUserMessage(POST_SEND_ACTION_RECHECK_PROMPT),
      ]
      // 复核 continuation 期间 engine 可能在 turn 间隙 drain 掉注入(含人类消息)。其
      // finalMessages 只在下方接管(attempt = continuation)时保留;失败分支丢弃它们——
      // 被 drain 的注入人类消息若不还原,收尾会按「已被消费」只补去重键,渠道重投被键
      // 挡掉、mailbox 又空(不触发自唤醒)→ 键在文本无 = 静默永久丢失(十审真实风险)。
      // 捕获期间被 drain 的 envelope,失败时把人类消息还原回 mailbox,走收尾既有的
      // 「留 mailbox 交自唤醒」分支(键未记、文本未提交,下个 episode 正常提交+投喂);
      // 非人类事件维持既有行为(其丢失不违反本 PR 的「人类消息不丢」承诺)。
      this.mailbox.startDrainCapture()
      const continuation = await this.runAttempt(
        episodeId,
        state,
        [],
        episodeModel.adapter,
        episodeModel.model,
        {
          thinking: episodeModel.thinking,
          contextWindowTokens,
          initialMessages: continuationInitial,
          delegationReview,
          initialConfigGeneration: episodeModel.configGeneration,
          onModelSwapped: (next) => { episodeModel = next },
        },
      )
      totalTurnsUsed += continuation.result.totalTurns
      if (continuation.result.outcome === 'completed' || continuation.result.outcome === 'max_turns') {
        repliedToHuman = repliedToHuman || detectRepliedToHuman(continuation.executedMessages)
        successfulSendMessageTargets = [
          ...successfulSendMessageTargets,
          ...successfulSendMessageTargetsOf(continuation.executedMessages),
        ]
        state = continuation.state
        attempt = continuation
        // 文本已随接管保留在 finalMessages,丢弃捕获记录即可。
        this.mailbox.takeDrainedForReplay()
      } else {
        // The recheck is advisory. Its own failure must not replay an already
        // consumable episode.
        this.recordPostSendDecision('recheck_failed_open')
        const drained = this.mailbox.takeDrainedForReplay()
        if (continuation.state.foldedCount > state.foldedCount) {
          // 已保存的压缩批次和尾部必须一起接管；保留原 attempt 的可消费结果。
          state = continuation.state
          attempt = { ...attempt, state, hasSummaryMarker: continuation.hasSummaryMarker,
            result: { ...attempt.result, finalMessages: continuation.result.finalMessages } }
        } else {
          for (const item of drained) {
            if (isHumanWake(item.wake)) this.mailbox.push(item)
          }
        }
      }
    }

    if (this.needsSpawnRecheck) {
      this.recordPostSendDecision(
        attempt.result.outcome === 'failed' || attempt.result.outcome === 'aborted'
          ? 'unresolved_failed'
          : 'unresolved_accepted',
      )
    }

    // 注入只存在于 LLM 请求投影:持久化(episode log / recent)前把 finalMessages 里被
    // 注入过的 user message 还原为注入前的纯文本——base64 不落盘,文本标记保留原样,
    // 下一 episode 再从 imageRefs 重新注入(幂等)。
    // 两类来源:initialMessages 注入(originalsById 按 id 还原);插话 drain 注入
    // (query-loop createUserMessage 的随机 id 拿不到,按结构还原——数组 content 的
    // user message 取 text block 原文,drain 构造时文本标记原样保留,拍平后与渲染
    // 文本逐字一致)。
    const transientPromptCounts = this.transientPromptCounts()
    const durableIds = new Set(initialState.recent.map((message) => message.id))
    const restoredFinalMessages = attempt.result.finalMessages.flatMap((m) => {
      if (this.resumeCheckpoint?.transientMessageIds.includes(m.id)) return []
      // 系统提示只服务当前 LLM 请求。只在本次动态尾部之后按数量剔除，避免误删旧 history
      // 中恰好同文的人类消息；Worker/任务板正文从未进入这里。
      if (
        !durableIds.has(m.id)
        && m.role === 'user'
        && 'content' in m
        && typeof m.content === 'string'
        && (transientPromptCounts.get(m.content) ?? 0) > 0
      ) {
        transientPromptCounts.set(m.content, transientPromptCounts.get(m.content)! - 1)
        return []
      }
      const original = originalsById.get(m.id)
      if (original) return [original]
      if (m.role === 'user' && 'content' in m && Array.isArray(m.content)) {
        const first = m.content[0]
        if (first && first.type === 'text') return [{ ...m, content: first.text }]
      }
      return [m]
    })
    // 工具结果图像同样只存在于 LLM 请求投影：落盘前剥离（read_image 等，spec 设计点 5）。
    const persistedFinalMessages = attachManagerHumanSources(stripToolResultImages(restoredFinalMessages), this.humanSourcesForReview())

    if (attempt.hasSummaryMarker && persistedFinalMessages[0]) episodeHistoryIds.add(persistedFinalMessages[0].id)
    await this.deps.store.appendEpisodeLog(this.deps.key, episodeId, persistedFinalMessages, episodeHistoryIds)

    // 只有真正跑完 turn(completed / max_turns)才算"处理过"这批事件;
    // failed / aborted 一律不消费,交回邮箱下次重投。
    const consumedEvents = attempt.result.outcome === 'completed' || attempt.result.outcome === 'max_turns'

    if (consumedEvents) {
      const priorRecent = state.recent
      const newRecent = persistedFinalMessages.slice(attempt.hasSummaryMarker ? 1 : 0)
      // recent 已滚动:按新旧 recent 并集判活，避免误删仍被引用的图片路径。
      const prunedImageRefs = pruneImageRefs(state.imageRefs, [...newRecent, ...priorRecent])
      state = {
        ...state,
        recent: newRecent,
        lastActiveAt: this.deps.now().toISOString(),
        ...(prunedImageRefs !== state.imageRefs ? { imageRefs: prunedImageRefs } : {}),
      }
      await this.deps.store.save(state)
      // 注入人类消息的收尾提交(PR #131 四审):必须在 recent 替换之后——load 拿到的是
      // 最新 state,未被 drain 消费的追加不会被后续 save 覆盖。
      await this.commitPendingHumanInputs(true, persistedFinalMessages)
      await this.settleConsumedWorkboardUpdates(currentInputEnvelopes, attempt.admittedContextEnvelopes)
    } else if (attempt.result.contextRecoveryRequired) {
      this.flushCheckpoint({ ...state, recent: persistedFinalMessages.slice(attempt.hasSummaryMarker ? 1 : 0) })
    } else {
      // 放弃 episode:已落盘的折叠不回滚；事件按原 envelope 保留待处理责任，
      // 下一 episode 复用已保存的输入，未保存的输入才重新追加。
      // 把尚未提交的人类输入和非人类输入按原始到达顺序推回邮箱。已提交人类输入已在
      // `state.recent`，不能再以 wake 形式重放。
      // episode 期间经 enqueueDuringEpisode 注入的内容(currentEpisodeInjected,顺序即
      // 到达顺序)。后者无论当时是否已被 engine drainPending() 消费——消费掉的已经进了
      // 随失败一起丢弃的 finalMessages,不消费的还原样躺在 mailbox.pending 里——
      // currentEpisodeInjected 都完整记录了原始文本,是唯一权威来源;先 drainPending()
      // 清空 mailbox 里可能残留的"尚未被消费"那一段(它是 currentEpisodeInjected 的后缀,
      // 不清空会和下面的整体重投重复),再按到达顺序整体重投,保证至少一次投递、不丢失、不重复。
      // 注入的人类消息由 commitPendingHumanInputs 先落 recent(它们随失败一起丢了
      // finalMessages 副本,必须以 recent 形式保留),之后 settle 重投按去重键跳过。
      const injectedEnvelopes = this.currentEpisodeInjected ?? []
      const executionProtectionBlocked = attempt.result.executionProtectionBlocked === true
      try { await this.commitPendingHumanInputs(false) }
      catch (error) {
        if (executionProtectionBlocked) throw new ExecutionProtectionError(error)
        throw error
      }
      await this.settleFailedEpisodeEnvelopes(carriedEnvelopes, envelope, injectedEnvelopes, {
        humanInputsCommitted: true, injectedHumansCommitted: true, executionProtectionBlocked,
      })
    }

    const allSuccessfulSendMessageTargets = new Set(
      successfulSendMessageTargets.map((target) => `${target.channel_id}\u0000${target.session_id}`),
    )
    for (const key of this.successfulSendMessageTargetsInCurrentEpisode) {
      allSuccessfulSendMessageTargets.add(key)
    }

    const dailyReflection = this.currentToolProfile === 'daily_reflection' && !attempt.result.contextRecoveryRequired
      ? await this.deps.dailyReflection?.finish({ outcome: attempt.result.outcome,
          exitToolCall: attempt.result.exitToolCall, messages: attempt.result.finalMessages })
      : undefined
    const result: EpisodeResult = {
      ...(dailyReflection ? { dailyReflection } : {}),
      episodeId,
      outcome: attempt.result.outcome,
      turns: totalTurnsUsed,
      consumedEvents,
      repliedToHuman: repliedToHuman || allSuccessfulSendMessageTargets.size > 0,
      successfulSendMessageTargets: [...allSuccessfulSendMessageTargets].map((key) => {
        const [channelId, sessionId] = key.split('\u0000')
        return { channel_id: channelId, session_id: sessionId }
      }),
      ...(attempt.result.error !== undefined ? { error: attempt.result.contextRecoveryRequired
        && !attempt.result.error.startsWith('上下文压缩失败：')
        ? `上下文压缩失败：${attempt.result.error}` : attempt.result.error } : {}),
      ...(attempt.result.contextRecoveryRequired ? { contextRecoveryRequired: true } : {}),
      ...(attempt.result.llmFailure ? { llmFailure: true } : {}),
      ...(attempt.result.executionProtectionBlocked ? { executionProtectionBlocked: true } : {}),
    }
    this.deps.onEpisodeEnd?.(result)
    return result
  }

  private async commitHumanInputs(
    state: ManagerSessionState,
    envelopes: ReadonlyArray<TimedWakeEnvelope>,
    currentEnvelope: TimedWakeEnvelope | undefined,
  ): Promise<{
    readonly state: ManagerSessionState
    readonly humanInputEnvelopes: ReadonlyArray<TimedWakeEnvelope>
    readonly humanMessages: ReadonlyArray<EngineMessage>
    readonly messageCount: number
    readonly hasNewDirectHumanMessages: boolean
    readonly directInputSummaries: ReadonlyArray<PendingReplyInputSummary>
    readonly currentHumanEnvelope?: TimedWakeEnvelope
  }> {
    const committedIds = new Set(state.committedHumanMessageIds ?? [])
    const committedMessages: EngineMessage[] = []
    const humanInputEnvelopes: TimedWakeEnvelope[] = []
    const newImageRefs: ManagerImageRef[] = []
    let hasNewDirectHumanMessages = false
    const directInputSummaries: PendingReplyInputSummary[] = []
    let currentHumanEnvelope: TimedWakeEnvelope | undefined

    for (const envelope of envelopes) {
      if (!isHumanWake(envelope.wake)) continue
      const newEntries = envelope.wake.messages
        .map((message, index) => ({ message, index }))
        .filter(({ message }) => !committedIds.has(message.platform_message_id))
      if (newEntries.length === 0) continue

      await this.prepareHumanWake(envelope)
      const newMessages = newEntries.map(({ message }) => message)
      if (this.hasDirectHumanInput(envelope.wake, newMessages)) {
        hasNewDirectHumanMessages = true
        directInputSummaries.push(...this.directHumanInputSummaries(envelope.wake, newMessages))
      }
      for (const { message } of newEntries) committedIds.add(message.platform_message_id)
      const projected = projectHumanEnvelope(envelope, newEntries)
      if (projected.voice_reply_context) this.currentVoiceReplyContext = projected.voice_reply_context
      const rendered = { ...createUserMessage(this.renderEnvelope(projected)),
        managerHumanSource: structuredClone(newEntries.map(({ message }) => message)) }
      const projectedTail = this.envelopeTailAnnotations.get(projected)
      if (projectedTail !== undefined && !this.envelopeTailAnnotations.has(envelope)) {
        this.envelopeTailAnnotations.set(envelope, projectedTail)
      }
      committedMessages.push(rendered)
      humanInputEnvelopes.push(projected)
      // 记录本批消息的入站图片引用(轻量引用,见 image-vision.ts 文件头)
      const images = newEntries.flatMap(({ message }) => collectInboundImages(message))
      if (images.length > 0) newImageRefs.push({ message_id: rendered.id, images })
      if (envelope === currentEnvelope) {
        currentHumanEnvelope = projected
      }
    }

    if (committedMessages.length === 0) {
      return { state, humanInputEnvelopes: [], humanMessages: [], messageCount: 0, hasNewDirectHumanMessages: false, directInputSummaries: [] }
    }

    const next: ManagerSessionState = {
      ...state,
      recent: [...state.recent, ...committedMessages],
      committedHumanMessageIds: Array.from(committedIds),
      ...(newImageRefs.length > 0
        ? { imageRefs: [...(state.imageRefs ?? []), ...newImageRefs] }
        : {}),
    }
    await this.deps.store.save(next)
    return {
      state: next,
      humanMessages: committedMessages,
      humanInputEnvelopes,
      messageCount: committedMessages.length,
      hasNewDirectHumanMessages,
      directInputSummaries,
      currentHumanEnvelope,
    }
  }

  private trackHumanResponse(
    envelope: TimedWakeEnvelope,
    callback: ((messageId: string) => Promise<void>) | undefined,
  ): void {
    if (!callback || !isHumanWake(envelope.wake)) return
    const id = envelope.wake.messages.at(-1)?.platform_message_id
    if (id && !this.pendingHumanResponses.has(id)) {
      this.pendingHumanResponses.set(id, { text: this.renderEnvelope(envelope), callback })
    }
  }

  private confirmHumanResponses(messageIds: ReadonlyArray<string>): void {
    for (const id of messageIds) {
      const pending = this.pendingHumanResponses.get(id)
      if (!pending) continue
      this.pendingHumanResponses.delete(id)
      this.notifyHumanInputResponse(pending.callback, id)
    }
  }

  private notifyHumanInputResponse(
    callback: ((lastRespondedMessageId: string) => Promise<void>) | undefined,
    lastRespondedMessageId: string,
  ): void {
    if (!callback) return
    try {
      void callback(lastRespondedMessageId).catch((err) => {
        console.warn('[ManagerLoop] human input response callback failed (ignored):', err instanceof Error ? err.message : String(err))
      })
    } catch (err) {
      console.warn('[ManagerLoop] human input response callback failed (ignored):', err instanceof Error ? err.message : String(err))
    }
  }

  /**
   * 注入人类消息的收尾提交(PR #131 四审重构):mid-episode 注入路径不做 store RMW
   * (与在跑 episode 的收尾 save 并发会互相覆盖——review 真实风险),消息登记在
   * pendingHumanCommit,由本方法在 episode 收尾临界区(loop mutex 内)统一落盘。
   *
   * @param recentReplaced 本 episode 是否以 finalMessages 替换过 recent(成功收尾)。
   *   按它分派每条注入消息:
   *   - 已被 engine drain 消费(不在 mailbox.pending)且 recentReplaced:文本已随
   *     替换进入历史 → 只补记去重键,不重复追加;
   *   - 未被消费且 recentReplaced(成功收尾):**不提交、不 discard、不记键、不回调**,
   *     envelope 原样留在 mailbox——收尾后 hasPendingMailbox 触发自唤醒(#54),下个
   *     episode 按正常路径提交+投喂,消息立即被处理(PR #131 五审:提交了就没有
   *     任何 episode 去回答它,「先提交再留邮箱」则自唤醒被去重键打成空转)。
   *     pendingHumanResponses 保留确认责任，包含它的请求成功响应后触发;
   *   - recentReplaced=false(failed/aborted/throw,finalMessages 已丢弃):先从
   *     mailbox 移除,再正常提交(recent 追加文本+去重键)——消息必须以 recent
   *     形式保留,fail-loud 由 settle 回调补发。
   * 此处只负责历史提交，自动确认由包含输入的请求成功响应触发。调用方必须在 loop mutex 内。
   */
  private async commitPendingHumanInputs(
    recentReplaced: boolean,
    persistedFinalMessages?: ReadonlyArray<EngineMessage>,
  ): Promise<void> {
    if (this.pendingHumanCommit.length === 0) return
    const pending = this.pendingHumanCommit
    this.pendingHumanCommit = []
    let state = await this.deps.store.load(this.deps.key)
    let dirty = false
    for (const envelope of pending) {
      if (recentReplaced && this.mailbox.isPending(envelope)) continue // 留 mailbox 交自唤醒
      if (recentReplaced) {
        // 已被 drain 消费且 recent 已替换:文本已进历史,只补去重键;
        // 带图插话同时补记 imageRefs——drain 消息(query-loop 随机 id)按渲染文本里的
        // platform_message_id 属性定位,图引用补齐后下一 episode 才能重新注入。
        const ids = isHumanWake(envelope.wake)
          ? envelope.wake.messages.map((m) => m.platform_message_id)
          : []
        const merged = new Set([...(state.committedHumanMessageIds ?? []), ...ids])
        const newImageRefs: ManagerImageRef[] = []
        if (persistedFinalMessages && isHumanWake(envelope.wake)) {
          const images = envelope.wake.messages.flatMap((m) => collectInboundImages(m))
          if (images.length > 0) {
            for (const message of envelope.wake.messages) {
              const marker = `id="${message.platform_message_id}"`
              const drainedMessage = persistedFinalMessages.find((m) => {
                if (m.role !== 'user' || !('content' in m) || typeof m.content !== 'string') return false
                return m.content.includes(marker)
              })
              if (drainedMessage) newImageRefs.push({ message_id: drainedMessage.id, images })
            }
          }
        }
        const mergedRefs = newImageRefs.length > 0
          ? [...(state.imageRefs ?? []), ...newImageRefs]
          : state.imageRefs
        state = {
          ...state,
          committedHumanMessageIds: Array.from(merged),
          ...(mergedRefs !== state.imageRefs ? { imageRefs: mergedRefs } : {}),
        }
        dirty = dirty || ids.length > 0 || newImageRefs.length > 0
      } else {
        // 失败收尾(finalMessages 已随失败丢弃,必须以 recent 形式保留;残留 mailbox
        // 的先移除,避免与 settleFailedEpisodeEnvelopes 的 carry 重投重复):正常提交追加。
        this.mailbox.discard(envelope)
        const committed = await this.commitHumanInputs(state, [envelope], envelope)
        if (committed.messageCount > 0) {
          state = committed.state
          dirty = true
        }
      }
    }
    if (dirty) await this.deps.store.save(state)
  }

  private requeueUncommittedEnvelopes(
    envelopes: ReadonlyArray<TimedWakeEnvelope>,
    humanInputsCommitted: boolean,
  ): void {
    for (const envelope of envelopes) {
      if (this.restoredContextEnvelopes.has(envelope)) continue
      if (envelope.activity_context_receipt) continue
      if (envelope.wake.kind === 'workboard_idle_review') continue
      if (humanInputsCommitted && isHumanWake(envelope.wake)) continue
      this.mailbox.push(envelope)
    }
  }

  private async settleFailedEpisodeEnvelopes(
    carriedEnvelopes: ReadonlyArray<TimedWakeEnvelope>,
    envelope: TimedWakeEnvelope | undefined,
    injectedEnvelopes: ReadonlyArray<TimedWakeEnvelope>,
    progress: {
      humanInputsCommitted: boolean
      injectedHumansCommitted: boolean
      executionProtectionBlocked: boolean
    },
  ): Promise<void> {
    this.mailbox.drainActiveProfileEnvelopes()
    this.mailbox.clearContextAdmissions()
    await this.rejectPendingActivityEnvelopes([
      ...carriedEnvelopes,
      ...(envelope ? [envelope] : []),
      ...injectedEnvelopes,
    ])
    const canRequeue = (item: TimedWakeEnvelope): boolean =>
      !progress.executionProtectionBlocked || !item.correlation?.admin_chat_request_ids?.length
    if (progress.executionProtectionBlocked) {
      const refused = [...this.adminChatClaims].filter(([, state]) => state === 'unclaimed').map(([id]) => id)
      if (refused.length > 0) {
        try { await this.deps.onAdminChatWakeProtectionBlocked?.(refused) }
        catch (error) { throw new ExecutionProtectionError(error) }
      }
    }
    this.requeueUncommittedEnvelopes(carriedEnvelopes.filter(canRequeue), progress.humanInputsCommitted)
    if (envelope && canRequeue(envelope)) this.requeueUncommittedEnvelopes([envelope], progress.humanInputsCommitted)
    this.requeueUncommittedEnvelopes(injectedEnvelopes.filter(canRequeue), progress.injectedHumansCommitted)
  }

  private admitActivityEnvelopes(envelopes: ReadonlyArray<TimedWakeEnvelope>): void {
    for (const envelope of envelopes) {
      const receipt = envelope.activity_context_receipt
      if (!receipt) continue
      const key = activityReceiptKey(receipt)
      if (this.admittedActivityReceipts.has(key) || this.rejectedActivityReceipts.has(key)) continue
      this.admittedActivityReceipts.add(key)
      const handleFailure = async (error: unknown): Promise<void> => {
        try {
          await receipt.reject()
        } catch (rejectError) {
          console.warn('[ManagerLoop] activity admission rejection failed:', rejectError)
        }
        console.warn('[ManagerLoop] activity admission acknowledgement failed; durable notification will retry:', error)
      }
      try {
        void receipt.admit().catch(handleFailure)
      } catch (error) {
        void handleFailure(error)
      }
    }
  }

  private async rejectPendingActivityEnvelopes(envelopes: ReadonlyArray<TimedWakeEnvelope>): Promise<void> {
    const seen = new Set<string>()
    for (const envelope of envelopes) {
      const receipt = envelope.activity_context_receipt
      if (!receipt) continue
      const key = activityReceiptKey(receipt)
      if (seen.has(key) || this.admittedActivityReceipts.has(key) || this.rejectedActivityReceipts.has(key)) continue
      seen.add(key)
      try {
        await receipt.reject()
      } catch (error) {
        console.warn('[ManagerLoop] activity admission rejection failed:', error)
      }
      this.rejectedActivityReceipts.add(key)
    }
  }

  private shouldReplayInAttempt(envelope: TimedWakeEnvelope): boolean {
    if (this.restoredContextEnvelopes.has(envelope)) return false
    const receipt = envelope.activity_context_receipt
    return !receipt || !this.admittedActivityReceipts.has(activityReceiptKey(receipt))
  }

  private async settleUnclaimedAdminChatWakes(): Promise<void> {
    if (this.adminChatClaims.size === 0) return
    const unsettled = Array.from(this.adminChatClaims.entries())
      .filter(([, state]) => state === 'unclaimed')
      .map(([id]) => id)
    if (unsettled.length === 0) return
    try {
      await this.deps.onAdminChatWakeConsumed?.(unsettled)
    } catch (error) {
      console.warn('[ManagerLoop] admin chat wake settle failed:', error instanceof Error ? error.message : String(error))
    }
  }

  /** 只结算最终成功 attempt 实际送进 LLM 的任务板系统输入。 */
  private async settleConsumedWorkboardUpdates(
    currentInputEnvelopes: ReadonlyArray<TimedWakeEnvelope>,
    admittedContextEnvelopes: ReadonlyArray<TimedWakeEnvelope>,
  ): Promise<void> {
    if (!this.deps.onWorkboardAdminUpdateConsumed) return
    const revisions = [...new Set([...currentInputEnvelopes, ...admittedContextEnvelopes]
      .flatMap((envelope) => envelope.wake.kind === 'workboard_admin_update' ? [envelope.wake.noticeRevision] : []))]
    if (revisions.length === 0) return
    try {
      await this.deps.onWorkboardAdminUpdateConsumed(revisions)
    } catch (error) {
      console.warn('[ManagerLoop] task-board notice acknowledgement failed:', error instanceof Error ? error.message : String(error))
    }
  }

  private takeSpawnRecheckPrompt(): string | null {
    if (!this.needsSpawnRecheck || this.spawnRecheckInjected) return null
    this.spawnRecheckInjected = true
    this.recordPostSendDecision('recheck_injected')
    return POST_SEND_ACTION_RECHECK_PROMPT
  }

  private recordPostSendDecision(
    state: 'marked' | 'cleared' | 'recheck_injected' | 'recheck_failed_open' | 'unresolved_accepted' | 'unresolved_failed',
  ): void {
    if (state === 'unresolved_accepted' || state === 'unresolved_failed') {
      if (this.spawnRecheckOutcomeRecorded) return
      this.spawnRecheckOutcomeRecorded = true
    }
    const traceId = this.currentTraceId
    if (!traceId) return
    const now = new Date().toISOString()
    this.deps.traceWriter?.appendSpan(traceId, {
      span_id: `post-send-action-${traceId}-${++this.postSendRecheckSequence}`,
      parent_span_id: `root-${traceId}`,
      type: 'decision',
      started_at: now,
      ended_at: now,
      duration_ms: 0,
      status: state === 'unresolved_failed' || state === 'recheck_failed_open' ? 'failed' : 'completed',
      details: { kind: 'post_send_action', state },
    })
  }

  private toolSpanId(episodeId: string, callId: string): string {
    return `tool-${episodeId}-${callId}`
  }

  private llmSpanId(episodeId: string, responseId: string): string {
    return `llm-${episodeId}-${responseId}`
  }

  private observeAdapter(episodeId: string, adapter: LLMAdapter, purpose: 'inference' | 'compaction' | 'delegation_review'): LLMAdapter {
    const writer = this.deps.traceWriter
    const profile = managerToolProfileForWake(this.effectiveWakeForCurrentEpisode())
    const effectivePurpose: import('../core/usage-context.js').HarnessCallPurpose =
      purpose === 'inference' && profile === 'daily_reflection' ? 'daily_reflection' : purpose
    const usageScope: import('../core/usage-context.js').UsageExecutionScope | undefined = adapter.usageScope
      ? {
          ...adapter.usageScope,
          actorKind: 'manager',
          purpose: effectivePurpose,
          managerKey: this.deps.key,
        }
      : undefined
    if (!writer) {
      return usageScope
        ? {
            traceIdentity: adapter.traceIdentity,
            usageScope,
            stream: (params) => adapter.stream(params),
            updateConfig: (config) => adapter.updateConfig(config),
          }
        : adapter
    }
    const mode = this.currentToolFaceState?.mode ?? 'progressive'
    return {
      traceIdentity: adapter.traceIdentity,
      ...(usageScope ? { usageScope } : {}),
      stream: (params) => adapter.stream(params),
      updateConfig: (config) => adapter.updateConfig(config),
      onRequestLifecycle: (event: LLMRequestEvent) => {
        if (this.currentTraceId !== episodeId) return
        if (event.status === 'running') this.observedRequestCount++
        // Stable ID makes start/finish an upsert; response/tool causal spans stay separate.
        writer.appendSpan(episodeId, {
          span_id: `request-${episodeId}-${event.requestId}`,
          parent_span_id: `root-${episodeId}`,
          type: 'rpc_call', status: event.status,
          started_at: new Date(event.startedAtMs).toISOString(),
          ...(event.endedAtMs !== undefined ? {
            ended_at: new Date(event.endedAtMs).toISOString(),
            duration_ms: event.endedAtMs - event.startedAtMs,
          } : {}),
          details: {
            kind: 'llm_request', request_observation_version: 1, purpose,
            request_id: event.requestId, call_id: event.callId, attempt: event.attempt,
            provider_id: event.providerId, model_id: event.model, format: event.format,
            tool_loading_mode: mode, capability_profile: profile,
            visible_tool_count: event.toolCount,
            first_chunk_ms: event.firstChunkMs, chunk_count: event.chunkCount,
            ...(event.usage ? { usage: event.usage } : {}),
            ...(event.failureKind ? { failure_kind: event.failureKind } : {}),
          },
        })
      },
    }
  }

  private recordRequestCoverage(episodeId: string, resumed: boolean): void {
    const now = new Date().toISOString()
    try {
      this.deps.traceWriter?.appendSpan(episodeId, {
        span_id: `request-coverage-${episodeId}`, parent_span_id: `root-${episodeId}`, type: 'decision',
        status: 'completed', started_at: now, ended_at: now, duration_ms: 0,
        details: { kind: 'llm_request_coverage', request_count: this.observedRequestCount, resumed },
      })
    } catch { /* missing coverage must invalidate evaluation, not retry the episode */ }
  }

  private recordLlmResponse(episodeId: string, event: EngineLlmResponseEvent): void {
    const writer = this.deps.traceWriter
    if (!writer || this.currentTraceId !== episodeId || this.tracedLlmResponses.has(event.responseId)) return
    const state = this.currentToolFaceState
    const visible = state?.catalog?.project(state, state.searchTool)
    writer.appendSpan(episodeId, {
      span_id: this.llmSpanId(episodeId, event.responseId),
      parent_span_id: `root-${episodeId}`,
      type: 'llm_call',
      started_at: new Date(event.llmStartedAtMs).toISOString(),
      ended_at: new Date(event.llmStartedAtMs + event.llmCallMs).toISOString(),
      duration_ms: event.llmCallMs,
      status: 'completed',
      details: {
        response_id: event.responseId,
        turn: event.turnNumber,
        stop_reason: event.stopReason,
        ...(state?.catalog && visible ? {
          tool_loading_mode: state.mode,
          capability_profile: state.catalog.profile,
          catalog_revision: state.catalog.catalogRevision,
          authorized_catalog_digest: state.catalog.authorizedCatalogDigest,
          visible_tool_count: visible.length,
          schema_bytes: serializedToolSetBytes(visible),
          loaded_schema_bytes: [...state.loadedNames].reduce((bytes, name) => bytes + serializedToolBytes(state.catalog!.get(name)!), 0),
          search_count: state.searches ?? 0,
          family_load_count: state.familyLoads ?? 0,
          connector_generation: state.externalMcpTools?.[0]?.traceMetadata?.connector_generation,
        } : {}),
        ...(event.usage ? { usage: event.usage } : {}),
        ...(event.diagnostics ? {
          retries: event.diagnostics.retries,
          first_chunk_ms: event.diagnostics.firstChunkMs,
          chunk_count: event.diagnostics.chunkCount,
          ...(event.diagnostics.request ? {
            request_id: event.diagnostics.request.requestId,
            provider_id: event.diagnostics.request.providerId,
            model_id: event.diagnostics.request.model,
            format: event.diagnostics.request.format,
          } : {}),
        } : {}),
      },
    })
    this.tracedLlmResponses.add(event.responseId)
  }

  private recordToolLifecycle(episodeId: string, event: EngineToolLifecycleEvent): void {
    const writer = this.deps.traceWriter
    if (!writer || this.currentTraceId !== episodeId) return
    const spanId = this.toolSpanId(episodeId, event.callId)
    const details = {
      response_id: event.responseId,
      call_id: event.callId,
      tool_use_id: event.toolUseId,
      name: event.name,
      input_summary: summarizeManagerToolInput(event.name, event.input, event.traceMetadata?.mcp_server !== undefined),
      ...(event.type === 'tool_finished' ? {
        output_summary: summarizeSpanOutput(event.output),
        is_error: event.isError,
      } : {}),
      ...(event.traceMetadata ?? {}),
    }

    if (event.type === 'tool_started') {
      if (this.tracedToolStarts.has(event.callId)) return
      writer.appendSpan(episodeId, {
        span_id: spanId,
        parent_span_id: this.llmSpanId(episodeId, event.responseId),
        type: 'tool_call',
        started_at: new Date(event.startedAtMs).toISOString(),
        status: 'running',
        details,
      })
      this.tracedToolStarts.add(event.callId)
      return
    }

    if (this.tracedToolFinishes.has(event.callId)) return
    if (this.tracedToolStarts.has(event.callId)) {
      writer.finishSpan(episodeId, spanId, {
        status: event.isError ? 'failed' : 'completed',
        ended_at: new Date(event.endedAtMs).toISOString(),
        details,
      })
    } else {
      writer.appendSpan(episodeId, {
        span_id: spanId,
        parent_span_id: this.llmSpanId(episodeId, event.responseId),
        type: 'tool_call',
        started_at: new Date(event.startedAtMs).toISOString(),
        ended_at: new Date(event.endedAtMs).toISOString(),
        duration_ms: event.durationMs,
        status: event.isError ? 'failed' : 'completed',
        details,
      })
      this.tracedToolStarts.add(event.callId)
    }
    this.tracedToolFinishes.add(event.callId)
  }

  /** engine onTurn → LLM/lifecycle 补漏与 usage 结算（writer 侧统一脱敏落盘）。 */
  private recordTurnSpans(episodeId: string, event: import('../engine/types.js').EngineTurnEvent): void {
    const writer = this.deps.traceWriter
    if (!writer || this.currentTraceId !== episodeId) return
    this.recordLlmResponse(episodeId, {
      responseId: event.responseId,
      turnNumber: event.turnNumber,
      assistantText: event.assistantText,
      stopReason: event.stopReason,
      toolCallsCount: event.toolCalls.length,
      llmCallMs: event.llmCallMs ?? 0,
      llmStartedAtMs: event.llmStartedAtMs ?? Date.now(),
      ...(event.forcedSummaryAttempt !== undefined ? { forcedSummaryAttempt: event.forcedSummaryAttempt } : {}),
      ...(event.usage ? { usage: event.usage } : {}),
      ...(event.diagnostics ? { diagnostics: event.diagnostics } : {}),
    })
    const usage = event.usage
    if (!this.tracedUsageResponses.has(event.responseId)) {
      this.currentUsage.input_tokens += usage?.inputTokens ?? 0
      this.currentUsage.output_tokens += usage?.outputTokens ?? 0
      for (const [totalKey, usageKey] of [
        ['cache_creation_tokens', 'cacheCreationTokens'], ['cache_read_tokens', 'cacheReadTokens'],
      ] as const) {
        const value = usage?.[usageKey]
        if (value !== undefined && (this.tracedUsageResponses.size === 0 || this.currentUsage[totalKey] !== undefined)) {
          this.currentUsage[totalKey] = (this.currentUsage[totalKey] ?? 0) + value
        } else {
          delete this.currentUsage[totalKey]
        }
      }
      this.tracedUsageResponses.add(event.responseId)
    }
    const llmSpanId = this.llmSpanId(episodeId, event.responseId)
    const llmStarted = event.llmStartedAtMs !== undefined ? new Date(event.llmStartedAtMs).toISOString() : new Date().toISOString()
    for (const toolCall of event.toolCalls) {
      if (this.tracedToolFinishes.has(toolCall.callId)) continue
      const toolStarted = toolCall.startedAtMs !== undefined ? new Date(toolCall.startedAtMs).toISOString() : llmStarted
      const endedAt = toolCall.startedAtMs !== undefined && toolCall.durationMs !== undefined
        ? new Date(toolCall.startedAtMs + toolCall.durationMs).toISOString()
        : undefined
      const details = {
        response_id: event.responseId,
        call_id: toolCall.callId,
        tool_use_id: toolCall.id,
        name: toolCall.name,
        input_summary: summarizeManagerToolInput(toolCall.name, toolCall.input, toolCall.traceMetadata?.mcp_server !== undefined),
        output_summary: summarizeSpanOutput(toolCall.output),
        is_error: toolCall.isError,
        ...(toolCall.traceMetadata ?? {}),
      }
      const spanId = this.toolSpanId(episodeId, toolCall.callId)
      if (this.tracedToolStarts.has(toolCall.callId)) {
        writer.finishSpan(episodeId, spanId, {
          status: toolCall.isError ? 'failed' : 'completed',
          ended_at: endedAt,
          details,
        })
      } else {
        writer.appendSpan(episodeId, {
          span_id: spanId,
          parent_span_id: llmSpanId,
          type: 'tool_call',
          started_at: toolStarted,
          ended_at: endedAt,
          duration_ms: toolCall.durationMs,
          status: toolCall.isError ? 'failed' : 'completed',
          details,
        })
        this.tracedToolStarts.add(toolCall.callId)
      }
      this.tracedToolFinishes.add(toolCall.callId)
    }
  }

  private recordRetryProgress(
    episodeId: string,
    event: Extract<import('../engine/types.js').LiveProgressEvent, { type: 'llm_retry' }>,
  ): void {
    const now = this.deps.now().toISOString()
    this.deps.traceWriter?.appendSpan(episodeId, {
      span_id: `retry-${randomUUID()}`, parent_span_id: `root-${episodeId}`,
      type: 'decision', status: 'completed', started_at: now, ended_at: now,
      details: { kind: 'llm_retry', ...event },
    })
    this.deps.onLlmRetry?.(event)
  }

  /** 共享压缩器 + context_assembly span：只记录计数/耗时/结果，不存摘要全文（§6.5）。 */
  private async applyFoldWithSpan(
    args: ManagerCompactionRequest & {
      readonly episodeId: string
      readonly initialConfigGeneration?: number
      readonly onModelSwapped?: (next: {
        readonly adapter: LLMAdapter
        readonly model: string
        readonly thinking?: import('../engine/llm-adapter-types.js').LLMThinkingConfig
        readonly configGeneration?: number
      }) => void
    },
  ): Promise<ManagerSessionState> {
    const { episodeId, decision } = args
    const writer = this.deps.traceWriter
    const startedAt = new Date().toISOString()
    const retry: CompactionRetryOptions = {
      subscribeConfigChanged: this.deps.onRuntimeConfigApplied,
      configGeneration: this.deps.runtimeConfigAppliedGeneration,
      initialConfigGeneration: args.initialConfigGeneration ?? this.deps.runtimeConfigAppliedGeneration?.(),
      onConfigChanged: async () => {
        const nextGeneration = this.deps.runtimeConfigAppliedGeneration?.()
        const rawAdapter = this.deps.adapter()
        const nextModel = this.deps.model()
        const nextThinking = this.deps.thinking?.()
        args.onModelSwapped?.({
          adapter: rawAdapter,
          model: nextModel,
          ...(this.deps.thinking ? { thinking: nextThinking } : {}),
          ...(nextGeneration !== undefined ? { configGeneration: nextGeneration } : {}),
        })
        return {
          adapter: this.observeAdapter(episodeId, rawAdapter, 'compaction'),
          model: nextModel,
        }
      },
      onRetry: (event) => this.recordRetryProgress(episodeId, {
        type: 'llm_retry',
        retryMode: event.retryMode,
        elapsedMs: event.elapsedMs,
        delayMs: event.delayMs,
        turn: 1,
        attempt: event.attempt,
        maxAttempts: event.maxAttempts,
        source: event.source,
        error: formatError(event.error),
      }),
    }
    try {
      const applied = await this.applyFold({ ...args, adapter: this.observeAdapter(episodeId, args.adapter, 'compaction'), retry })
      if (writer && this.currentTraceId === episodeId) {
        const endedAt = new Date().toISOString()
        writer.appendSpan(episodeId, {
          span_id: `fold-${episodeId}-${this.attemptCounter}-${decision.kind}`,
          parent_span_id: `root-${episodeId}`,
          type: 'context_assembly',
          started_at: startedAt,
          ended_at: endedAt,
          duration_ms: new Date(endedAt).getTime() - new Date(startedAt).getTime(),
          status: 'completed',
          details: {
            kind: decision.kind,
            batches: applied.result.batchesApplied,
            folded: applied.result.consumedMessages,
            keep: applied.result.state.history.length,
            ...(applied.result.prunedToolResults ? { pruned_tool_results: applied.result.prunedToolResults } : {}),
          },
        })
      }
      return applied.state
    } catch (error) {
      if (writer && this.currentTraceId === episodeId) {
        const endedAt = new Date().toISOString()
        const batches = error instanceof CompactionFailedError ? error.batchesApplied : 0
        const folded = error instanceof CompactionFailedError ? error.consumedMessages : 0
        writer.appendSpan(episodeId, {
          span_id: `fold-${episodeId}-${this.attemptCounter}-${decision.kind}`,
          parent_span_id: `root-${episodeId}`,
          type: 'context_assembly',
          started_at: startedAt,
          ended_at: endedAt,
          duration_ms: new Date(endedAt).getTime() - new Date(startedAt).getTime(),
          status: 'failed',
          details: {
            kind: decision.kind,
            batches,
            folded,
            error: error instanceof Error ? error.message : String(error),
          },
        })
      }
      throw error
    }
  }

  /** 每个成功批次立即原子落盘；后续批次失败时，已保存的进展不回滚。 */
  private async applyFold(
    args: ManagerCompactionRequest,
  ): Promise<{ readonly state: ManagerSessionState; readonly result: IncrementalCompactionResult }> {
    let latestState: ManagerSessionState = {
      ...args.state,
      recent: [...args.state.recent, ...args.protectedTail],
    }
    const result = await args.contextManager.compactIncrementally({
      state: toManagerCompactionState(args.state, args.protectedTail),
      profile: {
        ...args.profile,
        protectedMessageIds: new Set(args.protectedTail.filter(isInputMessage).map((message) => message.id)),
        onBatchApplied: async (batch) => {
          const nextState = mergeCompactionMetadata(latestState, batch.state, latestState.foldedCount + batch.consumedMessages)
          await this.deps.store.save(nextState)
          latestState = nextState
          this.flushCheckpoint(nextState, this.resumeCheckpoint?.hasEngineMessages ?? false)
        },
      },
      target: args.target,
      adapter: args.adapter,
      model: args.model,
      ...(args.retry ?? {}),
    })
    if (result.aborted) {
      throw result.cause instanceof Error ? result.cause : new Error('上下文压缩已中止')
    }
    if (result.failedReason !== undefined) {
      throw new CompactionFailedError(result.failedReason, result.cause, result)
    }
    return { state: latestState, result }
  }

  private effectiveWakeForCurrentEpisode(): WakeEvent | undefined {
    return this.currentWakeEvent?.wake ?? this.currentEpisodeEnvelopes[0]?.wake
  }

  private managerSystemPrompt(effectiveWake: WakeEvent | undefined): string {
    const extra = this.deps.promptInputs()
    return assembleManagerSystemPrompt({
      voice: this.isVoiceConversation,
      computerUse: this.deps.toolFace(effectiveWake, this.currentToolFaceState).some(tool => tool.traceMetadata?.computer_use_guidance === true),
      managerKey: this.deps.key,
      isSystemThread: this.deps.isSystemThread,
      isBuiltinDailyReflection: isBuiltinDailyReflectionWake(effectiveWake),
      isGroup: extra.isGroup ?? false,
      requestAuthorization: this.requestAuthorizationForWake(effectiveWake),
      dialogProfile: extra.dialogProfile,
      adminPersonality: extra.adminPersonality,
      locale: extra.locale,
    })
  }

  private requestAuthorizationForWake(wake: WakeEvent | undefined): 'shared' | 'request' | undefined {
    const extra = this.deps.promptInputs()
    if (!extra.isGroup || this.deps.isSystemThread || wake?.kind === 'schedule' || this.currentToolProfile !== 'normal') return undefined
    return extra.requestAuthorization ?? 'shared'
  }

  private renderManagerGuidance(name: GuidanceName): string {
    return renderGuidance('manager', name, { requestAware: this.requestAuthorizationForWake(this.effectiveWakeForCurrentEpisode()) !== undefined })
  }

  private provideAutomaticGuidance(
    envelopes: ReadonlyArray<TimedWakeEnvelope>,
    messages = this.guidanceMessages(),
  ): string[] {
    if (this.currentToolProfile !== 'normal') return []
    const texts: string[] = []
    for (const { wake } of envelopes) {
      const name = automaticGuidanceForWake(wake)
      if (!name) continue
      const text = this.renderManagerGuidance(name)
      if (!texts.includes(text) && !messages.some(message => hasFullGuidance(message, text))) texts.push(text)
    }
    return texts
  }

  private transientPromptCounts(): Map<string, number> {
    const counts = new Map<string, number>()
    for (const item of [...this.currentEpisodeEnvelopes, ...(this.currentEpisodeInjected ?? [])]) {
      const prompt = transientSystemPromptForWake(item.wake)
      if (prompt) counts.set(prompt, (counts.get(prompt) ?? 0) + 1)
    }
    return counts
  }

  private humanSourcesForReview() {
    return [...this.currentEpisodeEnvelopes, ...(this.currentEpisodeInjected ?? [])].flatMap(envelope =>
      isHumanWake(envelope.wake) ? [{ text: this.renderEnvelope(envelope), messages: envelope.wake.messages }] : [])
  }

  private createEpisodeDelegationReview(episodeId: string): DelegationReviewGate {
    return this.delegationCoordinator().gateForSession({
      key: this.deps.key,
      episodeId,
      sources: () => this.humanSourcesForReview(),
      onPendingSpawnSubmitted: () => this.clearPendingSpawnRecheck(),
      captureWorkerContext: () => this.currentToolFaceState?.authorizationContext?.workerContext(),
    })
  }

  /** 跑一次 runEngine(可能是首次尝试,也可能是 max_tokens 兜底的重试)。
   *  adapter/model 由调用方(runEpisodeBody)按本次 episode 的快照传入,不在此处重新解析。 */
  private async runAttempt(
    episodeId: string,
    state: ManagerSessionState,
    tailMessages: ReadonlyArray<EngineMessage>,
    adapter: LLMAdapter,
    model: string,
    overrides?: {
      readonly initialMessages?: ReadonlyArray<EngineMessage>
      readonly contextEnvelopes?: ReadonlyArray<TimedWakeEnvelope>
      /** 本 episode 的槽位思考强度快照（与 adapter/model 同点解析，episode 内固定） */
      readonly thinking?: import('../engine/llm-adapter-types.js').LLMThinkingConfig
      /** 本 episode 的模型上下文窗口快照（同上） */
      readonly contextWindowTokens?: number
      /** 跨主 attempt 与 post-send continuation 共享的派工复核门。 */
      readonly delegationReview?: DelegationReviewGate
      readonly initialConfigGeneration?: number
      readonly onModelSwapped?: (next: {
        readonly adapter: LLMAdapter
        readonly model: string
        readonly thinking?: import('../engine/llm-adapter-types.js').LLMThinkingConfig
        readonly configGeneration?: number
      }) => void
    },
  ): Promise<{
    readonly result: EngineResult
    readonly hasSummaryMarker: boolean
    readonly state: ManagerSessionState
    readonly executedMessages: ReadonlyArray<EngineMessage>
    readonly admittedContextEnvelopes: ReadonlyArray<TimedWakeEnvelope>
  }> {
    this.attemptCounter += 1
    let currentRawAdapter = adapter
    let dailyReflectionReminderSent = false
    let lastRemindedPendingReplyEpoch: number | 'legacy' | undefined = undefined
    let compactionSpanId: string | undefined
    let compactionStartedAt = 0
    let hasSummaryMarker = state.rollingSummary !== undefined
    const initialMessages: EngineMessage[] = overrides?.initialMessages
      ? [...overrides.initialMessages]
      : hasSummaryMarker
        ? [createUserMessage(formatCompactionSummaryMessage({
            prefix: SUMMARY_MESSAGE_PREFIX,
            summary: state.rollingSummary!,
            foldedThroughTimestamp: state.foldedThroughTimestamp,
            keyDirectiveExcerpts: state.recentHumanExcerpts,
            summaryRecallHint: MANAGER_SUMMARY_RECALL_HINT,
          })), ...tailMessages]
        : [...tailMessages]
    let initialContextEnvelopes = [...(overrides?.contextEnvelopes ?? [])]
    const admittedContextEnvelopes: TimedWakeEnvelope[] = []
    let responseHumanInputs: string[] = []

    const effectiveWake = this.effectiveWakeForCurrentEpisode()
    const isBuiltinDailyReflection = isBuiltinDailyReflectionWake(effectiveWake)
    const systemPrompt = (): string => this.managerSystemPrompt(this.effectiveWakeForCurrentEpisode()) + (this.voiceOutput?.notes() ?? '')
    const readOnlyTools = new Map<string, boolean>()
    const tools = (): ReadonlyArray<ToolDefinition> => {
      const face = this.deps.toolFace(this.effectiveWakeForCurrentEpisode(), this.currentToolFaceState)
      for (const tool of face) readOnlyTools.set(tool.name, tool.isReadOnly)
      return face
    }
    const humanSources = () => this.humanSourcesForReview()
    const messagesRef = { current: initialMessages as ReadonlyArray<EngineMessage> }
    this.guidanceMessages = () => messagesRef.current
    const initialIds = new Set(initialMessages.map((message) => message.id))
    const originalDurableIds = new Set(state.recent.map((message) => message.id))
    const executedMessages = new Map<string, EngineMessage>()
    const captureExecuted = (): void => {
      for (const message of messagesRef.current) {
        if (!initialIds.has(message.id)) executedMessages.set(message.id, message)
      }
    }
    const durableMessage = (message: EngineMessage): EngineMessage => {
      if (message.role === 'user' && 'content' in message && Array.isArray(message.content)) {
        const original = state.recent.find((item) => item.id === message.id)
        if (original) return { ...original, ...(message.managerHumanSource ? { managerHumanSource: message.managerHumanSource } : {}) }
        const first = message.content[0]
        if (first?.type === 'text') return { ...message, content: first.text }
      }
      return message
    }

    const checkpoint = (): void => {
      if (this.checkpointError) throw this.checkpointError
      const originals = new Map(state.recent.map((message) => [message.id, message]))
      const recent = attachManagerHumanSources(messagesRef.current.slice(hasSummaryMarker ? 1 : 0), humanSources()).map((message) => {
        if (message.role !== 'user' || !('content' in message) || !Array.isArray(message.content)) return message
        const original = originals.get(message.id)
        if (original) return { ...original, ...(message.managerHumanSource ? { managerHumanSource: message.managerHumanSource } : {}) }
        const first = message.content[0]
        return first?.type === 'text' ? { ...message, content: first.text } : message
      })
      if (this.resumeCheckpoint) {
        const transientIds = new Set(this.resumeCheckpoint.transientMessageIds)
        const remaining = this.transientPromptCounts()
        for (const message of recent.filter((item) => !originalDurableIds.has(item.id))) {
          if (
            'content' in message
            && typeof message.content === 'string'
            && (remaining.get(message.content) ?? 0) > 0
          ) {
            transientIds.add(message.id)
            remaining.set(message.content, remaining.get(message.content)! - 1)
          }
        }
        const firstInput = recent.find((message) => isInputMessage(message)
          && !originalDurableIds.has(message.id) && !transientIds.has(message.id))
        this.resumeCheckpoint = { ...this.resumeCheckpoint, transientMessageIds: [...transientIds],
          protectedTailMessageId: this.resumeCheckpoint.protectedTailMessageId ?? firstInput?.id }
      }
      // 工具结果图像只存在于 LLM 请求投影：回合中 checkpoint 落盘同样剥离
      // （read_image 之后每次 LLM 调用都会走到，PR #259 review 真实风险修复）。
      this.flushCheckpoint({ ...state, recent: stripToolResultImages(recent) })
    }

    const groupImages = this.deps.promptInputs().isGroup === true
      ? new GroupInboundImageProjection(!this.deps.imagesOnDemand?.() && (this.deps.supportsVision?.() ?? false))
      : undefined
    const inferenceAdapter = (current: LLMAdapter): LLMAdapter => {
      const observed = this.observeAdapter(episodeId, current, 'inference')
      const imageRefs = () => this.resumeCheckpoint?.state.imageRefs ?? state.imageRefs ?? []
      return {
        traceIdentity: observed.traceIdentity,
        onRequestLifecycle: observed.onRequestLifecycle?.bind(observed),
        updateConfig: (config) => observed.updateConfig(config),
        async *stream(params) {
          const projected = groupImages ? await groupImages.project(params.messages, imageRefs()) : params.messages
          const messages = projected.map(message => {
            if (message.role !== 'user' || !('content' in message)) return message
            const { managerHumanSource: _source, ...visible } = message
            return visible
          })
          yield* observed.stream({ ...params, messages })
        },
      }
    }

    const reviewTools = overrides?.delegationReview ?? this.createEpisodeDelegationReview(episodeId)
    const options: EngineOptions = {
      assertExecutionProtectionReady: this.deps.assertExecutionProtectionReady,
      ...(isBuiltinDailyReflection ? {} : { prepareToolBatch: (context: import('../engine/types.js').ToolBatchContext) =>
        reviewTools({
          ...context,
          adapter: currentRawAdapter,
          onConfigChanged: async () => ({
            adapter: this.deps.adapter(),
            model: this.deps.model(),
            ...(this.deps.thinking ? { thinking: this.deps.thinking() } : {}),
          }),
        }) }),
      supportsVision: this.deps.supportsVision?.() ?? false,
      systemPrompt,
      tools,
      prepareTools: () => this.deps.prepareTools?.(this.effectiveWakeForCurrentEpisode()) ?? Promise.resolve(),
      createTextConsumer: this.voiceOutput ? () => this.voiceOutput!.consumer() : undefined,
      model,
      llmPriority: () => (this.episodeHasDirectHumanInput || this.deps.hasPendingReply()) ? 'high' : 'low',
      maxTurns: this.deps.maxTurns,
      ...(overrides?.contextWindowTokens !== undefined ? { contextWindowTokens: overrides.contextWindowTokens } : {}),
      ...(overrides?.thinking !== undefined ? { thinking: overrides.thinking } : {}),
      onCompactionStart: () => {
        compactionSpanId = `fold-${randomUUID()}`
        compactionStartedAt = Date.now()
      },
      onCompactionEnd: (info) => {
        this.deps.traceWriter?.appendSpan(episodeId, {
          span_id: compactionSpanId!, parent_span_id: `root-${episodeId}`,
          type: 'context_assembly', status: info.failedReason ? 'failed' : 'completed',
          started_at: new Date(compactionStartedAt).toISOString(),
          ended_at: new Date().toISOString(), duration_ms: Date.now() - compactionStartedAt,
          details: { kind: 'turn_compaction', ...info },
        })
      },
      disableCompaction: false,
      prepareCompaction: (messages, fixedTokens, currentAdapter) => {
        // turn 间隙的邮箱注入先于下一次 messagesRef 刷新；按实际待压缩消息登记临时 ID。
        messagesRef.current = messages
        captureExecuted()
        checkpoint()
        const raw = messages.slice(hasSummaryMarker ? 1 : 0)
        const protectedId = this.resumeCheckpoint?.protectedTailMessageId
        const protectedStart = protectedId ? raw.findIndex((message) => message.id === protectedId) : -1
        // 原文保护只作用于输入；输入之间和之后的完整工具组由共享 Engine 原位压缩。
        // 当前场景必需的完整流程沿用控制上下文保护；不登记到临时删除集合。
        const requiredGuidance = this.provideAutomaticGuidance([
          ...this.currentEpisodeEnvelopes, ...(this.currentEpisodeInjected ?? []),
        ], [])
        const immutableMessageIds = new Set(this.resumeCheckpoint?.transientMessageIds)
        for (const text of requiredGuidance) {
          const message = raw.find(message => hasFullGuidance(message, text))
          if (message) immutableMessageIds.add(message.id)
        }
        const protectedMessageIds = new Set(raw.filter((message, index) => isInputMessage(message)
          && ((protectedStart >= 0 && index >= protectedStart) || !originalDurableIds.has(message.id)))
          .map((message) => message.id))
        return {
          state: {
            protectedHead: [],
            previousSummary: state.rollingSummary,
            ...(state.recentHumanExcerpts ? { keyDirectiveExcerpts: state.recentHumanExcerpts } : {}),
            ...(state.foldedThroughTimestamp !== undefined ? { foldedThroughTimestamp: state.foldedThroughTimestamp } : {}),
            history: raw,
            protectedTail: [],
          },
          adapter: this.observeAdapter(episodeId, currentAdapter, 'compaction'),
          wrapAdapter: (nextAdapter) => this.observeAdapter(episodeId, nextAdapter, 'compaction'),
          profile: createManagerCompactionProfile({
            preferredKeepRecent: this.deps.policy.keepRecent,
            mainRequestFixedTokens: fixedTokens,
            protectedMessageIds,
            immutableMessageIds,
            onBatchApplied: async (batch) => {
              const recent = attachManagerHumanSources([...batch.state.history, ...batch.state.protectedTail], humanSources()).map(durableMessage)
              const next = mergeCompactionMetadata({
                ...state,
                committedHumanMessageIds: this.resumeCheckpoint?.state.committedHumanMessageIds ?? state.committedHumanMessageIds,
                imageRefs: this.resumeCheckpoint?.state.imageRefs ?? state.imageRefs,
              }, { ...batch.state, history: recent, protectedTail: [] }, state.foldedCount + batch.consumedMessages)
              // 压缩落盘（state.json）同样剥离工具结果图像（PR #259 review 真实风险修复）。
              await this.deps.store.save({ ...next, recent: stripToolResultImages(recent).filter((message) =>
                !this.resumeCheckpoint?.transientMessageIds.includes(message.id)) })
              for (const item of [...this.currentEpisodeEnvelopes, ...(this.currentEpisodeInjected ?? [])]) {
                if (isHumanWake(item.wake) || transientSystemPromptForWake(item.wake)) continue
                const text = this.renderEnvelope(item)
                const message = recent.find((candidate) => candidate.role === 'user'
                  && (!originalDurableIds.has(candidate.id) || candidate.id === this.persistedEventMessages.get(item))
                  && 'content' in candidate && candidate.content === text)
                if (message) this.persistedEventMessages.set(item, message.id)
              }
              state = next
              hasSummaryMarker = state.rollingSummary !== undefined
              messagesRef.current = batch.messages
              checkpoint()
            },
          }),
        }
      },
      humanMessageQueue: this.mailbox,
      hasPendingExternalInputs: () => this.mailbox.hasPending,
      messagesRef,
      onBeforeLlmCall: async tools => {
        await this.deps.observeTools?.(this.deps.key, episodeId, tools)
        checkpoint()
        if (this.currentToolProfile === 'daily_reflection' && this.resumeCheckpoint) {
          await this.deps.dailyReflection?.acknowledgePages(this.resumeCheckpoint.tools)
        }
        // 捕获本次请求，响应期间进入 mailbox 的消息不能被旧请求确认。
        const recent = this.resumeCheckpoint?.state.recent ?? []
        responseHumanInputs = [...this.pendingHumanResponses]
          .filter(([, pending]) => recent.some((message) => 'content' in message && message.content === pending.text))
          .map(([id]) => id)
        const envelopes = [
          ...initialContextEnvelopes,
          ...this.mailbox.takeContextAdmissionEnvelopes(),
        ]
        initialContextEnvelopes = []
        admittedContextEnvelopes.push(...envelopes)
        if (envelopes.some((envelope) => envelope.activity_context_receipt)) {
          this.admitActivityEnvelopes(envelopes)
        }
      },
      // engine 的 forced_summary 兜底(silent end_turn → 注入"你还没向人类发过内容"追问,
      // 最多 3 次)原本是 v2 worker loop 的机制:那条路径用 outbound buffer 跟踪"这轮
      // 有没有发过",engine 照着它的判定兜底。manager 没有那套 buffer,早期不传等于恒等于
      // "没发过"——现网实证 manager 已经 send_message 回过话仍被连追三次,逼出重复发言
      // (PR #62 因此关闭)。
      // 2026-09-08 的待回复义务补上了等价的会话级跟踪:只有成功 send_message 才清义务。
      // 所以现在按"本 episode 含直接人类输入 + 义务未清除"恢复 silent end_turn 追问:
      // 人类消息不能静默收口;纯 worker 事件/自省/scheduled 仍是正常完成态,PR #62 的
      // 重复回复也不会回来(成功发送已清义务)。当前工具面没有 send_message 时追问无法
      // 执行;语音会话的回复出口是 <voice_reply>,也不该被要求调用 send_message。
      suppressForcedSummary: () => !(this.episodeHasDirectHumanInput && this.deps.hasPendingReply()
        && !this.isVoiceConversation && tools().some((tool) => tool.name === 'send_message')),
      unavailableToolResult: (name) => {
        const output = this.currentToolFaceState?.catalog?.missingToolOutput(name) ?? 'TOOL_UNAVAILABLE'
        return { output, isError: true, traceMetadata: { tool_error_code: output.split(':')[0] } }
      },
      onAssistantTextPreempted: ({ assistantText, turnNumber }) => {
        if (isBuiltinDailyReflection) return
        if (this.isVoiceConversation && (this.voiceOutput?.committed || !this.voiceReplyContext)) return
        if (!this.deps.hasPendingReply()) return
        const excerpt = assistantText.trim().slice(0, 500)
        if (!excerpt) return
        this.preemptedAssistantText = {
          excerpt,
          turnNumber,
          deliveryCount: this.currentSessionDeliveryCount,
        }
      },
      assistantTextEndTurnHandler: async ({ preempted }) => {
        if (isBuiltinDailyReflection) {
          if (dailyReflectionReminderSent) return { kind: 'complete' as const }
          dailyReflectionReminderSent = true
          return { kind: 'inject' as const, text: DAILY_REFLECTION_ASSISTANT_TEXT_END_TURN_REMINDER }
        }
        if (this.isVoiceConversation && (this.voiceOutput?.committed || !this.voiceReplyContext)) return { kind: 'complete' as const }
        if (!this.deps.hasPendingReply()) return { kind: 'complete' as const }
        const obligation = this.deps.getPendingReply?.()
        const epochKey: number | 'legacy' = obligation ? obligation.epoch : 'legacy'
        if (lastRemindedPendingReplyEpoch === epochKey) return { kind: 'complete' as const }
        const draft = this.preemptedAssistantText && this.preemptedAssistantText.deliveryCount === this.currentSessionDeliveryCount
          ? this.preemptedAssistantText
          : undefined
        lastRemindedPendingReplyEpoch = epochKey
        this.preemptedAssistantText = undefined
        if (this.isVoiceConversation) {
          return { kind: 'inject' as const, text: VOICE_ASSISTANT_TEXT_END_TURN_REMINDER }
        }
        const baseReminder = this.currentSessionDeliveryCount === 0
          ? ASSISTANT_TEXT_ZERO_DELIVERY_REMINDER
          : ASSISTANT_TEXT_END_TURN_REMINDER
        if (!obligation?.inputs.length && !draft) {
          return { kind: 'inject' as const, text: baseReminder }
        }
        const sections = [baseReminder]
        if (preempted && draft) {
          sections.push(`注意：你在第 ${draft.turnNumber} 轮直接输出过纯文本回复，但在调用 send_message 前被并发事件打断；人类尚未收到该段内容。`)
        }
        if (obligation?.inputs.length) {
          sections.push([
            '当前待回复的人类消息摘要：',
            ...obligation.inputs.map((item) => `- [${item.timestamp}] ${item.sender}: ${item.preview}`),
          ].join('\n'))
        }
        if (draft) {
          sections.push(`被并发事件打断、尚未经 send_message 发出的纯文本草稿（来自第 ${draft.turnNumber} 轮）：\n${draft.excerpt}`)
        }
        return { kind: 'inject' as const, text: sections.join('\n\n') }
      },
      endTurnGate: async () => this.takeSpawnRecheckPrompt(),
      // P6-A §6.4：response/lifecycle 钩子即时投影，onTurn 负责补漏与 usage 结算；
      // 三者都只观察共享 Engine，不复制执行语义或新增第二个 query loop。
      onLlmResponse: (event) => {
        this.confirmHumanResponses(responseHumanInputs)
        responseHumanInputs = []
        this.recordLlmResponse(episodeId, event)
        if (this.resumeCheckpoint) {
          this.resumeCheckpoint = { ...this.resumeCheckpoint, responses: [...this.resumeCheckpoint.responses, event] }
          this.flushObservedCheckpoint()
        }
      },
      onTurn: (event) => {
        captureExecuted()
        this.recordTurnSpans(episodeId, event)
        if (this.resumeCheckpoint) {
          this.resumeCheckpoint = { ...this.resumeCheckpoint, turns: [...this.resumeCheckpoint.turns, event], pendingToolCallIds: [] }
        }
        checkpoint()
      },
      onToolLifecycle: (event) => {
        this.recordToolLifecycle(episodeId, event)
        if (event.type === 'tool_finished') {
          this.deps.onToolFinished?.(event, readOnlyTools.get(event.name) === true)
        }
        if (this.resumeCheckpoint) {
          const tools = new Map(this.resumeCheckpoint.tools.map((item) => [item.callId, item]))
          tools.set(event.callId, event)
          const pendingToolCallIds = new Set(this.resumeCheckpoint.pendingToolCallIds)
          pendingToolCallIds.add(event.callId)
          this.resumeCheckpoint = { ...this.resumeCheckpoint, tools: [...tools.values()], pendingToolCallIds: [...pendingToolCallIds] }
          this.flushObservedCheckpoint()
        }
      },
      onLiveProgress: (event) => {
        if (event.type !== 'llm_retry') return
        this.recordRetryProgress(episodeId, event)
      },
      // LLM 重试期间配置热切换（spec 2026-08-30-llm-retry-config-hotreload）：
      // onRuntimeConfigApplied 在 agentConfig 原子替换完成后触发 → 唤醒重试 sleep；
      // configGeneration + initialConfigGeneration 消费 sleep 窗口之外落地的变更。
      // onConfigChanged 现解析 powerful slot 后下一次 attempt 换新 adapter/model。
      subscribeConfigChanged: this.deps.onRuntimeConfigApplied,
      configGeneration: this.deps.runtimeConfigAppliedGeneration,
      initialConfigGeneration: overrides?.initialConfigGeneration ?? this.deps.runtimeConfigAppliedGeneration?.(),
      onConfigChanged: async () => {
        const nextGeneration = this.deps.runtimeConfigAppliedGeneration?.()
        const rawAdapter = this.deps.adapter()
        currentRawAdapter = rawAdapter
        const nextModel = this.deps.model()
        const nextThinking = this.deps.thinking?.()
        overrides?.onModelSwapped?.({
          adapter: rawAdapter,
          model: nextModel,
          ...(this.deps.thinking ? { thinking: nextThinking } : {}),
          ...(nextGeneration !== undefined ? { configGeneration: nextGeneration } : {}),
        })
        return {
          adapter: inferenceAdapter(rawAdapter),
          model: nextModel,
          // thinking 是 per-model 字段，随 model 一并替换；manager 不发 max_tokens。
          ...(this.deps.thinking ? { thinking: nextThinking } : {}),
        }
      },
    }

    const result = await runEngine({
      prompt: '', // 被忽略:initialMessages 非空时 runEngine 不使用 prompt(见 query-loop.ts)
      adapter: inferenceAdapter(adapter),
      options,
      initialMessages,
    })
    captureExecuted()
    return { result, state, executedMessages: [...executedMessages.values()], hasSummaryMarker,
      admittedContextEnvelopes }
  }

}

// --- Helpers ---

function activityReceiptKey(receipt: ActivityContextAdmissionReceipt): string {
  return `${receipt.notification_id}\u0000${receipt.activity_through}`
}

function summarizeManagerToolInput(name: string, input: Record<string, unknown>, isExternalMcp: boolean): string {
  if (name === 'search_tools') return JSON.stringify(toolSearchQueryStats(input.query))
  if (isExternalMcp) return JSON.stringify({ argument_count: Object.keys(input).length })
  return summarizeSpanInput(input)
}

export function managerToolProfileForWake(wake: WakeEvent | undefined): ManagerToolProfile {
  if (wake?.kind === 'worker_event' && wake.dailyReflection) return 'daily_reflection'
  return managerToolProfileForSchedule(wake?.kind === 'schedule' ? wake : undefined)
}

function isBuiltinDailyReflectionWake(wake: WakeEvent | undefined): boolean {
  return managerToolProfileForWake(wake) === 'daily_reflection'
}

/** trigger 摘要截断（span 摘要见 span-summary.ts；完整脱敏由 writer 侧 redactSecrets 负责）。 */
function truncateForTrace(text: string, max = 300): string {
  return text.length > max ? text.slice(0, max) + '…' : text
}

/**
 * 唤醒事件 → trace trigger（脱敏摘要；不复制完整人类正文/terminal output/tool secret）。
 * `mergedCount` 是本次 episode 合并的 envelope 总数（首个/合并 envelope 触发时传入）。
 */
export function managerTriggerFromWake(envelope: TimedWakeEnvelope | undefined, mergedCount: number): ManagerEpisodeTrigger {
  const mergedNote = mergedCount > 1 ? `（合并 ${mergedCount} 个唤醒）` : ''
  const wake = envelope?.wake
  if (!wake) return { type: 'human_message', summary: `mailbox 残留自唤醒${mergedNote}` }
  switch (wake.kind) {
    case 'human_messages': {
      const excerpt = firstMessageExcerpt(wake.messages)
      return {
        type: 'human_message',
        summary: `人类消息 x${wake.messages.length}${excerpt ? `：${excerpt}` : ''}${mergedNote}`,
        source: wake.friend ? `friend:${wake.friend.id}` : undefined,
      }
    }
    case 'attention_flush': {
      const excerpt = firstMessageExcerpt(wake.messages)
      return {
        type: 'attention_flush',
        summary: `群聊注意力放行 x${wake.messages.length}${excerpt ? `：${excerpt}` : ''}${mergedNote}`,
      }
    }
    case 'schedule':
      return {
        type: 'schedule',
        summary: `定时任务:${wake.title}${mergedNote}`,
        source: `schedule:${wake.scheduleId}:${wake.triggerId}`,
        schedule: {
          schedule_id: wake.scheduleId,
          trigger_id: wake.triggerId,
          target_session: wake.targetSession,
          ...(wake.taskType ? { task_type: wake.taskType } : {}),
          ...(wake.isBuiltin !== undefined ? { is_builtin: wake.isBuiltin } : {}),
        },
      }
    case 'workboard_admin_update':
      return { type: 'system', summary: `管理员更新任务板${mergedNote}` }
    case 'workboard_idle_review':
      return { type: 'system', summary: `任务板空闲自省${mergedNote}` }
    case 'worker_event': {
      const quiet = wake.event.kind === 'activity_available' && wake.event.detail?.quiet_supervision === true
        ? '·冷场监督'
        : ''
      return {
        type: 'worker_event',
        summary: `worker 事件:${wake.event.kind}${quiet} (${wake.event.worker_id})${mergedNote}`,
        source: `worker:${wake.event.worker_id}`,
      }
    }
    case 'voice_delivery':
      return { type: 'system', summary: `语音结果投递${mergedNote}` }
    case 'voice_management':
      return { type: 'system', summary: `语音登记结果${mergedNote}` }
    case 'permission_update':
      return { type: 'system', summary: `原主体权限更新${mergedNote}` }
    case 'media_notification':
      return { type: 'worker_event', summary: `媒体下载完成${mergedNote}` }
    case 'delegation_review_result': {
      const outcomeLabels: Record<DelegationReviewWakePayload['outcome'], string> = {
        failed_open: '派工复核失败（已放行）',
        dispatch_failed: '派工复核通过但派发失败',
        revise: '派工复核要求修订',
        uncertain: '派工复核发现歧义',
        gate_closed: '派工复核熔断关闸',
        interrupted_by_restart: '后台派工因重启中断',
      }
      return {
        type: 'system',
        source: `delegation_review:${wake.payload.reviewId}`,
        summary: `${outcomeLabels[wake.payload.outcome]}${mergedNote}`,
      }
    }
    default: {
      const exhaustive: never = wake
      return { type: 'human_message', summary: `未知唤醒 ${String((exhaustive as { kind?: string }).kind)}${mergedNote}` }
    }
  }
}

function firstMessageExcerpt(messages: ReadonlyArray<ChannelMessage>): string | undefined {
  const text = messages.find((message) => message.content.text?.trim())?.content.text
  return text ? truncateForTrace(text.replace(/\s+/g, ' ').trim(), 80) : undefined
}

/**
 * "跟人说话"的工具名集合(`EpisodeResult.repliedToHuman` 的判据)。
 *
 * 三个成员都是 crab-messaging 的**投递类**工具,共同点是"这次调用的直接结果是某个人类
 * 看到一条新消息"——这正是群聊注意力退避要问的问题(`AttentionScheduler.reportResult`)。
 *
 * - `send_message` —— 本会话(以及跨 session)的正常回话,最主要的一条;
 * - `send_private_message` —— 群里被问、转私聊回答是真实模式,只认 `send_message` 会把
 *   它错报成"沉默",退避因此错误地×5;
 * - `send_master_private` —— 系统线程的 reach_master,同样是一句人类会看到的话。
 * - `send_daily_reflection_summary` —— builtin 每日反思固定投递到 Admin Web 系统任务线程。
 *
 * **不在集合里的**:`get_history` / `get_message` / `lookup_friend` 等只读工具(没人被打扰)、
 * `spawn_worker` / `send_to_worker` 等编排工具(v3 下 worker 不直接跟人类说话,派活本身
 * 人类看不到)、以及记忆/info 工具。名字用**裸名**,与 manager 工具面一致
 * (`tools/tool-face.ts` 的 messaging 工具不带 `mcp__` 前缀,只有 crab-memory 带)。
 */
export const HUMAN_REPLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  'send_message',
  'send_private_message',
  'send_master_private',
  'send_daily_reflection_summary',
])

/** 扫 `finalMessages` 里的 assistant tool_use 块,判断本 episode 有没有跟人说话。 */
function detectRepliedToHuman(finalMessages: ReadonlyArray<EngineMessage>): boolean {
  for (const msg of finalMessages) {
    if (msg.role !== 'assistant') continue
    for (const block of msg.content) {
      if (block.type === 'tool_use' && HUMAN_REPLY_TOOL_NAMES.has(block.name)) return true
    }
  }
  return false
}

/**
 * `send_message` has delivery semantics that are narrower than the generic "replied" signal.
 * Pair each assistant tool_use with its following tool result so a failed call, or a successful
 * call to another session, cannot consume a worker's periodic-report responsibility.
 */
function successfulSendMessageTargetsOf(
  finalMessages: ReadonlyArray<EngineMessage>,
): Array<{ readonly channel_id: string; readonly session_id: string }> {
  const pending = new Map<string, { readonly channel_id: string; readonly session_id: string }>()
  const targets: Array<{ readonly channel_id: string; readonly session_id: string }> = []
  for (const message of finalMessages) {
    if (message.role === 'assistant') {
      for (const block of message.content) {
        if (block.type !== 'tool_use' || block.name !== 'send_message') continue
        const channelId = block.input.channel_id
        const sessionId = block.input.session_id
        if (typeof channelId === 'string' && typeof sessionId === 'string') {
          pending.set(block.id, { channel_id: channelId, session_id: sessionId })
        }
      }
      continue
    }
    if (!('toolResults' in message)) continue
    for (const result of message.toolResults) {
      const target = pending.get(result.tool_use_id)
      pending.delete(result.tool_use_id)
      if (target && !result.is_error) targets.push(target)
    }
  }
  return targets
}

/** Manager-only mailbox: envelopes remain authoritative; the engine receives deterministic text. */
class TimedWakeMailbox implements HumanMessageQueueLike {
  constructor(
    private readonly render: (envelope: TimedWakeEnvelope) => string,
    private readonly guidance: (envelopes: ReadonlyArray<TimedWakeEnvelope>) => string[],
    private readonly onDrain: (envelopes: ReadonlyArray<TimedWakeEnvelope>) => void,
  ) {}

  private pending: TimedWakeEnvelope[] = []
  private activeProfile: ManagerToolProfile | undefined
  private contextAdmissionEnvelopes: TimedWakeEnvelope[] = []
  /** 非 null 时记录此后 drainPending() 拿走的 envelope(复核 continuation 失败还原用,见 runEpisodeBody)。 */
  private drainCapture: TimedWakeEnvelope[] | null = null
  private barrierResolve: (() => void) | null = null
  private barrierTimer: ReturnType<typeof setTimeout> | null = null
  /**
   * 插话带图的视觉注入开关。runEpisodeBody 每个 episode 与 supportsVision 解析同点设置;
   * drainPending 是同步签名,本地图 readFileSync 注入(毫秒级);远程 URL(微信 CDN)在
   * enqueue 时异步预取(fire-and-forget,enqueue 与 drain 之间隔着工具执行,通常已就绪),
   * 未就绪/失败的插话保留文本标记原样——不改写,下一 episode 由 imageRefs 重新 fetch
   * 注入(marker 精确匹配不被破坏)。
   */
  private visionEnabled = false
  /** 远程图预取结果,按 envelope 引用挂 WeakMap(重投/GC 自动清理)。 */
  private imagePrefetch = new WeakMap<TimedWakeEnvelope, Map<string, ImageBlock | 'failed'>>()

  setVisionEnabled(enabled: boolean): void {
    this.visionEnabled = enabled
  }

  /** 对插话 envelope 的远程图片发起预取(fire-and-forget;仅 visionEnabled 时有意义)。 */
  prefetchRemoteImages(envelope: TimedWakeEnvelope): void {
    if (!this.visionEnabled || !isHumanWake(envelope.wake)) return
    const remote = envelope.wake.messages
      .flatMap(collectInboundImages)
      .filter((i) => i.path.startsWith('http://') || i.path.startsWith('https://'))
    if (remote.length === 0) return
    let store = this.imagePrefetch.get(envelope)
    if (!store) {
      store = new Map()
      this.imagePrefetch.set(envelope, store)
    }
    for (const image of remote) {
      if (store.has(image.label)) continue
      void fetchRemoteImage(image.path, REMOTE_IMAGE_PREFETCH_TIMEOUT_MS).then((buffer) => {
        store!.set(image.label, buffer ? toImageBlock(image.path, buffer) : 'failed')
      })
    }
  }

  push(envelope: TimedWakeEnvelope): void {
    this.pending.push(envelope)
    if (this.activeProfile === managerToolProfileForWake(envelope.wake)) this.clearBarrier()
  }

  /** 返回被替换的旧 event，供调用方同步更新 episode 级控制面引用。 */
  replaceWorkboardAdminUpdate(envelope: TimedWakeEnvelope): TimedWakeEnvelope | undefined {
    if (envelope.wake.kind !== 'workboard_admin_update') throw new Error('expected workboard admin update')
    const index = this.pending.findIndex((candidate) => candidate.wake.kind === 'workboard_admin_update')
    if (index < 0) {
      this.push(envelope)
      return undefined
    }
    const previous = this.pending[index]
    this.pending[index] = envelope
    this.clearBarrier()
    return previous
  }

  drainEnvelopes(): TimedWakeEnvelope[] {
    const drained = this.pending
    this.pending = []
    return drained
  }

  drainEnvelopesForProfile(profile: ManagerToolProfile): TimedWakeEnvelope[] {
    const drained: TimedWakeEnvelope[] = []
    const remaining: TimedWakeEnvelope[] = []
    for (const envelope of this.pending) {
      if (managerToolProfileForWake(envelope.wake) === profile) drained.push(envelope)
      else remaining.push(envelope)
    }
    this.pending = remaining
    return drained
  }

  peekPendingEnvelope(): TimedWakeEnvelope | undefined {
    return this.pending[0]
  }

  setActiveProfile(profile: ManagerToolProfile): void {
    this.activeProfile = profile
  }

  clearActiveProfile(): void {
    this.activeProfile = undefined
  }

  drainActiveProfileEnvelopes(): TimedWakeEnvelope[] {
    return this.activeProfile === undefined ? [] : this.drainEnvelopesForProfile(this.activeProfile)
  }

  snapshotPendingEnvelopes(): TimedWakeEnvelope[] {
    return [...this.pending]
  }

  /** 该 envelope 是否仍在等待注入(引用比较)。收尾提交用它区分「已被 drain 消费/未消费」。 */
  isPending(envelope: TimedWakeEnvelope): boolean {
    return this.pending.includes(envelope)
  }

  /** 开始记录此后 drainPending() 拿走的 envelope;与 takeDrainedForReplay 成对使用。 */
  startDrainCapture(): void {
    this.drainCapture = []
  }

  /** 结束记录并返回期间被 drain 的 envelope(按原顺序);未开启时返回空。 */
  takeDrainedForReplay(): TimedWakeEnvelope[] {
    const captured = this.drainCapture ?? []
    this.drainCapture = null
    return captured
  }

  /** 按引用移除一个尚未注入的 envelope(收尾提交改为直接落 recent 时使用)。 */
  discard(envelope: TimedWakeEnvelope): void {
    const index = this.pending.indexOf(envelope)
    if (index >= 0) this.pending.splice(index, 1)
  }

  takePendingActivityEnvelopes(): TimedWakeEnvelope[] {
    const activity: TimedWakeEnvelope[] = []
    const remaining: TimedWakeEnvelope[] = []
    for (const envelope of this.pending) {
      if (envelope.activity_context_receipt) activity.push(envelope)
      else remaining.push(envelope)
    }
    this.pending = remaining
    return activity
  }

  drainPending(): Array<string | ContentBlock[]> {
    const drained = this.drainActiveProfileEnvelopes()
    this.contextAdmissionEnvelopes.push(...drained)
    this.drainCapture?.push(...drained)
    const contents = [...this.guidance(drained), ...drained.map((envelope) => {
      const text = this.render(envelope)
      if (!this.visionEnabled || !isHumanWake(envelope.wake)) return text
      const images = envelope.wake.messages.flatMap(collectInboundImages)
      if (images.length === 0) return text
      // 文本标记一律原样保留(不剔除、不改写):收尾拍平还原后与渲染文本逐字一致,
      // 下一 episode 从 imageRefs 幂等重注入,marker 精确匹配不被破坏。
      // 本地图同步读盘;远程图用 enqueue 时预取的结果——未就绪/失败的本轮不注入
      // (保留标记),由收尾补记的 imageRefs 下一轮 fetch 重试。
      const prefetch = this.imagePrefetch.get(envelope)
      const blocks: ImageBlock[] = []
      for (const image of images) {
        const isRemote = image.path.startsWith('http://') || image.path.startsWith('https://')
        const buffer = isRemote ? null : readImageFileSync(image.path)
        if (buffer) {
          blocks.push(toImageBlock(image.path, buffer))
          continue
        }
        if (isRemote) {
          const prefetched = prefetch?.get(image.label)
          if (prefetched && prefetched !== 'failed') {
            blocks.push(prefetched)
            continue
          }
        }
        // 本地不可读(已 GC/超限/IO)或远程未就绪/失败:保留标记,不注入,不当轮臆断原因
      }
      if (blocks.length === 0) return text
      return [{ type: 'text' as const, text }, ...blocks]
    })]
    if (drained.some(item => isHumanWake(item.wake))) this.onDrain(drained)
    return contents
  }

  takeContextAdmissionEnvelopes(): TimedWakeEnvelope[] {
    const drained = this.contextAdmissionEnvelopes
    this.contextAdmissionEnvelopes = []
    return drained
  }

  clearContextAdmissions(): void {
    this.contextAdmissionEnvelopes = []
  }

  get hasPending(): boolean {
    return this.activeProfile !== undefined
      && this.pending.some((envelope) => managerToolProfileForWake(envelope.wake) === this.activeProfile)
  }

  get hasAnyPending(): boolean {
    return this.pending.length > 0
  }

  get hasBarrier(): boolean {
    return this.barrierResolve !== null || this.barrierTimer !== null
  }

  setBarrier(timeoutMs: number, onTimeout?: () => void): void {
    this.clearBarrier()
    this.barrierTimer = setTimeout(() => {
      this.barrierTimer = null
      onTimeout?.()
      this.clearBarrier()
    }, timeoutMs)
  }

  clearBarrier(): void {
    if (this.barrierTimer !== null) {
      clearTimeout(this.barrierTimer)
      this.barrierTimer = null
    }
    const resolve = this.barrierResolve
    this.barrierResolve = null
    resolve?.()
  }

  async waitBarrier(signal?: AbortSignal): Promise<void> {
    if (!this.hasBarrier || this.barrierResolve !== null) return
    await new Promise<void>((resolve) => {
      const abort = (): void => this.clearBarrier()
      signal?.addEventListener('abort', abort, { once: true })
      this.barrierResolve = () => {
        signal?.removeEventListener('abort', abort)
        resolve()
      }
    })
  }
}

function assertTimedWakeEnvelope(value: TimedWakeEnvelope): void {
  if (
    value === null ||
    typeof value !== 'object' ||
    !('wake' in value) ||
    typeof value.received_at !== 'string' ||
    typeof value.timezone !== 'string'
  ) {
    throw new TypeError('ManagerLoop requires a TimedWakeEnvelope captured at ingress')
  }
}

/** Pure projection of ingress-fixed time; this function never reads a live clock. */
export function renderTimedWakeEnvelope(envelope: TimedWakeEnvelope, quotedMessages?: ReadonlyMap<string, QuotedMessageEntry>): string {
  const transientPrompt = transientSystemPromptForWake(envelope.wake)
  if (transientPrompt) return transientPrompt
  const header = `[event received_at="${envelope.received_at}" timezone="${envelope.timezone}"]`
  const occurred = envelope.occurred_at ? `\n[event occurred_at="${envelope.occurred_at}"]` : ''
  return `${header}${occurred}\n${renderWakeEvent(envelope.wake, envelope, quotedMessages)}`
}

type HumanWake = Extract<WakeEvent, { readonly kind: 'human_messages' | 'attention_flush' }>

function isHumanWake(wake: WakeEvent): wake is HumanWake {
  return wake.kind === 'human_messages' || wake.kind === 'attention_flush'
}

function hasFullGuidance(message: EngineMessage, text: string): boolean {
  if ('toolResults' in message) {
    return message.toolResults.some(result => !result.is_error
      && result.content.replace(/^\[\d{2}:\d{2}:\d{2}\]\n/, '') === text)
  }
  return message.role === 'user' && (typeof message.content === 'string'
    ? message.content === text
    : message.content.some(block => block.type === 'text' && block.text === text))
}

export function automaticGuidanceForWake(wake: WakeEvent): GuidanceName | undefined {
  return wake.kind === 'workboard_idle_review' ? 'manager.workboard' : undefined
}

function transientSystemPromptForWake(wake: WakeEvent): string | undefined {
  if (wake.kind === 'workboard_admin_update') return WORKBOARD_ADMIN_UPDATE_PROMPT
  if (wake.kind === 'workboard_idle_review') return renderWorkboardIdleReviewPrompt(wake.overdueSummary)
  return undefined
}

function isEmptyHumanWake(wake: HumanWake): boolean {
  return wake.messages.length === 0
}

function projectHumanEnvelope(
  envelope: TimedWakeEnvelope,
  entries: ReadonlyArray<{ readonly message: ChannelMessage; readonly index: number }>,
): TimedWakeEnvelope {
  if (!isHumanWake(envelope.wake)) throw new Error('projectHumanEnvelope requires a human wake')
  const messages = entries.map(({ message }) => message)
  const first = messages[0]
  const key = first ? `${first.session.channel_id}::${first.session.session_id}` as ManagerKey : undefined
  const humanOccurredAt = envelope.human_occurred_at
    ? entries.map(({ message, index }) => envelope.human_occurred_at?.[index] ?? { message_id: message.platform_message_id })
    : undefined
  return {
    ...envelope,
    wake: { ...envelope.wake, messages,
      ...(envelope.wake.request_inputs ? { request_inputs: key ? requestInputsForMessages(key, messages, envelope.wake.request_inputs) : [] } : {}),
    },
    ...(humanOccurredAt ? { human_occurred_at: humanOccurredAt } : {}),
  }
}

function withoutProtectedTail(state: ManagerSessionState, protectedTailLength: number): ManagerSessionState {
  if (protectedTailLength === 0) return state
  return { ...state, recent: state.recent.slice(0, -protectedTailLength) }
}

function mergeCompactionMetadata(
  baseState: ManagerSessionState,
  batchState: CompactionState,
  foldedCount: number,
): ManagerSessionState {
  const {
    recentHumanExcerpts: _prevExcerpts,
    foldedThroughTimestamp: _prevTs,
    ...rest
  } = baseState
  return {
    ...rest,
    rollingSummary: batchState.previousSummary,
    recent: [...batchState.history, ...batchState.protectedTail],
    foldedCount,
    ...(batchState.keyDirectiveExcerpts ? { recentHumanExcerpts: batchState.keyDirectiveExcerpts } : {}),
    ...(batchState.foldedThroughTimestamp !== undefined ? { foldedThroughTimestamp: batchState.foldedThroughTimestamp } : {}),
  }
}

function toManagerCompactionState(
  state: ManagerSessionState,
  protectedTail: ReadonlyArray<EngineMessage>,
): CompactionState {
  return {
    protectedHead: [],
    ...(state.rollingSummary !== undefined ? { previousSummary: state.rollingSummary } : {}),
    ...(state.recentHumanExcerpts ? { keyDirectiveExcerpts: state.recentHumanExcerpts } : {}),
    ...(state.foldedThroughTimestamp !== undefined ? { foldedThroughTimestamp: state.foldedThroughTimestamp } : {}),
    history: [...state.recent, ...protectedTail],
    protectedTail: [],
  }
}

function isInputMessage(message: EngineMessage): boolean {
  return message.role === 'user' && 'content' in message
}

function renderWakeEvent(event: WakeEvent, envelope: TimedWakeEnvelope, quotedMessages?: ReadonlyMap<string, QuotedMessageEntry>): string {
  switch (event.kind) {
    case 'human_messages':
      return renderChannelMessages('[人类消息]', event.messages, event.friend, envelope, quotedMessages)
    case 'attention_flush':
      return renderChannelMessages(
        '[补齐:群聊注意力放行期间累积的人类消息]',
        event.messages,
        event.friend,
        envelope,
        quotedMessages,
      )
    case 'worker_event':
      return renderWorkerEvent(event.event)
    case 'voice_delivery':
      return (event.results.some(item => item.status !== 'completed') ? VOICE_PENDING_RESULTS_PROMPT + '\n' : '') + JSON.stringify({ voice_delivery_results: event.results })
    case 'voice_management':
      return VOICE_MANAGEMENT_RESULT_PROMPT + '\n' + JSON.stringify(event.result)
    case 'permission_update':
      return '[宿主权限更新] 原授权主体的当前权限已变化。核对当前工具，继续原事项中尚未完成的工作。没有新的人类指令；不要重做已完成或结果未知的操作，也不要重复已交付的消息。已有请求与 Worker 继续使用原绑定，不新建替代任务。'
    case 'media_notification':
      return `[媒体下载完成]\n${event.text}`
    case 'schedule':
      return [
        `[定时任务触发] scheduleId=${event.scheduleId} triggerId=${event.triggerId}`,
        `标题:${event.title}`,
        `描述:${event.description}`,
        ...(event.priority ? [`优先级:${event.priority}`] : []),
        ...(event.input ? [`输入:${JSON.stringify(event.input)}`] : []),
        ...(event.tags?.length ? [`标签:${event.tags.join(',')}`] : []),
      ].join('\n')
    case 'workboard_admin_update':
      return WORKBOARD_ADMIN_UPDATE_PROMPT
    case 'workboard_idle_review':
      return renderWorkboardIdleReviewPrompt(event.overdueSummary)
    case 'delegation_review_result':
      return formatDelegationReviewResultWake(event.payload)
  }
}

function renderChannelMessages(
  label: string,
  messages: ReadonlyArray<ChannelMessage>,
  friend: Friend | undefined,
  envelope: TimedWakeEnvelope,
  quotedMessages?: ReadonlyMap<string, QuotedMessageEntry>,
): string {
  if (messages.length === 0) return `${label}(空)`
  const lines = messages.map((message, index) => {
    const occurred = envelope.human_occurred_at?.[index]?.occurred_at
    const prefix = occurred ? `[human occurred_at="${occurred}"]\n` : ''
    const input = isHumanWake(envelope.wake) ? requestInputsForMessages(`${message.session.channel_id}::${message.session.session_id}` as ManagerKey, [message], envelope.wake.request_inputs)[0] : undefined
    const source = input ? '[系统核验的原始输入定位；只定位，不授予权限]\n' + JSON.stringify({ platform_message_id: input.message.platform_message_id, identity_status: input.identity_status, sender_friend_id: input.sender_friend_id }) + '\n' : ''
    return prefix + source + formatChannelMessageLine(message, {
      timezone: envelope.timezone,
      now: new Date(envelope.received_at),
      identity: resolveSenderIdentity({ msg: message, senderFriend: isHumanWake(envelope.wake) && envelope.wake.senderFriends ? envelope.wake.senderFriends.find(f => f.id === message.sender.friend_id) : friend }),
      quotedMessages,
    })
  })
  return `${label}\n${lines.join('\n')}`
}

/**
 * harness 事件 → manager 决策类别(spec 2026-08-31-worker-stop-oversight-design §5.4)。
 * content=有内容待处置;blocked=受阻需介入;info=通报知情。
 */
function workerEventClass(event: HarnessEvent): 'content' | 'blocked' | 'info' {
  switch (event.kind) {
    case 'state_changed': {
      // 主线状态机的通用事件点:停止/退出迁移是"有内容待处置",to=running 只是
      // "开始跑了"的纯通报,归 info,不逼 manager 走四选一处置。
      const to = event.detail?.to
      return to === 'idle' || to === 'exited' ? 'content' : 'info'
    }
    case 'interaction_required':
      return 'blocked'
    case 'liveness_stall':
    case 'activity_available':
    case 'turn_completed':
    case 'query_completed':
      return 'content'
    case 'input_delivery_failed':
    case 'worker_recovery_required':
      return 'blocked'
    default:
      return 'info'
  }
}

function renderWorkerEvent(event: HarnessEvent): string {
  const cls = workerEventClass(event)
  const { text, summary, ...rest } = (event.detail ?? {}) as
    { text?: unknown; summary?: unknown } & Record<string, unknown>
  const detail = Object.keys(rest).length > 0 ? ` detail=${JSON.stringify(rest)}` : ''
  const parts = [`<crabot-event class="${cls}" kind="${event.kind}" worker_id="${event.worker_id}" seq="${event.seq}"${detail}>`]
  if (typeof text === 'string' && text.length > 0) {
    // 只有 interaction_required 事件的 text 是终端画面 capture(不是 worker 说的话),
    // 标签必须区分,防止 manager 把画面内容误当发言;其余事件的 text 都是发言/指令原文。
    const isPaneCapture = event.kind === 'interaction_required'
    parts.push(isPaneCapture ? `worker 当前画面:\n${text}` : `worker 最后说:\n${text}`)
  }
  if (typeof summary === 'string' && summary.length > 0) parts.push(`worker 的收尾结论:\n${summary}`)
  parts.push('</crabot-event>')
  return parts.join('\n')
}

function formatInFlightDelegationsTail(inFlight: ReadonlyArray<PendingDelegationSnapshot>): string {
  return [
    '[在途后台派工复核]',
    '以下派工仍在后台复核或即将派发（系统不会因新消息或新进展自动中止它们）。若新消息或新进展使某项不再需要，或需合并修订避免对同目标重复派工，仅对尚处于 reviewing 阶段的条目可调用 cancel_pending_delegation(review_id, reason) 取消：',
    JSON.stringify(inFlight.map((item) => ({
      review_id: item.review_id,
      phase: item.phase,
      created_at: item.created_at,
      calls: item.calls.map((call) => ({
        name: call.name,
        target: call.target,
        summary: call.summary,
      })),
    }))),
  ].join('\n')
}

function formatSilentDelegationReceiptsTail(receipts: ReadonlyArray<SettledDelegationReceipt>): string {
  return [
    '[后台派工已静默送达回执]',
    '以下早先转入后台异步复核的派工已复核通过并完成实际派发（无需重复派工）：',
    JSON.stringify(receipts.map((receipt) => ({
      review_id: receipt.review_id,
      settled_at: receipt.settled_at,
      calls: receipt.calls.map((call) => ({
        name: call.name,
        target: call.target,
        ...(call.worker_id ? { worker_id: call.worker_id } : {}),
        ...(call.delivery_id ? { delivery_id: call.delivery_id } : {}),
      })),
    }))),
  ].join('\n')
}

function formatDelegationReviewResultWake(payload: DelegationReviewWakePayload): string {
  return [
    '[后台派工复核结果]',
    JSON.stringify({
      review_id: payload.reviewId,
      outcome: payload.outcome,
      review_status: payload.reviewStatus,
      ...(payload.closedReason ? { closed_reason: payload.closedReason } : {}),
      ...(payload.unlock ? { unlock: payload.unlock } : {}),
      ...(payload.reviewError ? { review_error: payload.reviewError } : {}),
      ...(payload.interruptedPhase ? { interrupted_phase: payload.interruptedPhase } : {}),
      ...(payload.issues ? { issues: payload.issues } : {}),
      calls: payload.calls,
    }),
    payload.instruction,
  ].join('\n')
}
