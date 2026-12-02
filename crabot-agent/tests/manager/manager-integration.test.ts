import { DELEGATION_REVIEW_PROMPT } from '../../src/manager/delegation-review-prompt.js'
/**
 * Manager loop 端到端集成测试(P4 Task 10)——protocol-agent-v3.md §4。
 *
 * Task 1-9 的单元测试都用 fake harness / fake toolFace 证明各模块自身编排正确,但从未验证过
 * 真实装配路径:`ManagerRegistry` + 真实 `WorkerHarness` + 真实 `BuiltinWorkerAdapter`(mock
 * LLM)+ 真实 `buildManagerToolFace` 装配出的工具面,串起来是否真的按协议跑得通。本文件补上
 * 这一层,骨架照抄 `tests/workers/harness/harness-integration.test.ts`(P3 产出):真实
 * `WorkerHarness` + 真实 `BuiltinWorkerAdapter`(mock LLM)+ 按 harness.ts 文件头"onStateChange
 * 接线契约"的四步接线(空 Map → new WorkerHarness → 构造 adapter 时传入
 * `harness.handleStateChange` → set 回同一 Map)+ 注入 `now()` + `events[]` 收集 +
 * `waitUntil` 轮询。
 *
 * ## builtin worker 的运行配置从哪来
 *
 * `worker-tools.ts` 的 `spawn_worker` 调 `harness.spawnWorker(...)` 时**不传** `builtin` 字段
 * ——`SpawnSpec.builtin`(worker 的 LLM adapter/model/systemPrompt/tools)是装配层注入的,
 * 不可能来自 LLM 的工具入参。PR F 之前 `spawnWorker` 压根不读注入工厂(只有
 * `handoffIncarnation` 消费),本文件为此包过一个私有的 `BuiltinAutoConfigAdapter` 垫片;
 * PR F 第 1 步给 `spawnWorker` 补上了"缺 `builtin` 就回退调 `builtinSpawnDefaults(ctx)`"
 * 的生产路径,垫片随之退役。现在测试只需给 `HarnessDeps.builtinSpawnDefaults` 一个按队列
 * 出配置的工厂,spawn 走的就是生产回退路径本身。
 *
 * @see .superpowers/sdd/task-10-brief.md
 * @see crabot-docs/superpowers/specs/2026-08-01-builtin-worker-injection-design.md
 * @see crabot-docs/protocols/protocol-agent-v3.md §4
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { randomUUID } from 'node:crypto'
import { BUILTIN_WORKER_PERMISSIONS } from '../../src/workers/builtin/runtime'

import { WorkerHarness, type HarnessDeps } from '../../src/workers/harness/harness'
import { LedgerStore, encodeSegment } from '../../src/workers/harness/ledger-store'
import { WorkspaceManager } from '../../src/workers/harness/workspace-manager'
import type { ManagerKey } from '../../src/workers/harness/ledger-types'
import type { HarnessEvent } from '../../src/workers/harness/worker-events'
import { BuiltinWorkerAdapter } from '../../src/workers/builtin/adapter.js'
import type {
  WorkerImplId,
  WorkerAdapter,
  IncarnationHandle,
  IncarnationRef,
  SpawnSpec,
  DetectResult,
  WorkerContractState,
  AdapterCapabilities,
} from '../../src/workers/types'

import { ManagerRegistry, SYSTEM_TASKS_MANAGER_KEY, type ManagerRegistryDeps } from '../../src/manager/registry.js'
import { ManagerSessionStore } from '../../src/manager/session-store.js'
import type { CompactionPolicy } from '../../src/manager/compaction.js'
import type { ManagerKey } from '../../src/manager/types.js'
import type { ChannelMessage } from '../../src/types.js'
import { buildManagerToolFace } from '../../src/manager/tools/tool-face.js'
import { ManagerWorkboardStore } from '../../src/manager/workboard-store.js'
import { createCrabMemoryServer } from '../../src/mcp/crab-memory.js'
import { createUserMessage, defineTool } from '../../src/engine/index.js'
import type { LLMAdapter, LLMStreamParams, ToolDefinition } from '../../src/engine/index.js'
import { chunksFromContent } from '../engine/helpers/mock-stream.js'

// ============================================================================
// 共用 helpers
// ============================================================================

async function waitUntil(cond: () => Promise<boolean> | boolean, timeoutMs = 20000, intervalMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await cond()) return
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error('waitUntil timed out')
}

function makeChannelMessage(text: string): ChannelMessage {
  return {
    platform_message_id: `pm-${Math.random().toString(36).slice(2)}`,
    session: { session_id: 'sess', channel_id: 'wechat', type: 'private' },
    sender: { platform_user_id: 'u1', platform_display_name: '测试用户' },
    content: { type: 'text', text },
    features: { is_mention_crab: false },
    platform_timestamp: new Date().toISOString(),
  }
}

/** worker 侧 mock LLM(照抄 harness-integration.test.ts 的 makeLLM):脚本耗尽后重放最后一条。 */
function makeWorkerLLM(
  responses: Array<{
    text?: string
    toolCalls?: Array<{ name: string; id: string; input: Record<string, unknown> }>
    stopReason: 'end_turn' | 'tool_use'
  }>,
): LLMAdapter {
  let i = 0
  return {
    stream: vi.fn(async function* () {
      const r = responses[i++] ?? responses[responses.length - 1]
      const content: unknown[] = []
      if (r.text) content.push({ type: 'text', text: r.text })
      for (const tc of r.toolCalls ?? []) content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input })
      yield* chunksFromContent(content, r.stopReason, { inputTokens: 100, outputTokens: 50 })
    }),
    updateConfig: () => {},
  } as unknown as LLMAdapter
}

const FOLD_SYSTEM_PROMPT_MARKER = '对话历史压缩助手'

function isAssistantTextEndTurnReminder(params: LLMStreamParams): boolean {
  const last = params.messages[params.messages.length - 1]
  return typeof last?.content === 'string' && last.content.startsWith('[系统提醒] 你刚才直接输出了一段文字')
}

interface TurnScript {
  readonly text?: string
  readonly toolCalls?: ReadonlyArray<{ readonly name: string; readonly id: string; readonly input: Record<string, unknown> }>
  readonly stopReason: 'end_turn' | 'tool_use' | 'max_tokens'
}

/** manager 侧脚本化 mock LLM:队列驱动 turn,系统 prompt 含折叠标记时单独记入 foldCalls(照抄 loop.test.ts 约定)。 */
function makeManagerAdapter(): {
  readonly adapter: LLMAdapter
  readonly queue: TurnScript[]
  readonly calls: LLMStreamParams[]
  readonly foldCalls: LLMStreamParams[]
} {
  const queue: TurnScript[] = []
  const calls: LLMStreamParams[] = []
  const foldCalls: LLMStreamParams[] = []
  const adapter: LLMAdapter = {
    async *stream(params: LLMStreamParams) {
      if (params.systemPrompt === DELEGATION_REVIEW_PROMPT) {
        yield* chunksFromContent([{ type: 'text', text: '{"verdict":"allow","issues":[]}' }], 'end_turn')
        return
      }
      const snapshot: LLMStreamParams = { ...params, messages: [...params.messages] }
      calls.push(snapshot)
      if (params.systemPrompt.includes(FOLD_SYSTEM_PROMPT_MARKER)) {
        foldCalls.push(snapshot)
        yield* chunksFromContent([{ type: 'text', text: '折叠后的摘要' }], 'end_turn')
        return
      }
      if (isAssistantTextEndTurnReminder(params)) {
        yield* chunksFromContent([], 'end_turn', { inputTokens: 10, outputTokens: 5 })
        return
      }
      const r = queue.shift() ?? { text: '(默认回复)', stopReason: 'end_turn' as const }
      const content: unknown[] = []
      if (r.text) content.push({ type: 'text', text: r.text })
      for (const tc of r.toolCalls ?? []) content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input })
      yield* chunksFromContent(content, r.stopReason, { inputTokens: 10, outputTokens: 5 })
    },
    updateConfig: () => {},
  }
  return { adapter, queue, calls, foldCalls }
}

const GENEROUS_POLICY: CompactionPolicy = {
  keepRecent: 1000,
  hardCapTokens: 10_000_000,
}

/** `ManagerKey`("channel::session")→{channel_id, session_id},纯字符串切分,测试专用。 */
function channelSessionFromKey(key: ManagerKey): { channel_id: string; session_id: string } {
  const [channel_id, session_id] = key.split('::')
  return { channel_id, session_id }
}

/**
 * worker 自然跑到终态(finish_task/burst 正常收尾)时,唤醒事件是 enriched turn_completed
 * (协议 §6.3:完成回合边界对 manager 的唯一唤醒,durable 通道投递)——同拍不再另发
 * state_changed。`'exited'` 这个 HarnessEventKind 只在 spawn 失败 / reconcileOnStartup
 * 判崩 / fork 化身完成三条路径使用(读 harness.ts 的 `appendEvent(..., 'exited', ...)`
 * 调用点确认,不是猜测),不对应本文件场景一/二里 worker 主线正常 finish_task 收尾这条
 * 路径。取最后一条匹配的事件(理论上只有一条:该 worker 单轮 burst 内直接从 running 转
 * exited,不经过 idle 中间态)。
 */
function findWorkerExitedEvent(events: readonly HarnessEvent[], workerId: string): HarnessEvent | undefined {
  return [...events].reverse().find((e) => e.worker_id === workerId && e.kind === 'turn_completed')
}

// ============================================================================
// ForklessStubAdapter —— 场景四专用:如实实现 capabilities().fork===false 的 worker 实现
// (照 codex adapter 的真实声明,不是伪造;不驱动任何真实 CLI,provision/spawn/state 均为
// 最小可用实现,唯一要紧的是 capabilities() 如实返回 fork:false,让 harness.queryWorker
// 的真实能力校验分支真正被命中)
// ============================================================================

class ForklessStubAdapter implements WorkerAdapter {
  readonly implId: WorkerImplId = 'codex'
  async detect(): Promise<DetectResult> {
    return { installed: true, activated: true }
  }
  async provision(): Promise<void> {}
  async spawn(spec: SpawnSpec): Promise<IncarnationHandle> {
    return { worker_id: spec.worker_id, seq: 1, impl: 'codex', session_ref: `stub-session-${spec.worker_id}` }
  }
  async resume(prev: IncarnationRef): Promise<IncarnationHandle> {
    return { worker_id: prev.worker_id, seq: prev.seq, impl: 'codex', session_ref: prev.session_ref }
  }
  async fork(): Promise<IncarnationHandle> {
    // 真实场景下这里永远不会被调用到——harness.queryWorker 在调用 adapter.fork 之前已经按
    // capabilities().fork===false 短路拒绝(见 harness.ts queryWorker 方法注释"锁内判定段")。
    throw new Error('ForklessStubAdapter.fork: unreachable, capabilities().fork is false')
  }
  async sendInput(): Promise<void> {}
  async readTerminal() {
    return { kind: 'unavailable' as const, unavailable_reason: 'headless_without_text' }
  }
  async state(): Promise<WorkerContractState> {
    return 'running'
  }
  async inspectSupervisionActivity(_h: IncarnationHandle, cursor?: { offset: number }) {
    return { kind: 'unknown' as const, next_cursor: cursor ?? { offset: 0 } }
  }
  async kill(): Promise<void> {}
  capabilities(): AdapterCapabilities {
    return { fork: false, revive: false, goalMode: false, subagent: false, structuredTrace: false }
  }
}

// ============================================================================
// 装配:真实 WorkerHarness + 真实 BuiltinWorkerAdapter + 真实 buildManagerToolFace + 真实 ManagerRegistry
// ============================================================================

interface AssemblyOptions {
  readonly dataDir: string
  readonly policy: CompactionPolicy
  readonly managerAdapter: LLMAdapter
  readonly managerNow: () => Date
  readonly extraAdapters?: ReadonlyArray<readonly [WorkerImplId, WorkerAdapter]>
  /** 人类唤醒的主控主体权限（缺省未解析 → 项目文件授权 fail-closed） */
  readonly humanPrincipalPermissions?: ResolvedPermissions
}

interface ToolCallLogEntry {
  readonly key: ManagerKey
  readonly name: string
  readonly input: unknown
}

interface Assembly {
  readonly registry: ManagerRegistry
  readonly harness: WorkerHarness
  readonly ledger: LedgerStore
  readonly store: ManagerSessionStore
  readonly events: HarnessEvent[]
  readonly toolCallLog: ToolCallLogEntry[]
  readonly rpcCalls: Array<{ port: number; method: string; params: unknown }>
  readonly builtinConfigQueue: Array<NonNullable<SpawnSpec['builtin']>>
  readonly managerKeyFor: (key: ManagerKey) => ManagerKey
}

const activeRegistries: ManagerRegistry[] = []

async function setupAssembly(opts: AssemblyOptions): Promise<Assembly> {
  const ledgersDir = join(opts.dataDir, 'ledgers')
  const workspacesRoot = join(opts.dataDir, 'workspaces')
  const workersDir = join(opts.dataDir, 'workers')
  const builtinDataDir = join(opts.dataDir, 'builtin-adapter')
  await fs.mkdir(workspacesRoot, { recursive: true })

  const ledger = new LedgerStore(ledgersDir)
  const workspaces = new WorkspaceManager(workspacesRoot)
  const adaptersMap = new Map<WorkerImplId, WorkerAdapter>()
  const events: HarnessEvent[] = []
  let harnessNowMs = Date.parse('2026-01-01T00:00:00.000Z')
  const harnessNow = (): string => {
    harnessNowMs += 1000
    return new Date(harnessNowMs).toISOString()
  }

  // 每次 builtin spawn 的运行配置由测试预置队列给出。PR F 之前这里包了一个私有的
  // `BuiltinAutoConfigAdapter` 垫片在 `spec.builtin` 缺失时补配置;现在生产的 harness 自己
  // 在缺失时回退到 `builtinSpawnDefaults`(spec 决策 1),垫片因此退役——语义完全一样
  //(spawn_worker 工具不传 builtin,配置由装配层现取),但走的是生产回退路径。
  const builtinConfigQueue: Array<NonNullable<SpawnSpec['builtin']>> = []
  const harnessDeps: HarnessDeps = {
    adapters: adaptersMap,
    defaultImpl: 'builtin',
    ledger,
    workspaces,
    workersDir,
    now: harnessNow,
    onEvent: (e) => events.push(e),
    // durable 通知通道(turn_completed / operation_settled 等):收进同一个 events 数组供断言,
    // 回执 undefined(无人消费)——通知保持 pending,事件在投递前已落 events.jsonl。
    onOperationNotification: async (_managerKey, e) => { events.push(e); return undefined },
    builtinSpawnDefaults: () => {
      const cfg = builtinConfigQueue.shift()
      if (!cfg) throw new Error('测试装配缺口:没有为下一次 builtin spawn 预置 builtinConfigQueue 条目')
      return cfg
    },
  }
  // onStateChange 接线契约(harness.ts 文件头):先构造空 Map 传给 harness,harness 构造完成后
  // 把 handleStateChange 传给真实 adapter 的构造函数,再把 adapter 塞回同一个底层 Map——
  // 与 P4 真实接线顺序一致,不是手动模拟回调触发。
  const harness = new WorkerHarness(harnessDeps)

  const builtinAdapter = new BuiltinWorkerAdapter({ dataDir: builtinDataDir, onStateChange: harness.handleStateChange })
  adaptersMap.set('builtin', builtinAdapter)
  for (const [implId, adapter] of opts.extraAdapters ?? []) adaptersMap.set(implId, adapter)

  const store = new ManagerSessionStore(join(opts.dataDir, 'manager-sessions'))

  const rpcCalls: Array<{ port: number; method: string; params: unknown }> = []
  const rpcHandlers = new Map<string, (params: unknown) => unknown>()
  rpcHandlers.set('send_message', () => ({
    platform_message_id: `pm-${randomUUID().slice(0, 8)}`,
    sent_at: new Date().toISOString(),
  }))
  rpcHandlers.set('find_master_friend', () => ({
    friend: {
      id: 'friend-master',
      display_name: 'Master',
      permission: 'master',
      channel_identities: [{ channel_id: 'wechat', platform_user_id: 'master-uid' }],
    },
  }))
  rpcHandlers.set('find_or_create_private_session', () => ({ session: { id: 'sess-master-private' }, created: true }))
  const rpcClient = {
    call: vi.fn(async (port: number, method: string, params: unknown) => {
      rpcCalls.push({ port, method, params })
      const handler = rpcHandlers.get(method)
      return handler ? handler(params) : {}
    }),
  }

  const memoryServer = createCrabMemoryServer(
    { rpcClient: { callSensitive: vi.fn(), call: vi.fn() } as never, moduleId: 'manager-integ-test', getMemoryPort: async () => 19100 },
    { accessContext: { actor_kind: 'conversation', memory_enabled: true }, visibility: 'internal', scopes: [], isMasterPrivate: false },
  )
  const messagingDeps = {
    rpcClient: rpcClient as never,
    moduleId: 'manager-integ-test',
    getAdminPort: async () => 1,
    resolveChannelPort: async () => 2,
  }

  const managerKeyFor = (key: ManagerKey): ManagerKey => key

  const toolCallLog: ToolCallLogEntry[] = []

  const registryDeps: ManagerRegistryDeps = {
    store,
    policy: opts.policy,
    harness,
    ledger,
    now: opts.managerNow,
    readCurrentWorkboard: async (key) => ({ manager_key: key, objectives: [], archive: [] }),
    onHumanWake: async () => opts.humanPrincipalPermissions,
    // 场景六需要 manager engine 具备视觉：否则引擎把工具结果图像落 /tmp 丢弃，测不到剥离
    supportsVision: () => opts.humanPrincipalPermissions !== undefined,
    managerKeyFor,
    adapter: () => opts.managerAdapter,
    model: () => 'test-manager-model',
    toolFace: (key, isSystemThread, _schedule, _human, _permissions, _trace, wakeEvent) => {
      const tools = buildManagerToolFace({
        harness,
        workerContext: () => ({
          managerKey: key,
          reportTo: channelSessionFromKey(key),
          triggerType: isSystemThread ? 'system' : 'message',
          // buildProjectDocTools 经 workerContext().principalPermissions 取主体授权
          // （tool-face currentPrincipal），与 wake 上的 principalPermissions 同源。
          principalPermissions: opts.humanPrincipalPermissions
            ?? { ...BUILTIN_WORKER_PERMISSIONS, tool_access: { ...BUILTIN_WORKER_PERMISSIONS.tool_access, memory: true, messaging: true } },
        }),
        messagingDeps,
        memoryServer,
        callAdmin: async () => ({}),
        isSystemThread,
        workboard: {
          store: new ManagerWorkboardStore(join(opts.dataDir, 'manager-workboards')),
          managerKey: key,
        },
        projectDocs: {
          ledger,
          readWorkerContext: async () => undefined,
          managerKey: key,
          managerPrincipalPermissions: wakeEvent && 'principalPermissions' in wakeEvent ? wakeEvent.principalPermissions : undefined,
          supportsVision: () => true,
        },
      })
      // 记录每次真实工具调用(名称+入参),供断言"工具调用序列符合预期" / "send_master_private
      // 是否被调用"——不干预调用本身,只是在真实 call 前后各插一条日志。
      return tools.map(
        (t): ToolDefinition => ({
          ...t,
          call: async (input, ctx) => {
            toolCallLog.push({ key, name: t.name, input })
            return t.call(input, ctx)
          },
        }),
      )
    },
    promptInputs: () => ({}),
  }

  const registry = new ManagerRegistry(registryDeps)
  activeRegistries.push(registry)

  return { registry, harness, ledger, store, events, toolCallLog, rpcCalls, builtinConfigQueue, managerKeyFor }
}

// ============================================================================
// 场景
// ============================================================================

describe('manager-integration（P4 Task 10：真实 ManagerRegistry + 真实 WorkerHarness + 真实 builtin adapter + 真实工具面）', () => {
  let dataDir: string

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(join(tmpdir(), 'manager-integ-'))
  })

  afterEach(async () => {
    for (const registry of activeRegistries.splice(0)) {
      await registry.waitForPendingDelegations().catch(() => {})
      registry.dispose()
    }
    await fs.rm(dataDir, { recursive: true, force: true })
  })

  // --- 场景一：私聊派活全链路 ---

  it(
    '场景一：routeHumanMessages(私聊)→ manager spawn_worker → 真实 builtin worker(mock LLM)finish_task ' +
      '→ harness 事件经 routeWorkerEvent 唤醒同一 manager → get_worker_terminal → send_message → end_turn',
    async () => {
      const managerScript = makeManagerAdapter()
      const managerNowMs = Date.parse('2026-01-01T00:00:00.000Z')
      const assembly = await setupAssembly({
        dataDir,
        policy: GENEROUS_POLICY,
        managerAdapter: managerScript.adapter,
        managerNow: () => new Date(managerNowMs),
      })

      const workerLLM = makeWorkerLLM([
        {
          text: '调研完成，结论是：X 方案可行，建议采用。',
          toolCalls: [{ name: 'finish_task', id: 'call_finish', input: { outcome: 'completed', summary: 'X 方案可行' } }],
          stopReason: 'tool_use',
        },
      ])
      assembly.builtinConfigQueue.push({ adapter: workerLLM, model: 'test-worker-model', systemPrompt: '', tools: [] })

      // episode 1：收到人类消息 → 决定 spawn_worker → 确认已安排（end_turn，等待事件唤醒）
      managerScript.queue.push({
        toolCalls: [{ name: 'spawn_worker', id: 'call_spawn', input: { title: '调研 X', prompt: '帮我调研一下 X 的情况' } }],
        stopReason: 'tool_use',
      })
      managerScript.queue.push({ text: '好的，已经安排 worker 去调研 X，完成后会向您汇报。', stopReason: 'end_turn' })

      const key = 'wechat::sess-1' as ManagerKey
      const episode1 = await assembly.registry.routeHumanMessages('wechat', 'sess-1', [makeChannelMessage('帮我调研一下 X')])
      expect(episode1.outcome).toBe('completed')
      expect(assembly.toolCallLog.some((c) => c.name === 'spawn_worker')).toBe(true)

      // 等真实 worker 后台把 finish_task 跑完——burst 是 fire-and-forget,不是靠猜时序。
      // 回合边界事件走 durable 通道（persist + 异步投递），比台账 halted 晚一跳，
      // 直接等事件本身出现（场景五同款模式）。
      await waitUntil(async () => {
        const workers = await assembly.harness.listWorkers(assembly.managerKeyFor(key))
        return workers.some((w) => w.task.status === 'halted')
      })
      const [worker] = await assembly.harness.listWorkers(assembly.managerKeyFor(key))
      // 台账 task 终态正确
      expect(worker.task.status).toBe('halted')
      expect(worker.incarnations).toHaveLength(1)
      expect(worker.incarnations[0].state).toBe('exited')
      expect(worker.incarnations[0].ended_reason).toBe('completed')

      await waitUntil(() => findWorkerExitedEvent(assembly.events, worker.worker_id) !== undefined)
      const exitedEvent = findWorkerExitedEvent(assembly.events, worker.worker_id)
      expect(exitedEvent).toBeDefined()

      // episode 2：harness 事件经 routeWorkerEvent 唤醒同一 manager → get_worker_terminal → send_message → end_turn
      managerScript.queue.push({
        toolCalls: [{ name: 'get_worker_terminal', id: 'call_read', input: { worker_id: worker.worker_id } }],
        stopReason: 'tool_use',
      })
      managerScript.queue.push({
        toolCalls: [
          {
            name: 'send_message',
            id: 'call_send',
            input: {
              channel_id: 'wechat',
              session_id: 'sess-1',
              content: '调研结论：X 方案可行，建议采用。',
              post_send_action: 'none',
            },
          },
        ],
        stopReason: 'tool_use',
      })
      managerScript.queue.push({ text: '已经答复用户。', stopReason: 'end_turn' })

      const episode2 = await assembly.registry.routeWorkerEvent(exitedEvent!)
      expect(episode2?.outcome).toBe('completed')
      expect(episode2!.episodeId).not.toBe(episode1.episodeId)

      // manager session 历史含两个 episode（两次唤醒各自的 episode 日志文件）
      const episodesDir = join(dataDir, 'manager-sessions', encodeSegment(key), 'episodes')
      const episodeFiles = await fs.readdir(episodesDir)
      expect(episodeFiles.sort()).toEqual([`${episode1.episodeId}.jsonl`, `${episode2!.episodeId}.jsonl`].sort())

      // 发出的消息内容含 worker 的结论
      const sendCall = assembly.rpcCalls.find((c) => c.method === 'send_message')
      expect(sendCall).toBeDefined()
      expect(JSON.stringify(sendCall!.params)).toContain('X 方案可行')

      // 工具调用序列符合预期
      expect(assembly.toolCallLog.filter((c) => c.key === key).map((c) => c.name)).toEqual([
        'spawn_worker',
        'get_worker_terminal',
        'send_message',
      ])
    },
    20000,
  )

  // --- 场景二：系统任务线程 ---

  it(
    '场景二：routeSchedule(精确 system-tasks target)唤醒系统线程 manager；例行成功留在本线程（不调 send_master_private），' +
      '失败场景改走 send_master_private',
    async () => {
      const managerScript = makeManagerAdapter()
      const managerNowMs = Date.parse('2026-01-01T00:00:00.000Z')
      const assembly = await setupAssembly({
        dataDir,
        policy: GENEROUS_POLICY,
        managerAdapter: managerScript.adapter,
        managerNow: () => new Date(managerNowMs),
      })

      // --- 成功路径：worker A 顺利完成 ---
      const workerALLM = makeWorkerLLM([
        { toolCalls: [{ name: 'finish_task', id: 'c1', input: { outcome: 'completed', summary: '例行巡检无异常' } }], stopReason: 'tool_use' },
      ])
      assembly.builtinConfigQueue.push({ adapter: workerALLM, model: 'm', systemPrompt: '', tools: [] })

      managerScript.queue.push({
        toolCalls: [{ name: 'spawn_worker', id: 's1', input: { title: '例行巡检', prompt: '巡检一下系统状态' } }],
        stopReason: 'tool_use',
      })
      managerScript.queue.push({ text: '已安排巡检任务。', stopReason: 'end_turn' })

      const scheduleResult1 = await assembly.registry.routeSchedule({
        scheduleId: 'sc-1', triggerId: 'trigger-sc-1', scheduleName: '例行巡检',
        title: '例行巡检', description: '每日巡检',
        targetSession: { channel_id: 'admin-web', session_id: 'system-tasks', type: 'private' },
      })
      expect(scheduleResult1.outcome).toBe('completed')

      await waitUntil(async () => {
        const workers = await assembly.harness.listWorkers(assembly.managerKeyFor(SYSTEM_TASKS_MANAGER_KEY))
        return workers.some((w) => w.task.status === 'halted')
      })
      const [workerA] = await assembly.harness.listWorkers(assembly.managerKeyFor(SYSTEM_TASKS_MANAGER_KEY))
      // durable 通道事件比台账 halted 晚一跳，等事件本身出现（同场景一）
      await waitUntil(() => findWorkerExitedEvent(assembly.events, workerA.worker_id) !== undefined)
      const exitedEventA = findWorkerExitedEvent(assembly.events, workerA.worker_id)!

      managerScript.queue.push({
        toolCalls: [{ name: 'get_worker_terminal', id: 'r1', input: { worker_id: workerA.worker_id } }],
        stopReason: 'tool_use',
      })
      managerScript.queue.push({ text: '巡检顺利完成，一切正常，例行事项，无需上报 master。', stopReason: 'end_turn' })

      const episodeSuccess = await assembly.registry.routeWorkerEvent(exitedEventA)
      expect(episodeSuccess?.outcome).toBe('completed')
      expect(assembly.toolCallLog.some((c) => c.name === 'send_master_private')).toBe(false)

      // --- 失败路径：worker B 报告失败，改走 send_master_private ---
      //
      // 这条剧本同时是"化身终止原因不再被丢弃"的端到端验收(核心用例):worker B 调
      // `finish_task(outcome:'failed')`,该真值经 builtin adapter 的 `transitionExited` →
      // `onStateChange` 的 report.endReason → `harness.processStateChange` 一路送进台账。历史上
      // harness 在这一跳硬编码 `endReason='completed'`,把它整个丢掉,这里曾按失真行为
      // 如实钉住 `completed`——现已修复并翻转。
      //
      // 全链路真实:真实 `ManagerRegistry` + 真实 `WorkerHarness` + 真实
      // `BuiltinWorkerAdapter`(只有 LLM 是 mock),所以断言的是生产行为,不是装配偏差。
      //
      // manager 侧剧本保持不变(读 worker 输出的文本结论 → `send_master_private`):那条路径
      // 本来就没有缺陷,不依赖 task.status;本次修复补上的是**结构化终态**这一路信号。
      const workerBLLM = makeWorkerLLM([
        {
          text: '巡检过程中遇到无法恢复的错误，任务未能完成，需要人工介入排查。',
          toolCalls: [{ name: 'finish_task', id: 'c2', input: { outcome: 'failed', summary: '巡检遇到不可恢复错误' } }],
          stopReason: 'tool_use',
        },
      ])
      assembly.builtinConfigQueue.push({ adapter: workerBLLM, model: 'm', systemPrompt: '', tools: [] })

      managerScript.queue.push({
        toolCalls: [{ name: 'spawn_worker', id: 's2', input: { title: '例行巡检2', prompt: '巡检一下系统状态' } }],
        stopReason: 'tool_use',
      })
      managerScript.queue.push({ text: '已安排巡检任务。', stopReason: 'end_turn' })

      const scheduleResult2 = await assembly.registry.routeSchedule({
        scheduleId: 'sc-2', triggerId: 'trigger-sc-2', scheduleName: '例行巡检',
        title: '例行巡检', description: '每日巡检',
        targetSession: { channel_id: 'admin-web', session_id: 'system-tasks', type: 'private' },
      })
      expect(scheduleResult2.outcome).toBe('completed')

      await waitUntil(async () => {
        const workers = await assembly.harness.listWorkers(assembly.managerKeyFor(SYSTEM_TASKS_MANAGER_KEY))
        return workers.some((w) => w.worker_id !== workerA.worker_id && w.task.status === 'halted')
      })
      const workersAfterB = await assembly.harness.listWorkers(assembly.managerKeyFor(SYSTEM_TASKS_MANAGER_KEY))
      const workerB = workersAfterB.find((w) => w.worker_id !== workerA.worker_id)!
      // 核心验收：worker 自己声明的 outcome:'failed' 一路落到台账，不再被记成成功。
      expect(workerB.task.status).toBe('halted')
      expect(workerB.incarnations[0].ended_reason).toBe('failed')
      // 同一份真值也进了对外事件（appendEvent 带的是提交后的 task.status）——manager 的
      // 台账块与 admin 侧读端点看到的都是这一份。
      await waitUntil(() => findWorkerExitedEvent(assembly.events, workerB.worker_id) !== undefined)
      const exitedEventB = findWorkerExitedEvent(assembly.events, workerB.worker_id)!
      expect(exitedEventB.task_status).toBe('halted')
      // 对照组：成功的 worker A 仍然是 completed，修复没有把所有退出一刀切判失败。
      expect(workersAfterB.find((w) => w.worker_id === workerA.worker_id)!.task.status).toBe('halted')

      managerScript.queue.push({
        toolCalls: [{ name: 'get_worker_terminal', id: 'r2', input: { worker_id: workerB.worker_id } }],
        stopReason: 'tool_use',
      })
      managerScript.queue.push({
        toolCalls: [{
          name: 'send_master_private',
          id: 'm1',
          input: { content: '巡检任务失败，需要人工介入排查。', post_send_action: 'none' },
        }],
        stopReason: 'tool_use',
      })
      managerScript.queue.push({ text: '已上报 master。', stopReason: 'end_turn' })

      const episodeFailure = await assembly.registry.routeWorkerEvent(exitedEventB)
      expect(episodeFailure?.outcome).toBe('completed')
      expect(assembly.toolCallLog.some((c) => c.name === 'send_master_private')).toBe(true)
      expect(assembly.rpcCalls.some((c) => c.method === 'find_master_friend')).toBe(true)
    },
    20000,
  )

  // --- 场景三：长时间空闲后保持未超容量的历史 ---

  it('场景三：连续两次唤醒，跨 32 分钟且旧历史超过 20K tokens 时仍保持原历史', async () => {
    const managerScript = makeManagerAdapter()
    const KEEP_RECENT = 2
    const policy: CompactionPolicy = { keepRecent: KEEP_RECENT, hardCapTokens: 10_000_000 }
    let managerNowMs = Date.parse('2026-01-01T00:00:00.000Z')
    const assembly = await setupAssembly({
      dataDir,
      policy,
      managerAdapter: managerScript.adapter,
      managerNow: () => new Date(managerNowMs),
    })

    const key = 'wechat::sess-fold' as ManagerKey
    const history = [createUserMessage(`旧消息1:${'x'.repeat(90_000)}`), createUserMessage('旧消息2'), createUserMessage('旧消息3')]
    await assembly.store.save({
      key,
      recent: history,
      foldedCount: 0,
      lastActiveAt: new Date(managerNowMs).toISOString(),
    })

    managerNowMs += 10
    managerScript.queue.push({ text: '收到，处理中', stopReason: 'end_turn' })
    const wake1 = await assembly.registry.routeHumanMessages('wechat', 'sess-fold', [makeChannelMessage('第一条')])
    expect(wake1.outcome).toBe('completed')
    expect(managerScript.foldCalls.length).toBe(0)

    managerNowMs += 32 * 60_000
    managerScript.queue.push({ text: '收到，继续处理', stopReason: 'end_turn' })
    const wake2 = await assembly.registry.routeHumanMessages('wechat', 'sess-fold', [makeChannelMessage('第二条')])
    expect(wake2.outcome).toBe('completed')

    expect(managerScript.foldCalls).toHaveLength(0)

    const state = await assembly.store.load(key)
    expect(state.rollingSummary).toBeUndefined()
    expect(state.foldedCount).toBe(0)
    expect(state.recent.slice(0, history.length)).toEqual(history)

    const nonFoldCalls = managerScript.calls.filter((c) => !c.systemPrompt.includes(FOLD_SYSTEM_PROMPT_MARKER))
    const wake2Call = nonFoldCalls[nonFoldCalls.length - 2]
    expect(wake2Call.messages.slice(0, history.length)).toEqual(history)
    expect(JSON.stringify(wake2Call.messages)).toContain('第一条')
    expect(JSON.stringify(wake2Call.messages)).toContain('第二条')
  })

  // --- 场景四：query_worker 同步建立失败 + 持久通知责任 ---

  it(
    '场景四：capabilities().fork===false 的 worker 上调 query_worker，' +
      '同一工具调用返回结构化错误，并留下待通知 query receipt',
    async () => {
      const key = 'wechat::sess-fork' as ManagerKey
      const managerNowMs = Date.parse('2026-01-01T00:00:00.000Z')

      let workerId = ''
      let turnIndex = 0
      let secondTurnMessages = ''
      const adapter: LLMAdapter = {
        async *stream(params) {
          turnIndex++
          if (turnIndex === 1) {
            yield* chunksFromContent(
              [{ type: 'tool_use', id: 'call_query', name: 'query_worker', input: { worker_id: workerId, question: '现在进展如何？' } }],
              'tool_use',
              { inputTokens: 10, outputTokens: 5 },
            )
            return
          }
          // turn 2：engine 已把同步 tool error 放回上下文；Manager 当轮即可读到稳定原因。
          secondTurnMessages = JSON.stringify(params.messages)
          yield* chunksFromContent([{ type: 'text', text: '侧问未能建立。' }], 'end_turn', { inputTokens: 10, outputTokens: 5 })
        },
        updateConfig: () => {},
      }

      const assembly = await setupAssembly({
        dataDir,
        policy: GENEROUS_POLICY,
        managerAdapter: adapter,
        managerNow: () => new Date(managerNowMs),
        extraAdapters: [['codex', new ForklessStubAdapter()]],
      })

      const managerKey = assembly.managerKeyFor(key)
      const worker = await assembly.harness.spawnWorker({
        managerKey,
        title: 'codex worker（fork 不支持）',
        prompt: '随便干点什么',
        principal_permissions: BUILTIN_WORKER_PERMISSIONS,
        origin: { spawned_by_episode: key, trigger_type: 'message' },
        report_to: { channel_id: 'wechat', session_id: 'sess-fork' },
        impl: 'codex',
      })
      workerId = worker.worker_id

      const loop = assembly.registry.getOrCreate(key)
      const enqueueSpy = vi.spyOn(loop, 'enqueueDuringEpisode')

      const result = await assembly.registry.routeHumanMessages('wechat', 'sess-fork', [
        makeChannelMessage('帮我问问 codex worker 现在的进展'),
      ])
      expect(result.outcome).toBe('completed')

      // 真实工具面里确实调用过 query_worker（不是手工伪造的回调）
      expect(assembly.toolCallLog.some((c) => c.name === 'query_worker')).toBe(true)
      expect(secondTurnMessages).toContain('fork_capability_unavailable')

      // 建立失败不再合成第二条 mid-episode wake；tool result 已在当前 turn 返回。
      expect(enqueueSpy).not.toHaveBeenCalled()

      // 真实失败留痕与通知责任都已持久化；通知器后续按 owning manager 重试。
      const queryFailedEvent = (await assembly.harness.readWorkerEvents(workerId))
        .find((e) => e.kind === 'query_failed')
      expect(queryFailedEvent).toBeDefined()
      expect(queryFailedEvent?.detail?.reason_code).toBe('fork_capability_unavailable')
      const queryReceipts = JSON.parse(
        await fs.readFile(join(dataDir, 'workers', workerId, 'query-receipts.json'), 'utf8'),
      ) as { receipts: Array<Record<string, unknown>> }
      expect(queryReceipts.receipts[0]).toMatchObject({
        state: 'failed',
        manager_notification: { status: 'pending' },
      })
    },
    15000,
  )

  // --- 场景五：完成回合事件自带结构化收尾线索 ---

  it(
    '场景五：worker end_turn 转 idle → 事件标记 pending turn 并保留结构化最后发言 → ' +
      'manager 醒来不调 get_worker_terminal 也能据此向人类汇报',
    async () => {
      const managerScript = makeManagerAdapter()
      const managerNowMs = Date.parse('2026-01-01T00:00:00.000Z')
      const assembly = await setupAssembly({
        dataDir,
        policy: GENEROUS_POLICY,
        managerAdapter: managerScript.adapter,
        managerNow: () => new Date(managerNowMs),
      })

      const WORKER_SAY =
        '第一阶段跑完了：三个候选里 B 方案最稳，A 有兼容风险。要我接着做 B 的详细设计吗？'
      // 不调 finish_task —— 自然 end_turn 转 idle，正是"worker 中途停下来说话"这一档。
      const workerLLM = makeWorkerLLM([{ text: WORKER_SAY, stopReason: 'end_turn' }])
      assembly.builtinConfigQueue.push({ adapter: workerLLM, model: 'test-worker-model', systemPrompt: '', tools: [] })

      managerScript.queue.push({
        toolCalls: [{ name: 'spawn_worker', id: 'call_spawn', input: { title: '选型', prompt: '帮我做个方案选型' } }],
        stopReason: 'tool_use',
      })
      managerScript.queue.push({ text: '好的，已经安排下去了。', stopReason: 'end_turn' })

      const key = 'wechat::sess-say' as ManagerKey
      const episode1 = await assembly.registry.routeHumanMessages('wechat', 'sess-say', [makeChannelMessage('帮我做个方案选型')])
      expect(episode1.outcome).toBe('completed')

      await assembly.registry.waitForPendingDelegations(key)
      const [worker] = await assembly.harness.listWorkers(assembly.managerKeyFor(key))
      // 等**事件**本身出现，不是等台账转 idle——回合边界的唤醒是 durable 通道的
      // turn_completed（persist + 异步投递），盯台账会在事件到达前抢跑。
      const findIdleEvent = () =>
        [...assembly.events]
          .reverse()
          .find((e) => e.worker_id === worker.worker_id && e.kind === 'turn_completed' && e.detail?.to === 'idle')
      await waitUntil(() => findIdleEvent() !== undefined)

      // 1) harness 事件本身带上了正文（不是只有一个 {to:'idle'}）
      const idleEvent = findIdleEvent()
      expect(idleEvent).toBeDefined()
      expect(idleEvent!.detail).toMatchObject({
        to: 'idle',
        text: WORKER_SAY,
        turn_id: expect.any(String),
        turn_pending: true,
      })

      // 2) manager 被这条事件唤醒后，**不调 get_worker_terminal** 直接转述给人类
      managerScript.queue.push({
        toolCalls: [
          {
            name: 'send_message',
            id: 'call_send',
            input: {
              channel_id: 'wechat',
              session_id: 'sess-say',
              content: 'worker 说 B 方案最稳，要我让它继续做详细设计吗？',
              post_send_action: 'none',
            },
          },
        ],
        stopReason: 'tool_use',
      })
      managerScript.queue.push({ text: '已转述。', stopReason: 'end_turn' })

      const callsBefore = managerScript.calls.length
      const episode2 = await assembly.registry.routeWorkerEvent(idleEvent!)
      expect(episode2?.outcome).toBe('completed')

      // 3) 语义不变量：worker 的原话真的进了 manager 这一次唤醒的上下文
      const wakeCall = managerScript.calls[callsBefore]
      expect(wakeCall).toBeDefined()
      const wakeText = JSON.stringify(wakeCall.messages)
      expect(wakeText).toContain(WORKER_SAY)
      // 正文单独成段渲染，不是塞进 detail 的 JSON 里（否则换行会被转义成 \n 挤成一行）
      expect(wakeText).toContain('worker 最后说:')
      expect(wakeText).not.toContain('\\"text\\"')

      // 4) 全程没有 get_worker_terminal —— 省掉的正是那次往返
      expect(assembly.toolCallLog.filter((c) => c.key === key).map((c) => c.name)).toEqual(['spawn_worker', 'send_message'])

      const sendCall = assembly.rpcCalls.find((c) => c.method === 'send_message')
      expect(sendCall).toBeDefined()
      expect(JSON.stringify(sendCall!.params)).toContain('B 方案最稳')
    },
    15000,
  )

  // --- 场景六:worker 全程只调工具,交付物只在 finish_task 的 summary 里 ---

  it(
    '场景六:worker 从头到尾一句 text 都没说、只调工具,最后 finish_task(summary) 收场 → ' +
      'output 全空,唤醒事件的 detail 带上那段 summary,manager 据此就能向人类汇报',
    async () => {
      // 生产故障复现(每日反思定时任务):worker 正常完成(meta 记 ended_reason:'completed'),
      // 但 session.jsonl 最后一条是 assistant [tool_use]——它全程只调工具,一次 text 都没产出。
      // builtin adapter 写 output 的条件是 `if (event.assistantText)`,一次都没触发,
      // output.log 从未被创建;#61 那条"轮次边界带 lastText"也是同一个 assistantText 来源,
      // 同样为空。于是 manager 手里什么都没有,只好跟人类说"没有生成可读取的报告"。
      // 而 worker 的结论明明写在 finish_task 的 summary 参数里——它停在 adapter 那一层。
      //
      // 定时任务(反思、早报)恰恰都是"闷头干完就交付"这个形态,所以这不是边角情形。
      const managerScript = makeManagerAdapter()
      const managerNowMs = Date.parse('2026-01-01T00:00:00.000Z')
      const assembly = await setupAssembly({
        dataDir,
        policy: GENEROUS_POLICY,
        managerAdapter: managerScript.adapter,
        managerNow: () => new Date(managerNowMs),
      })

      const SUMMARY =
        '今日反思完成:本周三次任务全部按时交付,但两次都是在截止前一天才开工;' +
        '建议把"开工日"也写进日程,而不是只写截止日。'

      // worker 手里唯一的非终态工具:一个真的会被调用、真的返回结果、且**不产生任何
      // assistant text** 的干活工具。默认 category 落在 mcp_skill,在 worker 权限档位内。
      const calledTools: string[] = []
      const readNotes = defineTool({
        name: 'read_notes',
        description: '读取本周任务记录',
        isReadOnly: true,
        inputSchema: { type: 'object', properties: {}, required: [] },
        call: async () => {
          calledTools.push('read_notes')
          return { output: '周一 A 任务;周三 B 任务;周五 C 任务', isError: false }
        },
      })

      // 剧本的关键:两个 turn 的 content 里都**没有 text 块**,只有 tool_use。
      // 第一轮调干活工具,第二轮直接 finish_task 收场——这正是那个反思 worker 的形态。
      const workerLLM = makeWorkerLLM([
        { toolCalls: [{ name: 'read_notes', id: 'call_notes', input: {} }], stopReason: 'tool_use' },
        {
          toolCalls: [{ name: 'finish_task', id: 'call_finish', input: { outcome: 'completed', summary: SUMMARY } }],
          stopReason: 'tool_use',
        },
      ])
      assembly.builtinConfigQueue.push({
        adapter: workerLLM,
        model: 'test-worker-model',
        systemPrompt: '',
        tools: [readNotes],
      })

      managerScript.queue.push({
        toolCalls: [{ name: 'spawn_worker', id: 'call_spawn', input: { title: '每日反思', prompt: '做一下今天的反思' } }],
        stopReason: 'tool_use',
      })
      managerScript.queue.push({ text: '好的,我去办。', stopReason: 'end_turn' })

      const key = 'wechat::sess-reflect' as ManagerKey
      const episode1 = await assembly.registry.routeHumanMessages('wechat', 'sess-reflect', [
        makeChannelMessage('帮我做一下今天的反思'),
      ])
      expect(episode1.outcome).toBe('completed')

      await assembly.registry.waitForPendingDelegations(key)
      const [worker] = await assembly.harness.listWorkers(assembly.managerKeyFor(key))
      const findExitedEvent = () => findWorkerExitedEvent(assembly.events, worker.worker_id)
      await waitUntil(() => findExitedEvent() !== undefined)

      // 0) 前提如实成立:worker 真的调了工具、真的一句 text 都没说 → output 通道整个是空的。
      //    这不是断言实现细节,而是钉住"summary 是这条 worker 唯一的交付物"这个前提;
      //    前提不成立的话,后面的断言就退化成在测一条本来就有别的出口的路。
      expect(calledTools).toEqual(['read_notes'])
      await expect(assembly.harness.getWorkerTerminal(worker.worker_id)).resolves.toEqual({
        kind: 'unavailable',
        unavailable_reason: 'headless_without_text',
      })

      const exitedEvent = findExitedEvent()!
      // 1) 任务本身是成功的(finish_task(outcome:'completed') 的结构化确证照常落台账)
      expect(exitedEvent.task_status).toBe('halted')
      // 2) #61 那条 lastText 确实为空——它是 assistant text 来源,这个 worker 没有
      expect(exitedEvent.detail?.text).toBeUndefined()
      // 3) 核心验收:worker 写在 finish_task 里的结论到达了 manager 的唤醒事件
      expect(exitedEvent.detail?.summary).toBe(SUMMARY)

      // 4) 语义不变量:那段结论真的进了 manager 这一次唤醒的上下文,manager 不必先回头
      //    追问、也不必跟人类说"请检查执行实例的输出链路"。
      managerScript.queue.push({
        toolCalls: [
          {
            name: 'send_message',
            id: 'call_send',
            input: {
              channel_id: 'wechat',
              session_id: 'sess-reflect',
              content: '今天的反思出来了:三次任务都按时交付,但都拖到截止前一天才开工,建议把开工日也排进日程。',
              post_send_action: 'none',
            },
          },
        ],
        stopReason: 'tool_use',
      })
      managerScript.queue.push({ text: '已转述。', stopReason: 'end_turn' })

      const callsBefore = managerScript.calls.length
      const episode2 = await assembly.registry.routeWorkerEvent(exitedEvent)
      expect(episode2?.outcome).toBe('completed')

      const wakeCall = managerScript.calls[callsBefore]
      expect(wakeCall).toBeDefined()
      const wakeText = JSON.stringify(wakeCall.messages)
      // SUMMARY 自身含双引号,比对的是它在 JSON 里的转义形态(去掉 stringify 加的外层引号),
      // 仍是逐字全量比对,不是挑一段子串糊弄过去。
      expect(wakeText).toContain(JSON.stringify(SUMMARY).slice(1, -1))
      // 单独成段渲染,不塞进 detail 的 JSON(与 #61 的 text 同一处理:JSON.stringify 会把
      // 换行转义成 \n,几百字的结论挤成一行转义串)。
      expect(wakeText).toContain('worker 的收尾结论:')
      expect(wakeText).not.toContain('\\"summary\\"')

      // 5) 全程没有 get_worker_terminal —— 读了也是空的,这条路本来就走不通
      expect(assembly.toolCallLog.filter((c) => c.key === key).map((c) => c.name)).toEqual(['spawn_worker', 'send_message'])
      const sendCall = assembly.rpcCalls.find((c) => c.method === 'send_message')
      expect(sendCall).toBeDefined()
      expect(JSON.stringify(sendCall!.params)).toContain('开工日')
    },
    15000,
  )

  // --- 场景六：read_image 之后回合中持久化不落 base64（PR #259 review 真实风险回归） ---

  it(
    '场景六：manager read_image 读到产物图后，回合中 checkpoint（running.json）与 episode log 都不含图像 base64，' +
      '落盘只留占位标记',
    async () => {
      const imageRoot = join(dataDir, 'image-root')
      await fs.mkdir(join(imageRoot, 'shots'), { recursive: true })
      const sharp = (await import('sharp')).default
      const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: { r: 9, g: 9, b: 9 } } }).png().toBuffer()
      await fs.writeFile(join(imageRoot, 'shots', 'e10.png'), png)

      const managerScript = makeManagerAdapter()
      const managerNowMs = Date.parse('2026-01-01T00:00:00.000Z')
      const assembly = await setupAssembly({
        dataDir,
        policy: GENEROUS_POLICY,
        managerAdapter: managerScript.adapter,
        managerNow: () => new Date(managerNowMs),
        humanPrincipalPermissions: {
          ...BUILTIN_WORKER_PERMISSIONS,
          tool_access: { ...BUILTIN_WORKER_PERMISSIONS.tool_access, file_io: true },
          storage: { workspace_path: imageRoot, access: 'readwrite' },
        },
      })

      managerScript.queue.push({
        toolCalls: [{
          name: 'inspect_project_docs',
          id: 'call_read_image',
          input: { project_root: imageRoot, operation: 'read_image', path: 'shots/e10.png' },
        }],
        stopReason: 'tool_use',
      })
      managerScript.queue.push({ text: '图已读，分析完成。', stopReason: 'end_turn' })

      const key = 'wechat::sess-image' as ManagerKey
      // 捕获回合中持久化载荷：checkpoint（每次 LLM 调用前必触发）与 state.save（压缩时）
      const checkpointPayloads: string[] = []
      const statePayloads: string[] = []
      const store = assembly.store as unknown as {
        saveCheckpoint: (cp: unknown) => void
        save: (s: unknown) => Promise<unknown>
      }
      const origSaveCheckpoint = store.saveCheckpoint.bind(assembly.store)
      store.saveCheckpoint = (cp: unknown) => {
        checkpointPayloads.push(JSON.stringify(cp))
        origSaveCheckpoint(cp)
      }
      const origSave = store.save.bind(assembly.store)
      store.save = async (s: unknown) => {
        statePayloads.push(JSON.stringify(s))
        return origSave(s)
      }

      const episode = await assembly.registry.routeHumanMessages('wechat', 'sess-image', [makeChannelMessage('看一下 shots/e10.png')])
      expect(episode.outcome).toBe('completed')
      // read_image 真实执行且成功（授权 + 解码 + 压缩链路真实走到）
      expect(assembly.toolCallLog.some((c) => c.name === 'inspect_project_docs')).toBe(true)
      // read_image 之后必然又发起了一次 LLM 调用（end_turn 收口），checkpoint 必已落盘
      expect(checkpointPayloads.length).toBeGreaterThan(0)

      const sessionDir = join(dataDir, 'manager-sessions', encodeSegment(key))
      // 全量断言：任何持久化载荷都不含图像结构或 data URI
      for (const payload of checkpointPayloads) {
        expect(payload).not.toContain('"images"')
        expect(payload).not.toContain('data:image')
      }
      for (const payload of statePayloads) {
        expect(payload).not.toContain('"images"')
        expect(payload).not.toContain('data:image')
      }
      // 工具结果落进 messages 之后的那次 checkpoint 必含占位标记——证明「曾有图像、被
      // 剥离」，而不是「本来就没有图像」的空断言（call_read_image 的 tool_use_id 只在
      // 工具结果存在后出现在 state.recent 里）
      const afterToolCheckpoint = [...checkpointPayloads].reverse().find((payload) => payload.includes('call_read_image') && payload.includes('toolResults'))
      expect(afterToolCheckpoint).toBeDefined()
      expect(afterToolCheckpoint!).toContain('[图像已省略，仅当前回合可见]')

      const episodeLog = await fs.readFile(join(sessionDir, 'episodes', `${episode.episodeId}.jsonl`), 'utf-8')
      expect(episodeLog).not.toContain('"images"')
      expect(episodeLog).not.toContain('data:image')
      expect(episodeLog).toContain('[图像已省略，仅当前回合可见]')
    },
    20000,
  )
})
