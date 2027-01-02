import { RuntimeRpcError, assertWorkspaceExecutionAllowed, workspaceMaintenancePending } from 'crabot-shared'
import { installedPersonalExecutionPlatform, requiresManagedSystemExecution } from '../engine/execution-protection.js'
import { PersonalWorkerPresences } from '../workers/harness/personal-worker-presence.js'
import { TmuxDriver } from '../workers/tmux/driver.js'
import { isDeepStrictEqual } from 'node:util'
import { allowed } from '../permissions/tool-authorization.js'
import { ConversationRequestRunner, resolveExecuteRequestSource } from './conversation-request-runner.js'
import { createConversationRequestLoop } from './request-loop.js'
import { VoiceManagementHost } from './voice-management-host.js'
import type { ToolFaceDeps } from './tools/tool-face.js'
import { ConversationRequestAuthority } from './conversation-request-authority.js'
import { findVoiceDelivery } from './voice-output.js'
import { voiceOutputPort } from './voice-output-port.js'
import { collectInboundImages } from './image-vision.js'
import { createHash, randomUUID } from 'node:crypto'
import { requestObservation, persistObservation, executionObservation, readObservation, observationFile } from '../permissions/execution-observation.js'
/**
 * manager 栈装配 —— protocol-agent-v3.md §4/§5/§6/§7(P5 Task 1)。
 *
 * P4 之前,`LedgerStore` / `WorkspaceManager` / `WorkerHarness` / 三个 `WorkerAdapter` /
 * `ManagerRegistry` 只在测试里被完整装配过(`tests/manager/manager-integration.test.ts` 的
 * 私有 `setupAssembly`,以及 `tests/workers/harness/*` 里五份重复的 `makeHarness`)——生产
 * 侧没有任何装配入口。本文件是第一个:把那套只存在于测试里的接线固化成生产代码,
 * `unified-agent.ts`(P5 Task 6)持有它,其余调用方一律经 `ManagerStack` 取件,不再各自 new。
 *
 * ## 两条硬边界
 *
 * 1. **`buildManagerStack` 无 I/O 副作用**:只 new 对象、只接回调。不调 `adapter.detect()`
 *    (会起 `claude --version` / `codex --version` / `tmux -V` 子进程)、不调
 *    `ledger.init()`(会 `mkdir -p` 并扫整个台账目录)、不碰 workspace。理由:它在 agent
 *    启动路径上被调用,而 P5 阶段这套栈**没有任何生产调用方**——装配本身的现网影响必须
 *    近似为零。需要探测/对账时由调用方显式调下面的 `reconcileManagerStack`。
 * 2. **`harness.ts` 文件头的四步接线契约**:空 Map → `new WorkerHarness({adapters})` →
 *    构造三个 adapter 时传 `onStateChange: harness.handleStateChange` → `adapters.set(...)`
 *    回**同一个** Map。顺序写错(比如先构造 adapter 再构造 harness、或 set 进另一个 Map)
 *    的后果是静默的:adapter 的状态变化到不了 harness,台账永远停在旧状态。
 *
 * ## 与 registry 的环形依赖
 *
 * `HarnessDeps.onEvent` 要把 harness 事件路由给 manager(`registry.routeWorkerEvent`),而
 * `ManagerRegistryDeps.harness` 又要求 harness 先存在。用一个 `let` 闭包变量打破环:harness
 * 构造时 registry 还是 undefined,但 `onEvent` 只在真有事件发生时才读它,那时 registry 早已
 * 赋值。这与四步接线契约里"Map 引用先给、内容后填"是同一种解法。
 *
 * @see crabot-docs/protocols/protocol-agent-v3.md §4、§5、§6、§7
 * @see crabot-agent/src/workers/harness/harness.ts 文件头"onStateChange 接线契约"
 */

import { DailyReflection } from './daily-reflection.js'
import { DailyReflectionEvidence, type ReflectionEvidenceDeps } from './daily-reflection-evidence.js'
import { WorkerTurnStore } from '../workers/harness/worker-turn-store.js'
import { join, resolve } from 'path'
import { RpcError } from 'crabot-shared'
import { CLI_DOMAINS, type ResolvedPermissions } from '../types.js'

import { WorkerHarness, type HarnessDeps, type ReconcileReport } from '../workers/harness/harness'
import { LedgerStore } from '../workers/harness/ledger-store'
import { WorkspaceManager } from '../workers/harness/workspace-manager'
import type { ManagerKey } from '../workers/harness/ledger-types'
import { BuiltinWorkerAdapter } from '../workers/builtin/adapter.js'
import { ClaudeCodeAdapter } from '../workers/claude-code/adapter.js'
import { CodexWorkerAdapter } from '../workers/codex/adapter.js'
import type { IncarnationHandle, WorkerAdapter, WorkerImplId, CapabilityBundle, WorkerCapabilityContext, SpawnSpec } from '../workers/types.js'
import type { BuiltinRuntimeFactory } from '../workers/builtin/runtime.js'

import { ManagerRegistry, SYSTEM_TASKS_MANAGER_KEY } from './registry.js'
import { ManagerSessionStore } from './session-store.js'
import { makeTaskStatusEventBridge, type AgentEventPublisher } from './events.js'
import { shouldWakeOnHarnessEvent } from './inbound-adapters.js'
import { buildManagerToolFace } from './tools/tool-face.js'
import type { ProjectDocSummaryObservation, ProjectDocSummarizer } from './project-doc-summarizer.js'
import { PrincipalBindingStore } from './principal-binding-store.js'
import { TrustedHumanInputStore } from './trusted-human-input-store.js'
import { ConversationRequestStore } from './conversation-request-store.js'
import { WorkerRequestGuard } from '../workers/harness/request-guard.js'
import type { ResolveRequestPermissionSourceParams, ResolveRequestPermissionSourceResult, ResolveRequestPermissionSourcesResult } from './request-permission-sources.js'
import { ManagerWorkboardStore } from './workboard-store.js'
import {
  ManagerPrincipalStore,
  applyGroupScopeFallback,
  splitManagerKey,
  type HumanPrincipal,
  type PrincipalResolverDeps,
  type ResolvedPrincipal,
} from './principal.js'
import type { CompactionPolicy } from './compaction.js'
import type { ManagerEpisodeFailure } from './types.js'

// 与 `unified-agent.ts` 同款引用路径:这两个常量没有从 `engine/index.ts` 转出,直接引子模块
// (engine 本阶段零改动,不为此新增 barrel 导出)。
import { DEFAULT_COMPACT_THRESHOLD } from '../engine/context-manager.js'
import { DEFAULT_MAX_CONTEXT_TOKENS } from '../engine/query-loop.js'
import type { LLMAdapter, ToolDefinition } from '../engine/index.js'
import type { CrabMessagingDeps } from '../mcp/crab-messaging.js'
import type { MemoryTaskContext } from '../mcp/crab-memory.js'
import type { McpServer } from '../mcp/mcp-helpers.js'
import { WorkerContextStore } from '../workers/harness/context-store.js'
import { managerToolProfileForSchedule, type ManagerToolProfile } from './tools/tool-catalog.js'

export interface ManagerMcpAccessContext {
  /** Host-only request boundary; never accepted from MCP/model arguments. */
  readonly requestId?: string
  readonly requestPermissions?: () => Promise<ResolvedPermissions>
  readonly managerKey: ManagerKey
  readonly targetSession?: {
    readonly channel_id: string
    readonly session_id: string
    readonly type: 'private' | 'group'
  }
  readonly profile: ManagerToolProfile
  readonly creatorFriendId?: string
  readonly isBuiltin?: boolean
  readonly permissions?: import('../types.js').ResolvedPermissions
}

export interface ManagerMcpToolAuthorizationContext extends ManagerMcpAccessContext {
  readonly toolName: string
  readonly category?: string
}

/**
 * 全局缺省 worker 实现(§6.4"实现选择":人类显式指定 > manager 按偏好选择 > 全局默认)。
 * 取 builtin:它是唯一不依赖外部 CLI 安装/登录态的实现,`detect()` 恒 true,不会因为开发机
 * 没装 claude/codex 就让 `spawn_worker` 在缺省路径上直接失败。
 */
const DEFAULT_WORKER_IMPL: WorkerImplId = 'builtin'

/**
 * manager 会话压缩参数(§4.2"参数经 extra 配置"——尚无配置入口,这里给一份可用缺省)。
 * - `keepRecent`: 唤醒边界之外保留的近期原始消息条数，取 6（对齐 Builtin，保持高压缩率；
 *   近期人类关键指令由 CompactionState.keyDirectiveExcerpts FIFO 确定性原样保底）；
 * - `hardCapTokens`: 完整请求容量上限，直接复用 engine 自己的比例常量
 *   `DEFAULT_COMPACT_THRESHOLD` × 默认上下文窗口，不另定一个数。
 */
export const DEFAULT_MANAGER_COMPACTION_POLICY: CompactionPolicy = {
  keepRecent: 6,
  hardCapTokens: Math.floor(DEFAULT_MAX_CONTEXT_TOKENS * DEFAULT_COMPACT_THRESHOLD),
}

/**
 * 内置工作流的最小主体。builtin schedule 不以任何 friend 的名义执行，但工具入口
 * (`entryAuthorization`) 与 `spawn_worker` 都需要一份可信主体快照。这里只开放
 * 协议给该 profile 声明的最小入口，文件、shell、桌面与 CLI 全部关闭。
 */
const BUILTIN_DAILY_REFLECTION_PERMISSIONS: ResolvedPermissions = {
  tool_access: {
    memory: true, messaging: true, task: false, mcp_skill: false,
    file_io: false, browser: false, shell: false, remote_exec: false, desktop: false,
  },
  cli_access: Object.fromEntries(CLI_DOMAINS.map(domain => [domain, 'none'])) as ResolvedPermissions['cli_access'],
  storage: null,
  memory_scopes: [],
}

const BUILTIN_WORKFLOW_PERMISSIONS: Record<'daily_reflection' | 'memory_graph_rebuild', ResolvedPermissions> = {
  daily_reflection: BUILTIN_DAILY_REFLECTION_PERMISSIONS,
  memory_graph_rebuild: {
    ...BUILTIN_DAILY_REFLECTION_PERMISSIONS,
    tool_access: { ...BUILTIN_DAILY_REFLECTION_PERMISSIONS.tool_access, messaging: false },
  },
}

function builtinWorkflowPermissions(profile: ManagerToolProfile): ResolvedPermissions | undefined {
  return profile === 'daily_reflection' || profile === 'memory_graph_rebuild'
    ? BUILTIN_WORKFLOW_PERMISSIONS[profile]
    : undefined
}

export interface ManagerStack {
  voiceManagementReady(payload: import('crabot-shared').VoiceAgentManagementReadyPayload): Promise<void>
  startContinuationReconciliation(): Promise<void>
  refreshPermissions(configRevision: number): Promise<void>
  readonly dailyReflectionFor: (key: ManagerKey) => DailyReflection
  cleanupReflectedEpisodes(): Promise<number>
  readonly ledger: LedgerStore
  /** Manager session 持久化（P6-A 读模型用：disk session keys 枚举）。 */
  readonly store: ManagerSessionStore
  /** Manager 与 Admin 共同写入的任务板真相源。 */
  readonly workboard: ManagerWorkboardStore
  readonly workspaces: WorkspaceManager
  readonly harness: WorkerHarness
  readonly registry: ManagerRegistry
  readonly adapters: Map<WorkerImplId, WorkerAdapter>
  /** Release all adapter-owned resources. Repeated calls share one cleanup. */
  dispose(): Promise<void>
  /** Manager 自身的当前主体缓存。Worker 只按自己的固定原主体向 Admin 解析，不借最新发言者。 */
  readonly principals: ManagerPrincipalStore
  /** Persistent bindings are initialized during reconciliation, never construction. */
  readonly principalBindings: PrincipalBindingStore
  readonly trustedHumanInputs: TrustedHumanInputStore
  readonly requestRunner: ConversationRequestRunner
  readonly conversationRequests: ConversationRequestStore
  readonly requestGuard: WorkerRequestGuard
  /**
   * builtin adapter 的私有 dataDir。`reconcileManagerStack` 需要它跑
   * `BuiltinWorkerAdapter.scanOrphans`——见该函数注释里的顺序契约。放在 stack 上而不是
   * 让调用方自己推,是为了让"路径怎么派生"这件事只有 `buildManagerStack` 一处真相。
   */
  readonly builtinDataDir: string
}

export interface BootstrapDeps {
  readonly isRequestRetired?: (request: import('./conversation-request.js').ConversationRequestRecord) => boolean
  readonly coreRuntimeBearer?: () => string | undefined
  readonly reflectionEvidence?: Pick<ReflectionEvidenceDeps, 'traces' | 'captureWorkerTrace' | 'readWorkerTrace' | 'redact'>
  readonly confirmDailyReflection?: import('./daily-reflection.js').DailyReflectionDeps['confirm']
  /** 存储根(= `getDataRootDir()`,即 `$DATA_DIR`);台账/事件流/manager 会话都按 §7 派生自它。 */
  readonly dataRoot: string
  /** ISO 时间注入(harness 用);registry 需要的 `() => Date` 由本模块从它派生,保持单一时间源。 */
  readonly now: () => string
  /**
   * 实例时区(人类消息渲染的 `ts` 属性,见 `ManagerLoopDeps.timezone`)。thunk:admin 改了
   * `agent_config.timezone` 不必重建整个栈。不注入则退回 `resolveTimezone(undefined)`。
   */
  readonly timezone?: () => string
  /** manager 的 LLM 来源(2026-08 收敛后即 powerful slot),thunk 以支持热更 */
  /**
   * Admin「AI 性格提示词」(`agent_config.system_prompt`,protocol-agent-v3 §4.2 manager
   * system prompt 的静态段)。thunk:admin 改配置下次 episode 生效,不必重建整个栈。
   * 缺省/空串 = 不装配该段。
   */
  readonly managerPersonality?: () => string | undefined
  readonly locale?: () => import('crabot-shared').SupportedLocale | undefined
  readonly managerAdapter: () => LLMAdapter
  readonly managerModel: () => string
  /**
   * 运行时配置**已原子替换**后的通知源(spec 2026-08-30-llm-retry-config-hotreload):
   * 订阅者拿它 abort 自己的 configChangedSignal,让 LLM 重试 sleep 提前唤醒并用
   * `managerAdapter()/managerModel()` 现解析的新配置重试。必须在 apply 完成后触发
   * ——在 acceptRevision 时就触发会抢在 agentConfig 替换之前,重试拿到的还是旧配置。
   */
  readonly onRuntimeConfigApplied?: (listener: () => void) => () => void
  /** 已应用配置代数 getter(每次原子替换 +1,与 onRuntimeConfigApplied 同点递增);
   *  callNonStreaming 记账消费,用于消费「sleep 窗口之外落地的变更」。 */
  readonly runtimeConfigAppliedGeneration?: () => number
  /** Re-resolves the active builtin worker slot during retry-stage hot-reload. */
  readonly resolveBuiltinModelConfig?: (context?: { readonly workerId: string; readonly managerKey?: string }) => import('../engine/llm-adapter-types.js').LLMConfigSwap | Promise<import('../engine/llm-adapter-types.js').LLMConfigSwap>
  readonly onLlmRetry?: import('./registry.js').ManagerRegistryDeps['onLlmRetry']
  /** manager 的槽位思考强度(随 powerful slot),thunk 以支持热更;返回 undefined = 跟随默认 */
  readonly managerThinking?: () => import('../engine/llm-adapter-types.js').LLMThinkingConfig | undefined
  /** manager 模型的上下文窗口(随 powerful slot),thunk 以支持热更;返回 undefined = engine 默认 200K */
  readonly managerContextWindowTokens?: () => number | undefined
  /** manager 模型的视觉能力(随 powerful slot supports_vision);控制入站图片是否注入 episode 输入 */
  readonly managerSupportsVision?: () => boolean | undefined
  /** cost_effective 项目文档摘要器工厂；缺省时 inspect_project_docs.summarize 返回原文。 */
  readonly projectDocSummarizer?: (observe: (observation: ProjectDocSummaryObservation) => void) => ProjectDocSummarizer | undefined
  readonly messagingDeps: CrabMessagingDeps
  /**
   * crab-memory server **工厂**(P7 J:原本是一个建好的 `McpServer` 定值)。
   *
   * 改成工厂的理由是语义而非形式:记忆的 visibility / scopes 随**发起人身份**变
   * (§4.3),定值意味着全实例共用一档。现网那一档是 `{visibility:'public', scopes:[]}`
   * ——群 A 的对话会以 public 落进记忆、群 B 的 manager 读得到,是跨会话信息泄漏。
   * 工具面本来就每轮 turn 重建(`ToolFaceDeps` 全是 thunk),这里跟着现建即可。
   */
  readonly memoryServerFor: (ctx: MemoryTaskContext) => McpServer
  readonly callAdmin: <P, R>(m: string, p: P) => Promise<R>
  readonly getRuntimeConfigSummary?: () => unknown
  readonly getUsageSummary?: import('./tools/crabot-info.js').CrabotInfoToolsDeps['getUsageSummary']
  readonly getMcpLiveStatuses?: () => ReadonlyArray<import('crabot-shared').McpServerLiveStatus>
  readonly syncRuntimeConfig?: () => Promise<void>
  /** 返回当前已连接、供 Manager 按 episode 权限过滤的外部 MCP 工具定义。 */
  readonly managerMcpToolsFor?: (context: ManagerMcpAccessContext) => ReadonlyArray<ToolDefinition>
  /** 每次 Manager 实际调用外部 MCP 前重新复核当前主体和目标权限。 */
  readonly managerMcpToolAuthorization?: (context: ManagerMcpToolAuthorizationContext) => Promise<boolean>
  /**
   * 发起人身份的解析原料(admin 权限解析 / session memory_scopes / 场景画像 /
   * crab self handle / master friend id)。本模块据它在**唤醒边界**解析一次并缓存,
   * 让 `managerKeyFor` / `toolFace` / `promptInputs` 这三个同步 thunk 只读缓存
   * ——签名一个都不用改成异步(见 `principal.ts` 文件头)。
   */
  readonly principalResolver: PrincipalResolverDeps
  /**
   * builtin worker 的运行配置工厂(spawn 缺省注入 / handoff 目标为 builtin 时的注入)。
   * 同一个工厂同时喂给 `HarnessDeps.builtinSpawnDefaults`(spawn/handoff 起化身)与
   * `BuiltinWorkerAdapter.resolveRuntime`(resume/fork/续 burst 起化身)——两条路都要
   * "起化身时现取",不能各持一份(spec 决策 2)。
   */
  readonly builtinSpawnDefaults?: BuiltinRuntimeFactory
  /** Reject new worker incarnations while runtime config is stale. */
  readonly assertExecutionAdmission?: () => void
  readonly personalTasks?: HarnessDeps['personalTasks']
  readonly managedFileRpc?: HarnessDeps['managedFileRpc']
  readonly assertExecutionProtectionReady?: () => Promise<void>
  readonly assertExecutionPolicy?: import('../workers/harness/harness.js').HarnessDeps['assertExecutionPolicy']
  /** Worker event routing must close before adapter disposal begins. */
  readonly isClosing?: () => boolean
  /** 只读观察当前配置，不装配或启动 Worker。 */
  readonly describeExecutionTools?: import('./tools/execution-capabilities.js').DescribeExecutionTools
  /** 当前 worker capability；调用方必须按 harness 给出的固定权限快照过滤。 */
  readonly capabilityBundle?: (ctx: WorkerCapabilityContext) => Promise<CapabilityBundle>
  readonly computerUseEnv?: HarnessDeps['computerUseEnv']
  readonly issueAgentCliCredential?: HarnessDeps['issueAgentCliCredential']
  /** Shared bg registry ownership check for builtin end_turn state mapping. */
  readonly hasRunningBg?: (workerId: string, scope?: 'all') => Promise<boolean>
  readonly hasPendingWorkerNotification?: HarnessDeps['hasPendingWorkerNotification']
  readonly readReviewBackgrounds?: HarnessDeps['readReviewBackgrounds']
  readonly listWorkerBackground?: HarnessDeps['listWorkerBackground']
  /**
   * 对外事件发布口(§9.2 `agent.task_status_changed`),由 `makeAgentEventPublisher` 构造。
   * 可选:P5 阶段这套栈没有生产调用方,注入真实 rpcClient 是 P5 Task 6 的事;不注入则本栈
   * 只维护台账、不对外发事件。
   */
  readonly publishEvent?: AgentEventPublisher
  /** P6-A：Manager episode trace writer（窄接口）；缺省时整个 trace 面静默关闭。 */
  readonly traceWriter?: import('./trace-types.js').ManagerTraceWriter
  /** Redacts runtime credentials before durable Manager/Worker operation failures are recorded. */
  readonly redactFailureReason?: (text: string) => string
  /** P6-A §8.4：builtin worker 结构化 trace 写钩子/读入口（TraceStore 窄口）。 */
  readonly builtinTraceHooks?: import('../workers/builtin/adapter.js').BuiltinTraceHooks
  /** P6-B §6：activation registry gate（unified-agent 注入）。 */
  readonly assertWorkerImplReady?: (impl: import('../workers/types.js').WorkerImplId) => void | Promise<void>
  readonly selectWorkerImpl?: (requestedImpl: import('../workers/types.js').WorkerImplId | undefined, excludedImpls?: ReadonlySet<import('../workers/types.js').WorkerImplId>, principal?: import('../types.js').ResolvedPermissions) => import('../workers/types.js').WorkerImplId
  readonly acquireWorkerFence?: (impl: import('../workers/types.js').WorkerImplId, kind: 'spawn' | 'resume' | 'handoff') => Promise<{ release(): void }>
  readonly reportWorkerOutcome?: (impl: import('../workers/types.js').WorkerImplId, failure: string | null) => void | Promise<void>
  /** 用户级 CLI binary 解析（v1 无 managed；全局安装忽略并提示）。 */
  readonly resolveUserLevelBinary?: (impl: 'claude-code' | 'codex') => Promise<{ binary?: string; global_detected: boolean }>
  /** P6-C §7：list_worker_implementations 的 registry snapshot getter。 */
  readonly workerImplSnapshot?: import('./tools/worker-tools.js').WorkerToolsDeps['workerImplSnapshot']
  /** Agent-owned structured session projection used by get_worker_activity. */
  readonly readWorkerActivity?: import('./tools/worker-tools.js').WorkerToolsDeps['readWorkerActivity']
  readonly readWorkerSubagents?: import('./tools/worker-tools.js').WorkerToolsDeps['readWorkerSubagents']
  readonly readWorkerSubagentDetail?: import('./tools/worker-tools.js').WorkerToolsDeps['readWorkerSubagentDetail']
  readonly readWorkerSubagentTrace?: import('./tools/worker-tools.js').WorkerToolsDeps['readWorkerSubagentTrace']
  /** Mints opaque activity cursors from Harness-internal native positions. */
  readonly mintActivityCursor?: HarnessDeps['mintActivityCursor']
  /** P6-B §6.5：operation-time connection admission（unified-agent 注入）。 */
  readonly admitWorkerConnection?: (impl: import('../workers/types.js').WorkerImplId, operationLabel?: string) => Promise<{
    env: Record<string, string>
    connectionRevision?: string
    dispose(): Promise<void>
  }>
  readonly builtinTraceReader?: import('../workers/builtin/adapter.js').BuiltinTraceReader
  /** P6-A §8.10：化身终态收割钩子（harness fire-and-forget；装配层做最后一次 native read）。 */
  readonly onIncarnationTerminal?: (handle: import('../workers/types.js').IncarnationHandle) => void
  /** task 进入 closed 后清理 bg-entities 终态 shell（spec 2026-06-26 §4）。 */
  readonly onWorkerTaskClosed?: (workerId: string) => void | Promise<void>
  /** Parent native activity has been persisted; used only to notice terminal direct CLI children. */
  readonly onNativeActivityCollected?: (handle: import('../workers/types.js').IncarnationHandle) => void
  /** P6-A §3.2：episode 消费后结算未 claim 的 Admin Chat request IDs（写 correlation store）。 */
  readonly onAdminChatWakeConsumed?: (key: import('../workers/harness/ledger-types.js').ManagerKey, requestIds: string[]) => void
  readonly onAdminChatWakeProtectionBlocked?: (key: import('../workers/harness/ledger-types.js').ManagerKey, requestIds: string[]) => Promise<void>
  /** 任务板系统输入被成功消费后的 notice 结算出口。 */
  readonly onWorkboardAdminUpdateConsumed?: (key: import('../workers/harness/ledger-types.js').ManagerKey, noticeRevisions: ReadonlyArray<number>) => void | Promise<void>
  /**
   * fail-loud 兜底出口:worker 事件唤醒的 manager episode 失败时,直接告诉人类一声。
   * 接线范式与上面的 `publishEvent` 完全一致(可选;不注入则这条路保持"只记日志"的既有行为)。
   *
   * 为什么要有:`onEvent` 是 fire-and-forget,原本只 `.catch(console.error)`,且**从不看
   * outcome**——最常见的失败(F1:LLM 挂 / key 过期 / 限流耗尽,不抛错、只把 `outcome` 写成
   * `failed`)因此完全静默。人类那一侧的表现是"worker 干完了/挂了,但再也没人来汇报"。
   *
   * 实现落在 `unified-agent.ts`(`sendBackgroundFailLoud`):出站要 `rpcClient` + channel 端口,
   * 而那是 agent 的东西,不是 manager 栈的。这里只交出口子。
   */
  readonly reportEpisodeFailure?: EpisodeFailureReporter
  readonly onStorageWarning?: (event: import('crabot-shared').DurableReadCorruptionEvent) => void
}

/**
 * `BootstrapDeps.reportEpisodeFailure` 的形状。
 *
 * - `target`:告诉谁。由本模块从台账解出(见 `onEvent` 处的注释),已是 `{channel_id, session_id}`;
 * - `subject`:哪件事没跑成,直接做兜底文案的主语;
 * - `failure`:失败形态(判据双管,见 `ManagerEpisodeFailure`)。
 *
 * **返回 void 且实现方绝不能抛**:调用点在游离 promise 的收尾里,抛出去就是 unhandledRejection。
 */
export type EpisodeFailureReporter = (report: {
  readonly target: { readonly channel_id: string; readonly session_id: string }
  readonly subject: string
  readonly failure: ManagerEpisodeFailure
}) => void

/** `ManagerKey` → `{channel_id, session_id}`。按**第一个** `::` 切,session_id 里再含 `::` 也不会被截断。 */
function channelSessionFromManagerKey(key: ManagerKey): { channel_id: string; session_id: string } {
  const { channelId, sessionId } = splitManagerKey(key)
  return { channel_id: channelId, session_id: sessionId }
}

/**
 * 解析出来的身份档位 → crab-memory 的 `MemoryTaskContext`。
 *
 * 与 worker 侧 `agent-handler.ts:1261-1274` 的同名映射逐字段对齐(同一份语义,别处已经
 * 落地过一遍,这里不另发明):`visibility`/`scopes` 取写入档位、`isMasterPrivate` 决定
 * `scene_profile` 工具要不要暴露 scene 参数。
 *
 * 会话主体不可用时禁用 Memory；内置角色由当前 episode 单独组装。
 */
function memoryContextFor(key: ManagerKey, resolved: ResolvedPrincipal | undefined): MemoryTaskContext {
  const { channelId, sessionId } = splitManagerKey(key)
  const memory = resolved?.memory
  const principal = resolved?.principal
  const scene = principal?.sessionType === 'group'
    ? { type: 'group_session' as const, channel_id: channelId, session_id: sessionId }
    : principal?.friend ? { type: 'friend' as const, friend_id: principal.friend.id } : undefined
  return {
    channelId, sessionId,
    visibility: memory?.write_visibility ?? 'internal',
    scopes: [...(memory?.write_scopes ?? [])],
    sourceType: 'conversation',
    sessionType: principal?.sessionType,
    ...(principal?.friend ? { senderFriendId: principal.friend.id } : {}),
    isMasterPrivate: false,
    accessContext: { actor_kind: 'conversation', memory_enabled: resolved?.permissions?.tool_access.memory === true, ...(scene ? { scene } : {}) },
  }
}

/**
 * worker workspace 根。与 `core/data-paths.ts` 的 `getWorkspacesRootDir()` 语义一致
 * (`WORKER_WORKSPACES_DIR` 覆盖 > `<dataRoot>/workspaces`),但根从注入的 `dataRoot` 派生
 * 而不是从进程 env 推导——bootstrap 的所有路径都必须可被调用方/测试完全决定。
 */
function resolveWorkspacesRoot(dataRoot: string): string {
  return process.env.WORKER_WORKSPACES_DIR ? resolve(process.env.WORKER_WORKSPACES_DIR) : join(dataRoot, 'workspaces')
}

/**
 * 只构造对象与接线,不做探测/不扫盘/不建目录;可安全在启动路径调用(见文件头"两条硬边界")。
 */
export function buildManagerStack(deps: BootstrapDeps): ManagerStack {
  const agentDir = join(deps.dataRoot, 'agent')
  const maintenancePending = () => workspaceMaintenancePending(deps.dataRoot)
  // 三个 adapter 各自的私有 dataDir(存 meta-<seq>.json / 运行时目录 / session 树),与 §7 的
  // `agent/workers/<worker_id>/`(harness 亲历事件流与输出)是两个互不相干的目录。
  const adapterDataDir = (impl: WorkerImplId): string => join(agentDir, 'worker-adapters', impl)
  const builtinDataDir = adapterDataDir('builtin')

  const ledger = new LedgerStore(join(agentDir, 'worker-ledgers'))
  if (deps.onStorageWarning) ledger.setStorageWarningHandler(deps.onStorageWarning)
  const principalBindings = new PrincipalBindingStore(join(agentDir, 'manager-principal-bindings.json'))
  const workspaces = new WorkspaceManager(resolveWorkspacesRoot(deps.dataRoot), deps.dataRoot)
  const workersDir = join(agentDir, 'workers')
  const workerContextStore = new WorkerContextStore(workersDir)

  // 见文件头"与 registry 的环形依赖"。
  let registry: ManagerRegistry | undefined

  // harness 事件 → 对外的 `agent.task_status_changed`(§9.2)。翻译与去重都在 events.ts 里,
  // 这里只负责把口子接上。
  const publishTaskStatusChanged = deps.publishEvent
    ? makeTaskStatusEventBridge({ ledger, publish: deps.publishEvent })
    : undefined

  /**
   * worker 事件唤醒的 episode 失败 → `deps.reportEpisodeFailure`(fail-loud)。
   *
   * 目标会话取**该 worker 的监护 manager**(`origin.manager_key`),台账查不到则落系统
   * 线程——与 `routeWorkerEvent` 自己的路由判据逐字相同,所以"哪个 manager 挂了"和"告诉谁"
   * 永远是同一个会话。不用 `report_to`:那是 worker **结果**的回报目标,可以与监护 session 不同
   * (同一 friend 跨 channel 共享台账),拿它当告警目标会把话说到另一个对话里去。
   *
   * **绝不抛**:调用点在游离 promise 的 `.then`/`.catch` 收尾里,从这里抛出去就是
   * unhandledRejection → 打死 agent 进程。台账读失败(findWorker)也只记日志。
   */
  const reportWorkerEventFailure = async (workerId: string, failure: ManagerEpisodeFailure): Promise<void> => {
    if (!deps.reportEpisodeFailure) return
    try {
      const found = await ledger.findWorker(workerId)
      const target = channelSessionFromManagerKey(
        found?.worker.manager_key ?? SYSTEM_TASKS_MANAGER_KEY,
      )
      const title = found?.worker.task.title
      const workerLabel = title ?? workerId
      deps.reportEpisodeFailure({
        target,
        subject: deps.locale?.() === 'en' ? `Status update for worker "${workerLabel}"` : `worker「${workerLabel}」的状态更新`,
        failure,
      })
    } catch (err) {
      console.error(`[manager-bootstrap] fail-loud 上报失败 (worker=${workerId}):`, err)
    }
  }

  // --- 四步接线契约 step 1:先建空壳 Map ---
  const adapters = new Map<WorkerImplId, WorkerAdapter>()
  let reconcileContinuationCandidatesForWorker: ((workerId: string) => void) | undefined

  const appliedManagerPermissions = new Map<ManagerKey, string>()
  let requestRunner: ConversationRequestRunner
  let requestGuard: WorkerRequestGuard
  const personalWorkerRoute = async (event: import('../workers/harness/worker-events.js').HarnessEvent, receipt?: import('../workers/harness/worker-events.js').ActivityContextAdmissionReceipt) => {
    try {
      const bound = await requestGuard.load(event.worker_id)
      if (!bound || bound.worker.origin.request!.execution_scope === 'group') return undefined
      if (deps.isClosing?.() || !requestRunner) return { consumed: false }
      if (!receipt && !shouldWakeOnHarnessEvent(event) && event.kind !== 'operation_settled' && event.kind !== 'turn_completed' && event.kind !== 'query_completed' && event.kind !== 'query_failed' && event.kind !== 'activity_available') return { consumed: false }
      return await requestRunner.routeWorkerEvent(bound.worker.manager_key, bound.request.request_id, {
        ...event, detail: { ...(event.detail ?? {}), trigger_type: bound.worker.origin.trigger_type, task_id: bound.worker.task.id,
          ...(event.task_status ? { outcome: event.task_status } : {}) },
      }, receipt)
    } catch {
      console.error('[manager-bootstrap] Personal Worker notification unavailable; shared routing refused')
      await receipt?.reject().catch(() => undefined)
      return { consumed: false }
    }
  }
  const resolveBuiltinRuntime: BuiltinRuntimeFactory | undefined = deps.builtinSpawnDefaults ? async ctx => {
    const bound = await requestGuard.load(ctx.worker_id)
    const wire = (value: unknown) => JSON.parse(JSON.stringify(value) ?? 'null')
    ctx = { ...ctx, resolve_permissions: () => harness.currentWorkerPermissions(ctx.worker_id), managed_workspace: async () => {
      const found = await ledger.findWorker(ctx.worker_id), saved = await workerContextStore.read(ctx.worker_id)
      if (!found || !saved?.principal_permissions || saved.manager_key !== found.managerKey
        || saved.creator_friend_id !== found.worker.origin.creator_friend_id
        || !isDeepStrictEqual(wire(ctx.origin), wire(found.worker.origin))
        || !isDeepStrictEqual(wire(ctx.principal_permissions), wire(saved.principal_permissions))) return undefined
      return harness.managedWorkspaceScope(ctx.worker_id, ctx.workspace.root)()
    } }
    if (!bound) {
      if (ctx.origin?.request) throw new Error('CAPABILITY_UNKNOWN: Adapter request has no verified Worker binding')
      return deps.builtinSpawnDefaults!(ctx)
    }
    if (!isDeepStrictEqual(wire(ctx.origin), wire(bound.worker.origin)) || !bound.worker.incarnations.some(item => item.workspace === ctx.workspace.root)) throw new Error('CAPABILITY_UNKNOWN: Adapter context does not match its request-bound Worker')
    return requestGuard.runResource(ctx.worker_id, async () => allowed, async () => deps.builtinSpawnDefaults!({ ...ctx, request_runtime: {
      guard: requestGuard,
      refresh: () => requestGuard.currentSources(ctx.worker_id),
      ceilings: [bound.request.permission_sources.group, ...(bound.worker.origin.request!.execution_scope === 'request' && bound.request.permission_sources.friend ? [bound.request.permission_sources.friend] : [])],
    } }))
  } : undefined
  // Selection is lazy: constructing the stack must not probe an installation or an external tool.
  const tmux = new TmuxDriver({ original: async name => getPersonalWorkerPresences()?.verifiedTerminal(name) })
  let personalOwner: PersonalWorkerPresences | undefined
  function getPersonalWorkerPresences(): PersonalWorkerPresences | undefined {
    const selected = !requiresManagedSystemExecution() && installedPersonalExecutionPlatform()
    if (!selected) {
      if (personalOwner) throw new RuntimeRpcError('FORBIDDEN', '无法核实原个人安装。')
      return undefined
    }
    if (!personalOwner) {
      const original = deps.coreRuntimeBearer?.()
      const { assertExecutionAdmission, assertExecutionProtectionReady } = deps
      if (!original || !assertExecutionAdmission || !assertExecutionProtectionReady) {
        throw new RuntimeRpcError('FORBIDDEN', '个人 Agent 的启动身份尚未就绪。')
      }
      const check = () => {
        if (deps.coreRuntimeBearer?.() !== original || deps.isClosing?.()
          || requiresManagedSystemExecution() || installedPersonalExecutionPlatform() !== selected) {
          throw new RuntimeRpcError('FORBIDDEN', '无法核实原个人 Agent。')
        }
        assertExecutionAdmission()
      }
      personalOwner = new PersonalWorkerPresences(ledger, async () => {
        check()
        await assertExecutionProtectionReady()
        check()
      }, tmux)
    }
    return personalOwner
  }
  const harnessDeps: HarnessDeps = {
    getPersonalWorkerPresences,
    resolvePermissions: async (_worker, context) => {
      const target = context.target_session
      if (!target || context.manager_key !== `${target.channel_id}::${target.session_id}`) return null
      return applyGroupScopeFallback(await deps.principalResolver.resolvePermissions({ channelId: target.channel_id, sessionId: target.session_id,
        sessionType: target.type, ...(target.type === 'private' && context.creator_friend_id ? { senderFriendId: context.creator_friend_id } : {}) }), target.type, target.session_id)
    },
    requestGuard: () => requestGuard,
    adapters,
    defaultImpl: DEFAULT_WORKER_IMPL,
    ...(deps.assertWorkerImplReady ? { assertWorkerImplReady: deps.assertWorkerImplReady } : {}),
    ...(deps.selectWorkerImpl ? { selectWorkerImpl: deps.selectWorkerImpl } : {}),
    ...(deps.acquireWorkerFence ? { acquireWorkerFence: deps.acquireWorkerFence } : {}),
    ...(deps.reportWorkerOutcome ? { reportWorkerOutcome: deps.reportWorkerOutcome } : {}),
    ...(deps.admitWorkerConnection ? { admitWorkerConnection: deps.admitWorkerConnection } : {}),
    ledger,
    workspaces,
    workersDir,
    now: deps.now,
    mintActivityCursor: deps.mintActivityCursor,
    // P6-A §8.10：化身终态时主动收割一次 native trace（最后一次 read → Agent-owned copy）。
    onIncarnationTerminal: deps.onIncarnationTerminal,
    onWorkerTaskClosed: deps.onWorkerTaskClosed,
    onNativeActivityCollected: deps.onNativeActivityCollected,
    // harness 事件 → 该 worker 的监护 manager(§4.4)。过滤复用 P4 的
    // `shouldWakeOnHarnessEvent`(input_sent 不唤醒:manager 发起 send_to_worker 时已在同一次
    // 工具调用里同步拿到结果)。
    //
    // **这个函数上交汇着两件事,都必须在,顺序是"先上报、后返回"**:
    // 1. **副作用**:episode 失败时经 `reportEpisodeFailure` 告诉人类一声(fail-loud,
    //    判据双管见下方注释)——否则"worker 干完了但再也没人来汇报"完全静默;
    // 2. **返回值**:把"这次唤醒有没有被 manager 消费"如实交回 harness,活性巡检据此决定
    //    要不要在下一轮重报(见 `WorkerHarness.sweepLiveness` 的去重与重报规则)。
    // 两者不是一回事,也不互斥:episode 失败时人类收到招呼,巡检同时拿到"未消费"。
    //
    // **返回的 Promise 永不 reject**:路由失败绝不能反噬 harness 的状态机推进,更不能变成
    // unhandledRejection 打崩 agent 进程——绝大多数调用点根本不 await 它(见
    // `HarnessDeps.onEvent`)。失败落成 `consumed: false`,与"episode 没消费这批事件"同义:
    // 活性巡检据此在下一轮重报,这正是"manager 不可用时通知挂起、恢复后仍能收到"。
    // (`reportWorkerEventFailure` 自己保证不抛,见其注释。)
    onEvent: async (event) => {
      if (
        event.kind === 'state_changed'
        || event.kind === 'lifecycle_changed'
        || event.kind === 'exited'
        || event.kind === 'interaction_required'
      ) {
        reconcileContinuationCandidatesForWorker?.(event.worker_id)
      }
      const personal = await personalWorkerRoute(event)
      if (personal) return personal
      // 对外事件走在唤醒过滤之前,且不共用下面那个门:`shouldWakeOnHarnessEvent` 答的是"要不
      // 要唤醒 manager"(input_sent 不唤醒),`!registry` 答的是"manager 侧接线好了没"——两者
      // 都与"task 状态有没有变"无关,拿它们当对外事件的门,等于把 §9.2 的正确性挂在别的模块
      // 的过滤规则上。对外事件自己的去重按 task.status 做,在 events.ts 里。
      publishTaskStatusChanged?.(event)

      if (deps.isClosing?.()) return { consumed: false }
      if (!registry || !shouldWakeOnHarnessEvent(event)) return { consumed: false }
      return registry.routeWorkerEvent(event).then(
        async (result) => {
          // fail-loud 的判据必须双管:`.catch` 只抓得到 F2(中途抛错),而最常见的 F1(LLM 挂 /
          // key 过期 / 限流耗尽)是**正常 resolve 且 outcome='failed'**——只 catch 等于对它全瞎。
          if (result?.outcome === 'failed' || result?.outcome === 'aborted') {
            console.error(
              `[manager-bootstrap] routeWorkerEvent episode outcome=${result.outcome} (worker=${event.worker_id}, kind=${event.kind})`,
            )
            await reportWorkerEventFailure(event.worker_id, { kind: 'outcome', outcome: result.outcome, error: result.error, llmFailure: result.llmFailure })
          }
          // 上报在先、返回在后:episode 失败时两件事都要发生——人类得到一声招呼(上面),
          // 巡检拿到"未消费"因而下一轮还能重报(这里)。`ManagerLoop` 只在
          // outcome ∈ {completed, max_turns} 时置 consumedEvents,所以失败分支这一句必然
          // 返回 false,两条语义天然对齐,不需要在这里另判一次。
          return { consumed: result?.consumedEvents === true }
        },
        async (err) => {
          console.error(`[manager-bootstrap] routeWorkerEvent 失败 (worker=${event.worker_id}, kind=${event.kind}):`, err)
          await reportWorkerEventFailure(event.worker_id, { kind: 'threw', error: err })
          return { consumed: false }
        },
      )
    },
    onOperationNotification: async (managerKey, event, activityReceipt) => {
      reconcileContinuationCandidatesForWorker?.(event.worker_id)
      const personal = await personalWorkerRoute(event, activityReceipt)
      if (personal) return personal
      // 对外事件与 onEvent 通道同理:operation_settled 自带落账后 task_status 后,
      // 停止/核验的 closed·halted 推送只经这条通道到达(唤醒面的对应事件已降审计)。
      publishTaskStatusChanged?.(event)
      if (!registry) return { consumed: false }
      return registry.routeOperationNotification(managerKey, event, activityReceipt).catch((err) => {
        console.error(
          `[manager-bootstrap] routeOperationNotification failed ` +
            `(manager=${managerKey}, worker=${event.worker_id}, kind=${event.kind}):`,
          err,
        )
        return { consumed: false }
      })
    },
    redactFailureReason: deps.redactFailureReason,
    builtinSpawnDefaults: resolveBuiltinRuntime,
    assertExecutionAdmission: deps.assertExecutionAdmission,
    personalTasks: deps.personalTasks,
    managedFileRpc: deps.managedFileRpc,
    assertExecutionProtectionReady: deps.assertExecutionProtectionReady,
    assertMaintenanceAdmission: () => assertWorkspaceExecutionAllowed(deps.dataRoot),
    assertExecutionPolicy: deps.assertExecutionPolicy,
    capabilityBundle: deps.capabilityBundle,
    computerUseEnv: deps.computerUseEnv,
    issueAgentCliCredential: deps.issueAgentCliCredential,
    hasRunningBg: deps.hasRunningBg,
    isExecutionReady: () => candidatesReady && !candidatesClosing && !deps.isClosing?.() && !maintenancePending(),
    isWorkspaceRelocationReady: () => candidatesReady && !candidatesClosing && !deps.isClosing?.(),
    listWorkerBackground: deps.listWorkerBackground,
    hasPendingWorkerNotification: deps.hasPendingWorkerNotification,
    readReviewBackgrounds: deps.readReviewBackgrounds,
    onContinuationSweep: async (managerKeys) => {
      if (!candidatesReady || candidatesClosing) return
      const keys = managerKeys ?? [...new Set((await ledger.listAllWorkers()).map((entry) => entry.managerKey))]
      for (const managerKey of keys) scheduleCandidates(managerKey)
    },
    isClosing: deps.isClosing,
    validateLegacyContinuationAuth: (auth) => principals.validateLegacyContinuationAuth(auth),
    fetchThreadHistory: async ({ channel_id, session_id, thread_id, after, limit }) => {
      const port = await deps.messagingDeps.resolveChannelPort(channel_id)
      const result = await deps.messagingDeps.rpcClient.call<
        {
          session_id: string
          thread_id: string
          time_range?: { after?: string }
          limit: number
        },
        { items?: ReadonlyArray<import('../workers/harness/thread-context.js').ThreadHistoryMessage> }
      >(
        port,
        'get_history',
        {
          session_id,
          thread_id,
          ...(after ? { time_range: { after } } : {}),
          limit: limit ?? 200,
        },
        deps.messagingDeps.moduleId,
        undefined,
        { timeoutMs: 20_000 },
      )
      return Array.isArray(result?.items) ? result.items : []
    },
  }

  // --- step 2:把空壳 Map 交给 harness ---
  const harness = new WorkerHarness({
    ...harnessDeps,
    ...(deps.onStorageWarning ? { onStorageWarning: deps.onStorageWarning } : {}),
  })
  const readOriginalNativeHistory = async (handle: IncarnationHandle) => {
    const original = await harness.readOriginalNativeHistory(handle)
    return original && { ...original, connectionHome: join(agentDir, 'worker-impls', 'runtime', handle.worker_id) }
  }

  // --- step 3 + 4:构造三个 adapter 时传 harness.handleStateChange,再 set 回同一个 Map ---
  adapters.set(
    'builtin',
    new BuiltinWorkerAdapter({
      dataDir: builtinDataDir,
      onStateChange: harness.handleStateChange,
      onNativeActivity: harness.handleNativeActivity,
      resolveRuntime: resolveBuiltinRuntime,
      onRuntimeConfigApplied: deps.onRuntimeConfigApplied,
      runtimeConfigAppliedGeneration: deps.runtimeConfigAppliedGeneration,
      resolveModelConfig: deps.resolveBuiltinModelConfig,
      traceHooks: deps.builtinTraceHooks,
      traceReader: deps.builtinTraceReader,
    }),
  )
  adapters.set(
    'claude-code',
    new ClaudeCodeAdapter({
      tmux,
      dataDir: adapterDataDir('claude-code'),
      readOriginalNativeHistory,
      readWorkspaceHistory: handle => handle.incarnation_id ? harness.workspaceHistoryRead(handle.worker_id, handle.incarnation_id) : Promise.resolve(null),
      onStateChange: harness.handleStateChange,
      onNativeActivity: harness.handleNativeActivity,
      ...(deps.resolveUserLevelBinary ? { resolveUserLevelBinary: () => deps.resolveUserLevelBinary!('claude-code') } : {}),
    }),
  )
  adapters.set(
    'codex',
    new CodexWorkerAdapter({
      tmux,
      dataDir: adapterDataDir('codex'),
      readOriginalNativeHistory,
      readWorkspaceHistory: handle => handle.incarnation_id ? harness.workspaceHistoryRead(handle.worker_id, handle.incarnation_id) : Promise.resolve(null),
      onStateChange: harness.handleStateChange,
      onNativeActivity: harness.handleNativeActivity,
      ...(deps.resolveUserLevelBinary ? { resolveUserLevelBinary: () => deps.resolveUserLevelBinary!('codex') } : {}),
    }),
  )

  // 发起人身份:唤醒边界异步解析一次,三个同步 thunk 读缓存(见 principal.ts 文件头)。
  const principals = new ManagerPrincipalStore(deps.principalResolver, principalBindings, () => new Date(deps.now()))

  const managersDir = join(agentDir, 'managers')
  const sessionStore = new ManagerSessionStore(managersDir, { onWarning: deps.onStorageWarning })
  const trustedHumanInputs = new TrustedHumanInputStore(managersDir, {
    now: deps.now,
    resolveSender: async (channelId, platformUserId) => {
      if (!deps.principalResolver.resolveChannelSender) throw new Error('Channel sender verification unavailable')
      return deps.principalResolver.resolveChannelSender(channelId, platformUserId)
    },
  })
  const conversationRequests = new ConversationRequestStore(managersDir, trustedHumanInputs, {
    now: deps.now,
    resolveSources: async source => {
      const bearer = deps.coreRuntimeBearer?.()
      if (!bearer) throw new Error('Request permission resolution requires the core runtime credential')
      const port = await deps.messagingDeps.getAdminPort()
      return deps.messagingDeps.rpcClient.callSensitive<{ source: typeof source }, ResolveRequestPermissionSourcesResult>(
        port, 'resolve_request_permission_sources', { source }, deps.messagingDeps.moduleId, { authorizationBearer: bearer })
    },
  })
  const resolveCurrentRequestSource = async (kind: import('./request-permission-sources.js').RequestPermissionSource['kind'], source: import('./request-permission-sources.js').ConversationRequestSource) => {
    const bearer = deps.coreRuntimeBearer?.()
    if (!bearer) throw new Error('Request source revalidation requires the core runtime credential')
    const result = await deps.messagingDeps.rpcClient.callSensitive<ResolveRequestPermissionSourceParams, ResolveRequestPermissionSourceResult>(
      await deps.messagingDeps.getAdminPort(), 'resolve_request_permission_source', { source, kind }, deps.messagingDeps.moduleId, { authorizationBearer: bearer })
    return result.source
  }
  requestGuard = new WorkerRequestGuard(ledger, workerContextStore, conversationRequests, resolveCurrentRequestSource)
  let candidatesReady = false
  let candidatesClosing = false
  const pendingCandidateManagers = new Set<ManagerKey>()
  const candidateRuns = new Map<ManagerKey, Promise<void>>()
  let candidateTail = Promise.resolve()
  const scheduleCandidates = (key: ManagerKey): void => {
    if (!candidatesReady || candidatesClosing || deps.isClosing?.() || maintenancePending()) return
    pendingCandidateManagers.add(key)
    if (candidateRuns.has(key)) return
    const run = candidateTail.then(async () => {
      // Recovery callers can proceed before this lower-priority work starts.
      await new Promise<void>(resolve => setImmediate(resolve))
      if (!pendingCandidateManagers.delete(key) || candidatesClosing || deps.isClosing?.() || maintenancePending()) return
      const board = await workboardStore.load(key)
      await harness.reconcileContinuationCandidates(key, board, use => workboardStore.withCurrentBoard(key, use))
    }).catch(error => console.error(`[manager-bootstrap] candidate reconciliation failed for ${key}:`, error))
      .finally(() => {
        candidateRuns.delete(key)
        if (pendingCandidateManagers.has(key)) scheduleCandidates(key)
      })
    candidateRuns.set(key, run)
    candidateTail = run
  }
  const workboardStore = new ManagerWorkboardStore(managersDir, deps.now, (key) => {
    registry?.onWorkboardChanged(key)
    scheduleCandidates(key)
  })
  if (deps.onStorageWarning) workboardStore.setStorageWarningHandler(deps.onStorageWarning)
  reconcileContinuationCandidatesForWorker = (workerId) => {
    void (async () => {
      const found = await ledger.findWorker(workerId)
      if (!found) return
      scheduleCandidates(found.managerKey)
    })().catch((error) => {
      console.error(`[manager-bootstrap] continuation candidate reconciliation failed for ${workerId}:`, error)
    })
  }
  const reflectionTurns = new WorkerTurnStore(workersDir)
  const reflectionEvidence = deps.reflectionEvidence ? new DailyReflectionEvidence({
    ...deps.reflectionEvidence, managersDir, store: sessionStore, ledger, harness, turns: reflectionTurns, isClosing: deps.isClosing,
    canReadWorker: async id => {
      try { const bound = await requestGuard.load(id); return !bound || bound.worker.origin.request!.execution_scope === 'group' } catch { return false }
    },
  }) : undefined
  const reflectionHosts = new Map<ManagerKey, DailyReflection>()
  const dailyReflectionFor = (key: ManagerKey): DailyReflection => {
    let host = reflectionHosts.get(key)
    if (!host) {
      host = new DailyReflection({ key, store: sessionStore, now: deps.now,
        capture: state => reflectionEvidence ? reflectionEvidence.capture(state) : Promise.reject(new Error('Reflection evidence unavailable')),
        read: (record, state) => reflectionEvidence ? reflectionEvidence.read(record, state) : Promise.reject(new Error('Reflection evidence unavailable')),
        analysisWorkers: async episodeIds => {
          const workers = (await ledger.listAllWorkers()).filter(({ worker }) =>
            worker.manager_key === key && worker.origin.spawned_by_episode && episodeIds.includes(worker.origin.spawned_by_episode))
          return Promise.all(workers.map(async ({ worker }) => {
            const turns = await reflectionTurns.list(worker.worker_id)
            return { worker_id: worker.worker_id, pending: worker.task.status === 'running' || (turns.length === 0 && worker.task.status !== 'closed')
              || turns.some(turn => turn.disposition.status === 'pending') }
          }))
        },
        onConfirmed: () => reflectionEvidence?.cleanupConfirmed() ?? Promise.resolve(0),
        confirm: params => deps.confirmDailyReflection ? deps.confirmDailyReflection(params) : Promise.reject(new Error('Reflection confirmation unavailable')),
      })
      reflectionHosts.set(key, host)
    }
    return host
  }
  const imagePolicies = new Map<string, boolean | undefined>()
  const voicePolicies = new Map<string, boolean>()
  const voicePorts = new Map<ManagerKey, import('./voice-output.js').VoiceOutputPort>()
  const voiceOutputFor: import('./registry.js').ManagerRegistryDeps['voiceOutputFor'] = deps.coreRuntimeBearer ? key => {
      const existing = voicePorts.get(key)
      if (existing) return existing
      const { channelId, sessionId } = splitManagerKey(key)
      const call = async <T>(method: import('crabot-shared').SensitiveRpcMethod, params: unknown, timeoutMs = 3000): Promise<T> => {
        if (candidatesClosing || deps.isClosing?.()) throw new Error('AGENT_SHUTTING_DOWN')
        const port = await deps.messagingDeps.resolveChannelPort(channelId)
        return deps.messagingDeps.rpcClient.callSensitive(port, method, params, deps.messagingDeps.moduleId, { authorizationBearer: deps.coreRuntimeBearer!(), timeoutMs })
      }
      const output = voiceOutputPort(join(deps.dataRoot, 'agent', 'voice-replies', createHash('sha256').update(key).digest('hex')), () => voicePolicies.get(channelId) === true, async params => {
        const target = params.delivery_context?.binding ?? params.voice_reply_context
        if (voicePolicies.get(channelId) !== true || target?.channel_id !== channelId || target.session_id !== sessionId) throw new Error('Voice reply target does not match the current Manager')
        return call('voice_output', params, params.event.type === 'reply_end' ? 30000 : 4000)
      }, { state: async () => {
          const port = await deps.messagingDeps.resolveChannelPort(channelId)
          const caps = await deps.messagingDeps.rpcClient.call<{}, { voice?: { protocol_version: number } }>(port, 'get_capabilities', {}, deps.messagingDeps.moduleId, undefined, { timeoutMs: 3000 })
          if (caps.voice?.protocol_version !== 9) throw new Error('Voice feedback protocol is not available')
          voicePolicies.set(channelId, true)
          return call('get_voice_output_state', { channel_id: channelId, session_id: sessionId })
        },
        receipt: id => call('get_voice_playback_receipt', { channel_id: channelId, session_id: sessionId, playback_id: id }) })
      voicePorts.set(key, output); return output
    } : undefined
  const requestRuntimeRoot = join(agentDir, 'conversation-requests')
  let voiceManagementHost: VoiceManagementHost
  requestRunner = new ConversationRequestRunner(requestRuntimeRoot, conversationRequests, {
    isRetired: deps.isRequestRetired,
    allWorkersClosed: async request => {
      if (!request.worker_ids.length) return false
      for (const id of request.worker_ids) {
        const found = await ledger.findWorker(id)
        if (!found || found.managerKey !== request.manager_key || found.worker.origin.request?.request_id !== request.request_id
          || found.worker.task.status !== 'closed') return false
      }
      return true
    },
    validateVoiceManagement: (key, requestId, result) => voiceManagementHost.validate(key, requestId, result),
    canRun: () => candidatesReady && !candidatesClosing && !deps.isClosing?.() && !maintenancePending(),
    timezone: deps.timezone ?? (() => 'Asia/Shanghai'),
    onSettled: key => { if (registry) void registry.refreshVoiceOutput(key).catch(() => { /* Preserve queued delivery when the terminal is unavailable. */ }) },
    validateVoiceDelivery: async (key, requestId, result) => {
      const port = voiceOutputFor?.(key)
      const record = port && findVoiceDelivery(port, item => item.playback_id === result.delivery_id && item.status === 'completed')
      const bound = result.binding.worker_id ? await requestGuard.load(result.binding.worker_id) : undefined
      if (!record?.binding || !isDeepStrictEqual(record.binding, result.binding) || record.binding.request_id !== requestId || record.binding.worker_id !== result.binding.worker_id
        || record.binding.worker_turn_id !== result.binding.worker_turn_id || record.text !== result.text || record.sent_at !== result.sent_at
        || !bound || bound.request.request_id !== requestId || bound.worker.origin.request?.execution_scope !== 'request') throw new Error('Voice delivery binding or receipt is not verified')
      await requestGuard.authorizeControl(result.binding.worker_id!, new ConversationRequestAuthority(conversationRequests, key, requestId, 'request', resolveCurrentRequestSource), async () => allowed)
    },
    validateEvent: async (key, requestId, event) => {
      const bound = await requestGuard.load(event.worker_id)
      if (!bound || bound.worker.manager_key !== key || bound.request.request_id !== requestId || bound.worker.origin.request!.execution_scope !== 'request') throw new Error('Invalid personal event binding')
      await requestGuard.authorizeControl(event.worker_id, new ConversationRequestAuthority(conversationRequests, key, requestId, 'request', resolveCurrentRequestSource), async () => allowed)
    },
    resolveCurrent: resolveCurrentRequestSource,
    createLoop: context => createConversationRequestLoop(context, { bootstrap: deps, harness, ledger, contexts: workerContextStore,
      canRun: () => candidatesReady && !candidatesClosing && !deps.isClosing?.() && !maintenancePending(),
      guard: requestGuard, policy: DEFAULT_MANAGER_COMPACTION_POLICY, root: requestRuntimeRoot,
      voiceOutput: voiceOutputFor?.(context.request.manager_key) }),
  })
  voiceManagementHost = new VoiceManagementHost({ requests: conversationRequests, runner: requestRunner, resolveCurrent: resolveCurrentRequestSource,
    call: async input => {
      const bearer = deps.coreRuntimeBearer?.()
      if (!bearer || candidatesClosing || deps.isClosing?.()) throw new Error('CAPABILITY_UNKNOWN')
      return deps.messagingDeps.rpcClient.callSensitive(await deps.messagingDeps.getAdminPort(), 'voice_agent_action', input,
        deps.messagingDeps.moduleId, { authorizationBearer: bearer })
    },
  })
  const sharedProjectLedger: ToolFaceDeps['projectDocs']['ledger'] = {
    listWorkers: async (key, filter) => {
      const visible = []
      for (const worker of await ledger.listWorkers(key)) {
        if (filter && !filter(worker)) continue
        try { const bound = await requestGuard.load(worker.worker_id); if (!bound || bound.worker.origin.request!.execution_scope === 'group') visible.push(worker) } catch { /* Unverifiable metadata stays out of shared results. */ }
      }
      return visible
    },
    findWorker: async id => {
      const found = await ledger.findWorker(id)
      if (!found) return undefined
      const bound = await requestGuard.load(id)
      return bound?.worker.origin.request?.execution_scope === 'request' ? undefined : found
    },
  }
  registry = new ManagerRegistry({
    voiceOutputFor,
    onVoiceDeliveryCompleted: async (key, result) => {
      if (!result.binding.worker_id) return false
      const turn = await harness.getWorkerTurn(result.binding.worker_id, result.binding.worker_turn_id)
      if (!result.binding.request_id) return turn?.disposition.status === 'resolved'
      const bound = await requestGuard.load(result.binding.worker_id)
      if (!bound || bound.request.request_id !== result.binding.request_id || bound.worker.manager_key !== key) throw new Error('Voice result owner unavailable')
      if (turn?.disposition.status === 'resolved') return true
      if (bound.worker.origin.request?.execution_scope !== 'request') return false
      await requestRunner.routeVoiceDelivery(key, result.binding.request_id, result); return true
    },
    dailyReflectionFor,
    traceWriter: deps.traceWriter,
    onAdminChatWakeConsumed: deps.onAdminChatWakeConsumed,
    onAdminChatWakeProtectionBlocked: deps.onAdminChatWakeProtectionBlocked,
    onWorkboardAdminUpdateConsumed: deps.onWorkboardAdminUpdateConsumed,
    store: sessionStore,
    policy: DEFAULT_MANAGER_COMPACTION_POLICY,
    harness,
    ledger,
    adapter: deps.managerAdapter,
    model: deps.managerModel,
    preparePermissions: key => principals.refreshForNonHumanWake(key),
    observeTools: async (key, episodeId, tools) => {
      const owner = encodeURIComponent(key)
      await persistObservation(join(managersDir, owner, 'execution-observation.json'),
        requestObservation(tools, { role: 'manager', impl: 'manager', source: 'manager_request', constraints: [`episode=${episodeId}`] }))
    },
    onRuntimeConfigApplied: deps.onRuntimeConfigApplied,
    runtimeConfigAppliedGeneration: deps.runtimeConfigAppliedGeneration,
    onLlmRetry: deps.onLlmRetry,
    thinking: deps.managerThinking,
    contextWindowTokens: deps.managerContextWindowTokens,
    supportsVision: deps.managerSupportsVision,
    imagesOnDemand: (key) => {
      const channelId = splitManagerKey(key).channelId
      return imagePolicies.has(channelId) && imagePolicies.get(channelId) !== false
    },
    quotedPrefetch: deps.messagingDeps,
    now: () => new Date(deps.now()),
    isClosing: deps.isClosing,
    assertExecutionAdmission: () => assertWorkspaceExecutionAllowed(deps.dataRoot),
    assertExecutionProtectionReady: deps.assertExecutionProtectionReady,
    readCurrentWorkboard: (key) => workboardStore.load(key),
    timezone: deps.timezone,
    managerKeyFor: (key) => key,
    // 人类唤醒建立原主体绑定和当前观察；每轮及实际调用仍按同一绑定重新核实权限。
    recordHumanInputs: (key, messages) => trustedHumanInputs.capture(key, messages),
    onHumanWake: async (key, principal) => {
      const current = await principals.resolve(key, principal)
      appliedManagerPermissions.set(key, JSON.stringify(current.permissions))
      return current.permissions
    },
    beforeWake: async (key, envelope) => {
      const { channelId } = splitManagerKey(key)
      if (deps.coreRuntimeBearer && key !== SYSTEM_TASKS_MANAGER_KEY && !voicePolicies.has(channelId)) {
        try {
          const port = await deps.messagingDeps.resolveChannelPort(channelId)
          const caps = await deps.messagingDeps.rpcClient.call<{}, { voice?: { protocol_version: number } }>(port, 'get_capabilities', {}, deps.messagingDeps.moduleId, undefined, { timeoutMs: 3000 })
          voicePolicies.set(channelId, caps.voice?.protocol_version === 9)
        } catch { /* no unverified voice exception */ }
      }
      const wake = envelope?.wake
      if (wake?.kind === 'human_messages' || wake?.kind === 'attention_flush') {
        if (wake.messages.some(message => collectInboundImages(message).length > 0)) imagePolicies.set(channelId, false)
        else if (wake.messages.some(message => message.content.image_quality !== undefined)) imagePolicies.set(channelId, true)
      }
      if (key !== SYSTEM_TASKS_MANAGER_KEY && imagePolicies.get(channelId) === undefined
        && (await sessionStore.load(key)).imageRefs?.length) {
        try {
          const port = await deps.messagingDeps.resolveChannelPort(channelId)
          const caps = await deps.messagingDeps.rpcClient.call<{}, { supports_image_fetch?: boolean }>(
            port, 'get_capabilities', {}, deps.messagingDeps.moduleId)
          imagePolicies.set(channelId, caps.supports_image_fetch === true)
        } catch {
          // 历史引用质量不明且能力不可查询时，先只保留文字，下次唤醒重查。
          imagePolicies.set(channelId, undefined)
        }
      }
      if (
        envelope?.wake.kind !== 'human_messages'
        && envelope?.wake.kind !== 'attention_flush'
      ) await principals.refreshForNonHumanWake(key)
    },
    // scheduled 唤醒边界(§4.4"权限按 `Schedule.creator_friend_id` 解析,`is_builtin` 按 master
    // 等价"):按**调度自己的身份**解析,不碰该会话的发起人缓存(既不读也不写)。
    //
    // - `is_builtin` 或 creator 为空 → master 等价。这里返回 null 而不是去解析一份 master 档位:
    //   `narrowWorkerPermissions(base, null)` 沿用历史 worker 档位；新增桌面能力必须有明确
    //   主体授权，不由此系统回退开放。
    // - 有 creator → 按该 friend 解析。`sessionType` 取该会话上一次解析出来的私/群(未知按
    //   'private'):这一项只影响 admin 侧解析路径。2026-08-30 群聊权限群级统一(PR #133)后,
    //   群聊会话猜成 'private' 是**更宽**而非更严(master creator 拿回 master_private、普通
    //   creator 拿 friend∪session 并集,均 ≥ 群档位)——agent 重启后该群尚未被人类消息唤醒过
    //   的窗口内可达;已记 PROGRESS follow-up(schedule 权限语义属 spec 非目标,另行立项)。
    onScheduleWake: async ({ creatorFriendId, isBuiltin, targetSession, requireShell }) => {
      if (isBuiltin) return null
      if (!targetSession?.type) {
        throw new RpcError('AGENT_SCHEDULE_AUTH_UNAVAILABLE', 'Schedule target 不完整', {
          disable_schedule: false,
          reason: 'target context unavailable',
        })
      }
      if (targetSession.type === 'private' && !creatorFriendId) {
        throw new RpcError('AGENT_SCHEDULE_AUTH_REVOKED', 'Schedule 创建者已失效', {
          disable_schedule: true,
          reason: 'private creator unavailable',
        })
      }
      const isAdminChatMaster = targetSession.type === 'private'
        && targetSession.channel_id === 'admin-web'
        && targetSession.session_id === 'admin-chat'
        && creatorFriendId === 'master'
      if (targetSession.type === 'private' && !isAdminChatMaster) {
        try {
          if (!await deps.principalResolver.getFriend?.(creatorFriendId!)) {
            throw new RpcError('AGENT_SCHEDULE_AUTH_REVOKED', 'Schedule 创建者已失效', {
              disable_schedule: true,
              reason: 'private creator unavailable',
            })
          }
        } catch (error) {
          if (error instanceof RpcError) throw error
          const missing = error instanceof Error && error.message.includes('Friend not found')
          throw new RpcError(
            missing ? 'AGENT_SCHEDULE_AUTH_REVOKED' : 'AGENT_SCHEDULE_AUTH_UNAVAILABLE',
            missing ? 'Schedule 创建者已失效' : 'Schedule 权限解析暂不可用',
            { disable_schedule: missing, reason: missing ? 'private creator unavailable' : 'permission resolver unavailable' },
          )
        }
      }
      let permissions: import('../types.js').ResolvedPermissions | null
      try {
        permissions = applyGroupScopeFallback(
          await deps.principalResolver.resolvePermissions({
            ...(targetSession.type === 'private' ? { senderFriendId: creatorFriendId! } : {}),
            channelId: targetSession.channel_id,
            sessionId: targetSession.session_id,
            sessionType: targetSession.type,
          }),
          targetSession.type,
          targetSession.session_id,
        )
      } catch {
        throw new RpcError('AGENT_SCHEDULE_AUTH_UNAVAILABLE', 'Schedule 权限解析暂不可用', {
          disable_schedule: false,
          reason: 'permission resolver unavailable',
        })
      }
      if (!permissions) {
        throw new RpcError('AGENT_SCHEDULE_AUTH_UNAVAILABLE', 'Schedule 权限解析暂不可用', {
          disable_schedule: false,
          reason: 'permission resolver unavailable',
        })
      }
      if (permissions.cli_access.schedule !== 'write' || (requireShell && !permissions.tool_access.shell)) {
        throw new RpcError('AGENT_SCHEDULE_AUTH_REVOKED', 'Schedule 执行权限已撤销', {
          disable_schedule: true,
          reason: requireShell ? 'schedule or shell permission revoked' : 'schedule permission revoked',
        })
      }
      return permissions
    },
    toolFace: (key, isSystemThread, scheduleIdentity, humanPrincipal, principalPermissions, traceHooks, wakeEvent, faceState) => {
      // Capture at tool-face construction. Calling the resulting factory later must not
      // pick up a regrant/new generation from a subsequent wake.
      const legacyAuthTemplate = principals.captureLegacyContinuationAuth(key)
      const isWorkboardSystemInput = wakeEvent?.kind === 'workboard_admin_update'
        || wakeEvent?.kind === 'workboard_idle_review'
      const managerPrincipal = principals.get(key)
      const target = channelSessionFromManagerKey(key)
      const targetSessionType = scheduleIdentity?.targetSession?.type
        ?? humanPrincipal?.sessionType
        ?? managerPrincipal?.principal.sessionType
      const scheduleTarget = scheduleIdentity?.targetSession
        ?? (targetSessionType ? { ...target, type: targetSessionType } : undefined)
      const schedulePrincipal = scheduleIdentity
        ? undefined
        : humanPrincipal ?? managerPrincipal?.principal
      const scheduleCreatorFriendId = scheduleIdentity
        ? (scheduleIdentity.isBuiltin ? undefined : scheduleIdentity.creatorFriendId)
        : schedulePrincipal?.friend?.id
      const scheduleMasterAuthorization = !scheduleIdentity && managerPrincipal?.principal.sessionType === 'private'
        ? principals.currentMasterAuthorization(key)
        : undefined
      const profile = managerToolProfileForSchedule(scheduleIdentity)
      const builtinPermissions = scheduleIdentity?.isBuiltin === true ? builtinWorkflowPermissions(profile) : undefined
      let managerPermissions = scheduleIdentity
        ? (builtinPermissions ?? principalPermissions)
        : managerPrincipal?.permissions ?? undefined
      const mcpCreatorFriendId = scheduleIdentity
        ? (scheduleIdentity.isBuiltin ? undefined : scheduleIdentity.creatorFriendId)
        : managerPrincipal?.principal.friend?.id
      const mcpAccessContext: ManagerMcpAccessContext = {
        managerKey: key,
        targetSession: scheduleTarget,
        profile,
        ...(mcpCreatorFriendId ? { creatorFriendId: mcpCreatorFriendId } : {}),
        ...(scheduleIdentity?.isBuiltin !== undefined ? { isBuiltin: scheduleIdentity.isBuiltin } : {}),
        ...(managerPermissions ? { permissions: managerPermissions } : {}),
      }
      const builtinActor = profile === 'daily_reflection' ? 'builtin_reflection'
        : profile === 'memory_graph_rebuild' ? 'builtin_graph_rebuild' : undefined
      const memoryPrincipal = scheduleIdentity ? undefined : managerPrincipal
      const baseMemory = memoryContextFor(key, memoryPrincipal)
      const memoryScene = targetSessionType === 'group'
        ? { type: 'group_session' as const, channel_id: scheduleTarget!.channel_id, session_id: scheduleTarget!.session_id }
        : scheduleCreatorFriendId ? { type: 'friend' as const, friend_id: scheduleCreatorFriendId } : baseMemory.accessContext.scene
      const makeMemoryContext = (permissions: ResolvedPermissions | undefined, master: boolean): MemoryTaskContext => ({
        ...baseMemory,
        sessionType: targetSessionType,
        senderFriendId: scheduleCreatorFriendId,
        scopes: [...(permissions?.memory_scopes ?? [])],
        isMasterPrivate: master,
        sourceType: builtinActor ? 'reflection' : 'conversation',
        accessContext: { actor_kind: builtinActor ?? (master ? 'master_private' : 'conversation'),
          memory_enabled: builtinActor !== undefined || permissions?.tool_access.memory === true,
          ...(memoryScene ? { scene: memoryScene } : {}) },
      })
      const memoryContext = makeMemoryContext(managerPermissions, !!scheduleMasterAuthorization)
      memoryContext.resolveContext = async () => {
        if (builtinActor) return makeMemoryContext(managerPermissions, false)
        if (!scheduleTarget) return makeMemoryContext(undefined, false)
        const fresh = await deps.principalResolver.resolvePermissions({
          ...(scheduleTarget.type === 'private' && scheduleCreatorFriendId ? { senderFriendId: scheduleCreatorFriendId } : {}),
          channelId: scheduleTarget.channel_id, sessionId: scheduleTarget.session_id, sessionType: scheduleTarget.type,
        })
        const master = !!scheduleMasterAuthorization && await principals.validateMasterAuthorization(scheduleMasterAuthorization)
        return makeMemoryContext(applyGroupScopeFallback(fresh, scheduleTarget.type, scheduleTarget.session_id) ?? undefined, master)
      }
      const projectDocSummarizer = deps.projectDocSummarizer?.(observation => {
        const traceId = traceHooks?.currentTraceId()
        if (!traceId || !deps.traceWriter) return
        try {
          deps.traceWriter.appendSpan(traceId, {
            span_id: `project-doc-summary-${randomUUID()}`,
            parent_span_id: `root-${traceId}`,
            type: 'llm_call',
            status: observation.status === 'completed' ? 'completed' : 'failed',
            started_at: observation.started_at,
            ended_at: observation.ended_at,
            duration_ms: observation.duration_ms,
            details: {
              kind: 'project_doc_summary',
              purpose: 'project_doc_summary',
              model_id: observation.model_id,
              path: observation.path,
              digest: observation.digest,
              ...(observation.usage ? { usage: observation.usage } : {}),
              ...(observation.error ? { error: observation.error } : {}),
            },
          })
        } catch { /* observation must not change the tool result */ }
      })
      return buildManagerToolFace({
        dailyReflection: dailyReflectionFor(key),
        describeExecutionTools: deps.describeExecutionTools,
        preparePermissions: async () => {
          if (!scheduleIdentity) return principals.refreshForNonHumanWake(key)
          if (scheduleIdentity.isBuiltin) return
          if (!scheduleTarget || (scheduleTarget.type === 'private' && !scheduleCreatorFriendId)) throw new Error('CAPABILITY_UNKNOWN: Schedule identity unavailable')
          const current = await deps.principalResolver.resolvePermissions({ channelId: scheduleTarget.channel_id, sessionId: scheduleTarget.session_id,
            sessionType: scheduleTarget.type, ...(scheduleTarget.type === 'private' ? { senderFriendId: scheduleCreatorFriendId } : {}) })
          if (!current) throw new Error('CAPABILITY_UNKNOWN: Schedule permissions unavailable')
          managerPermissions = applyGroupScopeFallback(current, scheduleTarget.type, scheduleTarget.session_id) ?? undefined
        },
        resolveWorkerPermissions: workerId => harness.currentWorkerPermissions(workerId),
        readExecutionObservation: (workerId, incarnationId, impl) => readObservation(observationFile(workersDir, workerId, incarnationId),
          executionObservation({ role: 'worker', impl, source: 'legacy', state: 'legacy_unknown', worker_id: workerId, incarnation_id: incarnationId,
            constraints: ['无该化身记录，历史工具未知。'] })),
        harness,
        workerImplSnapshot: deps.workerImplSnapshot,
        readWorkerActivity: deps.readWorkerActivity,
        readWorkerSubagents: deps.readWorkerSubagents,
        readWorkerSubagentDetail: deps.readWorkerSubagentDetail,
        readWorkerSubagentTrace: deps.readWorkerSubagentTrace,
        workerContext: () => ({
          managerKey: key,
          // P6-A §6.6：当前 episode trace id 由 registry 桥惰性读取（tool call 发生时才取），
          // spawn 成功后经 onWorkerSpawned 回写同一 trace 的 spawned_worker_ids。
          episodeId: traceHooks?.currentTraceId(),
          onWorkerSpawned: traceHooks?.onWorkerSpawned,
          reportTo: target,
          ...(targetSessionType ? { targetSession: { ...target, type: targetSessionType } } : {}),
          // 权限身份(§4.4"权限按 Schedule.creator_friend_id 解析"):内置 schedule 不以
          // 任何 friend 的名义执行，creator 显式留空。工具入口与 Worker 派发所需的主体
          // 快照由上面的内置工作流最小权限常量提供，不把 builtin 改写成某个 friend id。
          //
          // 人类消息使用本批发言者；私聊非人类唤醒使用 beforeWake 刷新过的 session
          // 主体。没有新发言不等于没有委托身份，creator 必须随同会话权限传给 Worker。
          // 群聊仍不把最近发言者作为自动派发身份，Schedule 保持自己的主体。
          creatorFriendId: scheduleIdentity
            ? (scheduleIdentity.isBuiltin ? undefined : scheduleIdentity.creatorFriendId)
            : humanPrincipal?.friend?.id ?? managerPrincipal?.principal.friend?.id,
          // 固定任务主体：普通 schedule/会话在调用前刷新；内置工作流沿用最小主体常量。
          principalPermissions: (scheduleIdentity ? managerPermissions : principals.get(key)?.permissions) ?? undefined,
          legacyContinuationAuth: (targetManagerKey) => principals.bindLegacyContinuationAuth(
            legacyAuthTemplate,
            targetManagerKey,
          ),
          // scheduled 触发(不论有无目标 session)记 'scheduled';系统线程的其余唤醒
          // (查不到监护 session 的 worker 事件)记 'system';人类消息记 'message'。
          triggerType: scheduleIdentity ? 'scheduled' : isWorkboardSystemInput || isSystemThread ? 'system' : 'message',
        }),
        voice: traceHooks?.isVoice?.() === true,
        requestAuthorization: targetSessionType === 'group' && !isSystemThread && !scheduleIdentity ? 'shared' : undefined,
        requestGuard,
        executeRequest: targetSessionType === 'group' && !isSystemThread && !scheduleIdentity ? input => {
          const inputs = traceHooks?.requestInputs() ?? []
          const source = resolveExecuteRequestSource(inputs, input.quote)
          return requestRunner.execute(key, inputs, { source_id: source.source_id, ...(input.quote !== undefined ? { quote: input.quote } : {}), delivery: input.delivery }, traceHooks?.voiceReplyContextForSource(source.source_id), traceHooks?.onSuccessfulSendMessage)
        } : undefined,
        workerRequestControl: targetSessionType === 'group' && !isSystemThread && !scheduleIdentity ? { scope: 'shared', authority: async operation => {
          if (!operation.worker_id) return undefined
          const found = await ledger.findWorker(operation.worker_id)
          if (!found || found.managerKey !== key) return undefined
          const bound = await requestGuard.load(operation.worker_id)
          if (!bound || bound.worker.origin.request?.execution_scope !== 'group') return undefined
          return new ConversationRequestAuthority(conversationRequests, key, bound.request.request_id, 'group', resolveCurrentRequestSource)
        } } : undefined,
        messagingDeps: { ...deps.messagingDeps, voiceReplyContext: traceHooks?.voiceReplyContext },
        // send_message 省略 channel_id 时使用的 manager 归属目标与结构化 Session 观察索引
        // （spec 2026-09-03-tool-input-repair）。两条桥都在工具调用时动态读取当前 Loop。
        managerTarget: target,
        sessionChannelsFor: traceHooks?.sessionChannelsFor,
        onObservedSessionTargets: traceHooks?.onObservedSessionTargets,
        onPostSendAction: traceHooks?.onPostSendAction,
        // 当前 episode 的目标/角色；每次 Memory 调用重新校验权限和 MasterAuthorization。
        memoryServer: deps.memoryServerFor(memoryContext),
        callAdmin: deps.callAdmin,
        getRuntimeConfigSummary: deps.getRuntimeConfigSummary,
        ...(deps.getUsageSummary ? { getUsageSummary: deps.getUsageSummary } : {}),
        profile,
        faceState,
        candidatePermissions: managerPermissions ?? undefined,
        externalMcpTools: deps.managerMcpToolsFor?.(mcpAccessContext),
        authorizeExternalMcpTool: deps.managerMcpToolAuthorization
          ? (tool) => deps.managerMcpToolAuthorization!({
              ...mcpAccessContext,
              toolName: tool.name,
              ...(tool.category ? { category: tool.category } : {}),
            })
          : undefined,
        schedule: {
          ...(scheduleTarget ? { targetSession: scheduleTarget } : {}),
          ...(scheduleCreatorFriendId ? { creatorFriendId: scheduleCreatorFriendId } : {}),
          canCreate: scheduleIdentity?.isBuiltin !== true && scheduleCreatorFriendId !== undefined,
          resolvePermissions: async () => {
            if (!scheduleTarget || (scheduleTarget.type === 'private' && !scheduleCreatorFriendId)) return null
            return applyGroupScopeFallback(
              await deps.principalResolver.resolvePermissions({
                ...(scheduleTarget.type === 'private'
                  ? { senderFriendId: scheduleCreatorFriendId! }
                  : {}),
                channelId: scheduleTarget.channel_id,
                sessionId: scheduleTarget.session_id,
                sessionType: scheduleTarget.type,
              }),
              scheduleTarget.type,
              scheduleTarget.session_id,
            )
          },
          ...(scheduleMasterAuthorization ? { masterAuthorization: scheduleMasterAuthorization } : {}),
          validateMasterAuthorization: (auth) => principals.validateMasterAuthorization(auth),
        },
        selfManagement: {
          actorLabel: scheduleCreatorFriendId ? `friend:${scheduleCreatorFriendId}` : `manager:${key}`,
          ...(deps.getMcpLiveStatuses ? { getMcpLiveStatuses: deps.getMcpLiveStatuses } : {}),
          ...(deps.syncRuntimeConfig ? { syncRuntimeConfig: deps.syncRuntimeConfig } : {}),
          resolvePermissions: async () => {
            if (scheduleIdentity?.isBuiltin) return builtinPermissions ?? null
            if (scheduleTarget && (scheduleTarget.type !== 'private' || scheduleCreatorFriendId)) {
              return applyGroupScopeFallback(
                await deps.principalResolver.resolvePermissions({
                  ...(scheduleTarget.type === 'private' ? { senderFriendId: scheduleCreatorFriendId! } : {}),
                  channelId: scheduleTarget.channel_id,
                  sessionId: scheduleTarget.session_id,
                  sessionType: scheduleTarget.type,
                }),
                scheduleTarget.type,
                scheduleTarget.session_id,
              )
            }
            return principals.get(key)?.permissions ?? managerPermissions ?? null
          },
        },
        isSystemThread,
        isBuiltinDailyReflection:
          scheduleIdentity?.isBuiltin === true && scheduleIdentity.taskType === 'daily_reflection',
        authorization: () => principals.currentMasterAuthorization(key),
        validateMasterAuthorization: (auth) => principals.validateMasterAuthorization(auth),
        hasSuccessfulWorkerDelivery: traceHooks?.hasSuccessfulWorkerDelivery,
        onWorkerTurnInspected: traceHooks?.onWorkerTurnInspected,
        hasSuccessfulSendMessageTo: traceHooks?.hasSuccessfulSendMessageTo,
        onSuccessfulSendMessage: traceHooks?.onSuccessfulSendMessage,
        hasContinuedWorker: traceHooks?.hasContinuedWorker,
        onWorkerContinuation: traceHooks?.onWorkerContinuation,
        cancelPendingDelegation: traceHooks?.cancelPendingDelegation,
        workboard: { store: workboardStore, managerKey: key, now: () => Date.parse(deps.now()) },
        projectDocs: {
          ledger: sharedProjectLedger,
          managedWorkspace: (id, workspace) => harness.managedWorkspaceScope(id, workspace),
          historyWorkspace: (id, incarnation) => harness.workspaceHistoryRead(id, incarnation),
          hasHistoryWorkspace: () => harness.hasWorkspaceHistory(),
          readWorkerContext: (workerId) => workerContextStore.read(workerId),
          managerKey: key,
          managerPrincipalPermissions: managerPermissions ?? undefined,
          supportsVision: deps.managerSupportsVision,
          ...(projectDocSummarizer ? { summarizer: projectDocSummarizer } : {}),
        },
      })
    },
    // system prompt 的「对话对象档案」段(§4.2 5b/5d):场景画像 + crab 在该渠道的
    // @handle,由唤醒边界解析好放在缓存里(见 principal.ts `renderDialogProfile`)。
    // 「待处理通知」仍无解析入口,继续留空——prompt.ts 对缺省有处理。
    promptInputs: (key) => {
      const cached = principals.get(key)
      const dialogProfile = cached?.dialogProfile
      const adminPersonality = deps.managerPersonality?.()
      const locale = deps.locale?.()
      return {
        ...(dialogProfile ? { dialogProfile } : {}),
        ...(cached?.principal.sessionType === 'group' ? { isGroup: true } : {}),
        ...(adminPersonality ? { adminPersonality } : {}),
        ...(locale ? { locale } : {}),
      }
    },
  })

  let disposePromise: Promise<void> | undefined
  const dispose = (): Promise<void> => {
    if (disposePromise) return disposePromise
    disposePromise = (async () => {
      candidatesClosing = true
      await Promise.all(candidateRuns.values())
      registry?.dispose()
      await requestRunner.dispose()
      const results = await Promise.allSettled(
        [...adapters.values()].map((adapter) => Promise.resolve().then(() => adapter.dispose())),
      )
      const errors = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : [])
      if (errors.length > 0) {
        const error = new Error('Failed to dispose one or more worker adapters') as Error & { errors: unknown[] }
        error.errors = errors
        throw error
      }
    })()
    return disposePromise
  }

  return {
    voiceManagementReady: payload => voiceManagementHost.ready(payload),
    refreshPermissions: async configRevision => {
      for (const { key } of registry.listActiveManagers()) {
        try {
          const previous = appliedManagerPermissions.get(key) ?? JSON.stringify(principals.get(key)?.permissions ?? null)
          await principals.refreshForNonHumanWake(key)
          const current = JSON.stringify(principals.get(key)?.permissions ?? null)
          if (previous !== current) registry.routePermissionUpdate(key, configRevision)
          appliedManagerPermissions.set(key, current)
        } catch (error) { console.warn('[manager-bootstrap] Permission refresh pending:', key, error) }
      }
      await requestRunner.refreshPermissions(configRevision)
      await harness.refreshPermissions()
    },
    startContinuationReconciliation: async () => {
      if (candidatesClosing || deps.isClosing?.()) return
      candidatesReady = true
      await requestRunner.recoverPending()
      await harness.refreshPermissions()
      const bearer = deps.coreRuntimeBearer?.()
      if (bearer) {
        try {
          const pending = await deps.messagingDeps.rpcClient.callSensitive<{}, { operations: import('crabot-shared').VoiceAgentManagementReadyPayload[] }>(await deps.messagingDeps.getAdminPort(), 'get_pending_voice_agent_operations', {}, deps.messagingDeps.moduleId, { authorizationBearer: bearer })
          for (const locator of pending.operations) { try { await voiceManagementHost.ready(locator) } catch { /* Original operation remains pending. */ } }
        } catch { /* Admin reissues the durable management locators after it becomes ready. */ }
      }
      for (const { managerKey } of await ledger.listAllWorkers()) scheduleCandidates(managerKey)
      await Promise.all(candidateRuns.values())
    },
    ledger,
    workspaces,
    harness,
    registry,
    adapters,
    principals,
    principalBindings,
    trustedHumanInputs,
    conversationRequests,
    requestRunner,
    requestGuard,
    builtinDataDir,
    store: sessionStore,
    dailyReflectionFor,
    cleanupReflectedEpisodes: () => reflectionEvidence?.cleanupConfirmed() ?? Promise.resolve(0),
    workboard: workboardStore,
    dispose,
  }
}

/**
 * 显式的启动对账入口(§12),与构造分离——由调用方决定何时调(建议:启动后异步跑一次,
 * 失败仅 warn)。
 *
 * `scanOrphans` 必须先于后续两项,理由见 `harness.reconcileOnStartup` 的方法注释:`scanOrphans` 修的是
 * builtin adapter 自己 dataDir 下 meta 文件那份"进程内存活状态"私有真相(进程重启后
 * state==='running' 的 meta 必是孤儿),必须先把它改写成 exited(crashed);否则
 * `reconcileOnStartup` 调 `builtin.state()` 时会读到过期的 'running',把已经不存在的化身
 * 误判进 revived 桶。
 */
export async function reconcileManagerStack(stack: ManagerStack): Promise<ReconcileReport> {
  await stack.principals.init()
  await BuiltinWorkerAdapter.scanOrphans(stack.builtinDataDir)
  // CLI 重建 runtime 时会重新安装原生 session 的追加监听；先建立缺失的 high-water，才能避免
  // 第一次追加回调把升级前会话重放成新 activity。
  await stack.harness.reconcileNativeActivityOnStartup()
  const report = await stack.harness.reconcileOnStartup()
  const builtin = stack.adapters.get('builtin')
  if (builtin instanceof BuiltinWorkerAdapter) {
    // idle builtin 的 trace 写者在首次 burst 前由 ensureTraceId 按需恢复；启动只收口 deferred trace，不遍历 idle 历史。
    await builtin.reconcileTraces([])
  }
  await stack.harness.reconcileInputDeliveriesOnStartup()
  await stack.harness.reconcileQueryReceiptsOnStartup()
  await stack.harness.reconcileControlOperationsOnStartup()
  return report
}
