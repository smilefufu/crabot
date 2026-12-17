/**
 * 入站链路测试网 ②：`processDirectBatch`（私聊 lane handler）。
 *
 * 计划：`crabot-docs/superpowers/plans/2026-08-01-mw-p7-j-cutover.md`
 * 前身：P7 / PR A Task 2（下游是 dispatcher）。**P7 / PR J Task 5 起下游是 manager。**
 *
 * ## cutover 之后这条路径还剩什么
 *
 * plan §一 的 8 件事里，私聊 lane handler 只保留两件：
 *
 * | 保留 | 落点 |
 * |---|---|
 * | `reactToTriggerMessage`（且**时机提前**到"消息递给 manager 时"） | 接线层，本文件 |
 * | 整批消息 + 发言者 friend 递给 manager | `ManagerRegistry.routeHumanMessages` |
 *
 * 其余六件（`updateLastMessageTime` / `startTrace` / `recent_messages` /
 * `active_tasks` / `sendImmediateReply` / 引用预取）**明确放弃**；
 * 权限身份、memory 档位、场景画像、`crab_self_handle` 三件**迁进 manager 的唤醒边界**
 * （`ManagerPrincipalStore`），所以本文件对它们的断言全部改从 manager 侧的真实出口读。
 *
 * ## 手法
 *
 * - **真实构造函数**（`roles: []`）+ 真实 `buildManagerStack`（构造函数里就装配好）；
 * - **唯一被替身的是 LLM**：`adapterFromSdkEnv` 是模块级函数、没有实例注入口，
 *   用 `vi.mock` 换成脚本 adapter（与 PR A 时期 mock `dispatch()` 同一手法）。
 *   manager 的工具面、`ManagerPrincipalStore`、harness、记忆 server 全是真件；
 * - **顺序断言只用一条 `calls: string[]` 序列**；
 * - 零 fake timer。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { Event, RpcClient } from 'crabot-shared'
import { ConfigLoader } from '../../src/core/config-loader.js'
import { REQUIRED_MAINLINE_WORKER_SKILL_NAMES } from '../../src/workers/capability-policy.js'
import type { LLMStreamParams } from '../../src/engine/index.js'
import type { ManagerRegistry } from '../../src/manager/registry.js'
import type { EpisodeResult } from '../../src/manager/loop.js'
import type { BufferedMessage } from '../../src/orchestration/attention-scheduler.js'

import type {
  ChannelMessage,
  Friend,
  MemoryPermissions,
  ResolvedPermissions,
  RuntimeSceneProfile,
  ToolAccessConfig,
} from '../../src/types.js'
import { authorizedEvent, makeWorkerAgentConfig, makeFriend, makeMessage, useTmpDataDir, type DataDirGuard } from './harness.js'
import {
  makeManagerScript,
  memoryTurns,
  sendMessageBlock,
  spawnWorkerBlock,
  type ManagerScript,
} from './manager-script.js'

// LLM 是这条链路上唯一被替身的东西：`adapterFromSdkEnv` 是模块级函数，没有实例注入口。
const hoisted = vi.hoisted(() => ({ managerAdapter: undefined as unknown }))
vi.mock('../../src/agent/agent-handler.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/agent/agent-handler.js')>()
  return { ...actual, adapterFromSdkEnv: () => hoisted.managerAdapter }
})

const { UnifiedAgent } = await import('../../src/unified-agent.js')

// ============================================================================
// fixtures
// ============================================================================

const ADMIN_PORT = 18000
const WECHAT_PORT = 18001
const MEMORY_PORT = 18002
const MANAGER_KEY = 'wechat::sess-1'

/** 该 friend 解析出的权限身份：shell 开、file_io 关，memory_scopes 是两个私聊专属 scope。 */
const FRIEND_TOOL_ACCESS: ToolAccessConfig = {
  memory: true,
  messaging: true,
  task: true,
  mcp_skill: true,
  file_io: false,
  browser: false,
  shell: true,
  remote_exec: false,
  desktop: false,
}

const FRIEND_PERMS: ResolvedPermissions = {
  tool_access: FRIEND_TOOL_ACCESS,
  cli_access: {} as ResolvedPermissions['cli_access'],
  storage: null,
  memory_scopes: ['friend-scope-a', 'friend-scope-b'],
}

const SCENE_PROFILE: RuntimeSceneProfile = {
  label: '私聊场景',
  content: '这个人喜欢直接给结论',
  source: { scene: { type: 'friend' as const, friend_id: 'f-1' } },
}

interface ResolvedPrincipalView {
  permissions: ResolvedPermissions | null
  memory: MemoryPermissions
  dialogProfile?: string
  principal: { friend?: Friend; sessionType: 'private' | 'group' }
}

interface Internals {
  onEvent(event: Event): Promise<void>
  processDirectBatch(batch: ReadonlyArray<{ message: ChannelMessage; friend: Friend }>): Promise<void>
  processGroupLaneBatch(batch: ReadonlyArray<{ messages: BufferedMessage[]; sessionId: string }>): Promise<void>
  buildBuiltinWorkerRuntime(ctx: unknown): {
    prepareTools: () => Promise<void>
    tools: () => ReadonlyArray<{ name: string }>
  }
  agentHandler: unknown
  contextAssembler: unknown
  channelPorts: Map<string, number>
  crabSelfHandles: Map<string, string>
  attentionScheduler: {
    stopAll(): void
    getCurrentIntervalMs(sessionId: string): number | undefined
    reportResult(sessionId: string, replied: boolean): void
  }
  managerStack: {
    principals: { get(key: string): ResolvedPrincipalView | undefined }
    registry: {
      routeHumanMessages: (...args: unknown[]) => Promise<unknown>
      routeAttentionFlush: (...args: unknown[]) => Promise<unknown>
      snapshotHumanInbound: ManagerRegistry['snapshotHumanInbound']
      dispose: ManagerRegistry['dispose']
    }
    harness: { spawnWorker: (p: Record<string, unknown>) => Promise<unknown> }
  }
  failLoudSentAt: Map<string, number>
  llmRecoverySentAt: Map<string, number>
  knownSecrets: Set<string>
  sendManagerLlmRetry(key: string, event: Extract<import('../../src/engine/types.js').LiveProgressEvent, { type: 'llm_retry' }>): Promise<void>
  rpcClient: {
    callModuleManagerSensitive: RpcClient['callModuleManagerSensitive']
    call: (port: number, method: string, params: unknown, from?: string) => Promise<unknown>
    callSensitive: (port: number, method: string, params: unknown, from?: string) => Promise<unknown>
    resolve: (filter: unknown, from?: string) => Promise<unknown[]>
  }
}

describe('processDirectBatch —— 私聊 lane handler（cutover 后下游是 manager）', () => {
  let dataDir: DataDirGuard
  let agent: InstanceType<typeof UnifiedAgent>
  let internals: Internals
  let script: ManagerScript

  /** 唯一的顺序事实来源。 */
  let calls: string[]
  let rpcCalls: Array<{ port: number; method: string; params: Record<string, unknown>; sensitive?: boolean }>
  let sceneCalls: Array<{ channelId: string; sessionId: string; sessionType: string; friendId?: string }>

  // 可按测试改写的响应
  let permsResponse: ResolvedPermissions | null | 'throw'
  let sessionScopes: string[]
  let reactionFails: boolean
  let executionReady: boolean

  function boot(turns: ReadonlyArray<ReadonlyArray<Record<string, unknown>>> = []): void {
    script = makeManagerScript(turns.map((t) => t))
    hoisted.managerAdapter = {
      async *stream(params: unknown) {
        calls.push('manager_llm')
        yield* script.adapter.stream(params as never)
      },
      updateConfig: () => {},
    }

    const config = makeWorkerAgentConfig({ moduleId: 'direct-batch-agent', port: 19997 }, REQUIRED_MAINLINE_WORKER_SKILL_NAMES)
    agent = new UnifiedAgent(config)
    internals = agent as unknown as Internals
    vi.spyOn(ConfigLoader, 'getRuntimeBearer').mockReturnValue('fixture-runtime-bearer')
    vi.spyOn(internals.rpcClient, 'callModuleManagerSensitive').mockImplementation(async method => {
      if (method !== 'verify_execution_ready') throw new Error(`Unexpected Module Manager RPC: ${method}`)
      return { ready: executionReady }
    })
    internals.agentHandler = { createBuiltinBgToolOptions: () => undefined }

    internals.channelPorts.set('wechat', WECHAT_PORT)
    internals.crabSelfHandles.set('wechat', '@crabot_wx')

    internals.rpcClient.resolve = async (filter) => {
      const f = filter as { module_type?: string; module_id?: string }
      if (f.module_type === 'memory') {
        return [{ module_id: 'memory', module_type: 'memory', host: 'localhost', port: MEMORY_PORT, status: 'running' }]
      }
      return [{ module_id: 'admin', module_type: 'admin', host: 'localhost', port: ADMIN_PORT, status: 'running' }]
    }
    internals.rpcClient.call = async (port, method, params) => {
      rpcCalls.push({ port, method, params: params as Record<string, unknown> })
      switch (method) {
        case 'resolve_principal_permissions':
          calls.push('resolve_permissions')
          if (permsResponse === 'throw') throw new Error('admin unreachable')
          return { resolved: permsResponse, sources: {} }
        case 'get_session_config':
          calls.push('get_session_config')
          return { config: { memory_scopes: sessionScopes } }
        case 'find_master_friend':
          return { friend: null }
        case 'send_message':
          calls.push('send_message')
          return { platform_message_id: 'sent-1', sent_at: '2026-07-31T00:00:05.000Z' }
        case 'add_reaction':
          calls.push('add_reaction')
          if (reactionFails) throw new Error('channel 不支持 add_reaction')
          return {}
        default:
          return {}
      }
    }
    internals.rpcClient.callSensitive = async (port, method, params) => {
      rpcCalls.push({ port, method, params: params as Record<string, unknown>, sensitive: true })
      if (method !== 'search_short_term') throw new Error(`Unexpected sensitive RPC: ${method}`)
      calls.push(method)
      return { results: [] }
    }

    // 场景画像：cutover 后由 `ManagerPrincipalStore` 在唤醒边界解析（不再走 assembleFrontContext）。
    internals.contextAssembler = {
      resolveSceneProfile: async (
        channelId: string,
        sessionId: string,
        sessionType: string,
        friendId?: string,
      ): Promise<RuntimeSceneProfile | null> => {
        calls.push('resolve_scene_profile')
        sceneCalls.push({ channelId, sessionId, sessionType, ...(friendId ? { friendId } : {}) })
        return SCENE_PROFILE
      },
    }
  }

  it('registered system channel handoff proves each original private or attention input only after the original Manager saved it', async () => {
    boot()
    const api = agent as unknown as { methodHandlers: Map<string, (params:unknown)=>Promise<{state:string;turn_id?:string}>>;
      protectedSystemIntakeTransport(): boolean }
    const handoff = api.methodHandlers.get('receive_system_channel_handoff')
    expect(typeof handoff).toBe('function')
    const call = (params:unknown) => handoff!(params)
    const transport = vi.spyOn(api, 'protectedSystemIntakeTransport').mockReturnValue(true)
    const account = {platform_account_id:'fixed-platform-account'}
    const friend = makeFriend('f-1',{channel_identities:[{channel_id:'wechat',platform_user_id:'u-1',platform_display_name:'test'}]})
    const input = (id:string, type:'group'|'private', mention=false) => {
      const message = makeMessage({id,type,mention,channelId:'wechat',sessionId:type==='private'?'dm-scope':'group-scope'})
      const ref = {receipt_id:'receipt-'+id,original_sha256:'7'.repeat(64),account,channel_id:'wechat',session_id:message.session.session_id,
        platform_session_id:'platform-'+message.session.session_id,platform_message_id:id}
      return {ref,authorized:{message,friend}}
    }
    const directBatch = vi.spyOn(internals,'processDirectBatch')
    const groupBatch = vi.spyOn(internals,'processGroupLaneBatch')
    const direct = input('31','private'), group = input('32','group'), mention = input('33','group',true)
    expect(await call({action:'read',ref:direct.ref})).toEqual({state:'unconfirmed'})
    transport.mockReturnValue(false)
    await expect(call({action:'submit',...direct})).rejects.toThrow()
    transport.mockReturnValue(true)
    await expect(call({action:'submit',...direct,authorized:{...direct.authorized,friend:{...friend,id:'other'}}})).rejects.toThrow()
    expect(calls).not.toContain('manager_llm')
    expect(await call({action:'submit',...group})).toEqual({state:'enqueued'})
    expect(await call({action:'read',ref:group.ref})).toEqual({state:'unconfirmed'})
    const other = {...mention, ref:{...mention.ref, account:{platform_account_id:'rebound'}}}
    expect(await call({action:'active',ref:other.ref})).toEqual({state:'unconfirmed'})
    expect(await call({action:'submit',...other})).toEqual({state:'unconfirmed'})
    expect(groupBatch).not.toHaveBeenCalled()
    const platformMention = {friend_id:'friend-two', platform_user_id:'platform-two'}
    mention.authorized.message.features.mentions = [platformMention]
    expect(await call({action:'submit',...mention})).toEqual({state:'enqueued'})
    expect(await call({action:'submit',...direct})).toEqual({state:'enqueued'})
    for (const {ref} of [group,mention,direct]) {
      await vi.waitFor(async()=>expect(await call({action:'read',ref})).toEqual({state:'recorded'}), {timeout:2500})
      for (const altered of [{account:{platform_account_id:'other'}},{platform_tenant_id:'other'},{platform_session_id:'other'},
        {platform_message_id:'other'},{original_sha256:'1'.repeat(64)},{receipt_id:'other'},{thread_id:'other'}]) {
        expect(await call({action:'read',ref:{...ref,...altered}})).toEqual({state:'unconfirmed'})
      }
    }
    const changed = { ...direct.authorized.message, content: { type:'text', text:'another original' } }
    expect(await call({action:'submit',ref:direct.ref,authorized:{message:changed,friend}})).toEqual({state:'unconfirmed'})
    const active = calls.filter(action=>action==='manager_llm').length
    expect(await call({action:'submit',...direct})).toEqual({state:'recorded'})
    expect(calls.filter(action=>action==='manager_llm')).toHaveLength(active)
    const read = agent as unknown as {managerStack:{store:{load(key:string):Promise<{recent:unknown[]}>}}}
    const dm = await read.managerStack.store.load('wechat::dm-scope')
    const grp = await read.managerStack.store.load('wechat::group-scope')
    expect(JSON.stringify(dm.recent)).toContain('31')
    expect(JSON.stringify(grp.recent)).toContain('32')
    expect(JSON.stringify(grp.recent)).toContain('33')
    expect(JSON.stringify(grp.recent)).toContain('@platform-two')
    expect(await call({action:'read',ref:other.ref})).toEqual({state:'unconfirmed'})
    await Promise.all([...directBatch.mock.results,...groupBatch.mock.results].map(result=>result.value))
  })

  it('binds channel append to the actual receiving Manager and refuses a changed account or ended episode', async () => {
    vi.stubEnv('CRABOT_MODULE_RUNTIME_ID','system-channel-qa')
    boot()
    let entered!:()=>void, finish!:()=>void
    const started = new Promise<void>(r=>{entered=r}), held = new Promise<void>(r=>{finish=r})
    hoisted.managerAdapter = {async *stream(p:unknown) {entered(); await held; yield* script.adapter.stream(p as never)}, updateConfig(){}}
    const api = agent as unknown as {methodHandlers: Map<string,(p:unknown)=>Promise<{state:string;turn_id?:string}>>;protectedSystemIntakeTransport():boolean}
    vi.spyOn(api,'protectedSystemIntakeTransport').mockReturnValue(true)
    const call = api.methodHandlers.get('receive_system_channel_handoff')!
    const batch = vi.spyOn(internals,'processDirectBatch')
    const input = (id:string) => {
      const message=makeMessage({id,type:'private',channelId:'wechat',sessionId:'live-dm'})
      const friend=makeFriend('f-1',{channel_identities:[{channel_id:'wechat',platform_user_id:'u-1',platform_display_name:'test'}]})
      return {authorized:{message,friend},ref:{receipt_id:'r-'+id,original_sha256:'6'.repeat(64),channel_id:'wechat',account:{platform_account_id:'original-bot'},
        platform_session_id:'one-platform-dm',session_id:'live-dm',platform_message_id:id}}
    }
    const initial=input('one'),second=input('two'),third=input('three')
    try {
      expect(await call({action:'submit',...initial})).toEqual({state:'enqueued'})
      await started
      const hint=await call({action:'active',ref:second.ref})
      expect(hint).toMatchObject({state:'active',turn_id:expect.any(String)})
      expect(await call({action:'active',ref:{...second.ref,account:{platform_account_id:'switched'}}})).toEqual({state:'unconfirmed'})
      expect(await call({action:'append',...second,turn_id:'different-episode'})).toEqual({state:'not_accepting'})
      expect(await call({action:'append',...second,turn_id:hint.turn_id})).toEqual({state:'recorded'})
      expect(await call({action:'read',ref:second.ref})).toEqual({state:'recorded'})
      expect(await call({action:'read',ref:{...second.ref,account:{platform_account_id:'switched'}}})).toEqual({state:'unconfirmed'})
      finish()
      await Promise.all(batch.mock.results.map(result=>result.value))
      expect(await call({action:'append',...third,turn_id:hint.turn_id})).toEqual({state:'not_accepting'})
      expect(await call({action:'read',ref:third.ref})).toEqual({state:'unconfirmed'})
    } finally {
      finish(); await Promise.allSettled(batch.mock.results.map(result=>result.value)); vi.unstubAllEnvs()
    }
  })

  function batchOf(messages: ChannelMessage[], friend = makeFriend('f-1')) {
    return messages.map((message) => ({ message, friend }))
  }

  function principal(): ResolvedPrincipalView | undefined {
    return internals.managerStack.principals.get(MANAGER_KEY)
  }

  async function workerToolNames(): Promise<string[]> {
    const runtime = internals.buildBuiltinWorkerRuntime({
      worker_id: 'w-probe',
      workspace: { root: dataDir.root },
      origin: { spawned_by_episode: MANAGER_KEY, trigger_type: 'message' },
      resolve_permissions: async () => principal()?.permissions ?? null,
    })
    await runtime.prepareTools()
    return runtime.tools().map(tool => tool.name)
  }

  /** 拦下真实 spawn（不起真 worker），只看 manager 递给 harness 的派活参数。 */
  function spyOnSpawn(): { calls: Array<Record<string, unknown>> } {
    const calls: Array<Record<string, unknown>> = []
    internals.managerStack.harness.spawnWorker = async (p: Record<string, unknown>) => {
      calls.push(p)
      return { worker_id: 'w-spawned', incarnations: [{ seq: 1, impl: 'builtin' }] }
    }
    return { calls }
  }

  beforeEach(async () => {
    calls = []
    rpcCalls = []
    sceneCalls = []
    permsResponse = FRIEND_PERMS
    sessionScopes = ['session-scope-1']
    reactionFails = false
    executionReady = true
    dataDir = await useTmpDataDir('inbound-pdb-')
  })

  afterEach(async () => {
    internals?.attentionScheduler.stopAll()
    internals?.managerStack.registry.dispose()
    vi.restoreAllMocks()
    await dataDir.restore()
  })

  it('本人 Core 拒绝保护核验时不运行私聊模型或发送已读回应，原消息保持', async () => {
    boot()
    executionReady = false
    const message = makeMessage({ id: 'direct-unready', text: '保留本人私聊消息' }), original = JSON.stringify(message)
    await internals.processDirectBatch([{ message, friend: makeFriend('f-1') }])
    expect(internals.rpcClient.callModuleManagerSensitive).toHaveBeenCalledWith('verify_execution_ready', {},
      'direct-batch-agent', { authorizationBearer: 'fixture-runtime-bearer', timeoutMs: 2000 })
    expect(script.streams).toHaveLength(0)
    expect(calls).not.toContain('add_reaction')
    expect(JSON.stringify(message)).toBe(original)
  })

  describe.each(['private', 'group'] as const)('渠道入站 %s → 下一次 LLM 请求', (type) => {
    it.each(['initializing', 'llm_running'])('后续消息在 %s 到达时注入同一 episode', async (arrival) => {
      boot([[sendMessageBlock({ channelId: 'wechat', sessionId: 'sess-1', text: '已处理' })]])
      const gate = () => {
        let resolve!: () => void
        const promise = new Promise<void>((r) => { resolve = r })
        return { promise, resolve }
      }
      const permissionsEntered = gate()
      const permissionsRelease = gate()
      const firstTurnEntered = gate()
      const firstTurnRelease = gate()
      const secondTurnEntered = gate()
      const secondTurnRelease = gate()
      const reactionRelease = gate()
      const requests: string[] = []
      hoisted.managerAdapter = {
        async *stream(params: LLMStreamParams) {
          requests.push(JSON.stringify(params.messages))
          if (requests.length === 1) {
            firstTurnEntered.resolve()
            await firstTurnRelease.promise
          }
          if (requests.length === 2) {
            secondTurnEntered.resolve()
            await secondTurnRelease.promise
          }
          yield* script.adapter.stream(params)
        },
        updateConfig: () => {},
      }

      let firstPermissions = true
      const rpcCall = internals.rpcClient.call
      vi.spyOn(internals.rpcClient, 'call').mockImplementation(async (...args) => {
        if (args[1] === 'resolve_principal_permissions' && firstPermissions) {
          firstPermissions = false
          permissionsEntered.resolve()
          await permissionsRelease.promise
        }
        if (args[1] === 'add_reaction') await reactionRelease.promise
        return rpcCall(...args)
      })
      const direct = vi.spyOn(internals, 'processDirectBatch')
      const group = vi.spyOn(internals, 'processGroupLaneBatch')
      const route = vi.spyOn(internals.managerStack.registry, type === 'private' ? 'routeHumanMessages' : 'routeAttentionFlush')
      const report = vi.spyOn(internals.attentionScheduler, 'reportResult')
      const deliver = (id: string) => internals.onEvent(authorizedEvent({
        message: makeMessage({ id, type, mention: type === 'group', text: `turn-input-${id}` }),
        friend: makeFriend('f-1'),
      }))
      const handlers = () => [...direct.mock.results, ...group.mock.results].map((r) => r.value as Promise<void>)

      try {
        await deliver('first')
        await permissionsEntered.promise
        if (arrival === 'llm_running') {
          permissionsRelease.resolve()
          await firstTurnEntered.promise
        }
        await deliver('second')
        await deliver('third')
        if (arrival === 'initializing') {
          expect(handlers()).toHaveLength(1)
          expect(requests).toHaveLength(0)
          permissionsRelease.resolve()
          await firstTurnEntered.promise
        }

        // 首轮 LLM 和 reaction 均未结束；后续输入已经越过 lane 进入 Manager。
        await vi.waitFor(() => {
          const ids = internals.managerStack.registry.snapshotHumanInbound(MANAGER_KEY)
            .map((fact) => fact.message.platform_message_id)
          expect(ids).toEqual(expect.arrayContaining(['first', 'second', 'third']))
        })
        await Promise.all(handlers().slice(1))
        await deliver('second')
        await Promise.all(handlers().slice(1))
        expect(requests).toHaveLength(1)
        expect(report).not.toHaveBeenCalled()
        reactionRelease.resolve()
        firstTurnRelease.resolve()
        await secondTurnEntered.promise
        const reacted = () => rpcCalls.filter((c) => c.method === 'add_reaction').map((c) => c.params.platform_message_id)
        await vi.waitFor(() => expect(reacted()).toContain('first'))
        expect(reacted()).not.toContain('third')
        expect(report).not.toHaveBeenCalled()
        secondTurnRelease.resolve()
        await vi.waitFor(() => expect(reacted()).toContain('third'))
        await Promise.all(handlers())

        expect(requests.length).toBeGreaterThanOrEqual(2)
        for (const id of ['second', 'third']) {
          expect(requests[1].split(`turn-input-${id}`)).toHaveLength(2)
        }
        if (arrival === 'llm_running') expect(requests[0]).not.toContain('turn-input-second')
        const results = await Promise.all(route.mock.results.map((r) => r.value)) as EpisodeResult[]
        expect(results.filter((result) => result.episodeId !== '')).toHaveLength(1)
        expect(results[0]).toMatchObject({ outcome: 'completed', repliedToHuman: true })
        if (type === 'group') {
          expect(report).toHaveBeenCalledWith('sess-1', true)
          expect(report.mock.calls.every(([, replied]) => replied)).toBe(true)
        }
      } finally {
        permissionsRelease.resolve()
        reactionRelease.resolve()
        firstTurnRelease.resolve()
        secondTurnRelease.resolve()
        // 失败断言也要收完后台 handler，避免下一批落盘晚于临时目录清理。
        let count: number
        do {
          count = handlers().length
          await Promise.allSettled(handlers())
          await new Promise(setImmediate)
        } while (handlers().length !== count)
      }
    })
  })

  // ==========================================================================
  // 批合并：整批一次性递给 manager
  // ==========================================================================

  describe('整批递给 manager（变异靶 M2）', () => {
    it('连接恢复前30秒静默且不占用通知冷却，30秒后才简短提示', async () => {
      boot()
      const event = {
        type: 'llm_retry' as const, retryMode: 'connection_recovery' as const,
        turn: 1, attempt: 1, maxAttempts: Number.MAX_SAFE_INTEGER, source: 'stream' as const,
        elapsedMs: 5_000, error: 'TypeError: fetch failed → ECONNRESET',
      }
      for (const elapsedMs of [undefined, 0, 5_000, 29_999]) {
        await internals.sendManagerLlmRetry('wechat::sess-1', { ...event, elapsedMs })
      }
      expect(rpcCalls.filter((call) => call.method === 'send_message')).toHaveLength(0)
      expect(internals.llmRecoverySentAt.size).toBe(0)
      await internals.sendManagerLlmRetry('wechat::sess-1', { ...event, elapsedMs: 30_000 })
      const sends = rpcCalls.filter((call) => call.method === 'send_message')
      expect(sends).toHaveLength(1)
      expect(sends[0].params).toMatchObject({
        session_id: 'sess-1', content: { type: 'text', text: '模型连接暂时不稳定，正在自动重试。' },
      })
      expect(internals.failLoudSentAt.size).toBe(0)
    })

    it('连接恢复通知按当前会话投递、脱敏和冷却，投递失败不影响后续失败告知', async () => {
      boot()
      internals.knownSecrets.add('private-test-credential')
      const event = {
        type: 'llm_retry' as const, retryMode: 'connection_recovery' as const,
        turn: 1, attempt: 2, maxAttempts: Number.MAX_SAFE_INTEGER, source: 'stream' as const,
        elapsedMs: 185_000, error: 'stream ttfb timeout; private-test-credential',
      }
      await internals.sendManagerLlmRetry('wechat::sess-1', { ...event, retryMode: 'bounded_retry' })
      expect(rpcCalls.filter((call) => call.method === 'send_message')).toHaveLength(0)
      await internals.sendManagerLlmRetry('wechat::sess-1', event)
      await internals.sendManagerLlmRetry('wechat::sess-1', { ...event, attempt: 3 })
      let sends = rpcCalls.filter((call) => call.method === 'send_message')
      expect(sends).toHaveLength(1)
      expect(sends[0].params).toMatchObject({ session_id: 'sess-1', content: { text: '模型连接暂时不稳定，正在自动重试。' } })
      expect(JSON.stringify(sends)).not.toContain('stream ttfb timeout')
      expect(JSON.stringify(sends)).not.toContain('private-test-credential')
      expect(JSON.stringify(sends)).not.toContain(String(Number.MAX_SAFE_INTEGER))
      expect(internals.failLoudSentAt.size).toBe(0)
      internals.llmRecoverySentAt.set('wechat::sess-1', Date.now() - 301_000)
      await internals.sendManagerLlmRetry('wechat::sess-1', { ...event, attempt: 4 })
      sends = rpcCalls.filter((call) => call.method === 'send_message')
      expect(sends).toHaveLength(2)
      internals.rpcClient.call = async () => { throw new Error('channel unavailable') }
      await expect(internals.sendManagerLlmRetry('wechat::other-session', event)).resolves.toBeUndefined()
      expect(internals.failLoudSentAt.size).toBe(0)
    })

    it('批内每条消息都进 manager 的这一轮上下文，只跑一个 episode', async () => {
      boot()
      await internals.processDirectBatch(
        batchOf([
          makeMessage({ id: 'm-1', type: 'private', text: '第一条' }),
          makeMessage({ id: 'm-2', type: 'private', text: '第二条' }),
        ]),
      )

      const rendered = String(script.streams[0].messages[0].content)
      expect(rendered).toContain('第一条')
      expect(rendered).toContain('第二条')
      // Task 4 的渲染器：message_id 必须在，manager 才能 get_message / reply
      expect(rendered).toContain('id="m-1"')
      expect(rendered).toContain('id="m-2"')
      // 私聊走 human_messages（不是 attention_flush）——文案不同，混用会让 manager 把
      // 刚说的话当成"攒了一会儿才递过来的"
      expect(rendered).toContain('[人类消息]')
      expect(rendered).not.toContain('补齐')
    })

    it('发言者取批内最后一条：权限、场景画像、台账归档键都按他解析', async () => {
      boot()
      await internals.processDirectBatch([
        { message: makeMessage({ id: 'm-1', type: 'private', text: '第一条' }), friend: makeFriend('f-1') },
        { message: makeMessage({ id: 'm-2', type: 'private', text: '第二条' }), friend: makeFriend('f-2') },
      ])

      expect(principal()!.principal.friend?.id).toBe('f-2')
      const resolveCall = rpcCalls.find((c) => c.method === 'resolve_principal_permissions')
      expect(resolveCall!.params).toMatchObject({ sender_friend_id: 'f-2', session_id: 'sess-1', session_type: 'private' })
      expect(sceneCalls[0]).toMatchObject({ channelId: 'wechat', sessionId: 'sess-1', sessionType: 'private', friendId: 'f-2' })
    })

    it('空 batch 直接返回：既不打已读也不唤醒 manager', async () => {
      boot()
      await internals.processDirectBatch([])

      expect(calls).toEqual([])
      expect(script.streams).toHaveLength(0)
    })
  })

  // ==========================================================================
  // reaction：Manager 接收 wake 后打批内最后一条（变异靶 M8 / M2）
  // ==========================================================================

  describe('已读回应（变异靶 M8 / M2）', () => {
    it('给批内最后一条打"已读"回应，kind=acknowledged、落在本会话', async () => {
      boot()
      await internals.processDirectBatch(
        batchOf([
          makeMessage({ id: 'm-1', type: 'private', text: '第一条' }),
          makeMessage({ id: 'm-2', type: 'private', text: '第二条' }),
        ]),
      )

      const reaction = rpcCalls.find((c) => c.method === 'add_reaction')
      expect(reaction).toBeDefined()
      expect(reaction!.port).toBe(WECHAT_PORT)
      expect(reaction!.params).toEqual({
        session_id: 'sess-1',
        platform_message_id: 'm-2',
        kind: 'acknowledged',
      })
    })

    it('Manager 成功收到 LLM 响应后才 reaction，仍不依赖 LLM 决策结果', async () => {
      boot([[sendMessageBlock({ channelId: 'wechat', sessionId: 'sess-1', text: '在的' })]])

      await internals.processDirectBatch(batchOf([makeMessage({ id: 'm-1', type: 'private' })]))

      // 提交前先完成身份/场景解析。reaction 是非阻塞外显，可能与后续工具/LLM 并发。
      expect(calls.indexOf('add_reaction')).toBeGreaterThan(calls.indexOf('resolve_permissions'))
      expect(calls.indexOf('add_reaction')).toBeGreaterThan(calls.indexOf('resolve_scene_profile'))
    })

    it('只有 registry 通知包含输入的 LLM 请求成功时才 reaction', async () => {
      boot()
      internals.managerStack.registry.routeHumanMessages = async (...args: unknown[]) => {
        calls.push('manager_accepted')
        const callbacks = args[5] as { onLlmResponse?: (messageId: string) => Promise<void> }
        void callbacks.onLlmResponse?.('m-1')
        return { episodeId: 'ep-1', outcome: 'completed', turns: 0, consumedEvents: true, repliedToHuman: false }
      }

      await internals.processDirectBatch(batchOf([makeMessage({ id: 'm-1', type: 'private' })]))

      expect(calls).toContain('manager_accepted')
      expect(calls).toContain('add_reaction')
    })

    it('manager 决定沉默时 reaction 仍然发过（"我看到了"不依赖决策结果）', async () => {
      boot([]) // 空脚本 = manager 一句话都不说

      await internals.processDirectBatch(batchOf([makeMessage({ id: 'm-1', type: 'private' })]))

      expect(rpcCalls.find((c) => c.method === 'add_reaction')).toBeDefined()
      expect(rpcCalls.find((c) => c.method === 'send_message')).toBeUndefined()
    })

    it('重复来源不再启动 LLM 或第二次 reaction', async () => {
      boot()
      const message = makeMessage({ id: 'm-duplicate', type: 'private' })

      await internals.processDirectBatch(batchOf([message]))
      const streamCount = script.streams.length
      const reactionCount = rpcCalls.filter((c) => c.method === 'add_reaction').length

      await internals.processDirectBatch(batchOf([message]))

      expect(script.streams).toHaveLength(streamCount)
      expect(rpcCalls.filter((c) => c.method === 'add_reaction')).toHaveLength(reactionCount)
    })

    it('channel 不支持 add_reaction 时不阻断 manager（RPC 抛错只 warn）', async () => {
      reactionFails = true
      boot([[sendMessageBlock({ channelId: 'wechat', sessionId: 'sess-1', text: '在的' })]])

      await internals.processDirectBatch(batchOf([makeMessage({ id: 'm-1', type: 'private' })]))

      expect(script.streams.length).toBeGreaterThan(0)
      expect(rpcCalls.find((c) => c.method === 'send_message')).toBeDefined()
    })
  })

  // ==========================================================================
  // 权限身份解析（变异靶 M4）—— 数据源从 dispatcher-executor 换成 ManagerPrincipalStore
  // ==========================================================================

  describe('权限身份解析（变异靶 M4）', () => {
    it('解析出的身份随 spawn 下传，决定这轮派出去的 worker 能用哪些工具', async () => {
      boot([[spawnWorkerBlock()]])
      const spawn = spyOnSpawn()
      await internals.processDirectBatch(batchOf([makeMessage({ id: 'm-1', type: 'private' })]))

      // 解析请求打的是 admin，带的是这条私聊会话的身份三元组
      const resolveCall = rpcCalls.find((c) => c.method === 'resolve_principal_permissions')
      expect(resolveCall).toBeDefined()
      expect(resolveCall!.port).toBe(ADMIN_PORT)
      expect(resolveCall!.params).toMatchObject({
        sender_friend_id: 'f-1',
        session_id: 'sess-1',
        session_type: 'private',
      })

      // 派活时记录发起人和当时的权限，执行前再按主体刷新。
      expect(spawn.calls).toHaveLength(1)
      const params = spawn.calls[0] as {
        origin: { creator_friend_id?: string }
        principal_permissions?: ResolvedPermissions
      }
      expect(params.origin.creator_friend_id).toBe('f-1')
      expect(params.principal_permissions).toEqual(FRIEND_PERMS)

      // 语义落点：这个 worker 真的看得到 Bash（shell 开）、看不到写文件工具（file_io 关）
      const names = await workerToolNames()
      expect(names).toContain('Bash')
      expect(names).not.toContain('Read')
      expect(names).not.toContain('Write')
      expect(names).not.toContain('Edit')
    })

    it('解析失败时不写入身份，worker 不获得需要主体授权的工具', async () => {
      boot()
      permsResponse = 'throw'
      await internals.processDirectBatch(batchOf([makeMessage({ id: 'm-1', type: 'private' })]))

      expect(principal()!.permissions).toBeNull()
      const names = await workerToolNames()
      expect(names).not.toContain('Bash')
      expect(names).not.toContain('Read')
      expect(names).not.toContain('Write')
      expect(names).not.toContain('Edit')
      expect(names).not.toContain('send_message')
    })
  })

  // ==========================================================================
  // memory 权限档位（变异靶 M5）—— 断言落到 memory 模块真的收到的可见范围
  // ==========================================================================

  describe('memory 权限档位（变异靶 M5）', () => {
    it('按该 friend 解析出的 memory_scopes 授权读写，不是 public/全局', async () => {
      boot(memoryTurns())
      await internals.processDirectBatch(batchOf([makeMessage({ id: 'm-1', type: 'private' })]))

      const search = rpcCalls.find((c) => c.method === 'search_short_term')
      expect(search, 'manager 真实工具面上的 search_memory 应当打到 memory 模块').toBeDefined()
      expect(search).toMatchObject({ port: MEMORY_PORT, sensitive: true })
      expect(search!.params.accessible_scopes).toEqual(['friend-scope-a', 'friend-scope-b'])
      expect(search!.params.access_context).toEqual({
        actor_kind: 'conversation', memory_enabled: true, scene: { type: 'friend', friend_id: 'f-1' },
      })

      // 同一份档位随 spawn 下传给 worker
      expect(principal()!.memory).toEqual({
        write_visibility: 'internal',
        write_scopes: ['friend-scope-a', 'friend-scope-b'],
        read_min_visibility: 'internal',
        read_accessible_scopes: ['friend-scope-a', 'friend-scope-b'],
      })
    })

    it('身份解析失败时私聊仅保留本会话范围，不读旧配置、不发起记忆搜索', async () => {
      boot(memoryTurns())
      permsResponse = 'throw'
      await internals.processDirectBatch(batchOf([makeMessage({ id: 'm-1', type: 'private' })]))

      expect(calls).not.toContain('get_session_config')
      expect(principal()!.permissions).toBeNull()
      expect(principal()!.memory.read_accessible_scopes).toEqual(['sess-1'])
      expect(script.streams.length).toBeGreaterThanOrEqual(2) // 已走到脚本中的搜索轮次
      expect(rpcCalls.filter(c => c.port === MEMORY_PORT)).toEqual([])
    })
  })

  // ==========================================================================
  // 场景画像 + crab_self_handle（plan §一 5b / 5d）
  // ==========================================================================

  describe('对话对象档案（plan §一 5b / 5d）', () => {
    it('场景画像与本渠道 @handle 真的进了 manager 的 system prompt', async () => {
      boot()
      await internals.processDirectBatch(batchOf([makeMessage({ id: 'm-1', type: 'private' })]))

      const sys = script.streams[0].systemPrompt as string
      expect(sys).toContain('## 对话对象档案')
      expect(sys).toContain('这个人喜欢直接给结论')
      // 多 bot 群里"哪个 @ 是发给我的"的唯一依据（缓存在 handleMessageReceived 里填）
      expect(sys).toContain('@crabot_wx')
    })
  })

  // ==========================================================================
  // 顺序与阻塞语义
  // ==========================================================================

  describe('顺序与阻塞语义', () => {
    it('一轮的固定顺序：唤醒边界解析身份 → manager 提交 → reaction → 说话', async () => {
      boot([[sendMessageBlock({ channelId: 'wechat', sessionId: 'sess-1', text: '收到，我看一下' })], []])

      await internals.processDirectBatch(batchOf([makeMessage({ id: 'm-1', type: 'private' })]))

      expect(calls.filter((c) => c !== 'manager_llm' || true)).toEqual([
        'resolve_permissions',
        'resolve_scene_profile',
        'manager_llm',
        'add_reaction',
        'send_message',
        'manager_llm',
      ])
      const sent = rpcCalls.find((c) => c.method === 'send_message')
      expect(sent!.port).toBe(WECHAT_PORT)
      expect(sent!.params).toMatchObject({ session_id: 'sess-1', content: { type: 'text', text: '收到，我看一下' } })
    })

    it('lane handler 必须等 manager episode 结束才返回（fire-and-forget 会让兜底没有落点）', async () => {
      let release: () => void = () => {}
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      boot()
      const inner = hoisted.managerAdapter as { stream: (p: unknown) => AsyncGenerator<unknown> }
      hoisted.managerAdapter = {
        async *stream(params: unknown) {
          await gate
          yield* inner.stream(params)
        },
        updateConfig: () => {},
      }

      let returned = false
      const p = internals
        .processDirectBatch(batchOf([makeMessage({ id: 'm-1', type: 'private' })]))
        .then(() => {
          returned = true
        })

      await new Promise((resolve) => setImmediate(resolve))
      expect(returned, 'manager 还没跑完 lane handler 就返回了 = fire-and-forget').toBe(false)

      release()
      await p
      expect(returned).toBe(true)
      expect(script.streams.length).toBeGreaterThan(0)
    })

    it('唤醒在 Manager 接收前抛错：lane 不炸，且不发已读回应', async () => {
      boot()
      internals.managerStack.registry.routeHumanMessages = async () => {
        throw new Error('route boom')
      }

      await expect(
        internals.processDirectBatch(batchOf([makeMessage({ id: 'm-1', type: 'private' })])),
      ).resolves.toBeUndefined()

      expect(rpcCalls.find((c) => c.method === 'add_reaction')).toBeUndefined()
    })

    /**
     * plan §三 的 F1 形态：LLM 挂掉时 `ManagerLoop` 记 `outcome:'failed'` 并把事件推回
     * mailbox，**不抛**——所以只靠 try/catch 抓不住最常见的那种失败。
     */
    it('manager episode 失败（LLM 挂）不把异常抛回 lane', async () => {
      boot()
      hoisted.managerAdapter = {
        // eslint-disable-next-line require-yield
        async *stream() {
          calls.push('manager_llm')
          throw new Error('LLM boom')
        },
        updateConfig: () => {},
      }

      await expect(
        internals.processDirectBatch(batchOf([makeMessage({ id: 'm-1', type: 'private' })])),
      ).resolves.toBeUndefined()

      expect(calls).toContain('manager_llm')
    })
  })

  // ==========================================================================
  // fail-loud 兜底（plan §三）
  //
  // 风险面：manager episode 失败 → agent 活着、health 还是绿的，但它完全不回话。
  // LLM 兜底必须有请求边界来源；普通异常、取消和静默完成均不发送：
  //
  // | 形态 | 触发 | 抛错? | 兜底? |
  // |---|---|---|---|
  // | F1 已确证 LLM 失败 | `outcome='failed'` + llmFailure | 不抛 | 发 |
  // | F2 本地中途抛错（adapter thunk / store IO） | 抛 | 抛 | 不发 |
  // | F3 静默完成（manager 决定不说话） | `outcome='completed'` + 没出声 | 不抛 | **不发** |
  // ==========================================================================

  describe('fail-loud 兜底（plan §三）', () => {
    /** 让 registry 按 F1 的样子返回：正常 resolve，只是 outcome 是 failed。 */
    function stubOutcome(outcome: 'failed' | 'aborted' | 'completed'): void {
      internals.managerStack.registry.routeHumanMessages = async () => {
        calls.push('manager_llm')
        return { episodeId: 'ep-1', llmFailure: outcome === 'failed' ? true as const : undefined, outcome, turns: 1, consumedEvents: outcome === 'completed', repliedToHuman: false }
      }
    }

    function failLoudText(): string | undefined {
      const sent = rpcCalls.find((c) => c.method === 'send_message')
      if (!sent) return undefined
      return (sent.params.content as { text: string } | undefined)?.text
    }

    it('F1：真实 loop 里 LLM 挂掉（不抛错）时人类仍然收到一条明确回复', async () => {
      boot()
      hoisted.managerAdapter = {
        // eslint-disable-next-line require-yield
        async *stream() {
          calls.push('manager_llm')
          throw new Error('LLM boom')
        },
        updateConfig: () => {},
      }

      await internals.processDirectBatch(batchOf([makeMessage({ id: 'm-1', type: 'private' })]))

      const sent = rpcCalls.find((c) => c.method === 'send_message')
      expect(sent, 'F1 下人类什么都收不到 = 本次兜底的整个存在理由落空').toBeDefined()
      expect(sent!.port).toBe(WECHAT_PORT)
      expect(sent!.params.session_id).toBe('sess-1')
      expect(failLoudText()).toContain('管理员')
      expect(failLoudText()).toContain('LLM boom')
    })

    it.each([5_000, 30_000])('连接恢复已用%s毫秒后最终失败，仍立即明确告知', async (elapsedMs) => {
      boot()
      await internals.sendManagerLlmRetry(MANAGER_KEY, {
        type: 'llm_retry', retryMode: 'connection_recovery', turn: 1,
        attempt: 1, maxAttempts: Number.MAX_SAFE_INTEGER, source: 'stream',
        elapsedMs, error: 'ECONNRESET',
      })
      internals.managerStack.registry.routeHumanMessages = async () => ({
        episodeId: 'ep-stopped', outcome: 'failed', turns: 1,
        consumedEvents: false, repliedToHuman: false, llmFailure: true, error: 'LLM 恢复已终止',
      })
      await internals.processDirectBatch(batchOf([makeMessage({ id: 'recovery-stopped', type: 'private' })]))
      const sends = rpcCalls.filter((call) => call.method === 'send_message')
      expect(sends).toHaveLength(elapsedMs < 30_000 ? 1 : 2)
      expect((sends[sends.length - 1].params.content as { text: string }).text).toContain('LLM 恢复已终止')
      expect((sends[sends.length - 1].params.content as { text: string }).text).toContain('没处理完')
    })

    /**
     * **判据里的 outcome 那一管**：这里 registry 正常 resolve、一个异常都不抛，
     * 只有 `outcome` 是 failed。去掉 outcome 判据（只留 catch）这条必挂。
     */
    it('F1：episode 正常 resolve 但 outcome=failed 时也必须兜底（只 catch 抓不住）', async () => {
      boot()
      stubOutcome('failed')

      await internals.processDirectBatch(batchOf([makeMessage({ id: 'm-1', type: 'private' })]))

      expect(failLoudText()).toContain('failed')
      expect(failLoudText()).toContain('管理员')
    })

    it('主动取消不发送 LLM 兜底', async () => {
      boot()
      stubOutcome('aborted')

      await internals.processDirectBatch(batchOf([makeMessage({ id: 'm-1', type: 'private' })]))

      expect(failLoudText()).toBeUndefined()
      expect(internals.failLoudSentAt.size).toBe(0)
    })

    /** F2：loop 本身起不来（`adapter()` thunk 抛、store IO 抛）——异常冒到 lane handler。 */
    it('本地 store 异常不发送 LLM 兜底', async () => {
      boot()
      internals.managerStack.registry.routeHumanMessages = async () => {
        throw new Error('store IO boom')
      }

      await internals.processDirectBatch(batchOf([makeMessage({ id: 'm-1', type: 'private' })]))

      expect(failLoudText()).toBeUndefined()
      expect(internals.failLoudSentAt.size).toBe(0)
    })

    it('失败通知先脱敏已知凭证，再截断错误正文', async () => {
      boot()
      const secret = 'credential-without-provider-prefix-0123456789'
      internals.knownSecrets.add(secret)
      hoisted.managerAdapter = {
        updateConfig() {},
        async *stream() { throw new Error(`AUTH_DENIED ${'x'.repeat(170)} ${secret}`) },
      }
      await internals.processDirectBatch(batchOf([makeMessage({ id: 'secret-failure', type: 'private' })]))
      expect(failLoudText()).toContain('AUTH_DENIED')
      expect(failLoudText()).not.toContain('credential-without-provider')
    })

    /**
     * 文案必须能指导下一步动作。model slot 没配不是故障而是配置没做完，
     * 笼统的"我出错了"会让人类和管理员都无从下手。
     */
    it('F2：manager model slot 没配时，文案说清"去 Admin 配 manager 槽位"', async () => {
      boot()
      internals.managerStack.registry.routeHumanMessages = async () => {
        throw new Error(
          "[ManagerLoop] model_config 缺少 'manager' 与 'powerful' 两个 slot，manager loop 无法解析可用的 LLM 连接信息",
        )
      }

      await internals.processDirectBatch(batchOf([makeMessage({ id: 'm-1', type: 'private' })]))

      const text = failLoudText()!
      expect(text).toContain('Admin')
      expect(text).toContain('manager')
      expect(text).toContain('槽位')
    })

    it('failed 没有明确 LLM 来源时不误报、不占用通知冷却', async () => {
      boot()
      internals.managerStack.registry.routeHumanMessages = async () => ({
        episodeId: 'local', outcome: 'failed', error: 'ENOENT: local file', turns: 0, consumedEvents: false, repliedToHuman: false,
      })
      await internals.processDirectBatch(batchOf([makeMessage({ id: 'local', type: 'private' })]))
      expect(failLoudText()).toBeUndefined()
      expect(internals.failLoudSentAt.size).toBe(0)
      stubOutcome('failed')
      await internals.processDirectBatch(batchOf([makeMessage({ id: 'provider', type: 'private' })]))
      expect(failLoudText()).toContain('管理员')
    })

    it('F3：episode 正常完成但 manager 决定沉默时，一个字都不发', async () => {
      boot([]) // 空脚本 = manager 一句话都不说

      await internals.processDirectBatch(batchOf([makeMessage({ id: 'm-1', type: 'private' })]))

      expect(rpcCalls.find((c) => c.method === 'send_message')).toBeUndefined()
      // 但 react 照发（"我看到了"与"我回话了"是两件事）
      expect(rpcCalls.find((c) => c.method === 'add_reaction')).toBeDefined()
    })

    it('F3：私聊连续静默到阈值时记一条 warn（只记日志，仍然不发消息）', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      boot([])

      for (let i = 0; i < 3; i++) {
        await internals.processDirectBatch(batchOf([makeMessage({ id: `m-${i}`, type: 'private' })]))
      }

      expect(warn.mock.calls.some((c) => String(c[0]).includes('连续 3 轮'))).toBe(true)
      expect(rpcCalls.find((c) => c.method === 'send_message')).toBeUndefined()
    })

    /**
     * F1 会把整批输入推回 mailbox 下次重投，同一批消息会**反复**触发失败。
     * 没有冷却 = 故障期间往用户脸上刷屏。
     */
    it('冷却去重：连续三轮失败只告诉人类一次', async () => {
      boot()
      stubOutcome('failed')

      for (let i = 0; i < 3; i++) {
        await internals.processDirectBatch(batchOf([makeMessage({ id: `m-${i}`, type: 'private' })]))
      }

      expect(rpcCalls.filter((c) => c.method === 'send_message')).toHaveLength(1)
    })

    it('冷却按 key 隔离：另一个会话失败照样告诉那边的人', async () => {
      boot()
      stubOutcome('failed')

      await internals.processDirectBatch(batchOf([makeMessage({ id: 'm-1', type: 'private' })]))
      await internals.processDirectBatch(
        batchOf([makeMessage({ id: 'm-2', type: 'private', sessionId: 'sess-2' })]),
      )

      const sent = rpcCalls.filter((c) => c.method === 'send_message')
      expect(sent).toHaveLength(2)
      expect(sent.map((c) => c.params.session_id)).toEqual(['sess-1', 'sess-2'])
    })

    it('冷却窗口过去之后可以再告诉一次（不是一次性哑掉）', async () => {
      boot()
      stubOutcome('failed')

      await internals.processDirectBatch(batchOf([makeMessage({ id: 'm-1', type: 'private' })]))
      // 把台账往前拨 6 分钟（窗口 5 分钟）
      internals.failLoudSentAt.set('wechat::sess-1', Date.now() - 6 * 60 * 1000)
      await internals.processDirectBatch(batchOf([makeMessage({ id: 'm-2', type: 'private' })]))

      expect(rpcCalls.filter((c) => c.method === 'send_message')).toHaveLength(2)
    })

    /**
     * 兜底路径与 manager 栈零共享：manager 已经彻底坏掉（registry 直接抛）时，
     * 这条回复仍然要发得出去——它只依赖 rpcClient + channel 端口。
     */
    it('兜底走裸 send_message RPC，不经 manager 工具面', async () => {
      boot()
      internals.managerStack.registry.routeHumanMessages = async () => ({
        episodeId: 'failed-llm', outcome: 'failed', llmFailure: true, turns: 0, consumedEvents: false, repliedToHuman: false,
      })

      await internals.processDirectBatch(batchOf([makeMessage({ id: 'm-1', type: 'private' })]))

      const sent = rpcCalls.find((c) => c.method === 'send_message')!
      expect(sent.port).toBe(WECHAT_PORT)
      // channel 的 SendMessageParams 形状：`{session_id, content}`（不是 `{message}`）
      expect(sent.params).toMatchObject({ session_id: 'sess-1', content: { type: 'text' } })
      // manager 一次 LLM 都没起来过
      expect(calls).not.toContain('manager_llm')
    })

    it('channel 也挂了时兜底失败只记日志，不把异常抛回 lane', async () => {
      boot()
      internals.managerStack.registry.routeHumanMessages = async () => ({
        episodeId: 'failed-llm', outcome: 'failed', llmFailure: true, turns: 0, consumedEvents: false, repliedToHuman: false,
      })
      const realCall = internals.rpcClient.call
      internals.rpcClient.call = async (port, method, params, from) => {
        if (method === 'send_message') throw new Error('channel down')
        return realCall(port, method, params, from)
      }

      await expect(
        internals.processDirectBatch(batchOf([makeMessage({ id: 'm-1', type: 'private' })])),
      ).resolves.toBeUndefined()
    })
  })
})
