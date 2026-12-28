import { assertToolMessageIntegrity } from '../../engine/tool-message-integrity.js'
import { authorizeTool, roleAuthorization } from '../../permissions/tool-authorization.js'
/**
 * BuiltinWorkerAdapter — worker 契约的 builtin 实现（P1：spawn + burst 状态机 + sendInput/resume）。
 *
 * 运行配置（LLM adapter / model / systemPrompt / tools）不是 adapter 自己造的，也不吃 spawn
 * 那一刻的快照：**每次起化身（spawn / resume / fork / idle→running 续 burst）都调注入工厂
 * 现取一次**（deps.resolveRuntime，spec 2026-08-01 决策 2）。per-worker 上下文（workspace /
 * origin / goal）在 spawn 时落 <dataDir>/<worker_id>/context.json，工厂据此重建运行配置——
 * 进程重启后 builtin worker 因此仍能 revive，而 LLM 连接信息始终不落盘。正在跑的 burst 用的
 * 是它启动时那一份，改配置只影响下一次起化身（与 cc/codex 的语义对齐）。
 *
 * worker 的工作目录就是它的 workspace，不可中途切换：工具集里不给 `set_cwd`，也不给 goal
 * 相关工具（决策 3/4），guardTools 在每轮 resolve 时硬断言。runEngine 每次都带上
 * hookRegistry（CLI 权限闸 / skill 目录 fence / git 写 fence）与固定权限档位（决策 6）。
 *
 * 每个 worker 落 <dataDir>/<worker_id>/session.jsonl（跨化身共享的 session 树）+
 * 每个化身独立的 output-<seq>.log / meta-<seq>.json。spawn 建目录、把 prompt 作为根
 * 节点 append 进 session 树、fire-and-forget 起一个 "burst"（一次 runEngine 调用），
 * 随即以 running 态返回。burst 结束后按 engine outcome / exitToolCall 迁移到 idle 或
 * exited，meta-<seq>.json 原子写。
 *
 * sendInput：idle 态追加新一轮用户消息并续 burst；running 态进入本化身的待注入队列，
 * 当前 burst 结束若判定为 idle 且队列非空则原地续 burst（不经过可见的 idle 态）；
 * exited 态抛 WorkerExitedError，交给上层 harness 做透明接续（P3）。
 *
 * resume：从已 exited 的化身的 session_ref（tip node_id）派生新化身（seq 见 nextSeq），
 * append wakeInput 后起新 burst。
 *
 * fork：侧问分支。不要求 prev 处于任何特定状态——主线 running/idle/exited 都能 fork。
 * 从 prev.session_ref 节点 append forkInput 为分支（不动主线 tip，树因此分叉，这是
 * fork 的合法用法）。新化身独立 meta/output，保留主线的运行配置并追加一次性侧问指令，
 * 跑一次性 burst（结束即 exited，没有 idle 态）。newSeq 与 resume 共用 nextSeq()，在同一把
 * 互斥锁内计算，避免二者撞号。
 *
 * kill：每化身持有一个 AbortController，burst 启动时创建、其 signal 传给 runEngine。
 * running 态 kill 在互斥锁内先置 instance.killRequested = true，再 abort() 当前 burst——
 * 单纯 abort 不够：sendInput(idle→running) 转态后到续 burst 安装新 controller 之间、以及
 * runBurst 续 burst 路径锁释放到递归调用之间都有窗口，其间 instance.abortController 还
 * 指向旧 burst，abort 旧 controller 对即将起的新 burst 无效。runBurst 因此
 * 在安装新 controller 时、以及收尾段判定是否续 burst/正常收尾前，各在锁内核对一次
 * killRequested：已置位则不启动/不续 burst，直接落 exited(killed)，与 kill() 的置位+abort
 * 共享同一把锁，消除上述窗口。burst 正常被 abort 命中时仍以 outcome='aborted' 收尾落
 * exited(killed)（见 runBurst 收尾段）；idle 态（没有 burst 在跑）kill 直接
 * 在互斥锁内落 exited(killed)；已 exited 幂等返回，不覆盖原 ended_reason。
 *
 * scanOrphans：进程重启后，内存 instances 已丢失，只能凭磁盘 meta 文件识别"重启前还
 * 没来得及收尾的化身"——把 state==='running' 的原子改写为 exited(crashed)。调用方须
 * 在本进程任何 adapter 实例开始活动前调用一次，之后的 spawn/resume/fork 才读到一致
 * 的磁盘状态。
 */
import { promises as fs } from 'fs'
import { assertInputDeliveryActive } from '../input-delivery-control.js'
import { join } from 'path'
import { randomUUID } from 'crypto'
import { isDeepStrictEqual } from 'node:util'
import { runEngine, defineTool, createUserMessage } from '../../engine/index.js'
import { withChildExecutionEnv } from '../../core/runtime-env.js'
import type { EngineMessage, EngineMessagesRef, EngineResult, EngineToolResultMessage, ToolDefinition } from '../../engine/index.js'
import type { OutputWaitEntry, Resolvable, ToolCallContext } from '../../engine/types.js'
import type { LLMThinkingConfig } from '../../engine/llm-adapter-types.js'
import { SessionTree } from '../session-tree.js'
import { OutputLog } from '../output-log.js'
import { AsyncMutex } from '../async-mutex.js'
import { latestModifiedMs } from '../meta-store.js'
import { WorkerExitedError, ForkEstablishmentError } from '../errors.js'
import {
  BUILTIN_WORKER_PERMISSIONS,
  narrowWorkerPermissions,
  FORBIDDEN_WORKER_TOOLS,
  createBuiltinWorkerHookRegistry,
  type BuiltinRuntimeContext,
  type BuiltinRuntimeFactory,
} from './runtime.js'
import type { HookRegistry } from '../../hooks/hook-registry.js'
import type { ToolPermissionConfig } from '../../engine/types.js'
import { BuiltinRuntimeObservation, isWorkerRuntimeEvent } from './runtime-observation.js'
import type {
  AdapterCapabilities,
  CapabilityBundle,
  DetectResult,
  IncarnationHandle,
  IncarnationRef,
  ForkOptions,
  IncarnationEndReason,
  ResumeOptions,
  StateChangeReport,
  SpawnSpec,
  SendInputOptions,
  WorkerAdapter,
  WorkerContractState,
  Workspace,
  WorkspaceInstructionPayload,
  WorkerWorkspaceGitContext,
  WorkerTerminalView,
  WorkerSubagentSummary,
  NormalizedTraceEvent,
  TraceCursor,
} from '../types.js'
import { QUERY_FORK_INSTRUCTION } from '../query-fork-instruction.js'
import { subagentIdFromToolOutput } from '../../engine/sub-agent-trace.js'

function forkSystemPrompt(systemPrompt: Resolvable<string>): Resolvable<string> {
  return () => {
    const resolved = resolve(systemPrompt)
    return resolved.trim().length > 0
      ? `${resolved}\n\n${QUERY_FORK_INSTRUCTION}`
      : QUERY_FORK_INSTRUCTION
  }
}

/** spawn 时落盘的 per-worker 上下文文件名（见 persistContext）。 */
const CONTEXT_FILE = 'context.json'

/** 上下文超限收场时写进 output.log 的信号（见 isSilentContextOverflow）。 */
const CONTEXT_OVERFLOW_NOTICE =
  '[builtin-worker] 上下文超限：压缩已用尽，模型仍只能返回空回复（stop_reason=max_tokens）。本化身以 failed 收场。\n'

/**
 * 识别"burst 因上下文超限静默收场"。engine 侧的真实表征（读 query-loop.ts 确认，不是猜的）：
 * 压缩重试配额（MAX_MAX_TOKENS_COMPACT_RETRIES=2）耗尽后，engine 对静默 max_tokens 直接
 * `finishTask()` 收场——outcome 变成 `'completed'`（不是 `'failed'`/`'max_turns'`！）、
 * `finalText=''`，唯一留下的痕迹是 `finalMessages` 末条 assistant 消息的
 * `stopReason === 'max_tokens'`。这是结构化信号，比在 `EngineResult.error` 里找文案更可靠
 * （这条路径下 error 根本不会被设置）。
 *
 * adapter 若照常落 `idle`，worker 就变成一个"看起来在等输入"的化身：零输出、零错误信号。
 * manager 看到 idle 会按"停下且没带问题"继续 `send_to_worker` 推它，**每推一次烧一个满窗口
 * 调用**，且上下文只增不减 —— 死循环。所以必须落成 `exited(failed)`。
 *
 * "静默"这个前提本身必须校验，不能只看 stopReason：LLM 输出被 max output tokens 截断
 * （有实际文字，只是没写完）时 stopReason 同样是 `'max_tokens'`，但 query-loop 的
 * `isSilentText`（`processed.text.trim().length === 0`）判它为非静默，走正常 end_turn 分支
 * completed 收场——与上下文超限无关。这里对齐同一判定：只统计末条 assistant 消息里的 text 块
 * （忽略 tool_use/raw_reasoning，与 partitionResponseContent 一致），trim 后为空才算静默。
 *
 * 判定与 `manager/loop.ts` 的 `isContextOverflow` 分支 1 同源，但两者消费的生命周期不同：
 * Manager 用它决定是否执行 episode 级重试；builtin 已用完 Engine 内部重试，只需决定是否
 * 从 completed 改落 failed。Manager 还识别 Provider 主调用抛出的超限错误，builtin 则仅把
 * Engine 明确标记的压缩失败归为 failed，其它 Engine/Provider 故障仍归为 crashed。
 */
function isSilentContextOverflow(result: EngineResult): boolean {
  const last = result.finalMessages[result.finalMessages.length - 1]
  if (last?.role !== 'assistant' || last.stopReason !== 'max_tokens') return false
  const text = last.content
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('')
  return text.trim().length === 0
}

function isExplicitContextOverflowFailure(result: EngineResult): boolean {
  return result.outcome === 'failed'
    && result.error?.startsWith('上下文超限：上下文压缩失败：') === true
}

/** Re-export for backward compatibility and convenience. */
export { WorkerExitedError }

const FINISH_TASK_TOOL: ToolDefinition = {
  ...defineTool({
    name: 'finish_task',
    description: '结束当前委托任务并返回一句话总结。仅在当前任务的明确完成条件已满足且有对应证据时用 completed；确认失败且不再继续时用 failed。缺少可补充的输入或决定时，说明缺口并直接结束本轮，不调用本工具；新输入到达后由系统恢复执行；后台命令、子 Agent 和待送达通知须先收口。额外静态审查或潜在风险复核不是默认前置条件，也不应因收尾而扩大任务范围。自报结果仍由调用方验收。',
    isReadOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        outcome: { type: 'string', enum: ['completed', 'failed'], description: '任务终态' },
        summary: { type: 'string', description: '一句话总结' },
      },
      required: ['outcome', 'summary'],
    },
    // exitsLoop=true 时引擎不会真的执行 call，直接把 input 写进 EngineResult.exitToolCall。
    call: async () => ({ output: '', isError: false }),
  }),
  exitsLoop: true,
}

/** finish_task 被终态守卫打回时,作为失败 tool_result 内容回给 worker 的提醒(拆分 spec 2026-08-28 修订)。 */
const FINISH_TASK_REJECTED_NOTICE =
  '[finish_task 未生效] 仍有正在运行的后台命令或子 Agent，任务此刻不能结束。' +
  '没有其他可推进工作时，直接结束本轮，不再调用工具；系统会在结果到达后自动恢复执行。若确认某个子任务不再需要，先用 Kill 结束它，再重新调用 finish_task。'

interface WorkerInstance {
  outputWaitState?: Map<string, OutputWaitEntry>
  /** Execution-owned facts, separate from the observational runtime/trace projection. */
  activeTools?: Map<string, { name: string; outputWaitUntil?: number }>
  runtimeObservation?: BuiltinRuntimeObservation
  readonly query_id?: string
  readonly acceptedInputIds?: Set<string>
  readonly worker_id: string
  readonly incarnation_id?: string
  readonly seq: number
  readonly dir: string
  readonly sessionTree: SessionTree
  readonly outputLog: OutputLog
  readonly executionEnv?: Readonly<Record<string, string>>
  /**
   * 本化身自己的当前 tip node_id（不是 sessionTree.latestTip()）。sessionTree 是跨化身
   * 共享的同一个对象，其内部 tip 是"整个文件最后一次 append"的全局游标——fork 分支往
   * 任意历史节点 append 时会把这个全局游标带偏。若主线继续依赖 sessionTree.latestTip()
   * 判断自己的续接点，fork 期间/之后会读到 fork 分支的节点，把新一轮消息误挂在 fork
   * 分支下面。每个化身必须维护自己的 tip，只在自己 append 时更新。
   */
  tip: string
  /**
   * 最近一个完整 engine turn 的内存消息快照。主线 LLM 调用尚未结束时，最新消息还没
   * 写入 SessionTree；fork 必须从这里取，而不是只读持久化树里的旧 tip。
   */
  readonly engineMessagesRef: EngineMessagesRef
  /** `engineMessagesRef.current` 对应的 SessionTree tip。 */
  engineMessagesTip: string
  /** fork 建立时父主线最近一次实际使用的 system prompt/tools。 */
  readonly forkSystemPrompt?: string
  /** 当前 burst 最后一段 assistant 文本，供意外异常的安全网继续回传给 Manager。 */
  lastBurstAssistantText?: string
  /** 最近一次真实 engine 进展;不使用定时心跳,避免把挂死调用伪装为健康。 */
  activityAt: number
  /** 本化身的 TraceStore trace 引用（P6-A §8.4；meta-<seq>.json 的 trace_id 同源）。 */
  traceId?: string
  /** fork 的 Manager 原始问题，仅用于在该化身 trace 中还原 user message。 */
  initialTraceInput?: string
  state: WorkerContractState
  ended_reason?: IncarnationEndReason
  outcome?: 'completed' | 'failed'
  /** running 态下经 sendInput 排队、等下一次 burst 间隙统一 append 的用户消息（P1：内存，不跨重启持久）。 */
  pendingInputs: string[]
  /** immediate_redirect 管理输入；当前 burst 自然结束后先于普通 pendingInputs 消费。 */
  pendingImmediateInputs: string[]
  /** Immutable instruction capture for this incarnation; reused by every later burst. */
  workspaceInstructions?: WorkspaceInstructionPayload
  workspaceGit?: WorkerWorkspaceGitContext
  /** 是否已经被 resume 过一次。用于在 resume() 里检测"对同一 prev 的重复 resume"（先到先得，后来者报错）。 */
  resumed?: boolean
  /**
   * 当前（或最近一次）burst 的 AbortController，在 runBurst 每次调用 runEngine
   * 前创建，其 signal 传给 runEngine。kill() 在 running 态下 abort() 它——不直接改状态，
   * 状态迁移仍由 burst 自己收尾时的 outcome==='aborted' 分流完成。
   */
  abortController?: AbortController
  /**
   * kill() 在 running 态下于互斥锁内置位，一旦置位永不复位（化身终将落 exited）。
   * runBurst 在安装新 controller 时、以及收尾段判定是否续 burst/正常收尾前，
   * 各在同一把锁内核对它——用于兜住 abortController 指向旧 burst 而 abort 落空的窗口
   * （见 kill() 顶部注释）。
   */
  killRequested?: boolean
  /** A current-turn interrupt returns the main worker to idle; it must not cancel the task. */
  interruptRequested?: boolean
}

function instanceKey(worker_id: string, seq: number): string {
  return `${worker_id}#${seq}`
}

function resolve<T>(value: Resolvable<T>): T {
  return typeof value === 'function' ? (value as () => T)() : value
}

interface EngineContextSnapshot {
  readonly messages: EngineMessage[]
  readonly systemPrompt?: string
  readonly tools?: ReadonlyArray<ToolDefinition>
}

function createEngineMessagesRef(
  messages: ReadonlyArray<EngineMessage>,
  systemPrompt?: string,
  tools?: ReadonlyArray<ToolDefinition>,
): EngineMessagesRef {
  return {
    current: [...messages],
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    ...(tools !== undefined ? { tools: [...tools] } : {}),
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await fs.access(path)
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw err
  }
}

/**
 * builtin 结构化 trace 钩子（P6-A §8.4）：由装配层（unified-agent）用 TraceStore + 脱敏实现。
 * 每个化身一条 trace（`builtin-<worker_id>-<seq>` 语义引用持久化在 meta-<seq>.json 的
 * `trace_id` 字段——不按 task ID 猜、不靠内存）。
 */
export interface BuiltinTraceHooks {
  appendRuntimeEvent?(traceId: string, event: import('../types.js').WorkerRuntimeEvent): void
  startIncarnationTrace(params: {
    worker_id: string
    seq: number
    summary: string
    initial_input?: string
  }): string
  appendLlmResponse?(traceId: string, event: import('../../engine/types.js').EngineLlmResponseEvent): void
  appendTurn(traceId: string, event: import('../../engine/types.js').EngineTurnEvent): void
  appendToolLifecycle?(traceId: string, event: import('../../engine/types.js').EngineToolLifecycleEvent): void
  /**
   * turn 边界注入的 manager 输入落 trace（spec 2026-08-29-worker-input-turn-boundary-delivery）：
   * 落成 context_assembly + message_batch(manager) span，与 spawn 初始输入同款表达，
   * get_worker_activity(view=assistant) 里以 message/user 事件可见。
   */
  appendManagerInput?(traceId: string, text: string): void
  finishIncarnationTrace(traceId: string, patch: { status: 'completed' | 'failed'; summary: string }): void
  stopWorkerSubagents?(workerId: string): Promise<void> | void
  stopBackgroundWork?(workerId: string, incarnationId?: string): Promise<void> | void
  acquireTraceWriter?(traceId: string, workerId: string, incarnationId?: string): Promise<void>
  releaseTraceWriter?(traceId: string): void
  finishTraceRecovery?(): void
  /**
   * 该 worker 名下是否仍有 running 的 bg entity(bg-shell / subagent),供 finish_task
   * 终态守卫查询(拆分 spec 2026-08-28 修订)。缺省视为无,守卫静默关闭。
   */
  hasRunningBgEntities?(workerId: string, incarnationId?: string): Promise<boolean>
}

export interface BuiltinTraceReader {
  readTrace(traceId: string): Promise<import('../../types.js').AgentTrace | undefined>
  /** Spans upserted at or after fromSeq, with the log seq they appeared at. */
  readSpansAfterSeq(traceId: string, fromSeq: number): { spans: Array<{ span: import('../../types.js').AgentSpan; seq: number }>; lastSeq: number } | undefined
  listSubagents?(workerId: string): Promise<WorkerSubagentSummary[]>
  getSubagent?(workerId: string, subagentId: string): Promise<WorkerSubagentSummary | undefined>
  readSubagentTrace?(workerId: string, subagentId: string, cursor?: TraceCursor): Promise<{
    events: NormalizedTraceEvent[]
    nextCursor: TraceCursor
    unavailableReason?: string
  }>
}

/**
 * 系统通知信封（PR #130 复审识别的真实风险）：bg shell 退出（unified-agent renderShellExitNotification）
 * 与 subagent 完成（subagent-runner deliverCompletion）的通知经同一 inbox 通道（sendToWorker →
 * sendInput → pendingInputs）投递，自带信封标记。turn 边界 drain 时它们**不是** manager 输入——
 * 不得加 `[manager input]` 前缀（否则 worker 会把 shell 退出通知当 manager 指令执行），也不得以
 * manager 名义落 trace（否则 get_worker_activity 出现 manager 从未发过的 message/user 事件）。
 * 彻底方案（inbox item 带 source 字段透传）属跨模块契约变更，记 spec §8 follow-up。
 */
const SYSTEM_NOTIFICATION_ENVELOPES: readonly string[] = ['<bg-notification>', '<sub_agent_notification>']

function isSystemNotificationEnvelope(text: string): boolean {
  return SYSTEM_NOTIFICATION_ENVELOPES.some((envelope) => text.includes(envelope))
}


export class BuiltinWorkerAdapter implements WorkerAdapter {
  readonly implId = 'builtin' as const

  private readonly instances = new Map<string, WorkerInstance>()
  /**
   * worker_id → spawn 时注入的 builtin 执行配置（adapter/model/tools）。
   *
   * **仅在没有配置 `deps.resolveRuntime` 时才被当作运行配置来源**（契约套件 / 单测这类
   * 直接把 `spec.builtin` 塞进来的调用方）。配置了工厂时，起化身一律现取（见 runtimeFor），
   * 这张表只剩两个作用：spawn 的"已 spawn"守卫记忆，以及无工厂时的兜底。
   */
  private readonly builtinConfigs = new Map<string, NonNullable<SpawnSpec['builtin']>>()
  /** worker_id → spawn 时的 per-worker 上下文（workspace/origin/goal）。内存缓存，权威副本在 context.json。 */
  private readonly spawnContexts = new Map<string, BuiltinRuntimeContext>()
  /** 每个 adapter 实例一份 hook 注册表（无状态，可跨 worker / burst 共用）。 */
  private readonly hookRegistry: HookRegistry = createBuiltinWorkerHookRegistry()
  /**
   * worker_id → 互斥锁，惰性创建。sendInput 全程、resume 全程、runBurst 的收尾段（判定
   * pendingInputs 到状态落定）都在同一把锁内串行执行——同一化身任意时刻至多一个 burst
   * 在跑是该 adapter 的不变量。runEngine 本身的调用留在锁外，避免并发 sendInput(running)
   * 的入队被一整次 burst 的执行时长堵死。
   */
  private readonly workerMutexes = new Map<string, AsyncMutex>()
  private readonly activeRuns = new Set<Promise<void>>()
  private closing = false
  private disposePromise?: Promise<void>

  constructor(
    private readonly deps: {
      readonly dataDir: string
      /** P6-A §8.4：结构化 trace 写钩子；缺省时 trace 面静默关闭。 */
      readonly traceHooks?: BuiltinTraceHooks
      /** P6-A §8.4：readTrace 读取入口（TraceStore 窄口）。 */
      readonly traceReader?: BuiltinTraceReader
      /**
       * `report.lastText`：本次状态转换所在**轮次边界**上，worker 最后说的那段
       * assistant 文字。harness 会把它（截断后）塞进唤醒事件的 detail，manager 因此醒来
       * 就知道 worker 说了什么。
       * 只有 builtin 传：它的输出天然只有 assistant text（`partitionResponseContent` 只取
       * `type==='text'`，工具调用/结果一个字节都不进），符合"只要 text 不要 tool use"。
       * cc/codex 刻意不传，理由见各自 adapter 的 transitionState 注释。
       *
       * `report.endReason`：本次转换若是 `exited`，就是 `transitionExited` 拿到的那个
       * **必填**的 `ended_reason`。builtin 的它是确证（`finish_task(outcome)` 结构化上报 /
       * engine result / kill 标记），harness 直接据此落台账；不报的话这个真值就在回调
       * 这一跳被丢掉，harness 只能猜（协议 §6.3）。非 exited 转换不报。
       */
      readonly onStateChange?: (h: IncarnationHandle, state: WorkerContractState, report?: StateChangeReport) => void
      /** Signals that the native structured trace advanced; Harness owns collection and routing. */
      readonly onNativeActivity?: (h: IncarnationHandle) => void
      /**
       * 运行配置工厂：**每次起化身现取一次**（spec 决策 2）。spawn 的那次由调用方
       * （harness.spawnWorker / handoffIncarnation）调同一个工厂后放进 `spec.builtin`；
       * resume / fork / idle→running 续 burst 没有 spec 可依，由 adapter 自己调它——
       * 不再吃 spawn 那一刻的快照。
       * 因此：(1) 进程重启后 builtin worker 仍能 revive（工厂挂在装配层，重启后还在；
       * per-worker 上下文从 context.json 读回）；(2) 改了 model slot 下次起化身生效，正在跑的
       * burst 用旧的；(3) LLM 连接信息不落盘。不配置时退化为 P1 行为（吃 spawn 时的内存快照，
       * 跨重启不可用），供契约套件与单测使用。
       */
      readonly resolveRuntime?: BuiltinRuntimeFactory
      readonly onRuntimeConfigApplied?: (listener: () => void) => () => void
      readonly runtimeConfigAppliedGeneration?: () => number
      readonly resolveModelConfig?: (context?: { readonly workerId: string; readonly managerKey?: string }) => import('../../engine/llm-adapter-types.js').LLMConfigSwap | Promise<import('../../engine/llm-adapter-types.js').LLMConfigSwap>
    },
  ) {}

  async detect(): Promise<DetectResult> {
    return { installed: true, activated: true }
  }

  async provision(_ws: Workspace, _caps: CapabilityBundle): Promise<void> {
    this.assertActive()
    // P1 空实现：builtin 走现有下发通道，无需单独 provision。
  }

  async spawn(spec: SpawnSpec): Promise<IncarnationHandle> {
    this.assertActive()
    // per-worker 上下文：spawn 是它唯一的来源，后续所有化身（resume/fork/续 burst，含进程
    // 重启之后）都从这里回喂给运行配置工厂。workspace 就是 worker 的工作目录，落盘之后
    // 不再改变——worker 不可中途切 cwd（spec 决策 3，工具集里也不给 set_cwd，见 guardTools）。
    const context: BuiltinRuntimeContext = {
      worker_id: spec.worker_id,
      ...(spec.manager_key !== undefined ? { manager_key: spec.manager_key } : {}),
      workspace: spec.workspace,
      ...(spec.workspace_instructions !== undefined ? { workspace_instructions: spec.workspace_instructions } : {}),
      ...(spec.origin !== undefined ? { origin: spec.origin } : {}),
      ...(spec.goal !== undefined ? { goal: spec.goal } : {}),
      // 权限档位跟着一起落盘:它是这个 worker 的身份属性,spawn 时定死。后续所有化身
      // (resume/fork/续 burst/重启 revive)经 runtimeFor 从这里读回同一份,绝不重新解析
      // ——重新解析就会随"该会话最近说话的人"漂移(见该字段注释)。
      ...(spec.principal_permissions !== undefined ? { principal_permissions: spec.principal_permissions } : {}),
    }
    // spawn 的注入由调用方给（harness.spawnWorker 在缺省时回退到同一个工厂）——这里不再兜
    // 一次：两处回退会互相掩盖，缺了 harness 那条回退也看不出问题。缺失即 fail-loud，不降级。
    if (!spec.builtin) {
      throw new Error(`BuiltinWorkerAdapter.spawn: spec.builtin missing for worker ${spec.worker_id}`)
    }
    const builtin = spec.builtin

    // 守卫（三重 fail-fast 检查）到提交（writeMeta→instances.set→builtinConfigs.set）整体
    // 在该 worker 的互斥锁内原子完成，与 resume/fork 对齐：不然两次并发 spawn 同一
    // worker_id 会双双穿过守卫（builtinConfigs/instances 命中检查、磁盘 meta-1.json 检查
    // 之间隔着多个 await），各自建根节点、各自 writeMeta、各自注册，产出双根节点、meta
    // 互相覆盖、两个 burst 各持不同 abortController 交错写同一 output/meta。锁内排队后，
    // 后到的那次会命中"已 spawn"守卫被拒——先到先得，语义与 resume 的重复检测一致。
    const mutex = this.getMutex(spec.worker_id)
    const { instance, handle } = await mutex.run(async () => {
      // fail-fast：拒绝对同一个 worker_id 重复 spawn。builtinConfigs/instances 命中说明本
      // 进程已经 spawn 过；磁盘已有 meta-1.json 覆盖跨进程场景（上一进程 spawn 过、本进程
      // 刚启动，内存态是空的但磁盘还留着旧化身）。不拦住的话，重复 spawn 会把新的根节点
      // append 进同一个 session.jsonl，跟旧化身的节点混进一棵树，是脏数据源头。
      if (this.builtinConfigs.has(spec.worker_id) || this.findSessionTreeForWorker(spec.worker_id)) {
        throw new Error(`BuiltinWorkerAdapter.spawn: worker_id ${spec.worker_id} already spawned in this process`)
      }
      const seq = 1
      const dir = join(this.deps.dataDir, spec.worker_id)
      if (await fileExists(join(dir, `meta-${seq}.json`))) {
        throw new Error(`BuiltinWorkerAdapter.spawn: worker_id ${spec.worker_id} already has meta-${seq}.json on disk`)
      }
      await fs.mkdir(dir, { recursive: true })

      const sessionTree = new SessionTree(join(dir, 'session.jsonl'))
      const outputLog = new OutputLog(join(dir, `output-${seq}.log`))
      const rootMessage = createUserMessage(spec.prompt)
      const rootId = await sessionTree.append(null, rootMessage)

      const newInstance: WorkerInstance = {
        worker_id: spec.worker_id,
        incarnation_id: spec.incarnation_id,
        seq,
        dir,
        sessionTree,
        outputLog,
        executionEnv: spec.execution_env,
        tip: rootId,
        engineMessagesRef: createEngineMessagesRef([rootMessage]),
        engineMessagesTip: rootId,
        activityAt: Date.now(),
        initialTraceInput: spec.prompt,
        state: 'running',
        pendingInputs: [],
        pendingImmediateInputs: [],
        ...(spec.workspace_instructions !== undefined ? { workspaceInstructions: spec.workspace_instructions } : {}),
        workspaceGit: spec.workspace_git,
      }

      const newHandle: IncarnationHandle = { worker_id: spec.worker_id, incarnation_id: spec.incarnation_id, seq, impl: 'builtin', session_ref: rootId }
      // writeMeta 成功之后才注册到 instances/builtinConfigs，跟 resume 保持一致的提交次序：
      // 磁盘失败时不留孤儿实例。注意此时上面的"已 spawn"三重守卫（builtinConfigs 命中 /
      // instances 命中 / 磁盘 meta-${seq}.json 存在）全部落空——writeMeta 还没成功过，没有
      // 一个会命中。调用方重试 spawn 因此不会被拦住，只会在 session.jsonl 里再 append 一个
      // 孤儿根节点（不被任何化身的 tip 引用，是良性的，不影响 pathTo）。
      // context.json 与 meta 一样在提交前落盘：resume/fork 起新化身（含跨进程重启）要靠它
      // 重建工厂 ctx，落盘失败就不该出现一个"已注册但事后起不了化身"的 worker。
      await this.persistContext(dir, context)
      await this.writeMeta(newInstance)
      this.instances.set(instanceKey(spec.worker_id, seq), newInstance)
      this.spawnContexts.set(spec.worker_id, context)
      this.builtinConfigs.set(spec.worker_id, builtin)
      return { instance: newInstance, handle: newHandle }
    })

    // fire-and-forget：burst 在后台跑，spawn 立刻以 running 态返回。留在锁外，不然会把
    // runEngine 的整个执行时长堵在锁里，挡住排队的其他 worker_id 无关操作。
    this.trackRun(this.runBurst(instance, handle, builtin), instance, handle, 'runBurst')

    return handle
  }

  async resume(prev: IncarnationRef, wakeInput: string, opts?: ResumeOptions): Promise<IncarnationHandle> {
    this.assertActive()
    // 起化身 → 现取运行配置（spec 决策 2）。这条正是"进程重启后 builtin worker 能不能
    // revive"的分水岭：吃 spawn 时的内存快照时，重启后这里必然拿不到配置。
    const builtin = await this.runtimeFor(prev.worker_id, 'resume', opts?.workspace_instructions, opts?.workspace_git)

    // assertExited + 重复 resume 检测 + newSeq 计算 + append + 实例注册整体在锁内原子完成：
    // 两次并发 resume 同一 prev 若不串行化，会各自往 prev.session_ref 上挂一个孩子——树分叉。
    // 这里选择"先到先得，后来者报错"的语义：prevInstance.resumed 标记一旦被占用，后来者
    // 视为对同一 prev 的重复 resume，直接失败，而不是静默产出第二个化身。newSeq 用 nextSeq()
    // 而非 prev.seq+1——fork 可能已经消耗掉 prev.seq+1 这个号位（fork 分支和主线共享同一
    // seq 序列），继续用 prev.seq+1 会在这种情况下误判"并发 resume"或直接撞号覆盖。
    // resumed 标记必须在 writeMeta 成功之后才能提交，以确保失败路径幂等可重试：若 writeMeta
    // 抛错，resumed 仍未被设置，后续重试不会被"重复 resume"检查拒绝。instances.set 与
    // resumed 标记同时提交，整体在锁内原子完成。
    const mutex = this.getMutex(prev.worker_id)
    const { instance, handle } = await mutex.run(async () => {
      await this.assertExited(prev.worker_id, prev.seq)

      const prevInstance = this.instances.get(instanceKey(prev.worker_id, prev.seq))
      if (prevInstance?.resumed) {
        throw new Error(`BuiltinWorkerAdapter.resume: incarnation ${prev.worker_id}#${prev.seq} already resumed (concurrent resume of the same prev incarnation?)`)
      }

      const newSeq = await this.nextSeq(prev.worker_id)
      const dir = join(this.deps.dataDir, prev.worker_id)
      let sessionTree = this.findSessionTreeForWorker(prev.worker_id)
      if (!sessionTree) {
        sessionTree = await SessionTree.load(join(dir, 'session.jsonl'))
      }
      const outputLog = new OutputLog(join(dir, `output-${newSeq}.log`))
      const parentMessages = this.captureEngineSnapshot(prev, sessionTree).messages
      const wakeMessage = createUserMessage(wakeInput)
      const wakeId = await sessionTree.append(prev.session_ref, wakeMessage)
      const initialMessages = [...parentMessages, wakeMessage]

      const newInstance: WorkerInstance = {
        worker_id: prev.worker_id,
        incarnation_id: opts?.incarnation_id,
        seq: newSeq,
        dir,
        sessionTree,
        outputLog,
        executionEnv: opts?.execution_env,
        tip: wakeId,
        engineMessagesRef: createEngineMessagesRef(initialMessages),
        engineMessagesTip: wakeId,
        activityAt: Date.now(),
        state: 'running',
        pendingInputs: [],
        pendingImmediateInputs: [],
        ...(opts?.workspace_instructions !== undefined ? { workspaceInstructions: opts.workspace_instructions } : {}),
        workspaceGit: opts?.workspace_git,
      }

      const newHandle: IncarnationHandle = { worker_id: prev.worker_id, incarnation_id: opts?.incarnation_id, seq: newSeq, impl: 'builtin', session_ref: wakeId }
      // writeMeta 成功之后才注册到 instances 并标记 resumed，确保磁盘失败时不留孤儿实例。
      await this.writeMeta(newInstance)
      this.instances.set(instanceKey(prev.worker_id, newSeq), newInstance)
      if (prevInstance) prevInstance.resumed = true
      return { instance: newInstance, handle: newHandle }
    })

    this.trackRun(this.runBurst(instance, handle, builtin), instance, handle, 'runBurst (resume)')

    return handle
  }

  async fork(prev: IncarnationRef, forkInput: string, opts: ForkOptions): Promise<IncarnationHandle> {
    this.assertActive()
    const assertEstablishmentActive = () => {
      if (Date.parse(opts.establishment_deadline_at) <= Date.now()) {
        throw new ForkEstablishmentError('timeout', 'fork establishment deadline expired', 'not_started')
      }
    }
    assertEstablishmentActive()
    // 同 resume：fork 也是起一个新化身，运行配置现取。
    const incarnationId = opts.incarnation_id ?? randomUUID()
    const builtin = await this.runtimeFor(prev.worker_id, 'fork', opts.workspace_instructions, opts.workspace_git, incarnationId)

    // fork 不要求 prev 处于任何特定状态——这就是侧问的意义：主线跑着的时候也能问。不像
    // resume 那样校验 assertExited。newSeq 用 nextSeq()，与 resume 共用同一分配逻辑、
    // 在同一把互斥锁内计算，避免二者撞号。append 挂在 prev.session_ref 上是分支，不动
    // 主线 tip——session 树因此分叉，这是 fork 的合法用法（resume/sendInput 的"禁止分叉"
    // 不变量是它们各自场景下的语义，不适用于 fork）。
    const mutex = this.getMutex(prev.worker_id)
    const { instance, handle } = await mutex.run(async () => {
      assertEstablishmentActive()
      const dir = join(this.deps.dataDir, prev.worker_id)
      let sessionTree = this.findSessionTreeForWorker(prev.worker_id)
      if (!sessionTree) {
        sessionTree = await SessionTree.load(join(dir, 'session.jsonl'))
      }

      // query_worker 从台账读取的 session_ref 可能落后于正在运行的主线：状态回调是异步
      // 入账的，而 engine 的最近完整 turn 已经在内存快照里。侧问要回答“现在进展如何”，
      // 运行中的化身因此优先取当前快照；idle/exited 仍严格尊重调用方给出的历史节点。
      const parentSnapshot = this.captureEngineSnapshot(prev, sessionTree, true)
      const newSeq = await this.nextSeq(prev.worker_id)
      const outputLog = new OutputLog(join(dir, `output-${newSeq}.log`))
      const forkParentId = await this.materializeForkParentHistory(
        sessionTree,
        prev.session_ref,
        parentSnapshot.messages,
      )
      const forkMessage = createUserMessage(forkInput)
      const forkId = await sessionTree.append(forkParentId, forkMessage)
      const forkInitialMessages = [...parentSnapshot.messages, forkMessage]

      const newInstance: WorkerInstance = {
        query_id: opts.query_id,
        acceptedInputIds: new Set(),
        worker_id: prev.worker_id,
        incarnation_id: incarnationId,
        seq: newSeq,
        dir,
        sessionTree,
        outputLog,
        executionEnv: opts.execution_env,
        tip: forkId,
        engineMessagesRef: createEngineMessagesRef(
          forkInitialMessages,
          parentSnapshot.systemPrompt,
          resolve(this.combineTools(builtin.tools)),
        ),
        engineMessagesTip: forkId,
        ...(parentSnapshot.systemPrompt !== undefined ? { forkSystemPrompt: parentSnapshot.systemPrompt } : {}),
        activityAt: Date.now(),
        initialTraceInput: forkInput,
        state: 'running',
        pendingInputs: [],
        pendingImmediateInputs: [],
        ...(opts.workspace_instructions !== undefined ? { workspaceInstructions: opts.workspace_instructions } : {}),
        workspaceGit: opts.workspace_git,
      }

      const newHandle: IncarnationHandle = {
        worker_id: prev.worker_id,
        incarnation_id: incarnationId,
        seq: newSeq,
        impl: 'builtin',
        session_ref: forkId,
        query_id: opts.query_id,
      }
      // writeMeta 成功之后才注册到 instances，和 resume 保持一致的提交次序：磁盘失败时
      // 不留孤儿实例。
      await this.writeMeta(newInstance)
      this.instances.set(instanceKey(prev.worker_id, newSeq), newInstance)
      return { instance: newInstance, handle: newHandle }
    })

    // 独立执行分支在后台运行，建立完成即返回。
    this.trackRun(this.runBurst(instance, handle, builtin), instance, handle, 'runBurst')

    return handle
  }

  async sendInput(h: IncarnationHandle, text: string, opts?: SendInputOptions): Promise<void> {
    this.assertActive()
    // 状态检查 + 相应动作（入队 / append+转running）整体在该 worker 的互斥锁内完成，消除
    // "两次背靠背 sendInput 都读到 idle、拿同一 tip"的 check-then-act 竞态（跨 await 边界）。
    const mutex = this.getMutex(h.worker_id)
    let settlementError: unknown
    const startBurst = await mutex.run(async () => {
      let instance = this.instances.get(instanceKey(h.worker_id, h.seq))
      let rehydratedRuntime: NonNullable<SpawnSpec['builtin']> | undefined
      if (!instance) {
        if (h.query_id) throw new WorkerExitedError(h.worker_id, h.seq, 'crashed')
        const rehydrated = await this.rehydrateIdleInstance(h)
        if (!rehydrated) {
          throw new Error(`BuiltinWorkerAdapter.sendInput: no such incarnation ${h.worker_id}#${h.seq} resident in this process`)
        }
        instance = rehydrated.instance
        rehydratedRuntime = rehydrated.runtime
      }

      const duplicate = !!opts?.delivery_id && instance.acceptedInputIds?.has(opts.delivery_id) === true
      if (duplicate && instance.state !== 'idle') {
        await opts?.onAccepted?.()
        return undefined
      }

      if (instance.state === 'exited') {
        // 带上 ended_reason:harness 的透明接续要用它给"台账还没追上"的源化身补终态。
        throw new WorkerExitedError(h.worker_id, h.seq, instance.ended_reason)
      }

      assertInputDeliveryActive(opts, 'not_delivered')

      const settleAccepted = async () => {
        if (opts?.delivery_id) instance.acceptedInputIds?.add(opts.delivery_id)
        try { await opts?.onAccepted?.() } catch (error) { settlementError = error }
      }
      if (instance.state === 'running') {
        if (opts?.immediate_redirect) instance.pendingImmediateInputs.push(text)
        else instance.pendingInputs.push(text)
        this.runtimeObservation(instance).inputs(instance.pendingInputs.length, instance.pendingImmediateInputs.length)
        await settleAccepted()
        instance.activityAt = Date.now()
        return undefined
      }

      // idle → 追加新一轮用户消息，转 running。起 burst 留到锁外（见下）。
      // 运行配置现取：idle 态下没有 burst 在跑，重新解析一次不会干扰任何正在执行的东西，
      // 语义与"起化身现取"一致（正在跑的 burst 用旧配置，见 runBurst 续 burst 路径）。
      const builtin = rehydratedRuntime ?? await this.runtimeFor(h.worker_id, 'sendInput', instance.workspaceInstructions, instance.workspaceGit, instance.query_id ? instance.incarnation_id : undefined)
      await this.ensureTraceId(instance, `worker ${instance.worker_id}#${instance.seq}`)
      const currentMessages = this.messagesAtTip(instance, instance.tip)
      if (!duplicate) {
        const inputMessage = createUserMessage(text)
        instance.tip = await instance.sessionTree.append(instance.tip, inputMessage)
        this.setEngineMessagesSnapshot(instance, [...currentMessages, inputMessage], instance.tip)
      }
      await settleAccepted()
      await this.transitionState(instance, h, 'running')
      instance.activityAt = Date.now()
      return builtin
    })

    if (!startBurst) {
      if (settlementError) throw settlementError
      return
    }

    // burst 的 runEngine 调用本身在锁外：否则并发 sendInput(running) 的入队会被这次
    // burst 的整个执行时长堵死。
    const instance = this.instances.get(instanceKey(h.worker_id, h.seq))!
    this.trackRun(this.runBurst(instance, h, startBurst), instance, h, 'runBurst (sendInput continuation)')
    if (settlementError) throw settlementError
  }

  async readTerminal(h: IncarnationHandle): Promise<WorkerTerminalView> {
    const instance = this.instances.get(instanceKey(h.worker_id, h.seq))
    const outputLog = instance ? instance.outputLog : new OutputLog(join(this.deps.dataDir, h.worker_id, `output-${h.seq}.log`))
    const { chunk } = await outputLog.read({ offset: 0 })
    return chunk ? { kind: 'headless_text', text: chunk } : { kind: 'unavailable', unavailable_reason: 'headless_without_text' }
  }

  async lastActivityAt(h: IncarnationHandle): Promise<number | undefined> {
    const instance = this.instances.get(instanceKey(h.worker_id, h.seq))
    if (instance) return instance.activityAt
    return latestModifiedMs([join(this.deps.dataDir, h.worker_id, `meta-${h.seq}.json`)], `${h.worker_id}#${h.seq}`)
  }

  async livenessWaitUntil(h: IncarnationHandle): Promise<number | undefined> {
    const instance = this.instances.get(instanceKey(h.worker_id, h.seq))
    if (!instance || this.closing || instance.state !== 'running' || instance.abortController?.signal.aborted
      || instance.pendingInputs.length || instance.pendingImmediateInputs.length || !instance.activeTools?.size
      || (h.incarnation_id !== undefined && h.incarnation_id !== instance.incarnation_id)) return undefined
    let earliest = Infinity
    for (const tool of instance.activeTools.values()) {
      if (tool.name !== 'Output' || tool.outputWaitUntil === undefined || !Number.isFinite(tool.outputWaitUntil)) return undefined
      earliest = Math.min(earliest, tool.outputWaitUntil)
    }
    return earliest
  }

  async state(h: IncarnationHandle): Promise<WorkerContractState> {
    const instance = this.instances.get(instanceKey(h.worker_id, h.seq))
    if (instance) return instance.state
    const metaPath = join(this.deps.dataDir, h.worker_id, `meta-${h.seq}.json`)
    const raw = await fs.readFile(metaPath, 'utf-8')
    const meta = JSON.parse(raw) as { state: WorkerContractState }
    return meta.state
  }

  /**
   * A persisted idle meta means no engine was running when the process stopped. Rebuild only that
   * exact incarnation under the caller's worker mutex; a running/exited meta deliberately remains
   * outside this path so scanOrphans and normal terminal handling keep their crash semantics.
   */
  private async rehydrateIdleInstance(
    h: IncarnationHandle,
  ): Promise<{ instance: WorkerInstance; runtime: NonNullable<SpawnSpec['builtin']> } | undefined> {
    const dir = join(this.deps.dataDir, h.worker_id)
    const metaPath = join(dir, `meta-${h.seq}.json`)
    let raw: string
    try {
      raw = await fs.readFile(metaPath, 'utf-8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    const meta = JSON.parse(raw) as {
      seq?: number
      state?: WorkerContractState
      tip_node_id?: string
      trace_id?: string
      workspace_git?: WorkerWorkspaceGitContext
    }
    if (meta.seq !== h.seq || meta.state !== 'idle' || typeof meta.tip_node_id !== 'string' || !meta.tip_node_id) {
      return undefined
    }

    const sessionTree = this.findSessionTreeForWorker(h.worker_id) ??
      await SessionTree.load(join(dir, 'session.jsonl'))
    // Validate the persisted tip before registering any resident state. A corrupted tree must be
    // reported through the normal input receipt, not rewritten into a fabricated crash.
    sessionTree.pathTo(meta.tip_node_id)
    const context = await this.loadContext(h.worker_id)
    const runtime = await this.runtimeFor(h.worker_id, 'sendInput', context?.workspace_instructions, meta.workspace_git)
    const instance: WorkerInstance = {
      worker_id: h.worker_id,
      incarnation_id: h.incarnation_id,
      seq: h.seq,
      dir,
      sessionTree,
      outputLog: new OutputLog(join(dir, `output-${h.seq}.log`)),
      // A restarted builtin has no persisted scoped bearer; keep CLI auth in Agent mode so it
      // fails closed instead of falling back to Admin's internal token.
      executionEnv: { CRABOT_ACTOR: 'agent' },
      tip: meta.tip_node_id,
      engineMessagesRef: createEngineMessagesRef(sessionTree.pathTo(meta.tip_node_id)),
      engineMessagesTip: meta.tip_node_id,
      activityAt: Date.now(),
      ...(typeof meta.trace_id === 'string' ? { traceId: meta.trace_id } : {}),
      state: 'idle',
      pendingInputs: [],
      pendingImmediateInputs: [],
      ...(context?.workspace_instructions !== undefined ? { workspaceInstructions: context.workspace_instructions } : {}),
      workspaceGit: meta.workspace_git,
    }
    this.instances.set(instanceKey(h.worker_id, h.seq), instance)
    return { instance, runtime }
  }

  async reconcileTraces(workers: ReadonlyArray<import('../harness/ledger-types.js').LedgerWorker>): Promise<void> {
    for (const worker of workers) {
      if (worker.task.status === 'closed') continue
      const incarnation = [...worker.incarnations].reverse().find((item) => !item.forked_from)
      if (incarnation?.impl !== 'builtin' || incarnation.state !== 'idle') continue
      try {
        await this.getMutex(worker.worker_id).run(async () => {
          if (this.instances.has(instanceKey(worker.worker_id, incarnation.seq))) return
          const h: IncarnationHandle = { ...incarnation, worker_id: worker.worker_id }
          const recovered = await this.rehydrateIdleInstance(h)
          if (!recovered) throw new Error('idle incarnation meta/session does not match')
          await this.ensureTraceId(recovered.instance, `worker ${worker.worker_id}#${incarnation.seq}`)
          if (recovered.instance.traceId) this.deps.traceHooks?.releaseTraceWriter?.(recovered.instance.traceId)
        })
      } catch (error) {
        console.warn(`[builtin-adapter] trace recovery failed for ${worker.worker_id}:`, error)
      }
    }
    this.deps.traceHooks?.finishTraceRecovery?.()
  }

  /**
   * builtin 结构化 trace（P6-A §8.4）：从 TraceStore 读本化身的结构化事件，
   * trace 引用显式来自 meta-<seq>.json 的 trace_id（不按 task ID 猜）。
   * cursor.offset 是已消费 span 数。
   */
  async readTrace(h: IncarnationHandle, cursor?: import('../types.js').TraceCursor): Promise<{ events: import('../types.js').NormalizedTraceEvent[]; nextCursor: import('../types.js').TraceCursor; unavailableReason?: string }> {
    const { sourceAvailable, events, nextCursor, unavailableReason } = await this.readTraceWindow(h, cursor)
    // 对齐 claude-code/codex 的既有语义：数据源不可用时带 unavailableReason，让调用方
    // （harness 的活动收集）能把"源不可用"与"没有新内容"区分开——否则不可用会被当成
    // 零增量静默放过，收集从此失效且无迹可查（2026-08-28 w-7e31305e 调查）。
    return sourceAvailable
      ? { events, nextCursor }
      : { events, nextCursor, unavailableReason: unavailableReason ?? 'builtin trace source unavailable' }
  }

  async listSubagents(h: IncarnationHandle): Promise<WorkerSubagentSummary[]> {
    return this.deps.traceReader?.listSubagents?.(h.worker_id) ?? []
  }

  async getSubagent(h: IncarnationHandle, subagentId: string): Promise<WorkerSubagentSummary | undefined> {
    return this.deps.traceReader?.getSubagent?.(h.worker_id, subagentId)
  }

  async readSubagentTrace(h: IncarnationHandle, subagentId: string, cursor?: TraceCursor): Promise<{
    events: NormalizedTraceEvent[]
    nextCursor: TraceCursor
    unavailableReason?: string
  }> {
    if (!this.deps.traceReader?.readSubagentTrace) {
      return { events: [], nextCursor: cursor ?? { offset: 0 }, unavailableReason: 'builtin subagent trace unavailable' }
    }
    return this.deps.traceReader.readSubagentTrace(h.worker_id, subagentId, cursor)
  }

  async readRuntime(h: IncarnationHandle): Promise<import('../types.js').WorkerRuntimeSnapshot | undefined> {
    const instance = this.instances.get(instanceKey(h.worker_id, h.seq))
    if (instance?.runtimeObservation) return instance.runtimeObservation.snapshot()
    const window = await this.readTraceWindow(h)
    for (let i = window.spans.length - 1; i >= 0; i--) {
      const detail = window.spans[i].details
      if (isWorkerRuntimeEvent(detail)) {
        const { pending_inputs: _pending, ...runtime } = detail.runtime
        return { ...runtime, as_of: new Date().toISOString() }
      }
    }
    return undefined
  }

  private runtimeObservation(instance: WorkerInstance): BuiltinRuntimeObservation {
    return instance.runtimeObservation ??= new BuiltinRuntimeObservation(instance.incarnation_id ?? '', (event) => {
      if (!instance.traceId || !this.deps.traceHooks?.appendRuntimeEvent) throw new Error('runtime trace unavailable')
      this.deps.traceHooks.appendRuntimeEvent(instance.traceId, event)
    })
  }

  private async readTraceWindow(
    h: IncarnationHandle,
    cursor?: import('../types.js').TraceCursor,
  ): Promise<{
    sourceAvailable: boolean
    unavailableReason?: string
    spans: ReadonlyArray<import('../../types.js').AgentSpan>
    events: import('../types.js').NormalizedTraceEvent[]
    nextCursor: import('../types.js').TraceCursor
  }> {
    const metaPath = join(this.deps.dataDir, h.worker_id, `meta-${h.seq}.json`)
    let traceId: string | undefined
    try {
      const meta = JSON.parse(await fs.readFile(metaPath, 'utf-8')) as { trace_id?: string }
      traceId = typeof meta.trace_id === 'string' ? meta.trace_id : undefined
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { sourceAvailable: false, spans: [], events: [], nextCursor: cursor ?? { offset: 0 } }
      throw error
    }
    if (!traceId || !this.deps.traceReader) {
      // 老 meta（升级前写入）没有 trace_id：退化为空、cursor 原样透传（可续读）。
      return { sourceAvailable: false, spans: [], events: [], nextCursor: cursor ?? { offset: 0 } }
    }
    const trace = await this.deps.traceReader.readTrace(traceId)
    if (!trace) {
      // trace store 里读不到本化身的 trace：正常流程不会发生（meta 的 trace_id 由
      // ensureTraceId 在同一进程内写入同一 TraceStore）。静默返回会让上层把它当成
      // "没有新内容"，收集从此静默失效（2026-08-28 w-7e31305e 调查的嫌疑断点）。
      console.warn(`[BuiltinWorkerAdapter] readTraceWindow: trace store has no trace ${traceId} for ${h.worker_id}#${h.seq}`)
      return { sourceAvailable: false, spans: [], events: [], nextCursor: cursor ?? { offset: 0 } }
    }
    const start = cursor?.offset ?? 0
    const window = this.deps.traceReader.readSpansAfterSeq(traceId, start)
    if (!window) {
      console.warn(`[BuiltinWorkerAdapter] trace source incomplete: ${traceId}, seq=${start}`)
      return { sourceAvailable: false, unavailableReason: 'builtin trace source incomplete', spans: [], events: [], nextCursor: cursor ?? { offset: 0 } }
    }
    const events: import('../types.js').NormalizedTraceEvent[] = []
    for (const item of window.spans) {
      for (const event of normalizeBuiltinSpan(item.span)) events.push({ ...event, source_offset: item.seq })
    }
    return { sourceAvailable: true, spans: window.spans.map((item) => item.span), events, nextCursor: { offset: window.lastSeq + 1 } }
  }

  async kill(h: IncarnationHandle): Promise<void> {
    this.assertActive()
    const mutex = this.getMutex(h.worker_id)
    await mutex.run(async () => {
      const instance = this.instances.get(instanceKey(h.worker_id, h.seq))
      if (!instance) {
        // A cold idle instance has no engine to abort. Close its persisted carrier without
        // resolving runtime/model configuration or reviving the session.
        const dir = join(this.deps.dataDir, h.worker_id)
        const metaPath = join(dir, `meta-${h.seq}.json`)
        const meta = JSON.parse(await fs.readFile(metaPath, 'utf-8'))
        if (meta.seq !== h.seq || !['idle', 'exited'].includes(meta.state)) {
          throw new Error(`BuiltinWorkerAdapter.kill: incarnation ${h.worker_id}#${h.seq} needs startup reconciliation`)
        }
        if (meta.state === 'exited') return
        const temporary = join(dir, `.meta-${h.seq}.json.tmp-${randomUUID()}`)
        try {
          await fs.writeFile(temporary, JSON.stringify({ ...meta, state: 'exited', ended_reason: 'killed' }), 'utf-8')
          await fs.rename(temporary, metaPath)
        } finally { await fs.rm(temporary, { force: true }) }
        try { this.deps.onStateChange?.(h, 'exited', { endReason: 'killed' }) }
        catch (error) { console.error(`[BuiltinWorkerAdapter] stop callback failed for ${h.worker_id}:`, error) }
        return
      }

      // 已 exited：幂等返回，不覆盖原 ended_reason（kill 打晚了不该篡改真实终态原因）。
      if (instance.state === 'exited') return

      // idle：没有 burst 在跑，没有什么可 abort 的，直接落终态。
      if (instance.state === 'idle') {
        await this.transitionExited(instance, h, 'killed')
        return
      }

      // running：先置位 killRequested，再 abort 当前 burst 的 signal。置位在 abort 之前，
      // 确保 runBurst 在同一把锁内做的 killRequested 核对不会漏判。burst 的
      // runEngine 调用本身在锁外跑（见 runBurst 注释），abort() 后由它自己以
      // outcome='aborted' 收尾时落 exited(killed)——这里不代为转态，避免和 burst 收尾段的
      // 互斥锁临界区打架；abortController 若恰好指向已经跑完的旧 burst（交接窗口内），
      // abort 对它是空操作，届时由 killRequested 兜底。
      instance.killRequested = true
      instance.abortController?.abort()
    })
    const stopped = this.instances.get(instanceKey(h.worker_id, h.seq))
    await this.deps.traceHooks?.stopBackgroundWork?.(h.worker_id, h.query_id || stopped?.query_id ? h.incarnation_id ?? stopped?.incarnation_id : undefined)
  }

  async interrupt(h: IncarnationHandle): Promise<void> {
    this.assertActive()
    await this.getMutex(h.worker_id).run(async () => {
      const instance = this.instances.get(instanceKey(h.worker_id, h.seq))
      if (!instance) throw new Error(`BuiltinWorkerAdapter.interrupt: no such incarnation ${h.worker_id}#${h.seq} resident in this process`)
      if (instance.state !== 'running') return
      instance.interruptRequested = true
      instance.abortController?.abort()
    })
  }

  async stop(h: IncarnationHandle): Promise<void> {
    await this.kill(h)
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise
    this.closing = true
    this.disposePromise = (async () => {
      await Promise.all([...this.instances.values()].map((instance) =>
        this.getMutex(instance.worker_id).run(async () => {
          if (instance.state !== 'running') return
          instance.abortController?.abort()
        }),
      ))
      await Promise.allSettled([...this.activeRuns])
    })()
    return this.disposePromise
  }

  /**
   * 崩溃恢复扫描：遍历 dataDir 下所有 worker 目录的 meta-<seq>.json，把 state==='running'
   * 的原子改写为 exited(crashed) 并收集返回。直接读写文件、不经过内存 instances、不加锁——
   * 调用方必须保证在本进程任何 adapter 实例开始活动（spawn/resume/fork）之前调用一次，
   * 此时不存在与运行中 burst 的并发写冲突。坏 meta 文件（读取或 JSON.parse 失败）原样跳过。
   */
  static async scanOrphans(dataDir: string): Promise<IncarnationHandle[]> {
    const orphans: IncarnationHandle[] = []
    let workerIds: string[]
    try {
      workerIds = await fs.readdir(dataDir)
    } catch {
      return orphans
    }

    for (const worker_id of workerIds) {
      const dir = join(dataDir, worker_id)
      let entries: string[]
      try {
        entries = await fs.readdir(dir)
      } catch {
        continue
      }

      for (const entry of entries) {
        const match = /^meta-(\d+)\.json$/.exec(entry)
        if (!match) continue
        const seq = Number(match[1])
        const metaPath = join(dir, entry)

        let meta: { state?: WorkerContractState; [key: string]: unknown }
        try {
          meta = JSON.parse(await fs.readFile(metaPath, 'utf-8'))
        } catch {
          continue
        }
        if (meta.state !== 'running' && !(meta.query_id && meta.state === 'idle')) continue

        const updated = { ...meta, state: 'exited', ended_reason: 'crashed' }
        const tmpPath = join(dir, `.meta-${seq}.json.tmp-${randomUUID()}`)
        await fs.writeFile(tmpPath, JSON.stringify(updated), 'utf-8')
        await fs.rename(tmpPath, metaPath)
        const tipNodeId = typeof meta.tip_node_id === 'string' ? meta.tip_node_id : ''
        orphans.push({ worker_id, seq, impl: 'builtin', session_ref: tipNodeId })
      }
    }

    return orphans
  }

  capabilities(): AdapterCapabilities {
    // goalMode=false：装配层不给 builtin worker 装 goal 模式，`guardTools` 更是把
    // `set_task_goal` 列进 `FORBIDDEN_WORKER_TOOLS` 硬禁（runtime.ts）——声明 true 与这条
    // 硬禁直接矛盾。今天还没有消费方读它，但 protocol-agent-v3 §6.5 的实现选择语义迟早会读，
    // 届时按 true 选型会选出一个根本没有 goal 能力的载体。protocol-agent-v3 §6.4。
    return { fork: true, revive: true, goalMode: false, subagent: true, structuredTrace: true }
  }

  private assertActive(): void {
    if (this.closing) throw new Error('BuiltinWorkerAdapter is shutting down')
  }

  private interruptionEndReason(instance: WorkerInstance): 'killed' | 'crashed' {
    return instance.killRequested ? 'killed' : 'crashed'
  }

  private trackRun(
    run: Promise<void>,
    instance: WorkerInstance,
    handle: IncarnationHandle,
    context: string,
  ): void {
    const tracked = run.catch((err) => this.safetyNetExit(instance, handle, err, context))
    this.activeRuns.add(tracked)
    void tracked.finally(() => { this.activeRuns.delete(tracked) })
  }

  /**
   * fire-and-forget 起 burst（spawn/resume/fork/sendInput 四处）后统一 .catch 到这里。
   * runBurst 内部已经把 runEngine 的失败路径处理成 exited(crashed)，能落到
   * 这里的都是真正意外的同步/异步抛错（比如 pendingWrites 落盘失败后的兜底 throw）。
   * transitionExited 自己还要再摸一次磁盘（writeMeta，pendingInputs 非空时还有 dead-letter
   * append）——若它这次也抛错（ENOSPC/EIO 之类最容易撞上），这层 catch 回调本身就是一个
   * 没人再接的 async 函数，rejection 会直接命中 main.ts 的 process.on('unhandledRejection')
   * → process.exit(1)，把整个 agent 进程一起打崩。因此再包一层 try/catch 兜底：兜不住就
   * 只能 console.error 记录——此时化身状态已经不可靠（内存/磁盘可能没落到 exited），但至少
   * 保证不崩进程。
   */
  private async safetyNetExit(instance: WorkerInstance, handle: IncarnationHandle, err: unknown, context: string): Promise<void> {
    console.error(`[builtin-adapter] ${context} threw unexpectedly:`, err)
    try {
      await this.getMutex(instance.worker_id).run(async () => {
        await this.transitionExited(instance, handle, 'crashed', undefined, instance.lastBurstAssistantText)
      })
    } catch (innerErr) {
      console.error(
        `[builtin-adapter] safety net itself failed while exiting incarnation ${instance.worker_id}#${instance.seq} ` +
        '(incarnation state may now be unreliable; process kept alive):',
        innerErr,
      )
    }
  }

  // --- Internal: burst execution ---

  /**
   * 保证本化身的 trace 引用存在（P6-A §8.4）：spawn 时随 meta 持久化；旧 meta 缺
   * trace_id（升级前写入）时现建并补写 meta。所有 burst 入口必须取得可写 trace 后执行。
   */
  private async ensureTraceId(instance: WorkerInstance, summary: string): Promise<void> {
    if (!this.deps.traceHooks) return
    if (!instance.traceId) {
      instance.traceId = this.deps.traceHooks.startIncarnationTrace({
        worker_id: instance.worker_id,
        seq: instance.seq,
        summary,
        ...(instance.initialTraceInput !== undefined ? { initial_input: instance.initialTraceInput } : {}),
      })
      await this.writeMeta(instance)
    }
    await this.deps.traceHooks.acquireTraceWriter?.(instance.traceId, instance.worker_id, instance.incarnation_id)
  }

  private async runBurst(
    instance: WorkerInstance,
    handle: IncarnationHandle,
    builtin: NonNullable<SpawnSpec['builtin']>,
  ): Promise<void> {
    await this.ensureTraceId(instance, `worker ${instance.worker_id}#${instance.seq}`)
    const tip = instance.tip
    const initialMessages = this.messagesAtTip(instance, tip)
    const branch = instance.query_id !== undefined
    instance.lastBurstAssistantText = ''
    const mutex = this.getMutex(instance.worker_id)

    // 每次进入 runBurst（含续 burst 的递归调用）都换一个新 AbortController，供 kill() abort。
    // 安装与 killRequested 核对必须在同一把锁内原子完成，和 kill() 的"置位+abort"共享该锁：
    // 否则会有窗口——kill 已经决定要杀这个（还没起的）新 burst，但读到的 abortController
    // 还是上一个已经跑完的 burst 的，abort 它没有任何效果，新 burst 照样起来（P1 全分支
    // 终审 Important，见 kill() 顶部注释）。kill 或 shutdown 已开始时不装 controller、
    // 不起 runEngine；显式 kill 落 killed，模块 shutdown 落可恢复的 crashed。
    const abortController = await mutex.run(async () => {
      if (instance.killRequested || this.closing) {
        await this.transitionExited(instance, handle, this.interruptionEndReason(instance))
        return undefined
      }
      const ac = new AbortController()
      instance.abortController = ac
      return ac
    })
    if (!abortController) return
    instance.activityAt = Date.now()

    // pendingWrites 里的 promise 必须在 push 的同一刻就挂上 catch：burst 可能跑几分钟，
    // onTurn 到下面 await Promise.all(pendingWrites) 之间跨度很长，若 append 提前 reject
    // 却没有 handler，Node 会在本轮微任务结束时就判定为 unhandledRejection——命中
    // main.ts 的 process.on('unhandledRejection') 兜底，直接 process.exit(1) 打崩整个
    // agent 进程。这里改成收集错误到 writeErrors，Promise.all 结束后统一判定：与
    // spawn/resume/fork/sendInput 处包给 this.runBurst(...) 的安全网 catch（跑到
    // transitionExited(..., 'crashed')）走同一条错误路径——不在这里代为转态，避免
    // 和下面的收尾段互斥锁临界区重复处理。
    const pendingWrites: Promise<void>[] = []
    const writeErrors: unknown[] = []
    // 本次 burst 内是否真的发生过一次成功的压缩。压缩是对 messages 的**整体重写**
    // （query-loop.ts compactInPlace：messages.length = 0 后重填），一旦发生，
    // finalMessages 就不再是 initialMessages 的后缀，下面的 write-back 必须换一条路径。
    // 判据看实际应用批次数：部分成功后失败 / abort 时 messages 也已经被整体重写，
    // 必须从最后成功状态写成一条新根链；零成功批次才保留原后缀追加路径。
    let compactedThisBurst = false
    // 本次 burst 里 worker 最后说的那段话（末一个非空 assistantText）。收尾时随状态转换一起
    // 交给 harness，进唤醒事件的 detail——manager 醒来即可知道 worker 说了什么。
    // 取值与写进 output.log 的是同一个 `event.assistantText`（下面 onTurn 一处产出、两处消费），
    // 所以天然只有 assistant text、不含任何工具调用/结果，不需要额外过滤。
    // 用 `result.finalText` 不行：finish_task 这类早退工具收场时它可能为空串，而那恰恰是
    // manager 最需要看到的一轮。
    let lastAssistantText = ''
    const runtime = this.runtimeObservation(instance)
    runtime.stage('preparing')
    runtime.inputs(instance.pendingInputs.length, instance.pendingImmediateInputs.length)
    const activeTools: NonNullable<WorkerInstance['activeTools']> = new Map()
    instance.activeTools = activeTools
    const clearActiveTools = () => activeTools.clear()
    abortController.signal.addEventListener('abort', clearActiveTools, { once: true })
    let currentBuiltin = builtin
    const initialConfigGeneration = builtin.configGeneration ?? this.deps.runtimeConfigAppliedGeneration?.()
    const resolveModelConfig = this.deps.resolveModelConfig
    let result: EngineResult = await withChildExecutionEnv(instance.executionEnv, () => runEngine({
      prompt: '',
      adapter: builtin.adapter,
      initialMessages,
      options: {
        assertExecutionProtectionReady: builtin.assertExecutionProtectionReady,
        systemPrompt: branch ? forkSystemPrompt(instance.forkSystemPrompt ?? builtin.systemPrompt) : builtin.systemPrompt,
        tools: this.combineTools(builtin.tools, instance),
        model: builtin.model,
        prepareTools: builtin.prepareTools,
        getResolvedPermissions: builtin.getResolvedPermissions,
        onBeforeLlmCall: builtin.observeTools,
        ...(!branch && builtin.maxTurnsPerBurst !== undefined ? { maxTurns: builtin.maxTurnsPerBurst } : {}),
        ...(resolveModelConfig ? {
          subscribeConfigChanged: this.deps.onRuntimeConfigApplied,
          configGeneration: this.deps.runtimeConfigAppliedGeneration,
          initialConfigGeneration,
          onConfigChanged: async () => {
            const nextGen = this.deps.runtimeConfigAppliedGeneration?.()
            const workerManagerKey = this.spawnContexts.get(instance.worker_id)?.manager_key
            const update = await resolveModelConfig({
              workerId: instance.worker_id,
              ...(workerManagerKey ? { managerKey: workerManagerKey } : {}),
            })
            if (update) {
              currentBuiltin = {
                ...currentBuiltin,
                ...(update.adapter ? { adapter: update.adapter } : {}),
                ...(update.model !== undefined ? { model: update.model } : {}),
                ...('maxTokens' in update ? { maxTokens: update.maxTokens } : {}),
                ...('thinking' in update ? { thinking: update.thinking } : {}),
                ...(nextGen !== undefined ? { configGeneration: nextGen } : {}),
              }
            }
            return update
          },
        } : {}),
        // 每次实际主推理请求前（包括内部重试），消费本执行线排队的输入。
        drainExternalInputs: () => this.takeQueuedInputsAsExternal(instance),
        hasPendingExternalInputs: () =>
          instance.pendingImmediateInputs.length > 0 || instance.pendingInputs.length > 0,
        onSystemInjection: (event) => {
          if (event.type === 'external_input') {
            runtime.inputs(instance.pendingInputs.length, instance.pendingImmediateInputs.length, true)
          }
          // 系统通知（bg 退出 / subagent 完成）不落 manager 名义的 trace 事件
          if (event.type === 'external_input' && instance.traceId && !isSystemNotificationEnvelope(event.text)) {
            this.deps.traceHooks?.appendManagerInput?.(instance.traceId, event.text)
          }
        },
        ...this.safetyOptions(builtin),
        // 长活 worker 的窗口是在**一次 burst 内部**被跑满的（maxTurns 默认 200），
        // burst 边界折叠够不着，只有 engine 的 per-turn 阈值压缩 + max_tokens 强压重试
        // 才治得了。session 树仍以原始消息为真相源：老节点一个不删，压缩后的序列另起
        // 一条新根链（见下面的 write-back）。
        disableCompaction: false,
        // engine 的 forced_summary 兜底（silent end_turn → 注入"你还没向人类发过内容，
        // 请调 send_message"追问，最多 3 次）是 v2 worker loop 的机制，对 v3 的 builtin
        // worker 完全不适用：worker 不跟人类说话，工具面里根本没有 send_message，被催
        // 也无从执行——每次 end_turn 白烧最多 3 轮 LLM。而且那段文案与 worker 的 system
        // prompt 直接冲突（prompt 刻意不提"联系人类"，就是不想把这个念头塞进上下文），
        // 还会污染带给 manager 的收尾 assistantText（催出来的废话）。
        // worker 的收尾信号是 finish_task；silent end_turn 只意味着"这一 burst 说完了"，
        // 由上面的收尾段落成 idle 等下一次唤醒，本就是正常态。
        suppressForcedSummary: () => true,
        onCompactionEnd: (info) => {
          if (info.batchesApplied > 0) compactedThisBurst = true
          runtime.compaction(false, info.failedReason)
        },
        onCompactionStart: () => runtime.compaction(true),
        onRequestLifecycle: (event, purpose) => runtime.request(event, purpose),
        abortSignal: abortController.signal,
        messagesRef: instance.engineMessagesRef,
        onLiveProgress: () => {
          instance.activityAt = Date.now()
        },
        onLlmResponse: (event) => {
          instance.activityAt = Date.now()
          if (instance.traceId) this.deps.traceHooks?.appendLlmResponse?.(instance.traceId, event)
        },
        onToolLifecycle: (event) => {
          instance.activityAt = Date.now()
          if (event.type === 'tool_started') activeTools.set(event.callId, { name: event.name })
          else activeTools.delete(event.callId)
          runtime.tool(event)
          if (instance.traceId) this.deps.traceHooks?.appendToolLifecycle?.(instance.traceId, event)
        },
        onTurn: (event) => {
          instance.activityAt = Date.now()
          if (instance.traceId) this.deps.traceHooks?.appendTurn(instance.traceId, event)
          this.deps.onNativeActivity?.({ ...handle, session_ref: instance.tip })
          if (event.assistantText) {
            lastAssistantText = event.assistantText
            instance.lastBurstAssistantText = event.assistantText
            pendingWrites.push(
              instance.outputLog.append(event.assistantText + '\n').catch((err) => {
                writeErrors.push(err)
              }),
            )
          }
        },
      },
    })).finally(() => {
      abortController.signal.removeEventListener('abort', clearActiveTools)
      activeTools.clear()
      if (instance.activeTools === activeTools) instance.activeTools = undefined
    })
    if (result.error) runtime.stage('preparing', result.error)
    await Promise.all(pendingWrites)
    if (writeErrors.length > 0) {
      throw new Error(
        `[builtin-adapter] runBurst: ${writeErrors.length} outputLog.append write(s) failed for worker ${instance.worker_id}: ` +
        writeErrors.map((e) => (e instanceof Error ? e.message : String(e))).join('; '),
      )
    }

    // 收尾段（压缩防御 → append 新消息 → 判 outcome → 判队列 → 落 idle/续 burst）整体在该
    // worker 的互斥锁内原子完成：消除"同步判定 pendingInputs 为空后 await transitionState
    // 期间新 sendInput 插队"的窗口——判定与状态落定必须是同一个不可分割的临界区。
    // 续 burst 的递归调用放在锁外触发（见下），不然会把 runEngine 的执行时长堵在锁里。
    const continueBurst = await mutex.run(async () => {
      // finish_task 终态守卫(拆分 spec 2026-08-28 修订):名下仍有 running bg entity
      // (bg-shell / subagent)时 finish_task 不落终态——否则化身 exited 会连带终止还在跑的
      // subagent,其完成通知又被 killed 状态静默丢弃,worker 以 end_turn 等待结果的那条路
      // 就被这条终态出口整体绕过。判定必须在 writeBack 之前:打回时要先把 engine 为
      // exitsLoop 合成的成功 tool_result 改写成"失败 + 提醒"(协议 §5.1/§6.4),树和下一轮
      // 上下文都从 finalMessages 落。后台检查按执行线归属；aborted/failed 优先级更高。
      let finishTaskRejected = false
      if (
        result.outcome !== 'aborted' && result.outcome !== 'failed' &&
        result.exitToolCall?.name === 'finish_task'
      ) {
        finishTaskRejected =
          (await this.deps.traceHooks?.hasRunningBgEntities?.(instance.worker_id, branch ? instance.incarnation_id : undefined)) === true
        if (finishTaskRejected) result = this.markFinishTaskRejected(result)
      }

      await this.writeBack(instance, tip, result, initialMessages.length, compactedThisBurst)

      if (result.contextRecoveryRequired && !instance.killRequested && !this.closing && !branch) {
        await instance.outputLog.append(`[builtin-worker] ${result.error} 执行现场已保存，可从当前会话接续。\n`)
        await this.drainQueuedInputs(instance)
        await this.transitionState(instance, handle, 'idle', result.error, false)
        return false
      }

      if (isExplicitContextOverflowFailure(result)) {
        await instance.outputLog.append(`[builtin-worker] ${result.error} 本化身以 failed 收场。\n`)
        await this.transitionExited(instance, handle, 'failed', 'failed', lastAssistantText)
        return false
      }

      if (result.outcome === 'aborted' && instance.interruptRequested && !instance.killRequested) {
        instance.interruptRequested = false
        await this.transitionState(instance, handle, 'idle', lastAssistantText, false)
        return false
      }

      if (result.outcome === 'failed' || result.outcome === 'aborted') {
        const endReason = result.outcome === 'aborted' ? this.interruptionEndReason(instance) : 'crashed'
        await this.transitionExited(instance, handle, endReason, undefined, lastAssistantText)
        return false
      }

      // 分支沿用原 fork 的停止优先级：晚到的正常结果不能覆盖已经接受的终止。
      if (branch && (instance.killRequested || this.closing)) {
        await this.transitionExited(instance, handle, this.interruptionEndReason(instance), undefined, lastAssistantText)
        return false
      }

      if (result.exitToolCall?.name === 'finish_task') {
        // 守卫打回:先排空本 burst 收尾期间排队的输入(bg 完成通知恰恰是让 worker 停止
        // 重试 finish_task 的信息;immediate_redirect 不走 interrupt(builtin 例外),全靠
        // 这个收尾排空点投递),无论队列空不空都必须续 burst——worker 要对上一条"失败的
        // finish_task tool_result"重新作出决策。
        if (finishTaskRejected) {
          await this.drainQueuedInputs(instance)
          return true
        }
        const rawOutcome = result.exitToolCall.input.outcome
        const outcome: 'completed' | 'failed' = rawOutcome === 'failed' ? 'failed' : 'completed'
        // summary 是 finish_task 的**必填**入参（见 FINISH_TASK_TOOL 的 inputSchema.required），
        // 但入参来自 LLM，schema 不是运行时保证：非字符串一律当没给，不把 `[object Object]`
        // 这类东西当作 worker 的结论上报。
        const rawSummary = result.exitToolCall.input.summary
        const summary = typeof rawSummary === 'string' ? rawSummary : undefined
        await this.transitionExited(instance, handle, outcome, outcome, lastAssistantText, summary)
        return false
      }

      // burst 正常收尾（非 aborted/failed/finish_task）但期间 killRequested 已被置位：
      // abort 大概率是打在了这次 burst 身上（下面 outcome==='aborted' 分支已经处理），但也
      // 可能是打晚了——engine 已经决定 end_turn，abort 信号没赶上（P1 全分支终审 Important
      // 收尾段检查点）。无论如何都不能继续/续 burst；显式 kill 与 shutdown 保持各自归因。
      if (instance.interruptRequested && !instance.killRequested) {
        instance.interruptRequested = false
        await this.transitionState(instance, handle, 'idle', lastAssistantText, false)
        return false
      }

      if (instance.killRequested || this.closing) {
        await this.transitionExited(instance, handle, this.interruptionEndReason(instance), undefined, lastAssistantText)
        return false
      }

      // 上下文超限静默收场：必须落成真实终态，绝不能落 idle（见 isSilentContextOverflow）。
      // 位置在 pendingInputs 续 burst 之前——上下文已经压不下去了，再喂新输入续 burst 只是
      // 每轮再烧一个满窗口调用；排队的消息按既有语义进 dead-letter（transitionExited 负责）。
      if (isSilentContextOverflow(result)) {
        await instance.outputLog.append(CONTEXT_OVERFLOW_NOTICE)
        await this.transitionExited(instance, handle, 'failed', 'failed', lastAssistantText)
        return false
      }

      if (branch && result.outcome === 'max_turns') {
        await this.transitionExited(instance, handle, 'failed', 'failed', lastAssistantText)
        return false
      }

      // end_turn（或 max_turns 耗尽）→ 若 sendInput 排了队，逐条 append 后原地续 burst
      // （不经过可见的 idle 态）；否则转 idle，等待下一次 resume/sendInput 唤醒。
      if (instance.pendingImmediateInputs.length > 0 || instance.pendingInputs.length > 0) {
        await this.drainQueuedInputs(instance)
        return true
      }

      if (branch && !await this.deps.traceHooks?.hasRunningBgEntities?.(instance.worker_id, instance.incarnation_id)) {
        await this.transitionExited(instance, handle, 'completed', 'completed', lastAssistantText)
      } else {
        await this.transitionState(instance, handle, 'idle', lastAssistantText, !branch)
      }
      return false
    })

    if (continueBurst) {
      await this.runBurst(instance, handle, currentBuiltin)
    }
  }

  /**
   * burst 收尾把消息写回 session 树。两条互斥路径：
   *
   * - **未压缩**：`finalMessages` 是 `initialMessages` + 一段后缀，只回写后缀、挂在 `tip`
   *   下（P1 起的原行为，一字不变）。
   * - **压缩过**：`compactInPlace` 是对 messages 的整体重写（`[首条, 摘要, 最近若干条]` 再
   *   续跑），与老链不再有"公共前缀"关系。此时按后缀 `slice(initialMessages.length)` 取到的
   *   是**压缩后数组的错位区间**：摘要节点被掐掉、压缩后新生成的前半段消息被掐掉，而切口那
   *   一条大概率正是一条 `tool_result`——它配对的 `assistant(tool_use)` 恰在被掐掉的那段里。
   *   这条孤儿 `tool_result` 一旦嫁接到老 tip 下就**落盘了**，之后任何 resume/fork 把
   *   `pathTo` 的结果发给 LLM 都是 API 400，且 400 文案不匹配任何自愈判定 = 永久卡死。
   *   （旧的 `finalMessages.length < initialMessages.length` 防御断言挡不住这一幕：长 burst
   *   压缩后继续跑，长度往往反而更大，断言静默放行；而它触发时又会把整个 burst 几十轮的
   *   工作全丢掉判 crashed——既漏判又误杀，故删除，由 `compacted` 信号取代。）
   *
   *   修法是把整条 `finalMessages` 作为一条**新根链**写入（`append(null, …)`，SessionTree
   *   本就允许多根，零改动）。老链一个节点不删，因此"从任意历史节点分支"仍然成立——从压缩点
   *   之前的节点 fork 拿到的是未压缩全量（贵，但可行，且 fork burst 也开着压缩）。
   */
  private async writeBack(
    instance: WorkerInstance,
    tip: string,
    result: EngineResult,
    initialCount: number,
    compacted: boolean,
  ): Promise<void> {
    assertToolMessageIntegrity(result.finalMessages)
    if (compacted) {
      let parent: string | null = null
      for (const msg of result.finalMessages as EngineMessage[]) {
        parent = await instance.sessionTree.append(parent, msg)
      }
      // finalMessages 理论上不会为空（至少含被钉住的首条），空则保持 tip 不动。
      if (parent !== null) instance.tip = parent
      this.setEngineMessagesSnapshot(instance, result.finalMessages, instance.tip)
      return
    }
    const newMessages = result.finalMessages.slice(initialCount)
    let parent = tip
    for (const msg of newMessages as EngineMessage[]) {
      parent = await instance.sessionTree.append(parent, msg)
    }
    instance.tip = parent
    this.setEngineMessagesSnapshot(instance, result.finalMessages, instance.tip)
  }

  /** worker_id 对应的互斥锁，惰性创建（见 workerMutexes 字段注释）。 */
  private getMutex(worker_id: string): AsyncMutex {
    let mutex = this.workerMutexes.get(worker_id)
    if (!mutex) {
      mutex = new AsyncMutex()
      this.workerMutexes.set(worker_id, mutex)
    }
    return mutex
  }

  private findSessionTreeForWorker(worker_id: string): SessionTree | undefined {
    for (const instance of this.instances.values()) {
      if (instance.worker_id === worker_id) return instance.sessionTree
    }
    return undefined
  }

  /**
   * 取某个 session_ref 对应的可喂给 engine 的上下文。主线正在跑时，最近完整 turn
   * 可能只存在 engine 的内存里；只有快照 tip 与调用方 ref 相等时才复用它。否则必须
   * 回到树上读取，尊重调用方明确指定的历史节点。
   */
  private captureEngineSnapshot(
    ref: IncarnationRef,
    sessionTree: SessionTree,
    preferCurrentRunningSnapshot = false,
  ): EngineContextSnapshot {
    const instance = this.instances.get(instanceKey(ref.worker_id, ref.seq))
    const useCurrentSnapshot = instance !== undefined && (
      instance.engineMessagesTip === ref.session_ref ||
      (preferCurrentRunningSnapshot && instance.state === 'running')
    )
    if (!useCurrentSnapshot) {
      return { messages: sessionTree.pathTo(ref.session_ref) }
    }
    return {
      messages: [...instance.engineMessagesRef.current],
      ...(instance.engineMessagesRef.systemPrompt !== undefined
        ? { systemPrompt: instance.engineMessagesRef.systemPrompt }
        : {}),
      ...(instance.engineMessagesRef.tools !== undefined
        ? { tools: [...instance.engineMessagesRef.tools] }
        : {}),
    }
  }

  /**
   * 将 fork 建立时的内存 history 物化到共享 SessionTree。运行中的主线可能已经完成
   * 一轮，但状态回调尚未把它写入树；直接把 fork 问题挂在旧 ref 下会让这段上下文只
   * 在本次 LLM 调用中存在，之后从 fork 的 session_ref 恢复时丢失。
   *
   * 只有当 ref 的持久化路径确实是快照的前缀时才沿该路径补后缀；路径不一致时另起
   * 一条完整根链，避免把不匹配的消息或孤立 tool_result 拼进旧链。
   */
  private async materializeForkParentHistory(
    sessionTree: SessionTree,
    ref: string,
    snapshot: ReadonlyArray<EngineMessage>,
  ): Promise<string | null> {
    const persisted = sessionTree.pathTo(ref)
    const isPrefix = persisted.length <= snapshot.length && persisted.every((message, index) =>
      isDeepStrictEqual(message, snapshot[index]),
    )
    let parent: string | null = isPrefix ? ref : null
    const missing = isPrefix ? snapshot.slice(persisted.length) : snapshot
    for (const message of missing) {
      parent = await sessionTree.append(parent, message)
    }
    return parent
  }

  /** Return the current instance snapshot, repairing it from the tree if its tip drifted. */
  private messagesAtTip(instance: WorkerInstance, tip: string): EngineMessage[] {
    if (instance.engineMessagesTip === tip) return [...instance.engineMessagesRef.current]
    const messages = instance.sessionTree.pathTo(tip)
    this.setEngineMessagesSnapshot(instance, messages, tip)
    return messages
  }

  /**
   * 把 sendInput 在 burst 运行期间排队的输入（immediate_redirect 优先，然后普通队列）append
   * 进会话树并刷新 snapshot，供收尾段续 burst 时消费；队列全空时 no-op。返回排空的条数。
   */
  private async drainQueuedInputs(instance: WorkerInstance): Promise<number> {
    if (instance.pendingImmediateInputs.length === 0 && instance.pendingInputs.length === 0) return 0
    const queued = [
      ...instance.pendingImmediateInputs.splice(0, instance.pendingImmediateInputs.length),
      ...instance.pendingInputs.splice(0, instance.pendingInputs.length),
    ]
    const queuedMessages = this.messagesAtTip(instance, instance.tip)
    let queueParent = instance.tip
    for (const text of queued) {
      const queuedMessage = createUserMessage(text)
      queueParent = await instance.sessionTree.append(queueParent, queuedMessage)
      queuedMessages.push(queuedMessage)
    }
    instance.tip = queueParent
    this.setEngineMessagesSnapshot(instance, queuedMessages, queueParent)
    this.runtimeObservation(instance).inputs(instance.pendingInputs.length, instance.pendingImmediateInputs.length, true)
    return queued.length
  }

  /**
   * turn 边界外部输入 drain（spec 2026-08-29-worker-input-turn-boundary-delivery）：
   * 取出 pendingImmediateInputs（immediate 优先）+ pendingInputs，包装 `[manager input]`
   * 来源标记后交给 engine 注入当前 burst。取出即移除——收尾段 drainQueuedInputs 只会
   * 看到之后新到的输入，不重复注入。receipt 不在此结算：builtin 投递在 attemptInput
   * 成功时已 settle（delivered = 已接受并排队），本方法保证「delivered ⇒ 至多一个执行
   * 步骤后注入」。注入随 writeBack 落 sessionTree；trace 可见性由 onSystemInjection 经
   * traceHooks.appendManagerInput 落 message/user 事件。
   */
  private takeQueuedInputsAsExternal(instance: WorkerInstance): ReadonlyArray<string> {
    if (instance.pendingImmediateInputs.length === 0 && instance.pendingInputs.length === 0) return []
    const queued = [
      ...instance.pendingImmediateInputs.splice(0, instance.pendingImmediateInputs.length),
      ...instance.pendingInputs.splice(0, instance.pendingInputs.length),
    ]
    // 系统通知（bg 退出 / subagent 完成）保持裸信封——只区分 manager 人工投递
    return queued.map((text) => isSystemNotificationEnvelope(text) ? text : `[manager input]\n${text}`)
  }

  /**
   * 守卫打回 finish_task 时,把 engine 为 exitsLoop 合成的成功 tool_result（`[exit_tool]`,
   * is_error=false）改写为"失败 + 提醒文案"（协议 §5.1/§6.4:调用方收到失败 tool_result 与
   * 提醒）。树和下一轮上下文都从 finalMessages 落,所以收尾段必须在 writeBack 前调用它。
   * 只改写 exitsLoop 工具的条目(content === '[exit_tool]');同轮其他工具是 [skipped...],不动。
   */
  private markFinishTaskRejected(result: EngineResult): EngineResult {
    const last = result.finalMessages[result.finalMessages.length - 1]
    if (last === undefined || !('toolResults' in last)) return result
    const rewrittenLast: EngineToolResultMessage = {
      ...last,
      toolResults: last.toolResults.map((r) =>
        r.content === '[exit_tool]' ? { ...r, content: FINISH_TASK_REJECTED_NOTICE, is_error: true } : r,
      ),
    }
    return {
      ...result,
      finalMessages: [...result.finalMessages.slice(0, -1), rewrittenLast],
    }
  }

  private setEngineMessagesSnapshot(
    instance: WorkerInstance,
    messages: ReadonlyArray<EngineMessage>,
    tip: string,
  ): void {
    instance.engineMessagesRef.current = [...messages]
    instance.engineMessagesTip = tip
  }

  /**
   * worker_id 对应下一个可用的化身序号：该 worker 现存所有化身（主线 + fork 分支）里
   * 最大 seq + 1。resume 和 fork 共用这一个分配逻辑，且都在各自的 mutex.run 内调用，
   * 保证两者不会分配出相同的 seq。
   *
   * 五轮 review 修复：磁盘感知，理由与 cc/codex adapter 的同名方法一致——只扫内存
   * instances 会漏掉磁盘上未被重建到内存的旧化身（如跨进程重启后的历史化身），算出的
   * "下一个"号位实际是别人已经占用的，静默覆盖其 meta-<seq>.json、复用其 output-<seq>.log。
   * 改为 max(内存已知 seq, 磁盘上 <dataDir>/<worker_id>/ 下 meta-*.json 的最大 seq) + 1——
   * builtin 的 writeMeta 是独立实现（不复用 meta-store.ts，见该方法注释），这里同样不引入
   * 跨模块耦合，本地内联一份同款扫盘逻辑。目录不存在（还没 spawn 过）视为无历史，不报错。
   */
  private async nextSeq(worker_id: string): Promise<number> {
    let max = 0
    for (const instance of this.instances.values()) {
      if (instance.worker_id === worker_id && instance.seq > max) max = instance.seq
    }
    const dir = join(this.deps.dataDir, worker_id)
    let entries: string[]
    try {
      entries = await fs.readdir(dir)
    } catch {
      entries = []
    }
    for (const name of entries) {
      const m = /^meta-(\d+)\.json$/.exec(name)
      if (!m) continue
      const seq = Number(m[1])
      if (Number.isFinite(seq) && seq > max) max = seq
    }
    return max + 1
  }

  private async assertExited(worker_id: string, seq: number): Promise<void> {
    const existing = this.instances.get(instanceKey(worker_id, seq))
    if (existing) {
      if (existing.state !== 'exited') {
        throw new Error(`BuiltinWorkerAdapter.resume: incarnation ${worker_id}#${seq} is not exited (state=${existing.state})`)
      }
      return
    }
    const metaPath = join(this.deps.dataDir, worker_id, `meta-${seq}.json`)
    let raw: string
    try {
      raw = await fs.readFile(metaPath, 'utf-8')
    } catch {
      throw new Error(`BuiltinWorkerAdapter.resume: no such incarnation ${worker_id}#${seq}`)
    }
    const meta = JSON.parse(raw) as { state: WorkerContractState }
    if (meta.state !== 'exited') {
      throw new Error(`BuiltinWorkerAdapter.resume: incarnation ${worker_id}#${seq} is not exited (state=${meta.state})`)
    }
  }

  private combineTools(
    tools: Resolvable<ReadonlyArray<ToolDefinition>>,
    instance?: WorkerInstance,
  ): Resolvable<ReadonlyArray<ToolDefinition>> {
    const guarded = this.guardTools(tools)
    return () => [
      ...resolve(guarded).map((tool) => {
        if (!instance) return tool
        if (tool.name === 'Output') {
          const outputWaitState = instance.outputWaitState ??= new Map()
          return {
            ...tool,
            call: (input: Record<string, unknown>, context: ToolCallContext) => {
              const active = context.toolCallId ? instance.activeTools?.get(context.toolCallId) : undefined
              return tool.call(input, { ...context, outputWaitState, onOutputWait: (deadline) => {
                if (active) active.outputWaitUntil = deadline
              } })
            },
          }
        }
        if (tool.traceMetadata?.computer_use_standard === true) return { ...tool,
          call: (input: Record<string, unknown>, context: ToolCallContext) => tool.call(input, { ...context,
            ...(instance.incarnation_id ? { computerUseCaller: { worker_id: instance.worker_id, incarnation_id: instance.incarnation_id } } : {}),
          }),
        }
        if (tool.name !== 'delegate_task' && tool.name !== 'send_to_subagent') return tool
        return {
          ...tool,
          call: (input: Record<string, unknown>, context: ToolCallContext) => tool.call(input, {
            ...context,
            worker_subagent: {
              worker_id: instance.worker_id,
              ...(this.spawnContexts.get(instance.worker_id)?.manager_key
                ? { manager_key: this.spawnContexts.get(instance.worker_id)!.manager_key }
                : {}),
              parent_incarnation_id: instance.incarnation_id,
              caller_instance_id: instanceKey(instance.worker_id, instance.seq),
              ...(instance.query_id ? { incarnation_id: instance.incarnation_id } : {}),
              ...(instance.traceId ? { parent_trace_id: instance.traceId } : {}),
            },
          }),
        }
      }),
      authorizeTool(FINISH_TASK_TOOL, roleAuthorization('worker')),
    ]
  }

  /**
   * 工具集守卫（spec 决策 3 / 决策 4）：`set_cwd` / `set_task_goal` 绝不许出现在 builtin
   * worker 的工具集里。放在 resolve 路径上而不是 spawn 一次性检查——`tools` 是 Resolvable，
   * engine 每轮 turn 都会重新 resolve，装配层中途换出一份带 set_cwd 的工具表同样要被拦下。
   * 违规是装配层的配置错误，fail-loud 抛错（burst 因此落 exited(crashed)，错误信息指名道姓），
   * 不静默过滤——静默过滤会让"worker 悄悄换了工作目录"这类问题拖到线上才发现。
   */
  private guardTools(tools: Resolvable<ReadonlyArray<ToolDefinition>>): Resolvable<ReadonlyArray<ToolDefinition>> {
    return () => {
      const resolved = resolve(tools)
      const forbidden = resolved.filter((t) => FORBIDDEN_WORKER_TOOLS.has(t.name)).map((t) => t.name)
      if (forbidden.length > 0) {
        throw new Error(
          `[builtin-adapter] forbidden tool(s) in builtin worker toolset: ${forbidden.join(', ')}. ` +
          'worker 的工作目录固定为它的 workspace（不可中途切换），且不装配 goal 模式；' +
          '这两类工具不得注入（spec 2026-08-01-builtin-worker-injection-design 决策 3/4）。',
        )
      }
      return resolved
    }
  }

  /**
   * 每次 runEngine 都要带上的安全项与模型参数（spec 决策 6）。
   *
   * `hookRegistry` 是其中唯一不能省的一项：工具面过滤只保证"工具不出现在列表里"，挡不住
   * worker 在 Bash 里直接跑 `crabot` 写命令——CLI 闸口只有 PreToolUse hook 这一处。
   * `permissionConfig` 用 checkPermission 动态判定而不是静态 denyList：`tools` 是 Resolvable，
   * 静态清单会在装配层换工具表之后失真。
   * timezone / supportsVision / maxTokens / contextWindowTokens 随 model 由注入工厂给出，
   * adapter 自己无从知道；缺省则不传，由 engine 用它自己的默认值。
   */
  private safetyOptions(
    builtin: NonNullable<SpawnSpec['builtin']>,
  ): {
    permissionConfig: ToolPermissionConfig
    hookRegistry: HookRegistry
    resolvedPermissions: typeof BUILTIN_WORKER_PERMISSIONS
    requestCliAuthorization?: import('../../engine/types.js').EngineOptions['requestCliAuthorization']
    senderIsMaster: boolean
    maxTokens?: number
    contextWindowTokens?: number
    supportsVision?: boolean
    thinking?: LLMThinkingConfig
    timezone?: string
  } {
    return {
      permissionConfig: { mode: 'bypass' },
      hookRegistry: this.hookRegistry,
      ...(builtin.requestCliAuthorization ? { requestCliAuthorization: builtin.requestCliAuthorization } : {}),
      resolvedPermissions: builtin.resolvedPermissions ?? narrowWorkerPermissions(BUILTIN_WORKER_PERMISSIONS, null),
      // worker 不是任何人：F 阶段没有可信发起人身份（origin.creator_friend_id 现网恒空），
      // 不能走 CLI 闸的 master 短路。J 接线真实身份后由 origin 解析（见 runtime.ts 注释）。
      senderIsMaster: false,
      ...(builtin.maxTokens !== undefined ? { maxTokens: builtin.maxTokens } : {}),
      ...(builtin.contextWindowTokens !== undefined ? { contextWindowTokens: builtin.contextWindowTokens } : {}),
      ...(builtin.supportsVision !== undefined ? { supportsVision: builtin.supportsVision } : {}),
      ...(builtin.thinking !== undefined ? { thinking: builtin.thinking } : {}),
      ...(builtin.timezone !== undefined ? { timezone: builtin.timezone } : {}),
    }
  }

  /**
   * 起化身时现取运行配置（spec 决策 2）。配置了工厂就一律现取——ctx 从内存缓存或
   * context.json 读回，因此进程重启后仍然可用（这是 builtin worker 能 revive 的前提）。
   * 没配工厂时退化为 P1 的内存快照，仅供契约套件与单测。
   */
  private async runtimeFor(
    worker_id: string,
    op: string,
    workspaceInstructions?: WorkspaceInstructionPayload,
    workspaceGit?: WorkerWorkspaceGitContext,
    incarnationId?: string,
  ): Promise<NonNullable<SpawnSpec['builtin']>> {
    if (this.deps.resolveRuntime) {
      const context = await this.loadContext(worker_id)
      if (!context) {
        throw new Error(
          `BuiltinWorkerAdapter.${op}: no spawn context for worker ${worker_id} ` +
          `(${CONTEXT_FILE} missing — worker was never spawned through this adapter?)`,
        )
      }
      const builtin = await this.deps.resolveRuntime({
        ...context,
        ...(workspaceInstructions !== undefined ? { workspace_instructions: workspaceInstructions } : {}),
        workspace_git: workspaceGit,
        ...(incarnationId ? { incarnation_id: incarnationId } : {}),
      })
      if (!builtin) {
        throw new Error(`BuiltinWorkerAdapter.${op}: resolveRuntime returned no runtime config for worker ${worker_id}`)
      }
      return builtin
    }
    const resident = this.builtinConfigs.get(worker_id)
    if (!resident) {
      throw new Error(
        `BuiltinWorkerAdapter.${op}: no builtin config resident in memory for worker ${worker_id} ` +
        '(no resolveRuntime factory configured; worker must have been spawned in this process)',
      )
    }
    return resident
  }

  /** spawn 时把 per-worker 上下文原子落盘（tmp + rename，与 writeMeta 同款）。 */
  private async persistContext(dir: string, context: BuiltinRuntimeContext): Promise<void> {
    const path = join(dir, CONTEXT_FILE)
    const tmpPath = join(dir, `.${CONTEXT_FILE}.tmp-${randomUUID()}`)
    await fs.writeFile(tmpPath, JSON.stringify(context), 'utf-8')
    await fs.rename(tmpPath, path)
  }

  /** 读 per-worker 上下文：内存缓存优先，缺失时回落到磁盘（进程重启后走的就是这条）。 */
  private async loadContext(worker_id: string): Promise<BuiltinRuntimeContext | undefined> {
    const cached = this.spawnContexts.get(worker_id)
    if (cached) return cached
    const path = join(this.deps.dataDir, worker_id, CONTEXT_FILE)
    let raw: string
    try {
      raw = await fs.readFile(path, 'utf-8')
    } catch {
      return undefined
    }
    let parsed: BuiltinRuntimeContext
    try {
      parsed = JSON.parse(raw) as BuiltinRuntimeContext
    } catch {
      return undefined
    }
    this.spawnContexts.set(worker_id, parsed)
    return parsed
  }

  // 先落盘、再切内存态：state() 优先读内存，若顺序反过来，外部在 writeMeta 的
  // await 期间读 state() 会看到"内存已切但磁盘还是旧值"的窗口。
  private async transitionState(
    instance: WorkerInstance,
    handle: IncarnationHandle,
    state: WorkerContractState,
    lastText?: string,
    completionHint = true,
  ): Promise<void> {
    if (state === 'idle') this.runtimeObservation(instance).stage('idle')
    if (state === 'idle' && instance.traceId) {
      try { this.deps.traceHooks?.releaseTraceWriter?.(instance.traceId) }
      catch (error) { console.warn(`[builtin-adapter] trace snapshot unavailable for ${instance.worker_id}:`, error) }
    }
    await this.writeMeta(instance, { state })
    instance.state = state
    // 观察者（onStateChange）的异常永远不能中断状态机的推进。任何回调错误都被捕获
    // 并仅作 console.error 记录，防止阻塞状态转移或导致后续 burst/sendInput 卡死。
    // session_ref 现读现取 instance.tip（不是调用方传入、创建化身那一刻闭包住的旧
    // handle.session_ref）——builtin 的 tip 每轮 burst 前进，harness 侧靠这个字段把台账
    // 刷新到"最近一次完成的状态转换点"，否则活跃化身上的 fork/resume 会从旧节点分叉、
    // 丢中间上下文（cc/codex 的 session id 整个化身稳定，不受这个问题影响）。
    try {
      this.deps.onStateChange?.({ ...handle, session_ref: instance.tip }, state, {
        ...(lastText !== undefined ? { lastText } : {}),
        ...(state === 'idle' && completionHint ? { completionSource: 'builtin_end_turn' as const } : {}),
      })
    } catch (err) {
      console.error(`[BuiltinWorkerAdapter] onStateChange callback error for ${handle.worker_id}#${handle.seq}:`, err)
    }
  }

  private async transitionExited(
    instance: WorkerInstance,
    handle: IncarnationHandle,
    ended_reason: IncarnationEndReason,
    outcome?: 'completed' | 'failed',
    lastText?: string,
    /**
     * worker 写在 `finish_task(summary)` 里的收尾结论,只有那一条终止路径传得出
     * （其余路径——crashed/killed/上下文超限——worker 没机会写）。原样上抛给 harness，
     * 见下面回调处的注释。
     */
    summary?: string,
  ): Promise<void> {
    if (ended_reason !== 'killed') {
      try {
        if (instance.query_id) {
          await this.deps.traceHooks?.stopBackgroundWork?.(instance.worker_id, instance.incarnation_id)
        } else {
          // 主线 Shell 保留 Worker 级续办；仅显式 kill 连带停止。
          await this.deps.traceHooks?.stopWorkerSubagents?.(instance.worker_id)
        }
      }
      catch (error) { console.warn(`[builtin-adapter] child exit not confirmed for ${instance.worker_id}:`, error) }
    }
    const pending = [...instance.pendingImmediateInputs, ...instance.pendingInputs]
    if (pending.length > 0) {
      const deadLetterMsg = `[dead-letter] incarnation ${instance.worker_id}#${instance.seq} exited with ${pending.length} unsent message(s): ${pending.join(' | ')}\n`
      await instance.outputLog.append(deadLetterMsg)
    }
    this.runtimeObservation(instance).stage('ended')
    if (instance.traceId) {
      // 化身终态收口 trace（§8.4）：终态后 live 读取走 TraceStore 持久记录。
      this.deps.traceHooks?.finishIncarnationTrace(instance.traceId, {
        status: outcome === 'completed' ? 'completed' : 'failed',
        summary: summary ?? `[${ended_reason}]`,
      })
    }
    await this.writeMeta(instance, { state: 'exited', ended_reason, outcome })
    instance.state = 'exited'
    instance.outputWaitState?.clear()
    instance.ended_reason = ended_reason
    if (outcome !== undefined) instance.outcome = outcome
    // 观察者（onStateChange）的异常永远不能中断状态机的推进。任何回调错误都被捕获
    // 并仅作 console.error 记录，防止阻塞状态转移或导致后续 burst/sendInput 卡死。
    // session_ref 现读现取 instance.tip，同 transitionState 的注释。
    // report.endReason 报的就是上面刚写进 meta 的那个 ended_reason——builtin 这一档是**确证**
    // （finish_task(outcome) 结构化上报 / engine result / kill 标记），harness 据此落台账。
    // 不报的话这个真值就在回调这一跳被丢掉，harness 只能猜（协议 §6.3）。
    //
    // report.summary 同理：一个全程只调工具、最后 finish_task 收场的 worker（定时反思/
    // 早报就是这个形态）从头到尾没有一句 assistant text —— outputLog 的写入条件
    // `if (event.assistantText)` 一次都不触发，output.log 根本不会被创建，lastText 也是空。
    // 那段 summary 就是它唯一的交付物；不报的话 manager 手里什么都没有。
    try {
      this.deps.onStateChange?.({ ...handle, session_ref: instance.tip }, 'exited', {
        ...(lastText !== undefined ? { lastText } : {}),
        endReason: ended_reason,
        ...(summary !== undefined ? { completionSource: 'builtin_end_turn' as const } : {}),
        ...(summary !== undefined ? { summary } : {}),
      })
    } catch (err) {
      console.error(`[BuiltinWorkerAdapter] onStateChange callback error for ${handle.worker_id}#${handle.seq}:`, err)
    }
  }

  private async writeMeta(
    instance: WorkerInstance,
    overrides: { state?: WorkerContractState; ended_reason?: IncarnationEndReason; outcome?: 'completed' | 'failed' } = {},
  ): Promise<void> {
    const state = overrides.state ?? instance.state
    const ended_reason = overrides.ended_reason ?? instance.ended_reason
    const outcome = overrides.outcome ?? instance.outcome
    const meta = {
      seq: instance.seq,
      ...(instance.query_id ? { query_id: instance.query_id } : {}),
      state,
      tip_node_id: instance.tip,
      workspace_git: instance.workspaceGit,
      ...(instance.traceId !== undefined ? { trace_id: instance.traceId } : {}),
      ...(ended_reason !== undefined ? { ended_reason } : {}),
      ...(outcome !== undefined ? { outcome } : {}),
    }
    const metaPath = join(instance.dir, `meta-${instance.seq}.json`)
    const tmpPath = join(instance.dir, `.meta-${instance.seq}.json.tmp-${randomUUID()}`)
    await fs.writeFile(tmpPath, JSON.stringify(meta), 'utf-8')
    await fs.rename(tmpPath, metaPath)
  }
}

/** builtin trace span → NormalizedTraceEvent（P6-A §8.4）。 */
function normalizeBuiltinSpan(span: import('../../types.js').AgentSpan): import('../types.js').NormalizedTraceEvent[] {
  const details = (span.details ?? {}) as Record<string, unknown>
  const base = { ts: span.started_at }
  if (isWorkerRuntimeEvent(details)) return [{ ...base,
    kind: details.event === 'request_failed' || details.event === 'interrupted' || (details.event === 'ended' && details.runtime.error) ? 'error' : 'lifecycle',
    summary: details.runtime.error ?? details.event, detail: details,
  }]
  switch (span.type) {
    case 'context_assembly': {
      const messageBatch = details.message_batch
      if (!Array.isArray(messageBatch)) return [{ ...base, kind: 'lifecycle', summary: span.type, detail: details }]
      // 只有 builtin fork 明确写入的 Manager 批次才是可展示的 user 输入。其它
      // context_assembly 可能只是折叠/拼装元数据，不能凭 message_batch 存在就冒充用户消息。
      const isManagerMessage = (item: unknown): item is { sender: 'manager'; text: string } =>
        item !== null && typeof item === 'object' &&
        (item as { sender?: unknown }).sender === 'manager' &&
        typeof (item as { text?: unknown }).text === 'string'
      if (details.context_type !== 'worker' || messageBatch.length === 0 || !messageBatch.every(isManagerMessage)) {
        return [{ ...base, kind: 'lifecycle', summary: span.type, detail: details }]
      }
      const messages = messageBatch.map((item) => item.text)
      return messages.map((text) => ({
        ...base,
        kind: 'message' as const,
        role: 'user' as const,
        summary: text.replace(/\s+/g, ' ').trim().slice(0, 200),
        detail: { content: text },
      }))
    }
    case 'llm_call': {
      const { assistant_text: assistantText, ...technicalDetails } = details
      const events: import('../types.js').NormalizedTraceEvent[] = [{
        ...base,
        kind: 'llm_call',
        summary: typeof details.stop_reason === 'string' ? `llm ${details.stop_reason}` : 'llm call',
        detail: technicalDetails,
      }]
      if (typeof assistantText === 'string' && assistantText.trim()) {
        events.push({
          ...base,
          kind: 'message',
          role: 'assistant',
          summary: assistantText.replace(/\s+/g, ' ').trim().slice(0, 200),
          detail: { content: assistantText },
        })
      }
      return events
    }
    case 'tool_call': {
      const name = typeof details.name === 'string'
        ? details.name
        : typeof details.tool_name === 'string'
          ? details.tool_name
          : 'tool call'
      const input = typeof details.input_summary === 'string' ? details.input_summary : undefined
      const output = typeof details.output_summary === 'string' ? details.output_summary : undefined
      const error = typeof details.error === 'string' ? details.error : undefined
      const recordedSubagentId = typeof details.subagent_id === 'string' ? details.subagent_id : undefined
      const subagentId = recordedSubagentId ?? (name === 'delegate_task' ? subagentIdFromToolOutput(output ?? error) : undefined)
      const result = output ?? error
      const callId = typeof details.call_id === 'string'
        ? details.call_id
        : result ? span.span_id : undefined
      const call = {
        ...base,
        kind: 'tool_call',
        summary: name,
        detail: {
          ...details,
          ...(callId !== undefined ? { call_id: callId } : {}),
          name,
          ...(input !== undefined ? { input } : {}),
          ...(subagentId ? { subagent_id: subagentId } : {}),
        },
        ...(subagentId ? { subagent_id: subagentId } : {}),
      } as const
      if (!result) return [call]
      return [
        call,
        {
          ts: span.ended_at ?? span.started_at,
          kind: 'tool_result' as const,
          summary: result,
          detail: {
            call_id: callId,
            output: result,
            ...(span.status === 'failed' ? { is_error: true } : {}),
          },
          ...(subagentId ? { subagent_id: subagentId } : {}),
        },
      ]
    }
    case 'tool_result': {
      const name = typeof details.tool_name === 'string' ? details.tool_name : 'tool result'
      const output = typeof details.output_summary === 'string'
        ? details.output_summary
        : typeof details.error === 'string' ? details.error : ''
      const recordedSubagentId = typeof details.subagent_id === 'string' ? details.subagent_id : undefined
      const subagentId = recordedSubagentId ?? (name === 'delegate_task' ? subagentIdFromToolOutput(output) : undefined)
      return [{
        ...base,
        kind: 'tool_result',
        summary: output,
        detail: {
          ...details,
          output,
          ...(span.status === 'failed' || details.is_error === true ? { is_error: true } : {}),
        },
        ...(subagentId ? { subagent_id: subagentId } : {}),
      }]
    }
    default:
      return [{ ...base, kind: 'lifecycle', summary: span.type, detail: details }]
  }
}
