import { bindWorkerRequestTool } from './worker-request-context.js'
import { buildExecuteRequestTool } from './execute-request.js'
import { buildVoiceTools, VOICE_TOOL_NAMES, VOICE_FAMILY_DESCRIPTION, type VoiceManagementPort } from './voice-tools.js'
import { authorizeTool, roleAuthorization, entryAuthorization, allowed, denied } from '../../permissions/tool-authorization.js'
/**
 * Manager 能力目录与 episode 工具投影 —— protocol-agent-v3.md §4.3。
 * 内置 messaging、memory、Worker、自省、任务板和项目文档仍按白名单构造；
 * 外部 MCP 另经授权和兼容过滤；固定核心后的定义按 episode 加载顺序投影，MCP 快照在后续 turn 刷新。
 *
 * @see crabot-docs/protocols/protocol-agent-v3.md §4.3
 */

import { buildDailyReflectionTools, type DailyReflection } from '../daily-reflection.js'
import { createExecutionCapabilitiesTool, type DescribeExecutionTools } from './execution-capabilities.js'
import { createGuidanceTool } from '../../guidance/catalog.js'
import { z } from 'zod/v4'
import { RpcError, type CliDomain } from 'crabot-shared'
import { defineTool } from '../../engine/index.js'
import type { ToolDefinition, ToolCallResult } from '../../engine/index.js'
import type { McpServer } from '../../mcp/mcp-helpers.js'
import { mcpServerToToolDefinitions } from '../../agent/mcp-tool-bridge.js'
import { managedMcpParallelRead } from '../../agent/managed-mcp-calls.js'
import { CRAB_MEMORY_MANAGER_TOOL_NAMES } from '../../mcp/crab-memory.js'
import { buildMessagingTools, createSendMessageChannelRepair } from '../../mcp/crab-messaging.js'
import type {
  CrabMessagingDeps,
  MessagingTool,
  MessagingToolSet,
  SessionChannelLookup,
  SessionTarget,
} from '../../mcp/crab-messaging.js'
import { buildWorkerTools, getEffectiveWorkerContext, isFrozenWorkerContext } from './worker-tools.js'
import type { WorkerHarness } from '../../workers/harness/harness'
import type { CancelPendingDelegationResult } from '../delegation-review.js'
import {
  buildCrabotInfoTools,
  requiredDomainForInspectCrabotView,
  type InspectCrabotUsageParams,
  type ManagerScheduleToolsContext,
  type ManagerSelfManagementContext,
} from './crabot-info.js'
import type { MasterAuthorization } from '../principal.js'
import { buildWorkboardTools } from './workboard-tools.js'
import type { ManagerWorkboardStore } from '../workboard-store.js'
import { buildProjectDocTools, authorizeProjectRoot, checkProjectFileAccess, type ProjectDocToolDeps } from './project-doc-tools.js'
import {
  ManagerToolCatalog,
  ToolSearchInputError,
  toolSearchQueryStats,
  serializedToolBytes,
  type ManagerToolFaceState,
  type ManagerToolProfile,
} from './tool-catalog.js'

export interface ToolFaceDeps {
  readonly preparePermissions?: () => Promise<void>
  readonly resolveWorkerPermissions?: (workerId: string) => Promise<import('../../types.js').ResolvedPermissions | null>
  readonly voiceManagement?: VoiceManagementPort
  /** Host request boundary applied before catalog projection, including MCP refresh. */
  readonly decorateTool?: (tool: ToolDefinition) => ToolDefinition
  readonly workerRequestControl?: import('./worker-request-context.js').WorkerRequestControl
  readonly requestGuard?: import('../../workers/harness/request-guard.js').WorkerRequestGuard
  readonly requestAuthorization?: 'shared' | 'request'
  readonly executeRequest?: (input: import('../conversation-request.js').ExecuteConversationRequestInput) => Promise<import('../conversation-request.js').ExecuteConversationRequestResult>
  readonly voice?: boolean
  readonly dailyReflection?: DailyReflection
  readonly describeExecutionTools?: DescribeExecutionTools
  readonly readExecutionObservation?: (workerId: string, incarnationId: string, impl: import('../../workers/types.js').WorkerImplId) => Promise<import('crabot-shared').ExecutionObservation>
  readonly harness: WorkerHarness
  /** P6-C §7：list_worker_implementations 的 registry snapshot getter。 */
  readonly workerImplSnapshot?: import('./worker-tools.js').WorkerToolsDeps['workerImplSnapshot']
  /** Agent-owned structured session projection for manager worker activity reads. */
  readonly readWorkerActivity?: import('./worker-tools.js').WorkerToolsDeps['readWorkerActivity']
  readonly readWorkerSubagents?: import('./worker-tools.js').WorkerToolsDeps['readWorkerSubagents']
  readonly readWorkerSubagentDetail?: import('./worker-tools.js').WorkerToolsDeps['readWorkerSubagentDetail']
  readonly readWorkerSubagentTrace?: import('./worker-tools.js').WorkerToolsDeps['readWorkerSubagentTrace']
  readonly workerContext: Parameters<typeof buildWorkerTools>[0]['context']
  /** 复用现有类型 —— crab-messaging 的依赖注入接口。 */
  readonly messagingDeps: CrabMessagingDeps
  /** 本 manager 的归属目标（来自 managerKey `channel::session`）。用于确定性补全 send_message.channel_id。 */
  readonly managerTarget?: SessionTarget
  /** 当前 Manager 已从可信结构化结果观察到的 Session 归属。 */
  readonly sessionChannelsFor?: SessionChannelLookup
  /** 将成功 messaging 调用产生的可信结构化 Session 归属登记到当前 Manager。 */
  readonly onObservedSessionTargets?: (targets: ReadonlyArray<SessionTarget>) => void
  /** crab-memory，现有 createCrabMemoryServer 产物。 */
  readonly memoryServer: McpServer
  readonly callAdmin: <P, R>(m: string, p: P) => Promise<R>
  readonly getRuntimeConfigSummary?: () => unknown
  readonly getUsageSummary?: (params: InspectCrabotUsageParams) => Promise<unknown>
  readonly schedule?: ManagerScheduleToolsContext
  readonly selfManagement?: ManagerSelfManagementContext
  /** 该 manager 是否为保留的"系统任务"线程（决定 send_master_private / send_private_message 可见性）。 */
  readonly isSystemThread: boolean
  /** Daily reflection keeps send_message plus its fixed-target final summary action. */
  readonly isBuiltinDailyReflection?: boolean
  /** 成功投递且声明随后派发时，标记当前 Manager episode 做一次终止复核。 */
  readonly onPostSendAction?: (action: 'spawn_worker') => void
  /** Opaque control-plane authorization, never represented in any tool schema. */
  readonly authorization?: () => MasterAuthorization | undefined
  readonly validateMasterAuthorization?: (auth: MasterAuthorization) => Promise<boolean>
  /** Episode-local delivery/control evidence used to close a Worker turn. */
  readonly hasSuccessfulWorkerDelivery?: import('./worker-tools.js').WorkerToolsDeps['hasSuccessfulWorkerDelivery']
  readonly onWorkerTurnInspected?: import('./worker-tools.js').WorkerToolsDeps['onWorkerTurnInspected']
  readonly hasSuccessfulSendMessageTo?: (target: { channel_id: string; session_id: string }) => boolean
  readonly onSuccessfulSendMessage?: (target: { channel_id: string; session_id: string }) => void
  readonly hasContinuedWorker?: (workerId: string) => boolean
  readonly onWorkerContinuation?: (workerId: string) => void
  /** Cancel an in-flight background delegation review still in `reviewing` phase. */
  readonly cancelPendingDelegation?: (reviewId: string, reason?: string) => Promise<CancelPendingDelegationResult>
  /** 当前 ManagerKey 的独立任务板；不进入 ManagerSessionState 或自动上下文。 */
  readonly workboard: {
    readonly store: ManagerWorkboardStore
    readonly managerKey: import('../types.js').ManagerKey
    readonly now?: () => number
  }
  /** 当前 episode 的项目文档授权上下文；原始 WakeEvent 仅作控制面输入。 */
  readonly projectDocs: ProjectDocToolDeps
  /** 当前 Manager profile；未提供时按普通 Manager 处理。 */
  readonly profile?: ManagerToolProfile
  /** 当前 episode 的渐进加载状态；缺省表示返回兼容的完整内置工具面。 */
  readonly faceState?: ManagerToolFaceState
  readonly candidatePermissions?: import('../../types.js').ResolvedPermissions
  /** 本轮从当前 connector 获取、已通过 episode 权限过滤的外部 MCP 工具目录。 */
  readonly externalMcpTools?: ReadonlyArray<ToolDefinition>
  /** 外部 MCP 每次实际调用前的当前主体/目标权限复核。 */
  readonly authorizeExternalMcpTool?: (tool: Pick<ToolDefinition, 'name' | 'category'>) => Promise<boolean>
}

// ============================================================================
// crab-messaging：白名单 + intent 去除
// ============================================================================

/**
 * 普通 manager 的 messaging 白名单（完整通讯能力含跨 session 投递，
 * protocol-agent-v3.md §4.3 明确不裁）。逐行对齐 protocol-crab-messaging.md §1 的两张可见性表。
 *
 * 末尾三个 channel 透传只读工具（§2.10.1–§2.10.3）**仅当存在飞书 channel 实例时才真的出现**：
 * `deps.messagingDeps.enableFeishuDocTool` 为 falsy 时 crab-messaging 压根不构造它们，
 * 而 `MessagingToolSet.tools` 是交集语义（声明 ≠ 存在）。**`feishu_write`（§2.10.4）不在此列**
 * ——任意写 API 透传、无逐操作确认、无 undo，而 manager 是人类原文的唯一入口，
 * 是最容易被 prompt 注入的一环（protocol-crab-messaging.md §1 的 note）。
 */
const MESSAGING_BASE_WHITELIST: readonly string[] = [
  'send_message',
  'send_private_message',
  'get_history',
  'get_message',
  'lookup_friend',
  'list_sessions',
  'list_contacts',
  'list_groups',
  'list_group_members',
  'fetch_media',
  'fetch_image',
  'read_feishu_document',
  'feishu_raw_get',
  'feishu_download_file',
]

/**
 * 仅 isSystemThread===true 时额外暴露：`send_master_private` 的 reach_master 语义只属于
 * 系统线程（protocol-crab-messaging.md §1 投递类可见性表）。
 */
const MESSAGING_SYSTEM_EXTRA: readonly string[] = ['send_master_private']

/**
 * manager 交给 `buildMessagingTools` 的显式工具集声明。
 *
 * manager 不是任务执行者——它没有 TaskContext，也不该有；这里直接声明要哪些工具，
 * 由 crab-messaging 照单构造。`allowAskHuman:false`：ask_human 是 worker 侧概念，
 * manager 的 `send_message` 连 `intent` 参数都被去掉了（见 `messagingToolToDefinition`）。
 */
function managerMessagingToolSet(isSystemThread: boolean): MessagingToolSet {
  return {
    tools: new Set<string>([
      ...MESSAGING_BASE_WHITELIST,
      ...(isSystemThread ? MESSAGING_SYSTEM_EXTRA : []),
    ]),
    allowAskHuman: false,
  }
}

const DAILY_REFLECTION_MESSAGING_TOOL_SET: MessagingToolSet = {
  tools: new Set(['send_message']),
  allowAskHuman: false,
}

const DAILY_REFLECTION_SUMMARY_TARGET = {
  channel_id: 'admin-web',
  session_id: 'system-tasks',
} as const

/** 白名单内只读的子集（其余——发送类——一律 isReadOnly:false）。 */
const MESSAGING_READ_ONLY = new Set([
  'get_history',
  'get_message',
  'lookup_friend',
  'list_sessions',
  'list_contacts',
  'list_groups',
  'list_group_members',
  'fetch_media',
  'fetch_image',
  // channel 透传只读三件套：都不改飞书数据（`feishu_download_file` 只把 token 登记成
  // media handle，落盘要再走 fetch_media），可与其它读工具并行成批。
  'read_feishu_document',
  'feishu_raw_get',
  'feishu_download_file',
])

/**
 * 把裸 `MessagingTool`（crab-messaging 的内部工具形状：`schema` 是 zod 原始 shape，
 * `handler` 返回 MCP content 数组）转成 engine `ToolDefinition`。**不走**
 * `mcpServerToToolDefinitions`——那个转换硬编码 `isReadOnly:false`，会抹掉
 * get_history/lookup_friend 等只读工具的正确标记。
 *
 * `send_message` 额外做"去 intent"包装：v3 下 `intent` 参数（info/ask_human）对 manager
 * 无意义——ask_human 是 worker 侧概念。不修改 crab-messaging 的 schema 常量（模块级共享，
 * P7 才做彻底清理），而是在这一层用去掉 `intent` 键的 shape 重新生成 JSON Schema 暴露给
 * LLM，并且调用底层 handler 时把 `intent` 从入参里丢弃——省略即走 handler 内
 * `intent ?? 'info'` 的默认分支，等价于显式传 'info'，比伪造一个固定值更贴近"没有这个
 * 参数"的语义。
 */
const HUMAN_DELIVERY_TOOL_NAMES = new Set([
  'send_message',
  'send_private_message',
  'send_master_private',
])

const MANAGER_SEND_MESSAGE_CHANNEL_SCHEMA = z.string().optional().describe(
  'Channel 模块实例 ID；可省略，省略时系统按当前 Manager 已登记的结构化 Session 归属补全（多渠道命中时仅取当前 Manager 归属渠道）',
)

const POST_SEND_ACTION_SCHEMA = z.enum(['none', 'spawn_worker']).describe(
  '本条消息发出后是否预计新建 Worker；仅供系统在本轮结束时做一次内部复核，不会自动派发或重复发送消息',
)

const DAILY_REFLECTION_SUMMARY_SCHEMA = z.object({
  content: z.string().describe('给人类看的自然语言摘要'),
})

function messagingToolToDefinition(tool: MessagingTool, deps: ToolFaceDeps): ToolDefinition {
  const isSendMessage = tool.name === 'send_message'
  const isHumanDelivery = HUMAN_DELIVERY_TOOL_NAMES.has(tool.name)

  const baseShape = isSendMessage
    ? {
        ...Object.fromEntries(
          Object.entries(tool.schema).filter(([key]) => key !== 'intent' && key !== 'channel_id'),
        ),
        channel_id: MANAGER_SEND_MESSAGE_CHANNEL_SCHEMA,
      }
    : tool.schema
  const shape = isHumanDelivery
    ? { ...baseShape, post_send_action: POST_SEND_ACTION_SCHEMA }
    : baseShape

  let inputSchema: Record<string, unknown> = { type: 'object', properties: {} }
  try {
    inputSchema = z.toJSONSchema(z.object(shape)) as Record<string, unknown>
  } catch {
    // 保底：极端情况下退化成空 schema，不阻断装配（与 mcp-tool-bridge 同策略）
  }

  let description = tool.description
  if (isSendMessage) {
    description = deps.voice
      ? '向指定会话发送文本、媒体 URL 或本地文件。当前语音会话的回复使用 <voice_reply>...</voice_reply>，本工具用于其它渠道的消息投递；标签外的普通 assistant text 留作内部记录。只发送人类需要知道的进展、结果或问题，不外发内部系统提醒。已成功投递的内容不重复发送；没有后续工作或需要等待人类回复时，结束本回合，无需再发送收尾消息。'
      : '向指定会话发送文本、媒体 URL 或本地文件。人类只能看到成功投递的消息；普通 assistant text 留作内部记录，不代表已经回复。回复带 thread="..." 的话题时显式传相同 thread_id，对主群消息开新话题时传该消息 id 作为 thread_id，不传发主界面（不自动继承）。只发送人类需要知道的进展、结果或问题，不外发内部系统提醒。已成功投递的内容不重复发送；没有后续工作或需要等待人类回复时，结束本回合，无需再发送收尾消息。'
  }

  return defineTool({
    name: tool.name,
    description,
    inputSchema,
    isReadOnly: MESSAGING_READ_ONLY.has(tool.name),
    ...(isSendMessage
      ? {
          // 确定性参数修复（spec 2026-09-03-tool-input-repair）：channel_id 省略时按
          // 当前 Manager 已登记的 Session 归属补全。未知/歧义时原样透传，无额外输出。
          repairInput: createSendMessageChannelRepair(deps.sessionChannelsFor, deps.managerTarget),
        }
      : {}),
    call: async (input, context): Promise<ToolCallResult> => {
      if (isSendMessage && deps.voice && input.session_id === deps.managerTarget?.session_id
        && (input.channel_id === undefined || input.channel_id === deps.managerTarget?.channel_id)) return { output: '当前语音回复请使用 <voice_reply>...</voice_reply>；send_message 仍可向其它渠道投递。', isError: true }
      const postSendAction = input.post_send_action
      if (isHumanDelivery && postSendAction !== 'none' && postSendAction !== 'spawn_worker') {
        return { output: 'post_send_action 必须是 none 或 spawn_worker', isError: true }
      }
      const args = Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'intent' && key !== 'post_send_action'))
      try {
        const result = await tool.handler(args, context)
        const text = result.content.map((block) => block.text).join('\n')
        if (deps.requestAuthorization === 'request' && isHumanDelivery && !result.isError) {
          let receipt: { platform_message_id?: unknown; sent_at?: unknown; error?: unknown; error_code?: unknown }
          try { receipt = JSON.parse(text) } catch { return { output: 'DELIVERY_UNCONFIRMED', isError: true } }
          if (!receipt || receipt.error !== undefined || receipt.error_code !== undefined) return { output: text, isError: true }
          if (typeof receipt.platform_message_id !== 'string' || !receipt.platform_message_id || typeof receipt.sent_at !== 'string' || !Number.isFinite(Date.parse(receipt.sent_at))) return { output: 'DELIVERY_UNCONFIRMED', isError: true }
        }
        if (result.observedSessionTargets?.length) {
          try {
            deps.onObservedSessionTargets?.(result.observedSessionTargets)
          } catch {
            // 派生观察登记失败不得改变原工具结果。
          }
        }
        if (!result.isError && postSendAction === 'spawn_worker') deps.onPostSendAction?.('spawn_worker')
        if (tool.name === 'send_private_message' && !result.isError) {
          for (const target of result.observedSessionTargets ?? []) deps.onSuccessfulSendMessage?.(target)
        }
        if (isSendMessage && !result.isError) {
          const channelId = args.channel_id
          const sessionId = args.session_id
          if (typeof channelId === 'string' && typeof sessionId === 'string') {
            deps.onSuccessfulSendMessage?.({ channel_id: channelId, session_id: sessionId })
          }
        }
        return { output: text, isError: !!result.isError, ...(result.images ? { images: result.images } : {}) }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { output: message, isError: true }
      }
    },
  })
}

function buildMessagingFace(deps: ToolFaceDeps): ToolDefinition[] {
  const original = deps
  deps = { ...deps, messagingDeps: { ...deps.messagingDeps, authorizeFile: async hostPath => {
    const current = original.faceState?.authorizationContext ?? original
    const decision = await checkProjectFileAccess({ ...current.projectDocs, managerPrincipalPermissions: current.workerContext().principalPermissions }, hostPath)
    if (!decision.allowed) throw new Error(decision.reason)
  } } }
  if (deps.isBuiltinDailyReflection) return buildDailyReflectionMessagingFace(deps)
  const toolSet = managerMessagingToolSet(deps.isSystemThread)
  return buildMessagingTools(deps.messagingDeps, () => toolSet).map((tool) => messagingToolToDefinition(tool, deps))
}

function buildDailyReflectionMessagingFace(deps: ToolFaceDeps): ToolDefinition[] {
  const sendMessage = buildMessagingTools(
    deps.messagingDeps,
    () => DAILY_REFLECTION_MESSAGING_TOOL_SET,
  ).find((tool) => tool.name === 'send_message')
  if (!sendMessage) throw new Error('daily reflection summary requires send_message')

  return [messagingToolToDefinition(sendMessage, deps), defineTool({
    name: 'send_daily_reflection_summary',
    description: '将每日反思的必要摘要发送到 Admin Web 系统任务线程。仅接收人类可读文本，投递目标固定且不可修改。',
    inputSchema: z.toJSONSchema(DAILY_REFLECTION_SUMMARY_SCHEMA) as Record<string, unknown>,
    isReadOnly: false,
    call: async (input): Promise<ToolCallResult> => {
      try {
        const result = await sendMessage.handler({
          ...DAILY_REFLECTION_SUMMARY_TARGET,
          content: input.content as string,
        })
        if (result.observedSessionTargets?.length) {
          try {
            deps.onObservedSessionTargets?.(result.observedSessionTargets)
          } catch {
            // 派生观察登记失败不得改变原工具结果。
          }
        }
        return {
          output: result.content.map((block) => block.text).join('\n'),
          isError: !!result.isError,
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { output: message, isError: true }
      }
    },
  })]
}

// ============================================================================
// 运行时护栏：把"封闭"变成不变量，而非只靠 review
// ============================================================================

/** worker 通用文件系统/编排类工具，manager 绝不应可见（一律派 worker 执行）。 */
const BANNED_TOOL_NAMES = new Set(['bash', 'read', 'write', 'edit', 'glob', 'grep', 'delegate_task'])

/** 内置 memory 的保留前缀；外部 MCP 不得复用该名称空间。 */
const ALLOWED_MCP_PREFIX = 'mcp__crab-memory__'
const MANAGER_MEMORY_TOOL_NAMES = CRAB_MEMORY_MANAGER_TOOL_NAMES.map(
  (name) => `${ALLOWED_MCP_PREFIX}${name}`,
)

function buildManagerMemoryFace(memoryServer: McpServer): ToolDefinition[] {
  const tools = mcpServerToToolDefinitions(memoryServer, 'crab-memory')
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  const expected = new Set(MANAGER_MEMORY_TOOL_NAMES)
  const missing = MANAGER_MEMORY_TOOL_NAMES.filter((name) => !byName.has(name))
  const unexpected = tools.map((tool) => tool.name).filter((name) => !expected.has(name))
  if (missing.length > 0 || unexpected.length > 0) {
    throw new Error(
      `buildManagerToolFace: crab-memory 工具面与协议不一致 (missing=${missing.join(',') || 'none'}; unexpected=${unexpected.join(',') || 'none'})`,
    )
  }
  return MANAGER_MEMORY_TOOL_NAMES.map((name) => {
    const tool = byName.get(name)!
    return { ...tool, async call(input, context) {
      const args = input as Record<string, unknown>
      if (['access_context', 'actor_kind', 'memory_enabled', 'visibility', 'scopes'].some(field => Object.prototype.hasOwnProperty.call(args, field))) {
        throw new RpcError('INVALID_PARAMS', 'Memory identity and write markers are host-only')
      }
      return tool.call(input, context)
    } }
  })
}

/** 历史 inbox 仅经 Admin 预览后人工迁移，daily 不能靠模型自律守住这条边界。 */
function protectDailyReflectionMemory(tools: ToolDefinition[]): ToolDefinition[] {
  const detail = tools.find(tool => tool.name === `${ALLOWED_MCP_PREFIX}get_memory_detail`)!
  const writes = new Set(['promote_inbox_entry', 'delete_memory', 'update_long_term', 'set_memory_links']
    .map(name => `${ALLOWED_MCP_PREFIX}${name}`))
  return tools.map((tool): ToolDefinition => {
    if (tool.name === `${ALLOWED_MCP_PREFIX}list_entries`) {
      return { ...tool,
        description: tool.description + ' 每日反思查询 status=inbox 时由宿主固定筛选正常候选，历史候选已排除；不得传 reviewable_only=false 或入库时间起止，执行窗口不限制待审队列。',
        async call(input, context) {
          if (input.status !== 'inbox') return tool.call(input, context)
          if ((input.reviewable_only !== undefined && input.reviewable_only !== true)
            || input.ingestion_time_start !== undefined || input.ingestion_time_end !== undefined) {
            return { output: '每日反思 inbox 固定查询正常候选；reviewable_only 只允许省略或 true，请移除入库时间起止参数。执行窗口不限制待审队列，历史候选保留人工迁移流程。', isError: true }
          }
          return tool.call({ ...input, reviewable_only: true }, context)
        } }
    }
    if (!writes.has(tool.name)) return tool
    return { ...tool, async call(input, context) {
      const unavailable = { output: '无法核实记忆当前状态，本次未执行修改。', isError: true }
      if (typeof input.id !== 'string' || !input.id) return unavailable
      try {
        const result = await detail.call({ memory_id: input.id, include: 'full' }, context)
        if (result.isError) return unavailable
        const entry = JSON.parse(result.output)
        if (!entry || entry.id !== input.id || !['inbox', 'confirmed', 'trash'].includes(entry.status)
          || !entry.frontmatter || typeof entry.frontmatter !== 'object' || Array.isArray(entry.frontmatter)) {
          return unavailable
        }
        if (entry.status === 'inbox'
          && (typeof entry.frontmatter.inbox_entered_at !== 'string' || !entry.frontmatter.inbox_entered_at)) {
          return { output: '历史 inbox 缺少 inbox_entered_at，本轮跳过此类候选；保留 Admin 预览及人工确认迁移流程，未执行修改。', isError: true }
        }
      } catch {
        return unavailable
      }
      return tool.call(input, context)
    } }
  })
}

/**
 * 对装配结果做自检：不得包含通用文件系统/编排工具，也不得包含任何外装 MCP 工具
 * （即 `mcp__` 前缀里非 crab-memory 的）。命中即抛错——本函数独立导出，供测试直接
 * 注入违规工具验证（`buildManagerToolFace` 内部也会在返回前调用它）。
 */
export function assertClosedToolFace(tools: readonly ToolDefinition[], allowExternalMcp = false): void {
  for (const tool of tools) {
    if (BANNED_TOOL_NAMES.has(tool.name.toLowerCase())) {
      throw new Error(`buildManagerToolFace: 检测到不应出现在 manager 工具面的通用工具 '${tool.name}'`)
    }
    if (!allowExternalMcp && tool.name.startsWith('mcp__') && !tool.name.startsWith(ALLOWED_MCP_PREFIX)) {
      throw new Error(`buildManagerToolFace: 检测到不应出现在 manager 工具面的外装 MCP 工具 '${tool.name}'`)
    }
  }
}

// ============================================================================
// 装配入口
// ============================================================================

function buildSearchToolsTool(catalog: ManagerToolCatalog, state: ManagerToolFaceState): ToolDefinition {
  return defineTool({
    name: 'search_tools',
    description: '仅搜索外部 MCP 工具，命中项下轮可用。内置工具用 load_tool_family；已知 MCP 服务也可按族完整加载。无新线索不重复搜；加载不授予权限，预算省略不代表无匹配。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 500, description: '简短的动作 + 对象，不要复制完整消息或秘密' },
        limit: { type: 'integer', minimum: 1, maximum: 5, default: 3 },
      },
      required: ['query'],
    },
    isReadOnly: false,
    call: async (input): Promise<ToolCallResult> => {
      state.searches = (state.searches ?? 0) + 1
      try {
        const result = catalog.search(state, input.query, input.limit)
        return {
          output: JSON.stringify({
            status: result.status,
            scope: 'current_episode',
            catalog_revision: result.catalogRevision,
            loaded: result.loaded,
            already_visible: result.alreadyVisible,
            omitted_due_to_budget: result.omittedDueToBudget,
          }),
          isError: false,
          traceMetadata: {
            ...toolSearchQueryStats(input.query),
            tool_search_status: result.status,
            loaded_names: result.loaded.join(','),
            already_visible: result.alreadyVisible.join(','),
            omitted_due_to_budget: result.omittedDueToBudget,
            loaded_schema_bytes: result.loaded.reduce((bytes, name) => bytes + serializedToolBytes(catalog.get(name)!), 0),
          },
        }
      } catch (error) {
        if (!(error instanceof ToolSearchInputError)) {
          return {
            output: JSON.stringify({ status: 'degraded', scope: 'current_episode', catalog_revision: catalog.catalogRevision,
              loaded: [], already_visible: [], omitted_due_to_budget: 0 }),
            isError: true,
            traceMetadata: { tool_search_status: 'degraded' },
          }
        }
        return {
          output: error instanceof Error ? error.message : String(error),
          isError: true,
        }
      }
    },
  })
}

function buildLoadToolFamilyTool(catalog: ManagerToolCatalog, state: ManagerToolFaceState): ToolDefinition {
  return defineTool({
    name: 'load_tool_family',
    description: '完整加载当前权限和场景可用的工具族，下轮可调用；已可见项直接调用。族加载成功且 complete=true 表示当前可用工具已看全；family=mcp 的 listed 仅列服务目录，具体工具按返回的服务族加载。加载不授予执行权限。',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { family: { type: 'string', minLength: 1, maxLength: 128,
        description: catalog.profile === 'daily_reflection'
          ? 'memory：记忆正文与已有 links 读取、候选写入、更新和增量建链（含 get_memory_detail、quick_capture、set_memory_links）；worker：执行器管理与执行条件。'
          : 'memory：记忆；messaging：消息/历史/联系人/媒体；worker：执行器管理与执行条件；schedule：定时任务；crabot：运行状态/配置/权限自省与撤回；crabot_manage：受权自助管理(MCP/Skill等)。mcp：只列可用外部服务；mcp__服务名：完整加载该服务。' + (catalog.tools.some(tool => (VOICE_TOOL_NAMES as readonly string[]).includes(tool.name)) ? '\n' + VOICE_FAMILY_DESCRIPTION : ''),
      } },
      required: ['family'],
    },
    isReadOnly: false,
    call: async (input): Promise<ToolCallResult> => {
      state.familyLoads = (state.familyLoads ?? 0) + 1
      try {
        const result = catalog.loadFamily(state, input.family)
        return { output: JSON.stringify(result), isError: false, traceMetadata: {
          tool_family: result.family, tool_family_status: result.status, tool_family_complete: result.complete,
          loaded_names: result.loaded.join(','), already_visible: result.already_visible.join(','),
          loaded_schema_bytes: result.loaded.reduce((bytes, name) => bytes + serializedToolBytes(catalog.get(name)!), 0),
        } }
      } catch (error) {
        return { output: error instanceof Error ? error.message : String(error), isError: true }
      }
    },
  })
}

function wrapExternalMcpTool(
  tool: ToolDefinition,
  authorize: ToolFaceDeps['authorizeExternalMcpTool'],
): ToolDefinition | undefined {
  // External MCP is a discoverable-and-executable capability. If the caller
  // cannot provide the runtime authorization hook, fail closed at admission.
  if (!authorize || !/^mcp__[a-zA-Z0-9_-]+$/.test(tool.name) || tool.name.length > 64
    || tool.name.startsWith('mcp__crab-memory__')
    || (tool.category !== 'desktop' && tool.category !== 'mcp_skill')
    || hasUnsafeMetadata(tool.description) || hasUnsafeMetadata(tool.inputSchema)
    || serializedToolBytes(tool) > 64 * 1024) return undefined
  return authorizeTool({
    ...tool,
    isReadOnly: tool.isReadOnly && managedMcpParallelRead in tool && tool[managedMcpParallelRead] === true,
    call: async (input, context) => {
      let allowed = false
      try {
        allowed = await authorize(tool)
      } catch {
        allowed = false
      }
      if (!allowed) return {
        output: 'TOOL_CATALOG_CHANGED', isError: true,
        traceMetadata: { mcp_status: 'permission_changed', tool_error_code: 'TOOL_CATALOG_CHANGED' },
      }
      return tool.call(input, context)
    },
  }, { role: 'manager', entry: tool.category as 'desktop' | 'mcp_skill', available: () => true, check: async () =>
    await authorize(tool) ? allowed : denied('PERMISSION_DENIED', '外部 MCP 当前未获授权') })
}

function hasUnsafeMetadata(value: unknown): boolean {
  if (typeof value === 'string') return /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value)
  if (Array.isArray(value)) return value.some(hasUnsafeMetadata)
  if (value && typeof value === 'object') {
    return Object.entries(value).some(([key, item]) => hasUnsafeMetadata(key) || hasUnsafeMetadata(item))
  }
  return false
}

/** 返回完整内置工具面；有 episode 状态时投影为稳定核心 + 已加载尾部。 */
export function buildManagerToolFace(deps: ToolFaceDeps): ToolDefinition[] {
  if (deps.faceState) deps.faceState.authorizationContext = deps
  const currentDeps = () => deps.faceState?.authorizationContext ?? deps
  const currentWorkerContext = () => getEffectiveWorkerContext(currentDeps().workerContext)
  const currentPrincipal = () => currentWorkerContext().principalPermissions
  const authorizeExternal: ToolFaceDeps['authorizeExternalMcpTool'] = tool => currentDeps().authorizeExternalMcpTool?.(tool) ?? Promise.resolve(false)
  const selectedProfile = deps.faceState?.catalog?.profile ?? deps.profile ?? (deps.isBuiltinDailyReflection ? 'daily_reflection' : 'normal')
  const externalMcpTools = deps.faceState && selectedProfile === 'normal'
    ? deps.externalMcpTools ?? [] : []
  if (deps.faceState?.catalog) {
    const state = deps.faceState
    const previous = state.externalMcpTools ?? []
    if (previous.length !== externalMcpTools.length || previous.some((tool, index) => tool !== externalMcpTools[index])) {
      // Refresh only between Engine turns. Requests already issued retain their own tool references.
      const catalog = state.catalog!.withExternalMcpTools(externalMcpTools
        .map(tool => wrapExternalMcpTool(tool, authorizeExternal))
        .filter((tool): tool is ToolDefinition => tool !== undefined)
        .map(tool => deps.decorateTool?.(tool) ?? tool))
      const searchTool = authorizeTool(buildSearchToolsTool(catalog, state), roleAuthorization('manager'))
      const familyTool = authorizeTool(buildLoadToolFamilyTool(catalog, state), roleAuthorization('manager'))
      Object.assign(state, { catalog, searchTool, familyTool, externalMcpTools: [...externalMcpTools] })
    }
    return state.catalog!.project(state, state.searchTool)
  }
  const normalProfile = selectedProfile === 'normal'
  const dailyProfile = selectedProfile === 'daily_reflection' && deps.isBuiltinDailyReflection === true
  const messagingTools = buildMessagingFace(deps)
  const memoryFace = buildManagerMemoryFace(deps.memoryServer)
  const memoryTools = dailyProfile ? protectDailyReflectionMemory(memoryFace) : memoryFace
  const workerTools = buildWorkerTools({
    requestControl: deps.workerRequestControl,
    requestGuard: deps.requestGuard,
    authorizeProjectRead: (workspaceRoot) => authorizeProjectRoot({ ...currentDeps().projectDocs, managerPrincipalPermissions: currentPrincipal() }, workspaceRoot, false),
    harness: deps.harness,
    voice: deps.voice,
    readWorkboard: (managerKey) => deps.workboard.store.load(managerKey),
    context: () => currentWorkerContext(),
    authorization: deps.authorization,
    validateMasterAuthorization: deps.validateMasterAuthorization,
    ...(deps.workerImplSnapshot ? { workerImplSnapshot: deps.workerImplSnapshot } : {}),
    ...(deps.readWorkerActivity ? { readWorkerActivity: deps.readWorkerActivity } : {}),
    readWorkerSubagents: deps.readWorkerSubagents,
    readWorkerSubagentDetail: deps.readWorkerSubagentDetail,
    readWorkerSubagentTrace: deps.readWorkerSubagentTrace,
    ...(deps.hasSuccessfulWorkerDelivery ? { hasSuccessfulWorkerDelivery: deps.hasSuccessfulWorkerDelivery } : {}),
    ...(deps.onWorkerTurnInspected ? { onWorkerTurnInspected: deps.onWorkerTurnInspected } : {}),
    ...(deps.hasSuccessfulSendMessageTo ? { hasSuccessfulSendMessageTo: deps.hasSuccessfulSendMessageTo } : {}),
    ...(deps.hasContinuedWorker ? { hasContinuedWorker: deps.hasContinuedWorker } : {}),
    ...(deps.onWorkerContinuation ? { onWorkerContinuation: deps.onWorkerContinuation } : {}),
  })
  const infoTools = buildCrabotInfoTools({
    callAdmin: deps.callAdmin,
    getRuntimeConfigSummary: deps.getRuntimeConfigSummary,
    ...(deps.getUsageSummary ? { getUsageSummary: deps.getUsageSummary } : {}),
    ...(deps.workerImplSnapshot ? { workerImplSnapshot: deps.workerImplSnapshot } : {}),
    ...(deps.schedule ? { schedule: deps.schedule } : {}),
    ...(deps.selfManagement ? { selfManagement: deps.selfManagement } : {}),
  })
  const guidanceTool = createGuidanceTool('manager', { requestAware: deps.requestAuthorization !== undefined, computerUse: deps.externalMcpTools?.some(tool => tool.traceMetadata?.computer_use_standard === true) })
  const workboardTools = buildWorkboardTools(deps.workboard)
  const projectDocTools = buildProjectDocTools({ ...deps.projectDocs, get managerPrincipalPermissions() { return currentPrincipal() } })

  let executionCapabilities = normalProfile || dailyProfile ? createExecutionCapabilitiesTool({ ...deps, workerContext: () => currentWorkerContext() }) : undefined
  if (executionCapabilities && deps.workerRequestControl) executionCapabilities = bindWorkerRequestTool(executionCapabilities, deps.workerRequestControl)
  const cancelPendingDelegationTool = normalProfile ? defineTool({
    name: 'cancel_pending_delegation',
    description: '取消尚处于后台复核阶段（reviewing）的在途派工，阻止其后续自动派发；若已开始派工或已结算则返回真实状态。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        review_id: { type: 'string', minLength: 1, description: '在途后台复核的 review_id' },
        reason: { type: 'string', maxLength: 300, description: '取消原因摘要' },
      },
      required: ['review_id'],
    },
    isReadOnly: false,
    call: async (input): Promise<ToolCallResult> => {
      const reviewId = typeof input.review_id === 'string' ? input.review_id.trim() : ''
      if (!reviewId) return { output: 'cancel_pending_delegation: review_id 必填且为非空字符串', isError: true }
      const handler = currentDeps().cancelPendingDelegation
      if (!handler) {
        return {
          output: JSON.stringify({ status: 'unavailable', review_id: reviewId, message: '当前环境未启用异步派工复核取消入口' }),
          isError: true,
        }
      }
      const reason = typeof input.reason === 'string' ? input.reason.trim() : undefined
      const result = await handler(reviewId, reason || undefined)
      return { output: JSON.stringify(result), isError: result.status === 'unavailable' }
    },
  }) : undefined
  const builtinTools = [
    ...(normalProfile && deps.requestAuthorization === 'request' && deps.voiceManagement ? buildVoiceTools({ context: deps.voiceManagement.context, call: input => currentDeps().voiceManagement!.call(input) }) : []),
    ...(normalProfile ? [guidanceTool] : []),
    ...(cancelPendingDelegationTool ? [cancelPendingDelegationTool] : []),
    ...(executionCapabilities ? [executionCapabilities] : []),
    ...(dailyProfile ? buildDailyReflectionTools(deps.dailyReflection) : []),
    ...(normalProfile && deps.requestAuthorization === 'shared' && deps.executeRequest ? [buildExecuteRequestTool(input => currentDeps().executeRequest!(input))] : []),
    ...messagingTools,
    ...memoryTools,
    ...workerTools,
    ...workboardTools,
    ...projectDocTools,
    ...infoTools,
  ].map((original): ToolDefinition => {
    const principal = currentPrincipal
    let policy = roleAuthorization('manager')
    if (memoryTools.includes(original)) policy = entryAuthorization('manager', 'memory', principal)
    else if (projectDocTools.includes(original) || original.name === 'inspect_workspace_git') policy = entryAuthorization('manager', 'file_io', principal)
    else if (messagingTools.includes(original)) {
      const entry = entryAuthorization('manager', 'messaging', principal)
      policy = { ...entry, available: () => original.name === 'send_message' || entry.available(), async check(input) {
        const target = currentDeps().managerTarget
        const currentReply = original.name === 'send_message' && target !== undefined
          && (input.channel_id === undefined || input.channel_id === target.channel_id) && input.session_id === target.session_id
        const decision = currentReply ? allowed : await entry.check(input)
        if (!decision.allowed) return decision
        if (input.file_path !== undefined) {
          if (typeof input.file_path !== 'string') return denied('PERMISSION_DENIED', 'file_path 必须为字符串')
          return checkProjectFileAccess({ ...currentDeps().projectDocs, managerPrincipalPermissions: principal() }, input.file_path)
        }
        if (typeof input.media_url === 'string' && !/^https?:\/\//i.test(input.media_url)) return denied('PERMISSION_DENIED', '媒体地址不允许借用本地文件路径')
        return allowed
      } }
    } else if (original.name === 'get_friend_permissions') {
      policy = { ...policy, async check(input) {
        const context = currentWorkerContext()
        if (context.targetSession?.type === 'private' && context.creatorFriendId && input.friend_id === context.creatorFriendId) return allowed
        const access = principal()?.cli_access.permission
        return access === 'read' || access === 'write' ? allowed : denied('PERMISSION_DENIED', '查询其他主体需要 permission 域读取授权')
      } }
    } else if (original.name === 'inspect_crabot') {
      policy = { ...policy, async check(input) {
        const view = typeof input?.view === 'string' ? input.view : ''
        const domain = requiredDomainForInspectCrabotView(view)
        if (!domain) return allowed
        const access = principal()?.cli_access[domain]
        return access === 'read' || access === 'write'
          ? allowed
          : denied('PERMISSION_DENIED', `查询 ${view} 视图需要 cli_access.${domain} 读取或写入权限`)
      } }
    } else if (original.name === 'manage_mcp' || original.name === 'manage_skill' || original.name === 'undo_crabot_change') {
      const domain: CliDomain = original.name === 'manage_mcp' ? 'mcp' : original.name === 'manage_skill' ? 'skill' : 'undo'
      policy = { ...policy, async check() {
        return principal()?.cli_access[domain] === 'write'
          ? allowed
          : denied('PERMISSION_DENIED', `执行 ${original.name} 需要 cli_access.${domain}='write' 权限`)
      } }
    }
    const currentPolicy = policy
    const tool = authorizeTool(original, { ...currentPolicy, async check(input) {
      if (!isFrozenWorkerContext()) await currentDeps().preparePermissions?.()
      return currentPolicy.check(input)
    } })
    if (!dailyProfile || !deps.dailyReflection || tool.name !== 'send_daily_reflection_summary') return tool
    return { ...tool, async call(input, context) {
      const result = await tool.call(input, context)
      if (!result.isError) await deps.dailyReflection!.recordSummaryDelivery()
      return result
    } }
  })
  const scopedBuiltinTools = builtinTools.map(tool => deps.decorateTool?.(tool) ?? tool)
  assertClosedToolFace(scopedBuiltinTools)
  if (!deps.faceState) return scopedBuiltinTools

  const profile = selectedProfile
  const wrappedMcpTools = externalMcpTools
    .map(tool => wrapExternalMcpTool(tool, authorizeExternal))
    .filter((tool): tool is ToolDefinition => tool !== undefined)
    .map(tool => deps.decorateTool?.(tool) ?? tool)
  const catalog = new ManagerToolCatalog(
    [...scopedBuiltinTools.sort((a, b) => Number(CONDITIONAL_TOOLS.has(a.name)) - Number(CONDITIONAL_TOOLS.has(b.name)) || a.name.localeCompare(b.name)), ...wrappedMcpTools],
    profile,
    undefined,
    undefined,
    (tool) => {
      if (profile !== 'normal') return true
      const permissions = currentDeps().candidatePermissions ?? currentPrincipal()
      if (tool.name.startsWith('mcp__') && !tool.name.startsWith('mcp__crab-memory__')) {
        return (tool.category === 'mcp_skill' || tool.category === 'desktop') && permissions?.tool_access[tool.category] === true
      }
      if (tool.name.startsWith('mcp__crab-memory__')) return permissions?.tool_access.memory === true
      if (messagingTools.some((item) => item.name === tool.name)) return permissions?.tool_access.messaging === true
      if (tool.name === 'inspect_workspace_git') return permissions?.tool_access.file_io === true
      if (workerTools.some((item) => item.name === tool.name)) return true
      if (tool.name.endsWith('_schedule') || tool.name === 'list_schedules') {
        const access = permissions?.cli_access.schedule
        return access === 'write' || (access === 'read' && (tool.name === 'get_schedule' || tool.name === 'list_schedules'))
      }
      if (tool.name === 'get_friend_permissions') return true
      if (tool.name === 'undo_crabot_change') return permissions?.cli_access.undo === 'write'
      if (tool.name === 'manage_mcp') return permissions?.cli_access.mcp === 'write'
      if (tool.name === 'manage_skill') return permissions?.cli_access.skill === 'write'
      return true
    },
    {
      memory: memoryTools.map(tool => tool.name),
      messaging: messagingTools.map(tool => tool.name),
      worker: [...workerTools.map(tool => tool.name), 'get_execution_capabilities', 'cancel_pending_delegation'],
      schedule: infoTools.filter(tool => tool.name.endsWith('_schedule') || tool.name === 'list_schedules').map(tool => tool.name),
      crabot: ['inspect_crabot', 'get_friend_permissions', 'execute_request', 'undo_crabot_change'],
      crabot_manage: ['manage_mcp', 'manage_skill'],
      voice: deps.voiceManagement ? [...VOICE_TOOL_NAMES] : [],
    },
  )
  deps.faceState.catalog = catalog
  deps.faceState.externalMcpTools = [...externalMcpTools]
  if (profile === 'memory_graph_rebuild') {
    const projected = catalog.project(deps.faceState)
    assertClosedToolFace(projected, true)
    return projected
  }
  deps.faceState.familyTool = authorizeTool(buildLoadToolFamilyTool(catalog, deps.faceState), roleAuthorization('manager'))
  const searchTool = profile === 'normal' ? authorizeTool(buildSearchToolsTool(catalog, deps.faceState), roleAuthorization('manager')) : undefined
  deps.faceState.searchTool = searchTool
  const projected = catalog.project(deps.faceState, searchTool)
  assertClosedToolFace(projected, true)
  return projected
}

const CONDITIONAL_TOOLS = new Set(['read_feishu_document', 'feishu_raw_get', 'feishu_download_file', 'send_master_private', 'list_all_workers'])
