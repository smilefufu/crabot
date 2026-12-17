/**
 * manager 栈装配(P5 Task 1)—— `src/manager/bootstrap.ts`。
 *
 * 四条不变量:
 * ① `buildManagerStack` 无 I/O 副作用(不探测子进程、不扫盘、不建目录)——证据强度与残留缺口
 *    见该用例内的注释;
 * ② harness.ts 文件头的四步接线契约成立(空 Map → harness → adapter 拿 handleStateChange →
 *    set 回同一 Map),且 adapter 的状态回调真的能被 harness 收到并落账;
 * ③ `query_worker` 在同一次工具调用返回建立错误，不注入额外异步 wake;
 * ④ `reconcileManagerStack` 对空台账快速返回空三桶。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as executionProtection from '../../src/engine/execution-protection.js'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import type { PrincipalResolverDeps } from '../../src/manager/principal.js'
import { buildManagerStack, reconcileManagerStack, type BootstrapDeps } from '../../src/manager/bootstrap.js'
import type { HarnessDeps } from '../../src/workers/harness/harness.js'
import { LedgerStore } from '../../src/workers/harness/ledger-store.js'
import { NativeActivityStore } from '../../src/workers/harness/native-activity-store.js'
import { InputDeliveryStore } from '../../src/workers/harness/input-delivery-store.js'
import { WorkerContextStore } from '../../src/workers/harness/context-store.js'
import { sha256CanonicalJson } from 'crabot-shared'
import { observationFile, persistObservation, requestObservation } from '../../src/permissions/execution-observation.js'
import { QueryReceiptStore } from '../../src/workers/harness/query-receipt-store.js'
import { WorkerControlOperationStore } from '../../src/workers/harness/worker-control-operation-store.js'
import { BuiltinWorkerAdapter } from '../../src/workers/builtin/adapter.js'
import { ClaudeCodeAdapter } from '../../src/workers/claude-code/adapter.js'
import { CodexWorkerAdapter } from '../../src/workers/codex/adapter.js'
import { QueryEstablishmentError } from '../../src/workers/errors.js'
import { type ManagerKey, type LedgerWorker } from '../../src/workers/harness/ledger-types.js'
import type { WorkerAdapter, WorkerImplId, IncarnationHandle, StateChangeReport, WorkerContractState } from '../../src/workers/types.js'
import { createUserMessage, type LLMAdapter, type LLMStreamParams } from '../../src/engine/index.js'
import type { ChannelMessage, ResolvedPermissions } from '../../src/types.js'
import { CLI_DOMAINS } from '../../src/types.js'
import { createCrabMemoryServer } from '../../src/mcp/crab-memory.js'
import { chunksFromContent } from '../engine/helpers/mock-stream.js'

type ManagedCodexAccess = ReturnType<NonNullable<ConstructorParameters<typeof CodexWorkerAdapter>[0]['managedSession']>>

// ============================================================================
// helpers
// ============================================================================

/** 最小 crab-memory server(照抄 tests/manager/registry.test.ts)。 */
function makeMemoryServer() {
  return createCrabMemoryServer(
    { rpcClient: { callSensitive: vi.fn(), call: vi.fn() } as never, moduleId: 'manager-bootstrap-test', getMemoryPort: async () => 19100 },
    { accessContext: { actor_kind: 'conversation', memory_enabled: true }, visibility: 'internal', scopes: [], isMasterPrivate: false },
  )
}

/** 测试的显式会话权限，不用解析失败模拟默认允许。 */
function makePrincipalResolver(): PrincipalResolverDeps {
  return {
    getFriend: async id => ({ ...FRIEND_A, id }),
    resolvePermissions: async () => ({
      tool_access: { memory: true, messaging: true, task: true, mcp_skill: true, file_io: true,
        browser: true, shell: true, remote_exec: false, desktop: false },
      cli_access: Object.fromEntries(CLI_DOMAINS.map(domain => [domain, 'read'])) as ResolvedPermissions['cli_access'],
      storage: null, memory_scopes: ['session-scope'],
    }),
    sessionMemoryScopes: async (sessionId) => [sessionId],
    sceneProfile: async () => null,
    crabSelfHandle: () => undefined,
  }
}

/** 最小 crab-messaging 依赖桩(照抄 tests/manager/registry.test.ts)。 */
function makeMessagingDeps() {
  return {
    rpcClient: { call: vi.fn(async () => ({})) } as never,
    moduleId: 'manager-bootstrap-test',
    getAdminPort: async () => 19001,
    resolveChannelPort: async () => 19009,
  }
}

function makeChannelMessage(text: string): ChannelMessage {
  return {
    platform_message_id: `pm-${Math.random().toString(36).slice(2)}`,
    session: { session_id: 'sess-boot', channel_id: 'wechat', type: 'private' },
    sender: { platform_user_id: 'u1', platform_display_name: '测试用户' },
    content: { type: 'text', text },
    features: { is_mention_crab: false },
    platform_timestamp: new Date().toISOString(),
  }
}

/** 私聊里的发言者(P7 J:friend 从入站一路带到装配层)。 */
const FRIEND_A = {
  id: 'f-a',
  display_name: '好友 A',
  permission: 'normal' as const,
  channel_identities: [],
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
}

function groupMessage(text: string): ChannelMessage {
  const m = makeChannelMessage(text)
  return { ...m, session: { ...m.session, type: 'group' } }
}

function silentAdapter(): LLMAdapter {
  return {
    async *stream() {
      yield* chunksFromContent([{ type: 'text', text: '(默认回复)' }], 'end_turn', { inputTokens: 10, outputTokens: 5 })
    },
    updateConfig: () => {},
  }
}

/**
 * 三个 adapter 的 `onStateChange` 构造 deps 的完整签名。`report.endReason` 是 adapter 在
 * `transitionExited` 时持有的 `ended_reason` 真值——它必填,所以直接调这个回调模拟 adapter
 * 上报时,`exited` 必须一并带上它,否则模拟出的是真实 adapter 不会产生的"退出但无原因"。
 */
type AdapterStateCallback = (h: IncarnationHandle, s: WorkerContractState, report?: StateChangeReport) => void

/**
 * 读出 adapter 构造时收到的 `onStateChange`——三个 adapter 都把构造 deps 存成私有字段
 * `deps`,这里刻意穿透私有性:本用例要验证的正是"构造时传进去的那个引用是不是 harness 的
 * handleStateChange",没有别的观测口。
 */
function capturedOnStateChange(
  adapter: WorkerAdapter | undefined,
): AdapterStateCallback | undefined {
  return (adapter as unknown as { deps?: { onStateChange?: AdapterStateCallback } })?.deps?.onStateChange
}

function makeLedgerWorker(p: {
  workerId: string
  impl: WorkerImplId
  spawnedBySession: ManagerKey
}): LedgerWorker {
  return {
    worker_id: p.workerId,
    manager_key: p.spawnedBySession,
    task: { id: p.workerId, title: 't', status: 'running', created_at: '2026-01-01T00:00:00.000Z' },
    origin: { trigger_type: 'message' },
    report_to: { channel_id: 'wechat', session_id: 'sess-boot' },
    incarnations: [
      {
        seq: 1,
        impl: p.impl,
        state: 'running',
        workspace: '/tmp/ws-not-used',
        session_ref: `${p.workerId}-ref`,
        started_at: '2026-01-01T00:00:00.000Z',
      },
    ],
    updated_at: '2026-01-01T00:00:00.000Z',
  }
}

async function waitUntil(cond: () => Promise<boolean> | boolean, timeoutMs = 4000, intervalMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await cond()) return
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error('waitUntil timed out')
}

describe('manager bootstrap（P5 Task 1）', () => {
  let tmpRoot: string
  /** 刻意指向一个不存在的子目录:任何"顺手建目录"的 I/O 都会在盘上留下痕迹被用例抓住。 */
  let dataRoot: string
  const managerKeyFor = (key: ManagerKey): ManagerKey => key

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(join(tmpdir(), 'manager-bootstrap-'))
    dataRoot = join(tmpRoot, 'data-root-not-created-yet')
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await fs.rm(tmpRoot, { recursive: true, force: true })
  })

  function makeDeps(overrides: Partial<BootstrapDeps> = {}): BootstrapDeps {
    return {
      dataRoot,
      now: () => new Date().toISOString(),
      managerAdapter: () => silentAdapter(),
      managerModel: () => 'test-manager-model',
      messagingDeps: makeMessagingDeps(),
      memoryServerFor: () => makeMemoryServer(),
      callAdmin: async () => ({}) as never,
      principalResolver: makePrincipalResolver(),
      ...overrides,
    }
  }

  it.each(['unavailable on startup', 'withdrawn after startup'])(
    'reads personal selection only when an external Worker needs it: %s', async phase => {
      vi.spyOn(executionProtection, 'requiresManagedSystemExecution').mockReturnValue(false)
      const unavailable = () => { throw new Error('fixture original installation no longer selected') }
      const selected = vi.spyOn(executionProtection, 'installedPersonalExecutionPlatform')
        .mockImplementation(phase === 'unavailable on startup' ? unavailable : () => 'win32')
      const stack = buildManagerStack(makeDeps({ onWorkerTaskClosed: vi.fn() }))
      try {
        expect(selected).not.toHaveBeenCalled()
        selected.mockImplementation(unavailable)
        const host = vi.spyOn(stack.adapters.get('codex')!, 'provision')
        const principal = await makePrincipalResolver().resolvePermissions({ channelId:'wechat', sessionId:'sess-boot', sessionType:'private' })
        await expect(stack.harness.spawnWorker({ managerKey:'wechat::sess-boot', title:'test', prompt:'test', impl:'codex',
          origin:{trigger_type:'message'}, report_to:{channel_id:'wechat',session_id:'sess-boot'}, principal_permissions:principal! }))
          .rejects.toThrow('original installation no longer selected')
        expect(selected).toHaveBeenCalledTimes(1)
        expect(host).not.toHaveBeenCalled()
        expect(await stack.ledger.listAllWorkers()).toEqual([])
      } finally { await stack.dispose() }
    })

  it('uses one personal presence ledger for both tools and rechecks the original Agent before reservation', async () => {
    const system = vi.spyOn(executionProtection, 'requiresManagedSystemExecution').mockReturnValue(false)
    const selected = vi.spyOn(executionProtection, 'installedPersonalExecutionPlatform').mockReturnValue(undefined)
    let bearer = 'fixture-agent'
    const check = vi.fn(async () => {})
    const admit = vi.fn()
    const stack = buildManagerStack(makeDeps({ assertExecutionAdmission: admit, assertExecutionProtectionReady: check,
      coreRuntimeBearer: () => bearer }))
    try {
      const deps = (stack.harness as unknown as { deps: HarnessDeps }).deps
      expect(deps.getPersonalWorkerPresences?.()).toBeUndefined()
      selected.mockReturnValue('linux')
      system.mockReturnValue(true)
      expect(deps.getPersonalWorkerPresences?.()).toBeUndefined()
      system.mockReturnValue(false)
      bearer = ''
      expect(() => deps.getPersonalWorkerPresences!()).toThrow('启动身份尚未就绪')
      bearer = 'fixture-agent'
      const owner = deps.getPersonalWorkerPresences!()!
      expect(owner).toBeDefined()
      expect(deps.getPersonalWorkerPresences!()).toBe(owner)
      const originalTerminal = vi.spyOn(owner, 'verifiedTerminal').mockResolvedValue(null)
      for (const impl of ['codex', 'claude-code'] as const) {
        const { tmux } = stack.adapters.get(impl)! as unknown as { tmux: import('../../src/workers/tmux/driver.js').TmuxDriver }
        expect(await tmux.isAlive('crabot-w-original-1')).toBe(false)
        expect(originalTerminal).toHaveBeenCalledWith('crabot-w-original-1')
        originalTerminal.mockClear()
      }
      const key = 'wechat::sess-boot' as ManagerKey
      const worker = makeLedgerWorker({ workerId: 'w-original', impl: 'codex', spawnedBySession: key })
      await stack.ledger.upsertWorker(key, worker.worker_id, () => ({ ...worker, incarnations: [] }))
      const attempt = { worker_id: worker.worker_id, incarnation_id: '9ac912ec-b830-4cc0-af57-0d3f783927db', impl: 'codex' as const }
      const read = async () => (await stack.ledger.findWorker(worker.worker_id))!.worker.external_presences
      await owner.run(attempt, async () => {}, async () => {
        expect(await read()).toEqual([{ incarnation_id: attempt.incarnation_id, impl: 'codex', phase: 'prepared' }])
      }, { cancelled: () => true })
      expect(await read()).toBeUndefined()
      expect(admit).toHaveBeenCalled()
      expect(check).toHaveBeenCalled()
      const start = vi.fn()
      check.mockImplementationOnce(async () => { bearer = 'other-agent' })
      await expect(owner.run({ ...attempt, impl: 'claude-code' }, async () => {}, start)).rejects.toMatchObject({ code: 'FORBIDDEN' })
      bearer = 'fixture-agent'
      system.mockReturnValue(true)
      await expect(owner.run(attempt, async () => {}, start)).rejects.toMatchObject({ code: 'FORBIDDEN' })
      expect(start).not.toHaveBeenCalled()
      expect(await read()).toBeUndefined()
    } finally { await stack.dispose() }
  })

  it('uses development tree mode for installedPersonalExecutionPlatform and PersonalWorkerPresences when product requirement is absent', async () => {
    vi.spyOn(executionProtection, 'requiresManagedSystemExecution').mockReturnValue(false)
    vi.spyOn(executionProtection, 'isSelectedPersonalRelease').mockReturnValue(false)
    vi.stubEnv('CRABOT_DEV', 'true')
    vi.stubEnv('CRABOT_PRODUCT_REQUIRED', '')
    expect(executionProtection.installedPersonalExecutionPlatform()).toBe(process.platform)
    const stack = buildManagerStack(makeDeps({ assertExecutionAdmission: vi.fn(), assertExecutionProtectionReady: vi.fn(async () => {}),
      coreRuntimeBearer: () => 'dev-agent' }))
    try {
      const deps = (stack.harness as unknown as { deps: HarnessDeps }).deps
      expect(deps.getPersonalWorkerPresences?.()).toBeDefined()
      vi.stubEnv('CRABOT_PRODUCT_REQUIRED', '1')
      expect(executionProtection.installedPersonalExecutionPlatform()).toBeUndefined()
    } finally {
      vi.unstubAllEnvs()
      await stack.dispose()
    }
  })

  it('keeps the group Memory fallback when refreshing an unchanged Worker authority', async () => {
    const permissions = (await makePrincipalResolver().resolvePermissions({ channelId: 'wechat', sessionId: 'sess-boot', sessionType: 'group' }))!
    permissions.memory_scopes = []
    const stack = buildManagerStack(makeDeps({ principalResolver: { ...makePrincipalResolver(), resolvePermissions: async () => structuredClone(permissions) } }))
    const key = 'wechat::sess-boot' as ManagerKey
    const worker = makeLedgerWorker({ workerId: 'w-group-permissions', impl: 'builtin', spawnedBySession: key })
    await stack.ledger.upsertWorker(key, worker.worker_id, () => worker)
    await new WorkerContextStore(join(dataRoot, 'agent', 'workers')).write(worker.worker_id, {
      manager_key: key, target_session: { channel_id: 'wechat', session_id: 'sess-boot', type: 'group' },
      principal_permissions: { ...structuredClone(permissions), memory_scopes: ['sess-boot'] },
    })
    worker.incarnations[0].incarnation_id = 'fixture-config'
    await stack.ledger.upsertWorker(key, worker.worker_id, () => worker)
    await persistObservation(observationFile(join(dataRoot, 'agent', 'workers'), worker.worker_id, 'fixture-config'),
      requestObservation([], { role: 'worker', impl: 'builtin', source: 'builtin_request', worker_id: worker.worker_id,
        incarnation_id: 'fixture-config', authorization_revision: sha256CanonicalJson({ ...permissions, memory_scopes: ['sess-boot'] }) }))
    const send = vi.spyOn(stack.harness, 'sendToWorker').mockResolvedValue(undefined)
    try {
      await stack.harness.refreshPermissions()
      expect(send).not.toHaveBeenCalled()
      expect((await stack.harness.currentWorkerPermissions(worker.worker_id))?.memory_scopes).toEqual(['sess-boot'])
    } finally { await stack.dispose() }
  })

  it('permission saves notify the same private Manager without new human input or another Worker', async () => {
    const permissions = await makePrincipalResolver().resolvePermissions({ channelId: 'wechat', sessionId: 'sess-boot', sessionType: 'private', senderFriendId: FRIEND_A.id })
    permissions!.tool_access.shell = false
    const calls: LLMStreamParams[] = []
    const stack = buildManagerStack(makeDeps({ principalResolver: { ...makePrincipalResolver(), resolvePermissions: async () => structuredClone(permissions) },
      managerAdapter: () => ({ updateConfig() {}, async *stream(params) {
        calls.push({ ...params, messages: structuredClone(params.messages) })
        // 人类消息先确认一次，清掉待回复义务，后续权限更新回合才能静默收口。
        yield* chunksFromContent(calls.length === 1 ? [{ type: 'tool_use', id: 'ack', name: 'send_message', input: {
          channel_id: 'wechat', session_id: 'sess-boot', content: '收到', post_send_action: 'none',
        } }] : [], calls.length === 1 ? 'tool_use' : 'end_turn')
      } }),
    }))
    await stack.principals.init()
    try {
      await stack.registry.routeHumanMessages('wechat', 'sess-boot', [makeChannelMessage('权限开放后继续原事项')], FRIEND_A)
      permissions!.tool_access.shell = true
      await stack.refreshPermissions(2)
      await vi.waitFor(() => expect(calls).toHaveLength(3))
      expect(JSON.stringify(calls[2].messages)).toContain('[宿主权限更新]')
      expect(stack.principals.get('wechat::sess-boot')?.principal.friend?.id).toBe(FRIEND_A.id)
      expect(stack.principals.get('wechat::sess-boot')?.permissions?.tool_access.shell).toBe(true)
      expect(await stack.ledger.listAllWorkers()).toEqual([])
      await stack.refreshPermissions(2)
      expect(calls).toHaveLength(3)
    } finally { await stack.dispose() }
  })

  it('discovers wire 7 and assembles the voice reply prompt and streaming output together', async () => {
    const requests: LLMStreamParams[] = []
    let currentTurn: string | null = 'fixture-turn'
    const callSensitive = vi.fn(async (_port, method, params) => {
      if (method === 'get_voice_output_state') return { channel_id: 'voice', session_id: 'voice-group', connection_epoch: 'fixture-epoch', foreground: true, speech_enabled: true, activity: currentTurn ? 'processing' : 'idle', current_turn_id: currentTurn }
      expect(method).toBe('voice_output')
      if (params.event.type === 'response_end') currentTurn = null
      return params.event.type === 'reply_end' ? { platform_message_id: params.event.playback_id, sent_at: new Date().toISOString(), played_samples: 480 } : { accepted: true }
    })
    const messagingDeps = makeMessagingDeps()
    messagingDeps.rpcClient = { call: vi.fn(async () => ({ voice: { protocol_version: 9 } })), callSensitive } as never
    const stack = buildManagerStack(makeDeps({ coreRuntimeBearer: () => 'fixture-core', messagingDeps,
      managerAdapter: () => ({ async *stream(params) {
        requests.push(params)
        yield* chunksFromContent([{ type: 'text', text: '<voice_reply>我听到了。</voice_reply>' }], 'end_turn')
      }, updateConfig() {} }),
    }))
    await stack.principals.init()
    const message = groupMessage('请回答')
    message.session = { channel_id: 'voice', session_id: 'voice-group', type: 'group' }
    try {
      await stack.registry.routeHumanMessages('voice', 'voice-group', [message], FRIEND_A, undefined, undefined, undefined, {
        turnId: 'fixture-turn', senderFriends: [FRIEND_A], replyContext: { channel_id: 'voice', session_id: 'voice-group', turn_id: 'fixture-turn', connection_epoch: 'fixture-epoch', expires_at: new Date(Date.now() + 60000).toISOString() },
      })
      expect(requests[0].systemPrompt).toContain('回复当前语音会话使用 voice_reply 标签')
      expect(callSensitive.mock.calls.filter(call => call[1] === 'voice_output' && call[2].event.type !== 'pending_results').map(call => call[2].event.type)).toEqual(['reply_start', 'reply_text', 'reply_end', 'response_end'])
    } finally { await stack.dispose() }
  })

  it('自省后台事实来源实际装配到Harness，构造时不读取后台注册表', async () => {
    const read = vi.fn(async (ids: readonly string[]) => Object.fromEntries(ids.map(id =>
      [id, { fingerprint: 'local', canSkip: true, active: false }])))
    const stack = buildManagerStack(makeDeps({ readReviewBackgrounds: read }))
    expect(read).not.toHaveBeenCalled()
    const key = 'wechat::review-owner' as ManagerKey
    const worker = makeLedgerWorker({ workerId: 'review-worker', impl: 'builtin', spawnedBySession: key })
    worker.task.status = 'closed'
    for (const item of worker.incarnations) item.state = 'exited'
    await stack.ledger.upsertWorker(key, worker.worker_id, () => worker)
    await stack.harness.readManagerReviewFacts(key)
    expect(read).toHaveBeenCalledWith(['review-worker'])
    await stack.dispose()
  })

  it('reflection stops waiting for a zero-turn analysis only after existing Worker closure', async () => {
    const stack = buildManagerStack(makeDeps())
    const key = 'admin-web::system-tasks' as ManagerKey
    const worker = makeLedgerWorker({ workerId: 'failed-analysis', impl: 'builtin', spawnedBySession: key })
    worker.origin = { trigger_type: 'scheduled', spawned_by_episode: 'daily-episode' }
    worker.task.status = 'halted'
    worker.incarnations[0].state = 'exited'
    worker.incarnations[0].ended_at = '2026-09-17T12:00:00.000Z'
    worker.incarnations[0].ended_reason = 'crashed'
    await stack.ledger.upsertWorker(key, worker.worker_id, () => worker)
    const host = stack.dailyReflectionFor(key)
    await host.admit({ schedule_id: 'daily', trigger_id: 'trigger', window_start: '2026-09-16T18:00:00.000Z', window_end: '2026-09-17T18:00:00.000Z',
      target_session: { channel_id: 'admin-web', session_id: 'system-tasks', type: 'private' } }, 'daily-episode')
    expect((await host.finish({ outcome: 'completed', messages: [] }))?.pending_items).toEqual(['failed-analysis'])
    await stack.ledger.upsertWorker(key, worker.worker_id, previous => ({ ...previous!, task: { ...previous!.task,
      status: 'closed', closed: { at: '2026-09-17T13:00:00.000Z', by: 'manager_stop', note: '分析由主控接手' } } }))
    expect((await host.finish({ outcome: 'completed', messages: [] }))?.pending_items).toEqual([])
    await stack.dispose()
  })

  // --- ① 无 I/O 副作用 ---

  it('buildManagerStack 不触发任何子进程探测 / 台账扫描 / 文件系统写读，盘上不留痕迹', async () => {
    const detectSpies = [
      vi.spyOn(BuiltinWorkerAdapter.prototype, 'detect'),
      vi.spyOn(ClaudeCodeAdapter.prototype, 'detect'),
      vi.spyOn(CodexWorkerAdapter.prototype, 'detect'),
    ]
    const scanOrphansSpy = vi.spyOn(BuiltinWorkerAdapter, 'scanOrphans')
    const ledgerSpies = [
      vi.spyOn(LedgerStore.prototype, 'init'),
      vi.spyOn(LedgerStore.prototype, 'listAllWorkers'),
      vi.spyOn(LedgerStore.prototype, 'findWorker'),
    ]
    // 这里曾经还有一组 `vi.spyOn(fs, 'mkdir' | 'readdir' | …)`(fs.promises 上的八个方法),
    // **已删**:它拦不住被测代码。生产侧一律 `import * as fs from 'node:fs/promises'`——ESM
    // 命名空间导入的绑定在模块求值时就固化了,事后 patch `require('fs').promises` 的属性对它
    // 无效;而且那组 spy 也没覆盖 `appendFile` / `fs.watch` / `child_process`,即使拦得住也不
    // 是"零 I/O"的充分条件。留着只会给人虚假安全感。
    //
    // **真正兜住"零 I/O"结论的是下面两条**:
    // (a) 行为口的 spy —— detect / scanOrphans / LedgerStore.{init,listAllWorkers,findWorker}
    //     是这套栈里所有子进程探测与扫盘的**入口**,零调用即没有从这几个口子出去过;
    // (b) 盘上自证 —— `dataRoot` 整棵子树在装配后仍是 ENOENT,任何一次顺手的建目录/写文件
    //     都会留下痕迹。
    // 残留缺口(如实记):对 `dataRoot` **之外**已存在文件的纯读取,这两条都看不见。评审
    // (review-p5-task12.md)按逐个通读 9 个构造函数补上了这一段。

    const stack = buildManagerStack(makeDeps())

    for (const spy of detectSpies) expect(spy).not.toHaveBeenCalled()
    expect(scanOrphansSpy).not.toHaveBeenCalled()
    for (const spy of ledgerSpies) expect(spy).not.toHaveBeenCalled()

    vi.restoreAllMocks()

    // 盘上自证:dataRoot 整棵子树都还不存在。
    await expect(fs.access(dataRoot)).rejects.toMatchObject({ code: 'ENOENT' })

    // 装配结果本身仍然是完整的
    expect(stack.adapters.size).toBe(3)
    expect([...stack.adapters.keys()].sort()).toEqual(['builtin', 'claude-code', 'codex'])
  })

  it('keeps managed Codex selection lazy and unavailable until product qualification', async () => {
    const deps = makeDeps(), rpc = vi.fn(), select = vi.fn(() => rpc)
    Object.defineProperty(deps, 'managedCodexRpc', { get: select })
    const stack = buildManagerStack(deps)
    try {
      expect(select).not.toHaveBeenCalled()
      expect(rpc).not.toHaveBeenCalled()
      await expect(fs.access(dataRoot)).rejects.toMatchObject({ code: 'ENOENT' })
      const codex = stack.adapters.get('codex') as CodexWorkerAdapter
      const carrier = (codex as unknown as { managedSession: ManagedCodexAccess }).managedSession
      expect(carrier?.rpc).toBe(rpc)
      expect(await codex.detect()).toMatchObject({ installed: false, activated: false })
      expect(rpc).not.toHaveBeenCalled()
    } finally { await stack.dispose() }
  })

  it('binds managed Codex to original current task authority under the owned Worker lock', async () => {
    const permissions = (await makePrincipalResolver().resolvePermissions({ channelId: 'wechat', sessionId: 'sess-boot', sessionType: 'private' }))!
    const rpc = vi.fn(), ready = vi.fn(async () => {})
    const resolvePermissions = vi.fn(async () => structuredClone(permissions))
    const stack = buildManagerStack(makeDeps({ managedCodexRpc: rpc, assertExecutionProtectionReady: ready,
      principalResolver: { ...makePrincipalResolver(), resolvePermissions } }))
    try {
      const worker = 'w-22222222-2222-4222-8222-222222222222', incarnation = '11111111-1111-4111-8111-111111111111'
      await fs.mkdir(dataRoot, { mode: 0o700 })
      const key = 'wechat::sess-boot' as ManagerKey, workspace = await stack.workspaces.resolve(worker)
      await stack.ledger.upsertWorker(key, worker, () => ({ worker_id: worker, manager_key: key, workspace_id: 'default',
        task: { id: worker, title: 'original task', status: 'running', created_at: '2026-12-11T00:00:00.000Z' },
        origin: { trigger_type: 'message', creator_friend_id: FRIEND_A.id }, report_to: { channel_id: 'wechat', session_id: 'sess-boot' },
        incarnations: [{ incarnation_id: incarnation, seq: 1, impl: 'codex', state: 'idle', session_ref: 'original-session',
          workspace: workspace.root, started_at: '2026-12-11T00:00:00.000Z' }], updated_at: '2026-12-11T00:00:00.000Z' }))
      const contexts = new WorkerContextStore(join(dataRoot, 'agent', 'workers'))
      await contexts.write(worker, { manager_key: key, creator_friend_id: FRIEND_A.id,
        target_session: { channel_id: 'wechat', session_id: 'sess-boot', type: 'private' }, principal_permissions: structuredClone(permissions) })
      const original = await stack.ledger.findWorker(worker)
      const codex = stack.adapters.get('codex') as CodexWorkerAdapter
      const carrier = (codex as unknown as { managedSession: ManagedCodexAccess }).managedSession
      expect(carrier).toBeDefined()
      const locked = stack.harness as unknown as { withLock<T>(id: string, action: () => Promise<T>): Promise<T> }
      const locks = vi.spyOn(locked, 'withLock')
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([locked.withLock(worker, () => carrier!.verify({ worker_id: worker, incarnation_id: incarnation })),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('managed task verification reacquired its owned lock')), 1000) })])
      } finally { clearTimeout(timer) }
      expect(locks).toHaveBeenCalledTimes(1); expect(ready).toHaveBeenCalled()
      for (const permission of ['shell', 'file_io'] as const) {
        permissions.tool_access[permission] = false
        await expect(carrier!.verify({ worker_id: worker, incarnation_id: incarnation })).rejects.toHaveProperty('code', 'FORBIDDEN')
        permissions.tool_access[permission] = true
      }
      await expect(carrier!.verify({ worker_id: worker, incarnation_id: '33333333-3333-4333-8333-333333333333' }))
        .rejects.toHaveProperty('code', 'FORBIDDEN')
      await expect(carrier!.verify({ worker_id: worker })).rejects.toHaveProperty('code', 'INVALID_PARAMS')
      expect((await contexts.read(worker))?.principal_permissions?.tool_access.shell).toBe(true)
      expect(await stack.ledger.findWorker(worker)).toEqual(original)
      expect(resolvePermissions.mock.calls.length).toBeGreaterThanOrEqual(2)
      expect(rpc).not.toHaveBeenCalled()
    } finally { await stack.dispose() }
  })

  it('capabilityBundle 只在 harness 生命周期中调用，buildManagerStack 保持零 I/O 装配并透传工厂', async () => {
    const capabilityBundle = vi.fn(async () => ({ skills: [], mcp_servers: [] }))
    const stack = buildManagerStack(makeDeps({ capabilityBundle }))
    expect(capabilityBundle).not.toHaveBeenCalled()
    expect((stack.harness as unknown as { deps: HarnessDeps }).deps.capabilityBundle).toBe(capabilityBundle)
  })

  it('dispose 先停止 Registry 计时，再释放三个 adapter；重复调用只执行一次', async () => {
    const stack = buildManagerStack(makeDeps())
    const order: string[] = []
    const registryDispose = vi.spyOn(stack.registry, 'dispose').mockImplementation(() => { order.push('registry') })
    const disposers = [...stack.adapters.values()].map((adapter) => {
      const dispose = vi.fn(async () => { order.push('adapter') })
      ;(adapter as WorkerAdapter & { dispose: () => Promise<void> }).dispose = dispose
      return dispose
    })

    await Promise.all([stack.dispose(), stack.dispose()])

    expect(registryDispose).toHaveBeenCalledTimes(1)
    expect(order[0]).toBe('registry')
    for (const dispose of disposers) expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('一个 adapter dispose 同步失败时仍释放其余 adapter', async () => {
    const stack = buildManagerStack(makeDeps())
    const disposers = [...stack.adapters.values()].map((adapter, index) => {
      const dispose = index === 0
        ? vi.fn(() => { throw new Error('sync dispose failure') })
        : vi.fn(async () => {})
      ;(adapter as WorkerAdapter).dispose = dispose
      return dispose
    })

    await expect(stack.dispose()).rejects.toThrow('Failed to dispose one or more worker adapters')

    for (const dispose of disposers) expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('personal or unverifiable Worker notifications never enter shared history, public events or fail-loud output', async () => {
    const publish = vi.fn(), failure = vi.fn()
    const stack = buildManagerStack({ ...makeDeps(), publishEvent: publish, reportEpisodeFailure: failure })
    const event = { ts: new Date().toISOString(), kind: 'state_changed' as const, worker_id: 'w-personal', seq: 1,
      task_status: 'halted' as const, detail: { text: 'PERSONAL_RESULT_AND_ERROR' } }
    const load = vi.spyOn(stack.requestGuard, 'load').mockResolvedValue({ worker: { origin: { request: { execution_scope: 'request' } } } } as never)
    const route = vi.spyOn(stack.registry, 'routeWorkerEvent'), operation = vi.spyOn(stack.registry, 'routeOperationNotification')
    const callbacks = (stack.harness as any).deps
    expect(await callbacks.onEvent(event)).toEqual({ consumed: false })
    expect(await callbacks.onOperationNotification('wechat::sess-boot', event)).toEqual({ consumed: false })
    load.mockRejectedValue(new Error('CAPABILITY_UNKNOWN: lost request context'))
    expect(await callbacks.onEvent(event)).toEqual({ consumed: false })
    expect(await callbacks.onOperationNotification('wechat::sess-boot', event)).toEqual({ consumed: false })
    expect(route).not.toHaveBeenCalled(); expect(operation).not.toHaveBeenCalled()
    expect(publish).not.toHaveBeenCalled(); expect(failure).not.toHaveBeenCalled()
    await stack.dispose()
  })

  // --- ② 四步接线契约 ---

  it('四步接线契约成立：三个 adapter 都拿到同一个 harness.handleStateChange，回调能落账；harness 看得到构造后才 set 进 Map 的 adapter', async () => {
    const stack = buildManagerStack(makeDeps())

    // step 3：构造 adapter 时传的就是 harness 那个绑定好 this 的箭头函数字段本身
    for (const impl of ['builtin', 'claude-code', 'codex'] as const) {
      expect(capturedOnStateChange(stack.adapters.get(impl)), `${impl} 的 onStateChange`).toBe(
        stack.harness.handleStateChange,
      )
    }

    // step 1/2/4：走 adapter 手里那份回调引用，验证 harness 真的收到了并落账
    const managerKey = 'wechat::sess-boot' as ManagerKey
    await stack.ledger.upsertWorker(managerKey, 'w-builtin-1', () =>
      makeLedgerWorker({ workerId: 'w-builtin-1', impl: 'builtin', spawnedBySession: 'wechat::sess-boot' as ManagerKey }),
    )

    // onEvent 出口把 harness 事件路由给监护 manager，是 fire-and-forget：这里把返回的
    // promise 捞出来，既顺带验证接线，也保证用例收尾前把它们 await 干净（否则会漏进
    // afterEach 的清理，和 rm 打架）。
    const routeSpy = vi.spyOn(stack.registry, 'routeWorkerEvent')

    const onStateChange = capturedOnStateChange(stack.adapters.get('builtin'))
    expect(onStateChange).toBeDefined()
    // report.endReason='completed' 复刻真实 adapter:transitionExited 的 ended_reason 是必填形参,
    // 化身自然结束(非 kill)时三个实现给的都是 'completed'。
    onStateChange!({ worker_id: 'w-builtin-1', seq: 1, impl: 'builtin', session_ref: 'w-builtin-1-ref' }, 'exited', { endReason: 'completed' })

    await waitUntil(async () => (await stack.ledger.findWorker('w-builtin-1'))?.worker.task.status === 'halted')
    const after = await stack.ledger.findWorker('w-builtin-1')
    expect(after?.worker.incarnations[0].state).toBe('exited')

    // step 4 的另一面：harness 按需从同一个底层 Map 取 adapter——codex 是构造 harness 之后才
    // set 进去的，能命中它自己的 capabilities().fork===false 分支并包装成同步建立错误，
    // 就证明 Map 引用是共享的（若没共享，错误原因会是 no adapter registered）。
    await stack.ledger.upsertWorker(managerKey, 'w-codex-1', () =>
      makeLedgerWorker({ workerId: 'w-codex-1', impl: 'codex', spawnedBySession: 'wechat::sess-boot' as ManagerKey }),
    )
    await expect(stack.harness.queryWorker('w-codex-1', '进展如何？')).rejects.toMatchObject({
      name: 'QueryEstablishmentError',
      reason_code: 'fork_capability_unavailable',
      certainty: 'not_started',
    } satisfies Partial<QueryEstablishmentError>)

    // 普通 onEvent → registry.routeWorkerEvent 确实接上了。query_failed 是 operation audit，
    // 由 receipt 通知器另路可靠投递，不再走普通 fire-and-forget 事件口。
    await waitUntil(() => routeSpy.mock.calls.length >= 1)
    expect(routeSpy.mock.calls.map(([e]) => e.kind)).toEqual(['state_changed'])
    await Promise.allSettled(routeSpy.mock.results.map((r) => r.value as Promise<unknown>))
  })

  it('关闭期间 worker crashed 仍落账为 halted(crashed)，但不再路由 Manager episode', async () => {
    const stack = buildManagerStack(makeDeps({ isClosing: () => true }))
    const managerKey = 'wechat::sess-closing' as ManagerKey
    await stack.ledger.upsertWorker(managerKey, 'w-closing', () =>
      makeLedgerWorker({ workerId: 'w-closing', impl: 'builtin', spawnedBySession: managerKey }),
    )
    const routeSpy = vi.spyOn(stack.registry, 'routeWorkerEvent')
    const onStateChange = capturedOnStateChange(stack.adapters.get('builtin'))

    onStateChange?.(
      { worker_id: 'w-closing', seq: 1, impl: 'builtin', session_ref: 'w-closing-ref' },
      'exited',
      { endReason: 'crashed' },
    )

    await waitUntil(async () => (await stack.ledger.findWorker('w-closing'))?.worker.task.status === 'halted')
    expect(routeSpy).not.toHaveBeenCalled()
  })

  // --- ③ query_worker 建立错误同步返回 ---

  it('known-ID authorization happens before query receipt creation: an unknown worker returns an error and no async wake is injected', async () => {
    let triggered = false
    const managerLLM: LLMAdapter = {
      async *stream(params: LLMStreamParams) {
        if (!params.tools.some(tool => tool.name === 'query_worker')) {
          yield* chunksFromContent([{ type: 'tool_use', id: 'load-worker', name: 'load_tool_family', input: { family: 'worker' } }], 'tool_use')
          return
        }
        if (!triggered) {
          triggered = true
          // 从真实 LLMStreamParams.tools 里取生产链路上真正会喂给 LLM 的那个 query_worker
          const queryWorkerTool = params.tools.find((t) => t.name === 'query_worker')
          expect(queryWorkerTool).toBeDefined()
          const result = await queryWorkerTool!.call({ worker_id: 'w-not-in-ledger', question: '进展如何？' }, {} as never)
          // Authorization completes before a query receipt or fork can begin.
          expect(result.isError).toBe(true)
        }
        yield* chunksFromContent([{ type: 'text', text: '收到' }], 'end_turn', { inputTokens: 10, outputTokens: 5 })
      },
      updateConfig: () => {},
    }

    const stack = buildManagerStack(makeDeps({ managerAdapter: () => managerLLM }))
    const key = 'wechat::sess-boot' as ManagerKey
    const loop = stack.registry.getOrCreate(key)
    const enqueueSpy = vi.spyOn(loop, 'enqueueDuringEpisode')

    const result = await stack.registry.routeHumanMessages('wechat', 'sess-boot', [makeChannelMessage('侧问一下 worker')])

    expect(result.outcome).toBe('completed')
    expect(enqueueSpy).not.toHaveBeenCalled()
  })

  it('ManagerKey 的完整归属目标进入 send_message repair，当前会话缺 channel_id 时零探测补全', async () => {
    const rpcCall = vi.fn(async (_port: number, method: string, params: Record<string, unknown>) => {
      if (method === 'get_capabilities') return {}
      if (method === 'send_message') {
        return { platform_message_id: 'pm-self', sent_at: '2026-09-04T00:00:00.000Z' }
      }
      throw new Error(`不应探测 ${method}`)
    })
    let invoked = false
    const stack = buildManagerStack(makeDeps({
      managerAdapter: () => ({
        async *stream(params: LLMStreamParams) {
          if (!invoked) {
            invoked = true
            const send = params.tools.find((tool) => tool.name === 'send_message')!
            const repaired = await send.repairInput!({
              session_id: 'sess-boot',
              content: '当前会话回复',
              post_send_action: 'none',
            })
            expect(repaired).toEqual({
              channel_id: 'wechat',
              session_id: 'sess-boot',
              content: '当前会话回复',
              post_send_action: 'none',
            })
            const result = await send.call(repaired, {} as never)
            expect(result.isError).toBe(false)
          }
          yield* chunksFromContent([], 'end_turn', { inputTokens: 10, outputTokens: 5 })
        },
        updateConfig: () => {},
      }),
      messagingDeps: {
        ...makeMessagingDeps(),
        rpcClient: { call: rpcCall } as never,
      },
    }))

    await stack.registry.routeHumanMessages('wechat', 'sess-boot', [makeChannelMessage('回复我')])

    expect(rpcCall.mock.calls.map((call) => call[1])).toEqual(['get_capabilities', 'send_message'])
  })

  it('跨 episode 先从 list_sessions 登记来源，后续 send_message 只查当前 Loop 本地索引', async () => {
    const rpcCall = vi.fn(async (port: number, method: string) => {
      if (method === 'get_capabilities') return {}
      if (method === 'get_sessions') {
        expect(port).toBe(19010)
        return {
          items: [{ id: 'other-session', channel_id: 'telegram', type: 'private' }],
          pagination: { page: 1, page_size: 20, total_items: 1, total_pages: 1 },
        }
      }
      if (method === 'send_message') {
        if (port === 19009) return { platform_message_id: 'pm-current', sent_at: '2026-09-05T00:00:00.000Z' }
        expect(port).toBe(19010)
        return { platform_message_id: 'pm-other', sent_at: '2026-09-05T00:00:00.000Z' }
      }
      throw new Error(`不应扫描或探测 ${method}`)
    })
    const stack = buildManagerStack(makeDeps({
      managerAdapter: () => ({
        async *stream(params: LLMStreamParams) {
          const text = JSON.stringify(params.messages)
          if (text.includes('再发送')) {
            const send = params.tools.find((tool) => tool.name === 'send_message')!
            const repaired = await send.repairInput!({
              session_id: 'other-session',
              content: 'x',
              post_send_action: 'none',
            })
            expect(repaired).toEqual({
              channel_id: 'telegram',
              session_id: 'other-session',
              content: 'x',
              post_send_action: 'none',
            })
            const result = await send.call(repaired, {} as never)
            expect(result.isError).toBe(false)
            const ack = await send.call({ channel_id: 'wechat', session_id: 'sess-boot', content: '收到', post_send_action: 'none' }, {} as never)
            expect(ack.isError).toBe(false)
          } else if (text.includes('先列出会话')) {
            if (!params.tools.some(tool => tool.name === 'list_sessions')) {
              yield* chunksFromContent([{ type: 'tool_use', id: 'load-messaging', name: 'load_tool_family', input: { family: 'messaging' } }], 'tool_use')
              return
            }
            const list = params.tools.find((tool) => tool.name === 'list_sessions')!
            const result = await list.call({ channel_id: 'telegram' }, {} as never)
            expect(result.isError).toBe(false)
            const send = params.tools.find((tool) => tool.name === 'send_message')!
            const ack = await send.call({ channel_id: 'wechat', session_id: 'sess-boot', content: '收到', post_send_action: 'none' }, {} as never)
            expect(ack.isError).toBe(false)
          }
          yield* chunksFromContent([], 'end_turn', { inputTokens: 10, outputTokens: 5 })
        },
        updateConfig: () => {},
      }),
      messagingDeps: {
        ...makeMessagingDeps(),
        rpcClient: { call: rpcCall } as never,
        resolveChannelPort: async (channelId: string) => channelId === 'telegram' ? 19010 : 19009,
      },
    }))

    await stack.registry.routeHumanMessages('wechat', 'sess-boot', [makeChannelMessage('先列出会话')])
    await stack.registry.routeHumanMessages('wechat', 'sess-boot', [makeChannelMessage('再发送')])

    expect(rpcCall.mock.calls.map((call) => call[1])).toEqual([
      'get_sessions', 'get_capabilities', 'send_message',
      'get_capabilities', 'send_message', 'get_capabilities', 'send_message',
    ])
  })

  it('Session 归属索引按 Manager 隔离，不从其他 Manager 的观察补全', async () => {
    const rpcCall = vi.fn(async (port: number, method: string) => {
      if (method === 'get_sessions') {
        expect(port).toBe(19010)
        return {
          items: [{ id: 'shared-session', channel_id: 'telegram', type: 'private' }],
          pagination: { page: 1, page_size: 20, total_items: 1, total_pages: 1 },
        }
      }
      throw new Error(`unexpected ${method}`)
    })
    const seenKeys = new Set<string>()
    const stack = buildManagerStack(makeDeps({
      managerAdapter: () => ({
        async *stream(params: LLMStreamParams) {
          const key = JSON.stringify(params.messages).includes('登记目标会话') ? 'source' : 'other'
          if (key === 'source' && !params.tools.some(tool => tool.name === 'list_sessions')) {
            yield* chunksFromContent([{ type: 'tool_use', id: 'load-messaging', name: 'load_tool_family', input: { family: 'messaging' } }], 'tool_use')
            return
          }
          if (!seenKeys.has(key)) {
            seenKeys.add(key)
            if (key === 'source') {
              const list = params.tools.find((tool) => tool.name === 'list_sessions')!
              await list.call({ channel_id: 'telegram' }, {} as never)
            } else {
              const send = params.tools.find((tool) => tool.name === 'send_message')!
              const input = { session_id: 'shared-session', content: 'x' }
              await expect(send.repairInput!(input)).resolves.toBe(input)
            }
          }
          yield* chunksFromContent([], 'end_turn', { inputTokens: 10, outputTokens: 5 })
        },
        updateConfig: () => {},
      }),
      messagingDeps: {
        ...makeMessagingDeps(),
        rpcClient: { call: rpcCall } as never,
        resolveChannelPort: async (channelId: string) => channelId === 'telegram' ? 19010 : 19009,
      },
    }))

    await stack.registry.routeHumanMessages('wechat', 'sess-source', [makeChannelMessage('登记目标会话')])
    await stack.registry.routeHumanMessages('wechat', 'sess-other', [makeChannelMessage('尝试使用目标')])

    expect(rpcCall.mock.calls.map((call) => call[1])).toEqual(['get_sessions'])
  })

  // --- ④ 空台账对账 ---


  // --- ⑤ 发起人身份 → 记忆可见范围（P7 J Task 2） ---

  /**
   * 这一组钉的是**语义**，不是接线：让真实 manager 工具面上的 `search_memory` 真的跑一次，
   * 看落到 memory 模块的那次 RPC 里，可见范围到底是谁的。
   *
   * 变异验证（已实跑）：
   *   - `memoryContextFor` 忽略解析结果、恒返回 `{visibility:'public', scopes:[]}`
   *     → 两条用例都挂（`min_visibility` 变 public、`accessible_scopes` 消失）；
   *   - `applyGroupScopeFallback` 去掉群聊空 scopes 收敛 → 第二条挂（群聊读得到全部内容）。
   */
  /** 只调一次 search_memory 就收工的 manager 脚本。 */
  function searchMemoryScript(): LLMAdapter {
    let done = false
    return {
      async *stream(params: LLMStreamParams) {
        if (!params.tools.some(tool => tool.name === 'mcp__crab-memory__search_memory')) {
          const last = params.messages.at(-1)
          if (last && 'toolResults' in last) yield* chunksFromContent([], 'end_turn')
          else yield* chunksFromContent([{ type: 'tool_use', id: `load-memory-${params.messages.length}`, name: 'load_tool_family', input: { family: 'memory' } }], 'tool_use')
          return
        }
        if (!done) {
          done = true
          const tool = params.tools.find((t) => t.name === 'mcp__crab-memory__search_memory')
          expect(tool, 'manager 工具面里应当有 crab-memory 的 search_memory').toBeDefined()
          await tool!.call({ query: '上次说的那件事', level: 'short_term', limit: 5 }, {} as never)
        }
        yield* chunksFromContent([{ type: 'text', text: '好的' }], 'end_turn', { inputTokens: 10, outputTokens: 5 })
      },
      updateConfig: () => {},
    }
  }

  function makeStackWithPrincipal(p: {
    memoryScopes: string[]
    sessionType: 'private' | 'group'
  }): { stack: ReturnType<typeof buildManagerStack>; memoryCalls: Array<{ method: string; params: Record<string, unknown> }> } {
    const memoryCalls: Array<{ method: string; params: Record<string, unknown> }> = []
    const stack = buildManagerStack(
      makeDeps({
        managerAdapter: () => searchMemoryScript(),
        principalResolver: {
          ...makePrincipalResolver(),
          getFriend: async id => ({ ...FRIEND_A, id }),
          resolvePermissions: async () => ({
            tool_access: {
              memory: true, messaging: true, task: true, mcp_skill: true,
              file_io: true, browser: true, shell: true, remote_exec: false, desktop: false,
            },
            cli_access: Object.fromEntries(CLI_DOMAINS.map((d) => [d, d === 'schedule' ? 'write' : 'none'])) as never,
            storage: null,
            memory_scopes: p.memoryScopes,
          }),
        },
        memoryServerFor: (ctx) =>
          createCrabMemoryServer(
            {
              rpcClient: {
                callSensitive: async (_port: number, method: string, params: Record<string, unknown>) => {
                  memoryCalls.push({ method, params })
                  return { results: [] }
                },
              } as never,
              moduleId: 'manager-bootstrap-test',
              getMemoryPort: async () => 19100,
            },
            ctx,
          ),
      }),
    )
    return { stack, memoryCalls }
  }

  it('这个 friend 的 memory_scopes 真的决定了 manager 读记忆时看得到什么', async () => {
    const { stack, memoryCalls } = makeStackWithPrincipal({ memoryScopes: ['team-x'], sessionType: 'private' })

    await stack.registry.routeHumanMessages('wechat', 'sess-boot', [makeChannelMessage('查一下上次那件事')], FRIEND_A)

    const search = memoryCalls.find((c) => c.method === 'search_short_term')
    expect(search, '真实工具面上的 search_memory 应当打到 memory 模块').toBeDefined()
    // 可见范围就是这个 friend 的 scopes，不是"全公开"
    expect(search!.params.accessible_scopes).toEqual(['team-x'])
    expect(search!.params.access_context).toMatchObject({ actor_kind: 'conversation', memory_enabled: true })
  })

  it('群聊里 friend 没配 scopes → 可见范围收敛到本群，读不到别的群的内容', async () => {
    const { stack, memoryCalls } = makeStackWithPrincipal({ memoryScopes: [], sessionType: 'group' })

    await stack.registry.routeHumanMessages('wechat', 'sess-boot', [groupMessage('查一下')], FRIEND_A)

    const search = memoryCalls.find((c) => c.method === 'search_short_term')
    expect(search!.params.accessible_scopes).toEqual(['sess-boot'])
  })
  it('scheduled Memory uses the current creator, independent of a cached human principal at the same target', async () => {
    const { stack, memoryCalls } = makeStackWithPrincipal({ memoryScopes: ['team-x'], sessionType: 'private' })
    try {
      await stack.registry.routeHumanMessages('wechat', 'sess-boot', [makeChannelMessage('建立缓存')], FRIEND_A)
      memoryCalls.length = 0
      await stack.registry.routeSchedule({ scheduleId: 'memory-schedule', triggerId: 'memory-trigger', scheduleName: 'memory',
        title: 'memory', description: '查记忆', creatorFriendId: 'scheduled-friend',
        targetSession: { channel_id: 'wechat', session_id: 'sess-boot', type: 'private' } })
      const search = memoryCalls.find(call => call.method === 'search_short_term')!
      expect(search.params.access_context).toEqual({ actor_kind: 'conversation', memory_enabled: true,
        scene: { type: 'friend', friend_id: 'scheduled-friend' } })
    } finally { await stack.dispose() }
  })

  it('权限解析失败时不能调用 Memory 入口', async () => {
    const memoryCalls: Array<{ method: string; params: Record<string, unknown> }> = []
    const stack = buildManagerStack(
      makeDeps({
        managerAdapter: () => searchMemoryScript(),
        principalResolver: { ...makePrincipalResolver(), resolvePermissions: async () => null },
        memoryServerFor: (ctx) =>
          createCrabMemoryServer(
            {
              rpcClient: {
                callSensitive: async (_p: number, method: string, params: Record<string, unknown>) => {
                  memoryCalls.push({ method, params })
                  return { results: [] }
                },
              } as never,
              moduleId: 'manager-bootstrap-test',
              getMemoryPort: async () => 19100,
            },
            ctx,
          ),
      }),
    )

    // 已知私聊类型但没有权限结果，仍不能退到 public。
    await stack.registry.routeHumanMessages('wechat', 'sess-boot', [makeChannelMessage('hi')])

    expect(memoryCalls).toEqual([])
  })

  it('内置每日反思获得最小主体：Memory 与摘要投递不再被判缺少授权', async () => {
    const memoryCalls: Array<{ method: string; params: Record<string, unknown> }> = []
    const results: Array<{ name: string; output: string; isError?: boolean }> = []
    let ran = false
    const adapter: LLMAdapter = {
      async *stream(params) {
        if (!ran) {
          ran = true
          const list = params.tools.find(tool => tool.name === 'mcp__crab-memory__list_entries')
          expect(list, 'daily 工具面应包含 Memory list_entries').toBeDefined()
          const listResult = await list!.call({ status: 'confirmed', limit: 5 }, {} as never)
          results.push({ name: list!.name, output: listResult.output, isError: listResult.isError })

          const summary = params.tools.find(tool => tool.name === 'send_daily_reflection_summary')
          expect(summary, 'daily 工具面应包含固定摘要投递').toBeDefined()
          const summaryResult = await summary!.call({ content: '每日反思完成' }, {} as never)
          results.push({ name: summary!.name, output: summaryResult.output, isError: summaryResult.isError })
        }
        yield* chunksFromContent([{ type: 'text', text: '完成' }], 'end_turn', { inputTokens: 10, outputTokens: 5 })
      },
      updateConfig: () => {},
    }
    const stack = buildManagerStack(makeDeps({
      managerAdapter: () => adapter,
      memoryServerFor: (ctx) => createCrabMemoryServer(
        {
          rpcClient: {
            callSensitive: async (_port: number, method: string, params: Record<string, unknown>) => {
              memoryCalls.push({ method, params })
              return { results: [] }
            },
          } as never,
          moduleId: 'manager-bootstrap-test',
          getMemoryPort: async () => 19100,
        },
        ctx,
      ),
    }))

    try {
      await stack.registry.routeSchedule({
        scheduleId: 'daily', triggerId: 'trigger', scheduleName: 'daily',
        title: 'daily', description: 'review', isBuiltin: true, taskType: 'daily_reflection',
        targetSession: { channel_id: 'admin-web', session_id: 'system-tasks', type: 'private' },
        reflectionWindow: { window_start: '2026-09-21T00:00:00.000Z', window_end: '2026-09-22T00:00:00.000Z' },
      })

      const list = memoryCalls.find(call => call.method === 'list_entries')
      expect(list, 'daily 的 Memory 调用应真正到达 memory 模块').toBeDefined()
      expect(list!.params.access_context).toMatchObject({ actor_kind: 'builtin_reflection', memory_enabled: true })
      expect(results.find(result => result.name === 'mcp__crab-memory__list_entries')).toMatchObject({ isError: false })
      expect(results.find(result => result.name === 'send_daily_reflection_summary')).toMatchObject({ isError: false })
    } finally { await stack.dispose() }
  })

  it('内置图谱重建获得最小主体：三项 Memory 工具可用', async () => {
    const memoryCalls: Array<{ method: string; params: Record<string, unknown> }> = []
    const results: Array<{ name: string; output: string; isError?: boolean }> = []
    let ran = false
    const adapter: LLMAdapter = {
      async *stream(params) {
        if (!ran) {
          ran = true
          const list = params.tools.find(tool => tool.name === 'mcp__crab-memory__list_entries')
          expect(list, 'graph 工具面应包含 Memory list_entries').toBeDefined()
          const result = await list!.call({ status: 'confirmed', limit: 5 }, {} as never)
          results.push({ name: list!.name, output: result.output, isError: result.isError })
        }
        yield* chunksFromContent([{ type: 'text', text: '完成' }], 'end_turn', { inputTokens: 10, outputTokens: 5 })
      },
      updateConfig: () => {},
    }
    const stack = buildManagerStack(makeDeps({
      managerAdapter: () => adapter,
      memoryServerFor: (ctx) => createCrabMemoryServer(
        {
          rpcClient: {
            callSensitive: async (_port: number, method: string, params: Record<string, unknown>) => {
              memoryCalls.push({ method, params })
              return { results: [] }
            },
          } as never,
          moduleId: 'manager-bootstrap-test',
          getMemoryPort: async () => 19100,
        },
        ctx,
      ),
    }))

    try {
      await stack.registry.routeSchedule({
        scheduleId: 'memory-graph-rebuild', triggerId: 'trigger', scheduleName: '重建长期记忆图谱',
        title: '重建长期记忆图谱', description: 'link memory', isBuiltin: true,
        targetSession: { channel_id: 'admin-web', session_id: 'system-tasks', type: 'private' },
      })

      const list = memoryCalls.find(call => call.method === 'list_entries')
      expect(list, 'graph 的 Memory 调用应真正到达 memory 模块').toBeDefined()
      expect(list!.params.access_context).toMatchObject({ actor_kind: 'builtin_graph_rebuild', memory_enabled: true })
      expect(results.find(result => result.name === 'mcp__crab-memory__list_entries')).toMatchObject({ isError: false })
    } finally { await stack.dispose() }
  })

  it('独立任务板系统更新复用已有 Manager 的 Memory scope', async () => {
    const memoryCalls: Array<{ method: string; params: Record<string, unknown> }> = []
    const adapter: LLMAdapter = {
      async *stream(params) {
        if (JSON.stringify(params.messages).includes('管理员已更新任务板')) {
          if (!params.tools.some(tool => tool.name === 'mcp__crab-memory__search_memory')) {
            yield* chunksFromContent([{ type: 'tool_use', id: 'load-memory', name: 'load_tool_family', input: { family: 'memory' } }], 'tool_use')
            return
          }
          const tool = params.tools.find((candidate) => candidate.name === 'mcp__crab-memory__search_memory')
          expect(tool, '任务板系统更新应保留 Memory 工具').toBeDefined()
          await tool!.call({ query: '当前偏好', level: 'short_term', limit: 5 }, {} as never)
        }
        yield* chunksFromContent([{ type: 'text', text: '已处理' }], 'end_turn', { inputTokens: 10, outputTokens: 5 })
      },
      updateConfig: () => {},
    }
    const stack = buildManagerStack(makeDeps({
      managerAdapter: () => adapter,
      principalResolver: {
        ...makePrincipalResolver(),
        resolvePermissions: async () => ({
          tool_access: { memory: true, messaging: true, task: true, mcp_skill: true, file_io: true, browser: true, shell: true, remote_exec: false, desktop: false },
          cli_access: Object.fromEntries(CLI_DOMAINS.map((domain) => [domain, 'none'])) as never,
          storage: null,
          memory_scopes: ['human-private-scope'],
        }),
      },
      memoryServerFor: (ctx) => createCrabMemoryServer(
        {
          rpcClient: {
            callSensitive: async (_port: number, method: string, params: Record<string, unknown>) => {
              memoryCalls.push({ method, params })
              return { results: [] }
            },
          } as never,
          moduleId: 'manager-bootstrap-test',
          getMemoryPort: async () => 19100,
        },
        ctx,
      ),
    }))

    await stack.registry.routeHumanMessages('wechat', 'sess-boot', [makeChannelMessage('先建立会话权限')], FRIEND_A)
    await stack.registry.routeWorkboardAdminUpdate({
      key: 'wechat::sess-boot' as ManagerKey,
      noticeRevision: 1,
    })

    const search = memoryCalls.find((call) => call.method === 'search_short_term')
    expect(search!.params.access_context).toMatchObject({ actor_kind: 'conversation', memory_enabled: true })
    expect(search!.params.accessible_scopes).toEqual(['human-private-scope'])
  })

  it('独立任务板系统更新用已有 Manager 主体授权项目文档', async () => {
    const projectRoot = join(tmpRoot, 'workboard-project')
    await fs.mkdir(projectRoot, { recursive: true })
    await fs.writeFile(join(projectRoot, 'README.md'), '# 项目文档\n')
    const principalPermissions: ResolvedPermissions = {
      tool_access: {
        memory: false, messaging: false, task: false, mcp_skill: false, file_io: true,
        browser: false, shell: false, remote_exec: false, desktop: false,
      },
      cli_access: Object.fromEntries(CLI_DOMAINS.map((domain) => [domain, 'none'])) as never,
      storage: { workspace_path: projectRoot, access: 'readwrite' },
      memory_scopes: ['project-scope'],
    }
    let inspected: { isError: boolean; output: string } | undefined
    const adapter: LLMAdapter = {
      async *stream(params) {
        if (JSON.stringify(params.messages).includes('管理员已更新任务板')) {
          const inspect = params.tools.find((tool) => tool.name === 'inspect_project_docs')
          expect(inspect).toBeDefined()
          inspected = await inspect!.call({ project_root: projectRoot, operation: 'read', path: 'README.md' }, {} as never)
        }
        yield* chunksFromContent([{ type: 'text', text: '已处理' }], 'end_turn', { inputTokens: 10, outputTokens: 5 })
      },
      updateConfig: () => {},
    }
    const stack = buildManagerStack(makeDeps({
      managerAdapter: () => adapter,
      principalResolver: {
        ...makePrincipalResolver(),
        resolvePermissions: async () => principalPermissions,
      },
    }))

    await stack.registry.routeHumanMessages('wechat', 'sess-boot', [makeChannelMessage('先建立主体')], FRIEND_A)
    await stack.registry.routeWorkboardAdminUpdate({ key: 'wechat::sess-boot' as ManagerKey, noticeRevision: 1 })

    expect(inspected).toMatchObject({ isError: false })
    expect(inspected?.output).toContain('README.md')
  })

  it('独立任务板系统更新派出的 Worker 保留既有主体归因和权限', async () => {
    const principalPermissions: ResolvedPermissions = {
      tool_access: {
        memory: false, messaging: false, task: true, mcp_skill: false, file_io: false,
        browser: false, shell: false, remote_exec: false, desktop: false,
      },
      cli_access: Object.fromEntries(CLI_DOMAINS.map((domain) => [domain, 'none'])) as never,
      storage: null,
      memory_scopes: ['worker-scope'],
    }
    let adapter: LLMAdapter = silentManager()
    const stack = buildManagerStack(makeDeps({
      managerAdapter: () => adapter,
      principalResolver: {
        ...makePrincipalResolver(),
        resolvePermissions: async () => principalPermissions,
      },
    }))

    await stack.registry.routeHumanMessages('wechat', 'sess-boot', [makeChannelMessage('先建立主体')], FRIEND_A)
    adapter = spawnOnce()
    await stack.registry.routeWorkboardAdminUpdate({ key: 'wechat::sess-boot' as ManagerKey, noticeRevision: 1 })
    await settle()

    const [spawned] = await stack.ledger.listAllWorkers()
    expect(spawned?.worker.origin).toMatchObject({ trigger_type: 'system', creator_friend_id: FRIEND_A.id })
    const context = JSON.parse(await fs.readFile(join(dataRoot, 'agent', 'workers', spawned!.worker.worker_id, 'context.json'), 'utf8'))
    expect(context.principal_permissions).toEqual(principalPermissions)
  })

  it('任务板空闲自省沿用已有主体的项目文档权限，派出 Worker 记为 system 来源', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-07T00:00:00.000Z'))
    try {
      const projectRoot = join(tmpRoot, 'idle-review-project')
      await fs.mkdir(projectRoot, { recursive: true })
      await fs.writeFile(join(projectRoot, 'README.md'), '# 自省项目\n')
      const principalPermissions: ResolvedPermissions = {
        tool_access: {
          memory: false, messaging: false, task: true, mcp_skill: false, file_io: true,
          browser: false, shell: false, remote_exec: false, desktop: false,
        },
        cli_access: Object.fromEntries(CLI_DOMAINS.map((domain) => [domain, 'none'])) as never,
        storage: { workspace_path: projectRoot, access: 'readwrite' },
        memory_scopes: ['idle-review-scope'],
      }
      let inspected: { isError: boolean; output: string } | undefined
      const stack = buildManagerStack(makeDeps({
        managerAdapter: () => ({
          async *stream(params: LLMStreamParams) {
            if (JSON.stringify(params.messages).includes('任务板中至少有一项尚未收口的工作已一小时没有更新')) {
              const byName = new Map(params.tools.map((tool) => [tool.name, tool]))
              inspected = await byName.get('inspect_project_docs')!.call({
                project_root: projectRoot,
                operation: 'read',
                path: 'README.md',
              }, {} as never)
              await byName.get('spawn_worker')!.call({ title: '核查自省任务', prompt: '核查项目现状' }, {} as never)
            }
            yield* chunksFromContent([], 'end_turn', { inputTokens: 10, outputTokens: 5 })
          },
          updateConfig: () => {},
        }),
        principalResolver: {
          ...makePrincipalResolver(),
          resolvePermissions: async () => principalPermissions,
        },
      }))
      const key = 'wechat::sess-boot' as ManagerKey
      await stack.workboard.createObjective(key, {
        title: '验证空闲自省权限',
        completion_criteria: ['自省可查项目文档并正确派发 Worker'],
      })

      await stack.registry.routeHumanMessages('wechat', 'sess-boot', [makeChannelMessage('先建立主体')], FRIEND_A)
      await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0))
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
      await vi.waitFor(() => expect(inspected).toBeDefined())
      await vi.waitFor(() => expect(stack.registry.isExecuting(key)).toBe(false))

      expect(inspected).toMatchObject({ isError: false })
      expect(inspected?.output).toContain('# 自省项目')
      const [spawned] = await stack.ledger.listAllWorkers()
      expect(spawned?.worker.origin).toMatchObject({ trigger_type: 'system', creator_friend_id: FRIEND_A.id })
      const context = JSON.parse(await fs.readFile(
        join(dataRoot, 'agent', 'workers', spawned!.worker.worker_id, 'context.json'),
        'utf8',
      ))
      expect(context.principal_permissions).toEqual(principalPermissions)
      await stack.dispose()
      await vi.waitFor(() => expect(stack.registry.isExecuting(key)).toBe(false))
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })


  // --- ⑥ 发起人身份 → origin.creator_friend_id（P7 J Task 2） ---

  /** 只在第一次 stream 时调一次 spawn_worker，之后一律沉默（后续唤醒不会再派活）。 */
  function spawnOnce(): LLMAdapter {
    let done = false
    return {
      async *stream(params: LLMStreamParams) {
        if (!done) {
          done = true
          const tool = params.tools.find((t) => t.name === 'spawn_worker')
          expect(tool).toBeDefined()
          await tool!.call({ title: '去查一下', prompt: '查资料' }, {} as never)
        }
        yield* chunksFromContent([{ type: 'text', text: '好' }], 'end_turn', { inputTokens: 10, outputTokens: 5 })
      },
      updateConfig: () => {},
    }
  }

  function silentManager(): LLMAdapter {
    return {
      async *stream() {
        yield* chunksFromContent([{ type: 'text', text: '好' }], 'end_turn', { inputTokens: 10, outputTokens: 5 })
      },
      updateConfig: () => {},
    }
  }

  /** 让 spawn 失败后的 fire-and-forget 台账写入落定，避免与 afterEach 的 rm 抢。 */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 80))

  it('人类消息派出的 worker，origin.creator_friend_id 记的是**本批消息的发言者**', async () => {
    const script: LLMAdapter = spawnOnce()
    const stack = buildManagerStack(makeDeps({ managerAdapter: () => script }))

    await stack.registry.routeHumanMessages('wechat', 'sess-boot', [makeChannelMessage('帮我查个东西')], FRIEND_A)
    await settle()

    const all = await stack.ledger.listAllWorkers()
    expect(all).toHaveLength(1)
    // J 的硬验收：worker 以谁的名义执行，决定它的权限模板（§8.2）。
    expect(all[0].worker.origin.creator_friend_id).toBe('f-a')
    expect(all[0].worker.origin.trigger_type).toBe('message')
    expect(all[0].worker.manager_key).toBe('wechat::sess-boot')
    expect(all[0].managerKey).toBe('wechat::sess-boot')
  })

  it.each([false, true])('私聊 Worker 事件新建执行器沿用 session 当前身份（重启=%s）', async (restart) => {
    let script: LLMAdapter = silentManager()
    let allowTask = true
    const permissions = (): ResolvedPermissions => ({
      tool_access: {
        memory: false, messaging: false, task: allowTask, mcp_skill: false, file_io: false,
        browser: false, shell: false, remote_exec: false, desktop: false,
      },
      cli_access: Object.fromEntries(CLI_DOMAINS.map(domain => [domain, 'none'])) as never,
      storage: null,
      memory_scopes: ['session-scope'],
    })
    const issueCredential = vi.fn(async (context) => {
      if (!context.creator_friend_id) throw new Error('Private Agent execution has no trusted creator')
      return { token: 'test-worker-token', expires_at: '2099-01-01T00:00:00.000Z' }
    })
    const spawn = vi.spyOn(BuiltinWorkerAdapter.prototype, 'spawn').mockImplementation(async spec => ({
      worker_id: spec.worker_id, incarnation_id: spec.incarnation_id, impl: 'builtin',
      session_ref: 'test-session', seq: 1,
    }))
    const deps = makeDeps({
      managerAdapter: () => script,
      issueAgentCliCredential: issueCredential,
      principalResolver: {
        ...makePrincipalResolver(),
        resolvePermissions: async () => permissions(),
        getFriend: async () => FRIEND_A,
      },
    })
    let stack = buildManagerStack(deps)
    await stack.principals.init()
    const key = 'wechat::sess-boot' as ManagerKey
    await stack.registry.routeHumanMessages('wechat', 'sess-boot', [makeChannelMessage('继续任务')], FRIEND_A)
    await stack.ledger.upsertWorker(key, 'w-seeded', () =>
      makeLedgerWorker({ workerId: 'w-seeded', impl: 'builtin', spawnedBySession: key }),
    )
    if (restart) {
      await stack.dispose()
      stack = buildManagerStack(deps)
      await stack.principals.init()
    }
    try {
      script = spawnOnce()
      await stack.registry.routeWorkerEvent({ ts: new Date().toISOString(), kind: 'state_changed', worker_id: 'w-seeded', seq: 1 })
      await settle()
      const spawned = (await stack.ledger.listAllWorkers()).filter(w => w.worker.worker_id !== 'w-seeded')
      expect(spawned).toHaveLength(1)
      expect(spawned[0].worker.origin.creator_friend_id).toBe(FRIEND_A.id)
      expect(spawned[0].managerKey).toBe(key)
      const context = JSON.parse(await fs.readFile(join(dataRoot, 'agent', 'workers', spawned[0].worker.worker_id, 'context.json'), 'utf8'))
      expect(context).toMatchObject({ creator_friend_id: FRIEND_A.id, principal_permissions: permissions(),
        target_session: { channel_id: 'wechat', session_id: 'sess-boot', type: 'private' } })
      expect(issueCredential).toHaveBeenCalledWith(expect.objectContaining({ creator_friend_id: FRIEND_A.id, manager_key: key }))
      expect(spawn).toHaveBeenCalledOnce()
      expect(spawn.mock.calls[0][0].execution_env).toEqual({ CRABOT_TOKEN: 'test-worker-token', CRABOT_ACTOR: 'agent' })

      // task 兼容值变化不再改变当前主体的角色派发能力。
      allowTask = false
      script = spawnOnce()
      await stack.registry.routeWorkerEvent({ ts: new Date().toISOString(), kind: 'state_changed', worker_id: 'w-seeded', seq: 1 })
      await settle()
      expect(issueCredential).toHaveBeenCalledTimes(2)
      expect(spawn).toHaveBeenCalledTimes(2)
    } finally {
      await stack.dispose()
    }
  })

  it('私聊非人类唤醒保留 Master 调度管理授权，降权后立即收窄', async () => {
    let currentFriend = { ...FRIEND_A, permission: 'master' as 'master' | 'normal' }
    let script = silentManager()
    const foreign = { id: 'foreign-schedule', target_session: { channel_id: 'wechat', session_id: 'other', type: 'private' }, creator_friend_id: 'someone-else' }
    const deps = makeDeps({ managerAdapter: () => script,
      callAdmin: async () => ({ items: [foreign], pagination: { page: 1, page_size: 100, total_items: 1, total_pages: 1 } }) as never,
      principalResolver: { ...makePrincipalResolver(), getFriend: async () => currentFriend },
    })
    let stack = buildManagerStack(deps)
    await stack.principals.init()
    const key = 'wechat::sess-boot' as ManagerKey
    await stack.registry.routeHumanMessages('wechat', 'sess-boot', [makeChannelMessage('管理调度')], currentFriend)
    await stack.dispose()
    stack = buildManagerStack(deps)
    await stack.principals.init()
    let output = ''
    script = { async *stream(params) {
      const list = params.tools.find(tool => tool.name === 'list_schedules')
      if (list) output = (await list.call({}, {} as never)).output
      const last = params.messages.at(-1)
      if (!list && last && 'toolResults' in last) {
        output = last.toolResults[0].content
        yield* chunksFromContent([], 'end_turn')
      } else yield* chunksFromContent(list ? [] : [{ type: 'tool_use', id: `load-schedules-${params.messages.length}`, name: 'load_tool_family', input: { family: 'schedule' } }], list ? 'end_turn' : 'tool_use')
    }, updateConfig() {} }
    try {
      await stack.registry.routeMediaNotification({ channelId: 'wechat', sessionId: 'sess-boot', text: '后台任务完成' })
      expect(output).toContain('foreign-schedule')
      currentFriend = { ...currentFriend, permission: 'normal' }
      await stack.registry.routeMediaNotification({ channelId: 'wechat', sessionId: 'sess-boot', text: '后台任务完成' })
      expect(output).not.toContain('foreign-schedule')
    } finally { await stack.dispose() }
  })

  it.each(['permissions', 'friend'] as const)('非人类唤醒 %s 查询失败不以缺省能力派发或放宽 Memory', async (failure) => {
    let script = silentManager()
    const contexts: unknown[] = []
    const deps = makeDeps({ managerAdapter: () => script,
      memoryServerFor: context => { contexts.push(context); return makeMemoryServer() },
      principalResolver: { ...makePrincipalResolver(), resolvePermissions: async () => null, getFriend: async () => failure === 'friend' ? null : FRIEND_A },
    })
    const stack = buildManagerStack(deps)
    await stack.principals.init()
    try {
      await stack.registry.routeHumanMessages('wechat', 'sess-boot', [makeChannelMessage('建立绑定')], FRIEND_A)
      script = spawnOnce()
      await stack.registry.routeMediaNotification({ channelId: 'wechat', sessionId: 'sess-boot', text: '后台任务完成' })
      expect(await stack.ledger.listAllWorkers()).toHaveLength(0)
      expect(contexts.at(-1)).toMatchObject({ visibility: 'internal', scopes: [], isMasterPrivate: false, accessContext: { memory_enabled: false } })
    } finally { await stack.dispose() }
  })

  it.each(['private', 'group'] as const)('Slack %s 新图经真实下载和主控装配，首个 Provider 请求直接包含像素', async sessionType => {
    const http = await import('node:http')
    const { normalizeMessagesForOpenAI } = await import('../../src/engine/openai-adapter.js')
    vi.doMock('../../../crabot-channel-slack/src/slack-client.js', () => ({ SlackClient: vi.fn(), platformError: () => { throw new Error('unexpected SDK error') } }))
    const { SlackChannel } = await import('../../../crabot-channel-slack/src/slack-channel.js')
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jh5sAAAAASUVORK5CYII=', 'base64')
    const authorization: string[] = []
    const server = http.createServer((req, res) => { authorization.push(req.headers.authorization || ''); res.end(png) })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const originalFetch = globalThis.fetch
    const download = vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
      expect(String(url)).toBe('https://files.slack.com/image.png')
      return originalFetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/image.png`, { ...init, dispatcher: undefined } as RequestInit)
    })
    const requests: LLMStreamParams[] = []
    const stack = buildManagerStack(makeDeps({ managerSupportsVision: () => true,
      managerAdapter: () => ({ async *stream(params) {
        requests.push({ ...params, messages: structuredClone(params.messages) })
        yield* chunksFromContent([], 'end_turn')
      }, updateConfig() {} }),
    }))
    const conversation = sessionType === 'private' ? 'DGROUP' : 'CGROUP'
    const api = { connected: true, start: vi.fn(), stop: vi.fn(), call: vi.fn(async (method: string) => {
      if (method === 'conversations.info') return { channel: { id: conversation, is_im: sessionType === 'private', is_member: true } }
      if (method === 'users.info') return { user: { id: 'U007', name: '007' } }
      if (method === 'files.info') return { file: { id: 'FIMAGE', name: 'report.png', mimetype: 'image/png', url_private: 'https://files.slack.com/image.png' } }
      throw new Error(`unexpected Slack call ${method}`)
    }) }
    const channel = new SlackChannel({ module_id: 'slack-test', port: 0, data_dir: join(tmpRoot, 'slack'), env: { SLACK_BOT_TOKEN: 'xoxb-fixture', SLACK_APP_TOKEN: 'xapp-fixture' } }, api as never)
    ;(channel as any).identity = { team_id: 'T1', app_id: 'A1', user_id: 'UBOT' }
    ;(channel as any).rpcClient.publishEvent = vi.fn(async event => {
      if (event.type === 'channel.message_received') {
        const message = event.payload.message
        await stack.registry.routeHumanMessages('slack-test', message.session.session_id, [message], FRIEND_A)
      }
    })
    await stack.principals.init()
    try {
      await channel.receive({ team_id: 'T1', api_app_id: 'A1', event: { type: 'message', subtype: 'file_share', channel: conversation, user: 'U007', ts: String(Date.now() / 1000),
        text: '<@UBOT> 看图', files: [{ id: 'FIMAGE', name: 'report.png', mimetype: 'image/png' }] } })
      expect(requests.length).toBeGreaterThan(0)
      const wire = normalizeMessagesForOpenAI(requests[0].messages)
      expect(JSON.stringify(wire)).toContain(`data:image/png;base64,${png.toString('base64')}`)
      expect(authorization).toEqual(['Bearer xoxb-fixture'])
      expect(JSON.stringify(requests[0].messages)).not.toContain('按需调用 fetch_image')
      expect(requests.flatMap(r => r.messages).some(m => m.role === 'assistant' && m.content.some(b => b.type === 'tool_use'))).toBe(false)
    } finally {
      await stack.dispose()
      ;(channel as any).media.stop()
      download.mockRestore()
      vi.doUnmock('../../../crabot-channel-slack/src/slack-client.js')
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it.each(['private', 'group'] as const)('%s 同渠道从按需图片切换到飞书式就绪图片，首请求直接含像素且不调用取图工具', async sessionType => {
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jh5sAAAAASUVORK5CYII=', 'base64')
    const imagePath = join(tmpRoot, 'ready.png')
    await fs.writeFile(imagePath, bytes)
    const requests: LLMStreamParams[] = []
    const messagingDeps = makeMessagingDeps()
    const rpc = vi.fn(async () => ({ supports_image_fetch: true }))
    messagingDeps.rpcClient = { call: rpc } as never
    const stack = buildManagerStack(makeDeps({ messagingDeps, managerSupportsVision: () => true,
      managerAdapter: () => ({ async *stream(params) {
        requests.push({ ...params, messages: structuredClone(params.messages) })
        yield* chunksFromContent([], 'end_turn')
      }, updateConfig() {} }),
    }))
    await stack.principals.init()
    try {
      const message = sessionType === 'group' ? groupMessage('看图') : makeChannelMessage('看图')
      await stack.registry.routeHumanMessages('wechat', 'sess-boot', [{ ...message, platform_message_id: 'old-image', content: {
        type: 'image', text: '旧按需图片', image_quality: 'unknown',
      } }], FRIEND_A)
      requests.length = 0
      await stack.registry.routeHumanMessages('wechat', 'sess-boot', [{ ...message, platform_message_id: 'ready-image', content: {
        type: 'image', text: '新就绪图片', status: 'ready', media: [{ media_url: imagePath, filename: 'ready.png', mime_type: 'image/png', size: bytes.length }],
      } }], FRIEND_A)
      const images = requests[0].messages.flatMap(m => 'content' in m && Array.isArray(m.content) ? m.content.filter(b => b.type === 'image') : [])
      expect(images).toHaveLength(1)
      expect(Buffer.from((images[0] as any).source.data, 'base64')).toEqual(bytes)
      expect(rpc.mock.calls.some((call: any[]) => call[1] === 'fetch_image')).toBe(false)
      expect(requests.flatMap(r => r.messages).some(m => m.role === 'assistant' && m.content.some(b => b.type === 'tool_use'))).toBe(false)
    } finally { await stack.dispose() }
  })

  it.each(['private', 'group'] as const)('微信 %s Manager 按需取图后，下一次模型请求包含原始高清图片', async (sessionType) => {
    const sharp = (await import('sharp')).default
    const bytes = await sharp({ create: { width: 1600, height: 2400, channels: 3, background: '#abcdef' } }).png().toBuffer()
    const imagePath = join(tmpRoot, 'hd.png')
    await fs.writeFile(imagePath, bytes)
    const messagingDeps = makeMessagingDeps()
    messagingDeps.rpcClient = { call: vi.fn(async (_port, method) => {
      if (method === 'get_capabilities') return { supports_image_fetch: true }
      if (method === 'send_message') return { platform_message_id: 'pm-ack', sent_at: new Date().toISOString() }
      return { status: 'ready', image_quality: 'hd', file_path: imagePath, mime_type: 'image/png', size: bytes.length }
    }) } as never
    const requests: LLMStreamParams[] = []
    const stack = buildManagerStack(makeDeps({
      messagingDeps, managerSupportsVision: () => true,
      managerAdapter: () => ({ async *stream(params) {
        requests.push({ ...params, messages: structuredClone(params.messages) })
        const step = requests.length
        yield* chunksFromContent(step === 1 ? [{ type: 'tool_use', id: 'load-image-tool', name: 'load_tool_family', input: { family: 'messaging' } }]
          : step === 2 ? [{ type: 'tool_use', id: 'read-hd', name: 'fetch_image', input: {
            channel_id: 'wechat', session_id: 'sess-boot', platform_message_id: 'picture',
          } }]
            : step === 3 ? [{ type: 'tool_use', id: 'ack', name: 'send_message', input: {
              channel_id: 'wechat', session_id: 'sess-boot', content: '收到', post_send_action: 'none',
            } }] : [], step < 4 ? 'tool_use' : 'end_turn')
      }, updateConfig() {} }),
    }))
    await stack.principals.init()
    try {
      const message = sessionType === 'group' ? groupMessage('看图识别账号') : makeChannelMessage('看图识别账号')
      await stack.registry.routeHumanMessages('wechat', 'sess-boot', [{ ...message, content: {
        ...message.content, type: 'image', image_quality: 'thumbnail', media_url: 'https://cdn/thumb',
      } }], FRIEND_A)
      expect(requests).toHaveLength(4)
      const result = requests[2].messages.flatMap(m => 'toolResults' in m ? m.toolResults : []).find(r => r.tool_use_id === 'read-hd')
      expect(result?.images).toHaveLength(1)
      expect(result!.images![0].media_type).toBe('image/png')
      expect(Buffer.from(result!.images![0].data, 'base64').equals(bytes)).toBe(true)
    } finally { await stack.dispose() }
  })

  it.each(['private', 'group'] as const)('微信 %s 历史引用查询失败、确认按需取图及新图到达都不加载旧缩略图', async (sessionType) => {
    const requests: LLMStreamParams[] = []
    const messagingDeps = makeMessagingDeps()
    const rpc = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ supports_image_fetch: true })
    messagingDeps.rpcClient = { call: rpc } as never
    const stack = buildManagerStack(makeDeps({
      managerSupportsVision: () => true,
      managerAdapter: () => ({ async *stream(params) {
        requests.push(params)
        yield* chunksFromContent([], 'end_turn')
      }, updateConfig() {} }),
      messagingDeps,
    }))
    const imagePath = join(tmpRoot, 'old-thumb.png')
    await fs.writeFile(imagePath, 'old-thumbnail-bytes')
    await stack.principals.init()
    try {
      const message = sessionType === 'group' ? groupMessage('初始消息') : makeChannelMessage('初始消息')
      await stack.registry.routeHumanMessages('wechat', 'sess-boot', [message], FRIEND_A)
      const key = 'wechat::sess-boot' as ManagerKey
      const state = await stack.store.load(key)
      const image = createUserMessage('[图片: old-thumb.png]')
      await stack.store.save({ ...state, recent: [...state.recent, image], imageRefs: [
        { message_id: image.id, images: [{ path: imagePath, label: 'old-thumb.png' }] },
      ] })
      requests.length = 0
      await stack.registry.routeHumanMessages('wechat', 'sess-boot', [{ ...message, platform_message_id: 'retry-1' }], FRIEND_A)
      await stack.registry.routeHumanMessages('wechat', 'sess-boot', [{ ...message, platform_message_id: 'retry-2' }], FRIEND_A)
      expect(rpc).toHaveBeenCalledTimes(2)
      await stack.registry.routeHumanMessages('wechat', 'sess-boot', [{ ...message, platform_message_id: 'new-image', content: {
        type: 'image', image_quality: 'thumbnail', media_url: imagePath,
      } }], FRIEND_A)
      for (const request of requests) {
        expect(JSON.stringify(request.messages)).not.toContain(Buffer.from('old-thumbnail-bytes').toString('base64'))
      }
      expect(requests.length).toBeGreaterThan(0)
    } finally { await stack.dispose() }
  })

  it('旧会话身份查询失败时不进入模型请求', async () => {
    const stream = vi.fn(async function* () { yield* chunksFromContent([], 'end_turn') })
    const stack = buildManagerStack(makeDeps({ managerAdapter: () => ({ stream, updateConfig() {} }),
      principalResolver: { ...makePrincipalResolver(), getSessionType: async () => { throw new Error('Channel unavailable') } },
    }))
    await stack.principals.init()
    try {
      await expect(stack.registry.routeMediaNotification({ channelId: 'wechat', sessionId: 'sess-boot', text: '后台通知' })).rejects.toThrow('Channel unavailable')
      expect(stream).not.toHaveBeenCalled()
    } finally { await stack.dispose() }
  })

  it.each(['worker', 'workboard', 'media', 'resume', 'legacy'] as const)('群主控冷启动后 %s 唤醒保留身份、图片策略、Memory 和主控项目权限', async (wakeKind) => {
    const projectRoot = join(tmpRoot, 'group-project')
    await fs.mkdir(projectRoot, { recursive: true })
    await fs.writeFile(join(projectRoot, 'README.md'), '# 群主控项目')
    const latestPath = join(projectRoot, 'latest.png')
    await fs.writeFile(latestPath, 'latest-picture')
    let allowRead = true
    const permissions = (): ResolvedPermissions => ({
      tool_access: { memory: true, messaging: false, task: false, mcp_skill: false,
        file_io: allowRead, browser: false, shell: false, remote_exec: false, desktop: false },
      cli_access: Object.fromEntries(CLI_DOMAINS.map(domain => [domain, 'none'])) as never,
      storage: { workspace_path: projectRoot, access: 'read' }, memory_scopes: ['group-scope'],
    })
    let script = silentManager()
    const resolvePermissions = vi.fn(async () => permissions())
    const memoryContexts: unknown[] = []
    const deps = makeDeps({ managerAdapter: () => script, managerSupportsVision: () => true,
      memoryServerFor: context => { memoryContexts.push(context); return makeMemoryServer() },
      principalResolver: { ...makePrincipalResolver(), resolvePermissions,
        getSessionType: async () => { if (wakeKind === 'legacy') return 'group'; throw new Error('durable group must not depend on Channel availability') } },
    })
    let stack = buildManagerStack(deps)
    await stack.principals.init()
    const key = 'wechat::sess-boot' as ManagerKey
    await stack.registry.routeHumanMessages('wechat', 'sess-boot', [groupMessage('群内消息')], FRIEND_A)
    await stack.ledger.upsertWorker(key, 'w-seeded', () => makeLedgerWorker({ workerId: 'w-seeded', impl: 'builtin', spawnedBySession: key }))
    const state = await stack.store.load(key)
    const old = createUserMessage('[图片: old.png]')
    const latest = createUserMessage('[图片: latest.png]')
    await stack.store.save({ ...state, recent: [...state.recent, old, latest], imageRefs: [
      { message_id: old.id, images: [{ path: '/missing/old.png', label: 'old.png' }] },
      { message_id: latest.id, images: [{ path: latestPath, label: 'latest.png' }] },
    ] })
    await stack.dispose()
    if (wakeKind === 'legacy') await fs.rm(join(dataRoot, 'agent', 'manager-principal-bindings.json'))
    stack = buildManagerStack(deps)
    await stack.principals.init()
    let inspected: { isError: boolean; output: string } | undefined
    const requests: LLMStreamParams[] = []
    script = { async *stream(params) {
      requests.push(params)
      inspected = await params.tools.find(tool => tool.name === 'inspect_project_docs')!.call({ project_root: projectRoot, operation: 'read', path: 'README.md' }, {} as never)
      yield* chunksFromContent([], 'end_turn')
    }, updateConfig() {} }
    const event = { ts: new Date().toISOString(), kind: 'state_changed' as const, worker_id: 'w-seeded', seq: 1 }
    const wake = async () => {
      if (wakeKind === 'workboard') await stack.registry.routeWorkboardAdminUpdate({ key, noticeRevision: 1 })
      else if (wakeKind === 'media') await stack.registry.routeMediaNotification({ channelId: 'wechat', sessionId: 'sess-boot', text: '媒体完成' })
      else await stack.registry.routeWorkerEvent(event)
    }
    try {
      if (wakeKind === 'resume') {
        const regular = script
        script = { async *stream() { await new Promise(() => {}) }, updateConfig() {} }
        void stack.registry.routeWorkerEvent(event)
        let checkpoint: Awaited<ReturnType<typeof stack.store.loadCheckpoint>>
        await waitUntil(async () => { checkpoint = await stack.store.loadCheckpoint(key); return !!checkpoint })
        await stack.dispose()
        stack = buildManagerStack(deps)
        await stack.principals.init()
        script = regular
        stack.registry.registerResumeCheckpoints([checkpoint!])
        await stack.registry.resumeInterruptedEpisodes()
      } else await wake()
      expect(requests.length).toBeGreaterThan(0)
      for (const request of requests) {
        const images = request.messages.flatMap(m => 'content' in m && Array.isArray(m.content) ? m.content.filter(b => b.type === 'image') : [])
        expect(images).toHaveLength(1)
        expect(JSON.stringify(images)).toContain(Buffer.from('latest-picture').toString('base64'))
        expect(JSON.stringify(request.messages)).toContain('old.png（图片内容未附带）')
      }
      expect(inspected).toMatchObject({ isError: false })
      expect(stack.principals.get(key)?.principal).toEqual({ sessionType: 'group' })
      expect(stack.principals.get(key)?.memory.read_accessible_scopes).toEqual(['group-scope'])
      expect(resolvePermissions).toHaveBeenLastCalledWith({ channelId: 'wechat', sessionId: 'sess-boot', sessionType: 'group' })
      expect(JSON.stringify(memoryContexts)).toContain('group-scope')
      allowRead = false
      await wake()
      expect(inspected).toMatchObject({ isError: true })
    } finally { await stack.dispose() }
  })

  it('群 Worker 事件按群授权派发，不借用最近发言者身份', async () => {
    let script: LLMAdapter = silentManager()
    const stack = buildManagerStack(makeDeps({ managerAdapter: () => script }))
    const key = 'wechat::sess-boot' as ManagerKey
    try {
      await stack.registry.routeHumanMessages('wechat', 'sess-boot', [groupMessage('群内消息')], FRIEND_A)
      await stack.ledger.upsertWorker(key, 'w-seeded', () =>
        makeLedgerWorker({ workerId: 'w-seeded', impl: 'builtin', spawnedBySession: key }),
      )
      script = spawnOnce()
      await stack.registry.routeWorkerEvent({ ts: new Date().toISOString(), kind: 'state_changed', worker_id: 'w-seeded', seq: 1 })
      await settle()
      const spawned = (await stack.ledger.listAllWorkers()).filter(w => w.worker.worker_id !== 'w-seeded')
      expect(spawned).toHaveLength(1)
      expect(spawned[0].worker.origin.request).toBeUndefined()
      expect(spawned[0].worker.origin.creator_friend_id).toBeUndefined()
      expect((await stack.ledger.findWorker('w-seeded'))?.worker.origin.request).toBeUndefined()
    } finally {
      await stack.dispose()
    }
  })

  it('场景画像与该渠道的 @handle 真的出现在 manager 的 system prompt 里（5b + 5d）', async () => {
    const systemPrompts: string[] = []
    const stack = buildManagerStack(
      makeDeps({
        managerAdapter: () => ({
          async *stream(params: LLMStreamParams) {
            systemPrompts.push(params.systemPrompt)
            yield* chunksFromContent([{ type: 'text', text: '好' }], 'end_turn', { inputTokens: 10, outputTokens: 5 })
          },
          updateConfig: () => {},
        }),
        principalResolver: {
          ...makePrincipalResolver(),
          sceneProfile: async () => ({
            label: 'friend:f-a',
            content: '喜欢简短回答，讨厌寒暄',
            source: { scene: { type: 'friend', friend_id: 'f-a' } },
          }),
          crabSelfHandle: (channelId) => (channelId === 'wechat' ? '@crabot_wx' : undefined),
        },
      }),
    )

    await stack.registry.routeHumanMessages('wechat', 'sess-boot', [makeChannelMessage('在吗')], FRIEND_A)

    expect(systemPrompts).toHaveLength(2)
    // 档案段真的进了 prompt —— 不是"某个 thunk 返回了一个字符串"
    for (const systemPrompt of systemPrompts) {
      expect(systemPrompt).toContain('## 对话对象档案')
      expect(systemPrompt).toContain('喜欢简短回答，讨厌寒暄')
      expect(systemPrompt).toContain('@crabot_wx')
    }
  })

  it('生产工具面可读写任务板和授权项目文档，且不会自动注入后续 LLM 请求', async () => {
    const projectRoot = join(tmpRoot, 'project')
    await fs.mkdir(projectRoot, { recursive: true })
    await fs.writeFile(join(projectRoot, 'README.md'), '# 装配验证\n')
    const permissions: ResolvedPermissions = {
      tool_access: {
        memory: false,
        messaging: false,
        task: false,
        mcp_skill: false,
        file_io: true,
        browser: false,
        shell: false,
        remote_exec: false,
        desktop: false,
      },
      cli_access: {
        provider: 'none', agent: 'none', mcp: 'none', skill: 'none', schedule: 'none',
        channel: 'none', friend: 'none', permission: 'none', config: 'none', undo: 'none',
      },
      storage: { workspace_path: projectRoot, access: 'readwrite' },
      memory_scopes: [],
    }
    const requests: LLMStreamParams[] = []
    let created: unknown
    let inspectedBoard: unknown
    let inspectedDoc: unknown
    const stack = buildManagerStack(makeDeps({
      managerAdapter: () => ({
        async *stream(params: LLMStreamParams) {
          requests.push({ ...params, messages: [...params.messages] })
          if (requests.length === 1) {
            const byName = new Map(params.tools.map((tool) => [tool.name, tool]))
            expect([...byName.keys()]).toEqual(expect.arrayContaining([
              'inspect_workboard', 'change_workboard', 'inspect_project_docs',
            ]))
            const objectiveCreated = JSON.parse((await byName.get('change_workboard')!.call({
              action: 'create_objective',
              objective: {
                title: '证明任务板工具已接入真实主控栈',
                completion_criteria: ['后续请求不自动包含任务板正文'],
              },
            }, {} as never)).output) as { objective: { objective_id: string } }
            created = JSON.parse((await byName.get('change_workboard')!.call({
              action: 'create_work_item',
              objective_id: objectiveCreated.objective.objective_id,
              work_item: {
                title: '验证主控上下文生产装配',
                status: 'in_progress',
                project_root: projectRoot,
                current_judgement: '正在验证',
                next_action: '读取任务板和项目文档',
              },
            }, {} as never)).output)
            inspectedBoard = JSON.parse((await byName.get('inspect_workboard')!.call({}, {} as never)).output)
            inspectedDoc = JSON.parse((await byName.get('inspect_project_docs')!.call({
              project_root: projectRoot,
              operation: 'read',
              path: 'README.md',
            }, {} as never)).output)
          }
          const send = params.tools.find((tool) => tool.name === 'send_message')
          if (send) {
            const ack = await send.call({ channel_id: 'wechat', session_id: 'sess-boot', content: '收到', post_send_action: 'none' }, {} as never)
            expect(ack.isError).toBe(false)
          }
          yield* chunksFromContent([], 'end_turn', { inputTokens: 10, outputTokens: 5 })
        },
        updateConfig: () => {},
      }),
      principalResolver: {
        ...makePrincipalResolver(),
        resolvePermissions: async () => permissions,
      },
    }))

    await stack.registry.routeHumanMessages('wechat', 'sess-boot', [makeChannelMessage('开始装配验证')], FRIEND_A)
    await stack.registry.routeHumanMessages('wechat', 'sess-boot', [makeChannelMessage('继续其它对话')], FRIEND_A)

    expect(created).toMatchObject({ action: 'work_item_created' })
    expect(inspectedBoard).toMatchObject({
      counts: { current_objectives: 1, current_work_items: 1 },
      objectives: [{
        title: '证明任务板工具已接入真实主控栈',
        work_items: [{ title: '验证主控上下文生产装配' }],
      }],
    })
    expect(inspectedDoc).toMatchObject({ operation: 'read', path: 'README.md', content: '# 装配验证' })
    expect(requests).toHaveLength(2)
    expect(requests[1].systemPrompt).not.toContain('验证主控上下文生产装配')
    expect(JSON.stringify(requests[1].messages)).not.toContain('验证主控上下文生产装配')
  })

  it.each(['turn', 'input', 'query', 'control'] as const)('startup %s notification does not block checkpoint recovery or later human input', async (kind) => {
    const key = 'wechat::sess-boot' as ManagerKey
    let oldRequestStarted = false
    const old = buildManagerStack(makeDeps({ managerAdapter: () => ({
      async *stream() { oldRequestStarted = true; await new Promise(() => {}) },
      updateConfig() {},
    }) }))
    void old.registry.routeHumanMessages('wechat', 'sess-boot', [makeChannelMessage('original input')], FRIEND_A)
    await waitUntil(async () => oldRequestStarted && Boolean(await old.store.loadCheckpoint(key)))
    const checkpoint = (await old.store.loadCheckpoint(key))!
    old.registry.dispose()

    let reconciled = false
    const requests: LLMStreamParams[] = []
    const stack = buildManagerStack(makeDeps({ managerAdapter: () => ({
      async *stream(params) {
        expect(reconciled).toBe(true)
        requests.push(params)
        yield* chunksFromContent([], 'end_turn')
      },
      updateConfig() {},
    }) }))
    stack.registry.registerResumeCheckpoints([checkpoint])
    const worker = makeLedgerWorker({ workerId: 'startup-notification', impl: 'builtin', spawnedBySession: key })
    worker.task.status = 'halted'
    worker.incarnations[0].state = 'exited'
    worker.incarnations[0].ended_reason = 'completed'
    worker.incarnations[0].incarnation_id = 'startup-incarnation'
    await stack.ledger.upsertWorker(key, worker.worker_id, () => worker)
    const workersDir = join(dataRoot, 'agent', 'workers')
    const now = new Date().toISOString()
    let pending: () => Promise<boolean>
    if (kind === 'turn') {
      const store = new NativeActivityStore(workersDir)
      await store.record({
        worker_id: worker.worker_id, manager_key: key, incarnation_id: 'startup-incarnation',
        impl: 'builtin', seq: 1, activity_from: '0', activity_through: '1', preview: 'startup notification',
        event: { ts: now, kind: 'turn_completed', worker_id: worker.worker_id, seq: 1,
          detail: { turn_id: 'startup-turn', summary: 'startup notification' } },
      })
      pending = async () => (await store.pending(worker.worker_id)).length > 0
    } else if (kind === 'input') {
      const store = new InputDeliveryStore(workersDir)
      await store.create({ delivery_id: 'startup-input', worker_id: worker.worker_id, manager_key: key,
        text_preview: 'startup notification', created_at: now, updated_at: now,
        deadline_at: new Date(Date.now() + 120_000).toISOString(),
        state: 'pending', manager_notification: { status: 'not_required' } })
      pending = async () => (await store.list(worker.worker_id))[0].manager_notification.status === 'pending'
    } else if (kind === 'query') {
      const store = new QueryReceiptStore(workersDir)
      await store.create({ query_id: 'startup-query', worker_id: worker.worker_id, manager_key: key,
        question_preview: 'startup notification', created_at: now, updated_at: now,
        establishment_deadline_at: new Date(Date.now() + 30_000).toISOString(),
        state: 'starting', manager_notification: { status: 'not_required' } })
      pending = async () => (await store.get(worker.worker_id, 'startup-query'))?.manager_notification.status === 'pending'
    } else {
      const store = new WorkerControlOperationStore(workersDir)
      const operation = await store.create({ worker_id: worker.worker_id, manager_key: key,
        incarnation_id: 'startup-incarnation', impl: 'builtin', seq: 1, kind: 'interrupt', created_at: now })
      await store.transition(worker.worker_id, operation.operation_id, 'succeeded', now, 'startup notification')
      pending = async () => (await store.pendingNotifications(worker.worker_id)).length > 0
    }
    const route = vi.spyOn(stack.registry, 'routeOperationNotification')
    let reconciliation: Promise<unknown> | undefined
    try {
      reconciliation = reconcileManagerStack(stack).then(() => { reconciled = true })
      await waitUntil(() => route.mock.calls.length > 0)
      await waitUntil(() => reconciled, 1000)
      expect(requests).toHaveLength(0)
      expect(await pending()).toBe(true)
      expect((await stack.store.loadCheckpoint(key))?.episodeId).toBe(checkpoint.episodeId)

      await stack.registry.resumeInterruptedEpisodes()
      await waitUntil(async () => !await pending())
      expect(requests.length).toBeGreaterThanOrEqual(2)
      expect(await stack.store.loadCheckpoint(key)).toBeUndefined()
      expect(JSON.stringify(requests[0].messages)).toContain('original input')
      await stack.registry.routeHumanMessages('wechat', 'sess-boot', [makeChannelMessage('later human input')], FRIEND_A)
      expect(JSON.stringify(requests.at(-1)?.messages)).toContain('later human input')
      expect(route).toHaveBeenCalledTimes(1)
    } finally {
      // Release the real gate even on the pre-fix failure, so no recovery writes escape cleanup.
      reconciled = true
      await stack.registry.resumeInterruptedEpisodes()
      await reconciliation
      await waitUntil(async () => !await pending())
      await stack.dispose()
      await old.dispose()
    }
  })

  it('reconcileManagerStack 对空台账快速返回空三桶，且不探测任何 adapter', async () => {
    const stack = buildManagerStack(makeDeps())

    const detectSpies = [
      vi.spyOn(BuiltinWorkerAdapter.prototype, 'detect'),
      vi.spyOn(ClaudeCodeAdapter.prototype, 'detect'),
      vi.spyOn(CodexWorkerAdapter.prototype, 'detect'),
    ]
    const stateSpies = [
      vi.spyOn(BuiltinWorkerAdapter.prototype, 'state'),
      vi.spyOn(ClaudeCodeAdapter.prototype, 'state'),
      vi.spyOn(CodexWorkerAdapter.prototype, 'state'),
    ]

    const startedAt = Date.now()
    const report = await reconcileManagerStack(stack)
    const elapsed = Date.now() - startedAt

    expect(report).toEqual({ revived: [], failed: [], unchanged: [] })
    expect(elapsed).toBeLessThan(1000)
    for (const spy of detectSpies) expect(spy).not.toHaveBeenCalled()
    for (const spy of stateSpies) expect(spy).not.toHaveBeenCalled()
  })

  describe('candidate reconciliation scheduling', () => {
    it('serializes Managers, coalesces triggers, and requeues a busy Manager after its peers', async () => {
      const stack = buildManagerStack(makeDeps())
      const keys = ['test::a', 'test::b'] as ManagerKey[]
      vi.spyOn(stack.ledger, 'listAllWorkers').mockResolvedValue(keys.flatMap(managerKey =>
        Array.from({ length: 10 }, () => ({ managerKey, worker: {} as LedgerWorker }))))
      vi.spyOn(stack.workboard, 'load').mockImplementation(async manager_key => ({ manager_key, objectives: [], archive: [] }))
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      const calls: ManagerKey[] = []
      let active = 0
      let maximum = 0
      vi.spyOn(stack.harness, 'reconcileContinuationCandidates').mockImplementation(async key => {
        calls.push(key); active++; maximum = Math.max(maximum, active)
        if (calls.length === 1) await gate
        active--
      })
      // This scheduler fixture intentionally has no executable Worker records.
      vi.spyOn(stack.harness, 'refreshPermissions').mockResolvedValue(undefined)
      const first = stack.startContinuationReconciliation()
      let second: Promise<void> | undefined
      try {
        await waitUntil(() => calls.length > 0)
        expect(calls).toEqual([keys[0]])
        second = stack.startContinuationReconciliation()
        await new Promise<void>(resolve => setImmediate(resolve))
        release()
        await Promise.all([first, second])
        await waitUntil(() => calls.length >= 3)
        expect(calls).toEqual([keys[0], keys[1], keys[0]])
        expect(maximum).toBe(1)
      } finally { release(); await first; await second; await stack.dispose() }
    })
  })

})
