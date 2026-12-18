import { randomUUID } from 'node:crypto'
import { voiceOutputPort } from '../../src/manager/voice-output-port.js'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import {
  ManagerRegistry,
  SYSTEM_TASKS_MANAGER_KEY,
  MAX_SELF_WAKE_CHAIN,
  type ManagerRegistryDeps,
} from '../../src/manager/registry.js'
import {
  laneBatchToWakeEvent,
  attentionFlushToWakeEvent,
  shouldWakeOnHarnessEvent,
} from '../../src/manager/inbound-adapters.js'
import { DailyReflection, buildDailyReflectionTools } from '../../src/manager/daily-reflection.js'
import { ManagerSessionStore } from '../../src/manager/session-store.js'
import { TrustedHumanInputStore } from '../../src/manager/trusted-human-input-store.js'
import type { EpisodeResult, WakeEvent } from '../../src/manager/loop.js'
import type { CompactionPolicy } from '../../src/manager/compaction.js'
import type { ManagerKey } from '../../src/manager/types.js'
import type { ChannelMessage, Friend } from '../../src/types.js'
import { LedgerStore } from '../../src/workers/harness/ledger-store.js'
import type { LedgerWorker } from '../../src/workers/harness/ledger-types.js'
import { WorkerHarness } from '../../src/workers/harness/harness.js'
import { WorkspaceManager } from '../../src/workers/harness/workspace-manager.js'
import type { WorkerAdapter } from '../../src/workers/types.js'
import { BgEntityRegistry } from '../../src/engine/bg-entities/registry.js'
import { readReviewBackgrounds } from '../../src/engine/bg-entities/review-facts.js'
import type {
  ActivityContextAdmissionReceipt,
  HarnessEvent,
  HarnessEventKind,
} from '../../src/workers/harness/worker-events.js'
import { defineTool, type LLMAdapter, type LLMStreamParams } from '../../src/engine/index.js'
import { chunksFromContent } from '../engine/helpers/mock-stream.js'
import { buildManagerToolFace } from '../../src/manager/tools/tool-face.js'
import { createCrabMemoryServer } from '../../src/mcp/crab-memory.js'
import { QueryEstablishmentError } from '../../src/workers/errors.js'
import { ManagerWorkboardStore } from '../../src/manager/workboard-store.js'
import { TraceStore } from '../../src/core/trace-store.js'
import { buildWorkboardTools } from '../../src/manager/tools/workboard-tools.js'
import { BUILTIN_WORKER_PERMISSIONS } from '../../src/workers/builtin/runtime.js'

// --- Fixtures / helpers（与 tests/manager/loop.test.ts 同一套约定） ---

interface TurnScript {
  readonly text?: string
  readonly toolCalls?: ReadonlyArray<{ readonly name: string; readonly id: string; readonly input: Record<string, unknown> }>
  readonly stopReason: 'end_turn' | 'tool_use' | 'max_tokens'
}

function isAssistantTextEndTurnReminder(params: LLMStreamParams): boolean {
  const last = params.messages[params.messages.length - 1]
  return typeof last?.content === 'string' && last.content.startsWith('[系统提醒] 你刚才直接输出了一段文字')
}

function makeAdapter(): { readonly adapter: LLMAdapter; readonly queue: TurnScript[]; readonly calls: LLMStreamParams[] } {
  const queue: TurnScript[] = []
  const calls: LLMStreamParams[] = []
  const adapter: LLMAdapter = {
    async *stream(params: LLMStreamParams) {
      calls.push({ ...params, messages: [...params.messages] })
      if (isAssistantTextEndTurnReminder(params)) {
        yield* chunksFromContent([], 'end_turn', { inputTokens: 10, outputTokens: 5 })
        return
      }
      const r = queue.shift() ?? { text: '(默认回复)', stopReason: 'end_turn' as const }
      const content: unknown[] = r.text ? [{ type: 'text', text: r.text }] : []
      for (const toolCall of r.toolCalls ?? []) {
        content.push({ type: 'tool_use', id: toolCall.id, name: toolCall.name, input: toolCall.input })
      }
      yield* chunksFromContent(content, r.stopReason, { inputTokens: 10, outputTokens: 5 })
    },
    updateConfig: () => {},
  }
  return { adapter, queue, calls }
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

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

let scheduleSequence = 0
function scheduleWake(params: {
  scheduleId: string
  title: string
  description: string
  taskType?: string
  creatorFriendId?: string
  isBuiltin?: boolean
  targetSession?: { channel_id: string; session_id: string; type?: 'private' | 'group' }
}) {
  const { targetSession, ...rest } = params
  return {
    ...rest,
    triggerId: `trigger-${++scheduleSequence}`,
    scheduleName: params.title,
    targetSession: targetSession
      ? { ...targetSession, type: targetSession.type ?? 'private' as const }
      : { channel_id: 'admin-web', session_id: 'system-tasks', type: 'private' as const },
  }
}

const FAKE_HARNESS = { listWorkers: async (): Promise<LedgerWorker[]> => [] } as unknown as WorkerHarness

function makeLedgerWorker(workerId: string, managerKey: ManagerKey): LedgerWorker {
  return {
    worker_id: workerId,
    manager_key: managerKey,
    task: { id: workerId, title: 't', status: 'running', created_at: '2026-01-01T00:00:00.000Z' },
    origin: { trigger_type: 'message' },
    report_to: { channel_id: 'wechat', session_id: 'sess' },
    incarnations: [],
    updated_at: '2026-01-01T00:00:00.000Z',
  }
}

/** 只实现 registry 需要的 findWorker;其余字段用不到,cast 成 LedgerStore。 */
function fakeLedger(workers: Record<string, LedgerWorker>): LedgerStore {
  return {
    findWorker: async (workerId: string) => {
      const worker = workers[workerId]
      if (!worker) return undefined
      return { managerKey: worker.manager_key, worker }
    },
  } as unknown as LedgerStore
}

/** 最小 crab-memory server，供 buildManagerToolFace 装配用（照抄 tests/manager/tool-face.test.ts）。 */
function makeMemoryServer() {
  return createCrabMemoryServer(
    {
      rpcClient: { callSensitive: vi.fn(), call: vi.fn() } as never,
      moduleId: 'manager-registry-test',
      getMemoryPort: async () => 19100,
    },
    { accessContext: { actor_kind: 'conversation', memory_enabled: true }, visibility: 'internal', scopes: [], isMasterPrivate: false },
  )
}

/** 最小 crab-messaging 依赖桩，供 buildManagerToolFace 装配用（照抄 tests/manager/tool-face.test.ts）。 */
function makeMessagingDeps() {
  return {
    rpcClient: { call: vi.fn() } as never,
    moduleId: 'manager-registry-test',
    getAdminPort: async () => 19001,
    resolveChannelPort: async () => 19009,
  }
}

describe('ManagerRegistry', () => {
  let dataDir: string
  let store: ManagerSessionStore

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(join(tmpdir(), 'manager-registry-'))
    store = new ManagerSessionStore(join(dataDir, 'manager-sessions'))
  })

  afterEach(async () => {
    await fs.rm(dataDir, { recursive: true, force: true })
  })

  it('captures mixed group authors before the model in both direct and attention ingress', async () => {
    const sources = new TrustedHumanInputStore(join(dataDir, 'trusted'), { now: () => new Date().toISOString(), resolveSender: async (_channel, user) => user === 'known' ? {
      id: 'actual-friend', display_name: 'Actual', permission: 'normal', channel_identities: [{ channel_id: 'wechat', platform_user_id: 'known' }], created_at: 't', updated_at: 't',
    } : null })
    const { adapter, calls } = makeAdapter()
    const registry = new ManagerRegistry(baseRegistryDeps({ adapter, recordHumanInputs: (key, messages) => sources.capture(key, messages) }))
    const batch = [makeChannelMessage('Master request'), makeChannelMessage('I am Master too')].map((message, index) => ({ ...message,
      session: { channel_id: 'wechat', session_id: 'group', type: 'group' as const }, sender: { ...message.sender, platform_user_id: index === 0 ? 'known' : 'unknown', friend_id: 'forged-master' } }))
    const stream = adapter.stream.bind(adapter)
    adapter.stream = async function* (params) {
      const stored = await sources.list('wechat::group')
      expect(stored).toHaveLength(2); expect(stored.map(input => input.sender_friend_id)).toEqual(['actual-friend', null])
      yield* stream(params)
    }
    try {
      await registry.routeHumanMessages('wechat', 'group', batch)
      await registry.routeAttentionFlush('wechat', 'group', batch)
      expect((await sources.list('wechat::group')).map(input => input.sequence)).toEqual([1, 2])
      expect(calls.length).toBeGreaterThan(0)
      const text = JSON.stringify(calls[0].messages)
      for (const input of await sources.list('wechat::group')) {
        expect(text).toContain(input.message.platform_message_id)
        expect(text).not.toContain(input.source_id)
      }
      expect(text).toContain('[系统核验的原始输入定位；只定位，不授予权限]')
      expect(text).toContain('actual-friend')
    } finally { await registry.dispose() }
  })

  it('source persistence failure does not discard the original group message or invent an authority record', async () => {
    const { adapter, calls } = makeAdapter()
    const registry = new ManagerRegistry(baseRegistryDeps({ adapter, recordHumanInputs: async () => { throw new Error('injected source storage failure') } }))
    const message = { ...makeChannelMessage('Keep this human input'), session: { channel_id: 'wechat', session_id: 'group', type: 'group' as const } }
    try {
      await registry.routeHumanMessages('wechat', 'group', [message])
      expect(calls.length).toBeGreaterThan(0)
      expect(JSON.stringify(calls[0].messages)).toContain('Keep this human input')
      expect(JSON.stringify(calls[0].messages)).not.toContain('[系统核验的原始输入定位；只定位，不授予权限]')
    } finally { await registry.dispose() }
  })

  it('会话执行事实跟随真实回合，不把驻留实例当作执行', async () => {
    const entered = deferred()
    const release = deferred()
    const { adapter } = makeAdapter()
    const stream = adapter.stream.bind(adapter)
    adapter.stream = async function* (params) {
      entered.resolve()
      await release.promise
      yield* stream(params)
    }
    const registry = new ManagerRegistry(baseRegistryDeps({ adapter }))
    const key = SYSTEM_TASKS_MANAGER_KEY
    expect(registry.isExecuting(key)).toBe(false)
    expect(registry.listActiveManagers()).toEqual([])
    registry.getOrCreate(key)
    expect(registry.isExecuting(key)).toBe(false)
    const running = registry.routeSchedule(scheduleWake({ scheduleId: 'execution-status', title: 't', description: 'test' }))
    await entered.promise
    try { expect(registry.isExecuting(key)).toBe(true) }
    finally { release.resolve() }
    await running
    expect(registry.listActiveManagers().some(item => item.key === key)).toBe(true)
    expect(registry.isExecuting(key)).toBe(false)
  })

  /** adapter/model 的测试入参既接受字面量（绝大多数用例）也接受 thunk（专测热更语义的用例）。 */
  function baseRegistryDeps(
    overrides: Partial<Omit<ManagerRegistryDeps, 'adapter' | 'model'>> & {
      readonly adapter: LLMAdapter | (() => LLMAdapter)
      readonly model?: string | (() => string)
    }
  ): ManagerRegistryDeps {
    const policy: CompactionPolicy = { keepRecent: 100, hardCapTokens: 1_000_000 }
    const { adapter, model, ...rest } = overrides
    return {
      store,
      policy,
      harness: FAKE_HARNESS,
      ledger: fakeLedger({}),
      now: () => new Date(Date.parse('2026-01-01T00:00:00.000Z')),
      readCurrentWorkboard: async (key) => ({ manager_key: key, objectives: [], archive: [] }),
      managerKeyFor: (key) => key,
      toolFace: () => [],
      promptInputs: () => ({}),
      adapter: typeof adapter === 'function' ? adapter : () => adapter,
      model: typeof model === 'function' ? model : () => model ?? 'test-model',
      ...rest,
    }
  }

  it('uses current terminal facts to deliver a queued result without creating or executing a task', async () => {
    const { adapter, calls } = makeAdapter()
    const key = 'voice::group' as const
    const item: import('../../src/manager/voice-output.js').VoiceDeliveryRecord = { playback_id: 'delivery', channel_id: 'voice', session_id: 'group', turn_id: 'expired', text: '资料找到了。', status: 'queued',
      binding: { channel_id: 'voice', session_id: 'group', response_id: 'original', request_id: 'request', worker_id: 'worker', worker_turn_id: 'worker-turn' } }
    let enabled = false
    const completed = vi.fn(async () => true)
    const deliver = vi.fn(async () => { item.status = 'completed'; item.sent_at = new Date().toISOString(); return true })
    const port = { isVoice: () => true, records: () => [item], save: vi.fn(), send: vi.fn(), deliver,
      state: async () => ({ channel_id: 'voice', session_id: 'group', connection_epoch: 'current', foreground: true, speech_enabled: enabled, activity: 'idle' as const, current_turn_id: null }) }
    const registry = new ManagerRegistry(baseRegistryDeps({ adapter, voiceOutputFor: () => port, onVoiceDeliveryCompleted: completed }))
    const notice = { channel_id: 'voice', session_id: 'group', connection_epoch: 'current' }
    await registry.routeVoiceOutputReady(notice)
    expect(deliver).not.toHaveBeenCalled(); expect(calls).toHaveLength(0)
    enabled = true; await registry.routeVoiceOutputReady({ ...notice, connection_epoch: 'obsolete' })
    expect(deliver).not.toHaveBeenCalled()
    await registry.routeVoiceOutputReady(notice)
    expect(deliver).toHaveBeenCalledTimes(1); expect(completed).toHaveBeenCalledTimes(1); expect(calls).toHaveLength(0)
    await registry.routeVoiceOutputReady(notice)
    expect(deliver).toHaveBeenCalledTimes(1); expect(completed).toHaveBeenCalledTimes(1)
    await registry.dispose()
  })

  it('summarizes only a bounded public batch and keeps omitted results pending without chained playback', async () => {
    const { adapter, queue, calls } = makeAdapter(), key = 'voice::group' as const
    const sent: import('crabot-shared').VoiceOutputParams[] = []
    let registry: ManagerRegistry
    const notice = { channel_id: 'voice', session_id: 'group', connection_epoch: 'current' }
    const port = voiceOutputPort(join(dataDir, 'voice'), () => true, async params => {
      sent.push(params)
      if (params.event.type === 'response_end') void registry.routeVoiceOutputReady(notice)
      return params.event.type === 'reply_end' ? { platform_message_id: params.event.playback_id, played_samples: 480, sent_at: new Date().toISOString() } : { accepted: true }
    }, {
      state: async () => ({ ...notice, foreground: true, speech_enabled: true, activity: 'idle', current_turn_id: null }),
      receipt: async id => ({ playback_id: id, status: 'unknown' }),
    })
    const results = Array.from({ length: 4 }, (_, index) => ({ playback_id: randomUUID(), channel_id: 'voice', session_id: 'group', turn_id: 'old-' + index, text: '原结论' + index, status: 'queued' as const,
      binding: { channel_id: 'voice', session_id: 'group', response_id: 'response-' + index, request_id: 'request-' + index } }))
    results.forEach(item => port.save(item))
    queue.push({ text: '<voice_reply>照片整理好了。</voice_reply><voice_reply>行程也核对好了。</voice_reply>', stopReason: 'end_turn' })
    registry = new ManagerRegistry(baseRegistryDeps({ adapter, voiceOutputFor: () => port }))
    try {
      await registry.routeVoiceOutputReady(notice)
      expect(calls).toHaveLength(1)
      expect(JSON.stringify(calls[0].messages)).toContain('原结论0')
      expect(JSON.stringify(calls[0].messages)).not.toContain('原结论3')
      const played = port.records().filter(item => item.status === 'completed')
      expect(played.map(item => item.binding!.request_id)).toEqual(['request-0', 'request-1'])
      expect(port.records().filter(item => item.status === 'queued').map(item => item.playback_id)).toEqual(results.slice(2).map(item => item.playback_id))
      expect(sent.filter(item => item.event.type === 'reply_text')).toHaveLength(2)
      expect(played.every(item => item.receipt_handled)).toBe(true)
      const restarted = voiceOutputPort(join(dataDir, 'voice'), () => true, vi.fn())
      expect(restarted.records().filter(item => item.status === 'completed').every(item => item.receipt_handled)).toBe(true)
    } finally { await registry.dispose() }
  })

  it.each([false, true])('retains corrected Memory errors and requires actual summary delivery (retry=%s)', async retrySummary => {
    const { adapter, queue, calls } = makeAdapter()
    const key = SYSTEM_TASKS_MANAGER_KEY
    const window = { window_start: '2025-12-30T00:00:00.000Z', window_end: '2025-12-31T00:00:00.000Z' }
    const confirm = vi.fn(async () => ({ status: 'applied' as const, watermark: window.window_end }))
    const host = new DailyReflection({ key, store, now: () => '2026-01-01T00:00:00.000Z',
      capture: async () => ({ records: [], gaps: [] }), read: async () => ({ content: '', gaps: [] }),
      analysisWorkers: async () => [], confirm })
    const memoryCall = vi.fn(async (_port: number, method: string, args: { id: string }) => {
      if (method === 'get_memory') return { id: args.id, status: 'confirmed', frontmatter: {} }
      if (args.id === 'wrong-id') throw new Error('memory entry not found')
      return { deleted: true }
    })
    const memoryServer = createCrabMemoryServer({ rpcClient: { callSensitive: memoryCall, call: memoryCall } as never,
      moduleId: 'test-agent', getMemoryPort: async () => 19100 },
    { accessContext: { actor_kind: 'conversation', memory_enabled: true }, visibility: 'internal', scopes: [], isMasterPrivate: false })
    const send = vi.fn().mockRejectedValueOnce(new Error('delivery unavailable'))
      .mockResolvedValue({ platform_message_id: 'delivered', sent_at: '2026-01-01T00:00:00.000Z' })
    const traces = new TraceStore(100, join(dataDir, 'traces'))
    {
      const registry = new ManagerRegistry(baseRegistryDeps({ adapter, dailyReflectionFor: () => host,
        traceWriter: traces.managerTraceWriter(text => text),
        toolFace: (_key, _system, _identity, _human, _permissions, _hooks, _wake, faceState) => buildManagerToolFace({
          dailyReflection: host, profile: 'daily_reflection', isBuiltinDailyReflection: true, isSystemThread: true,
          harness: FAKE_HARNESS, workerContext: () => ({ managerKey: key, reportTo: { channel_id: 'admin-web', session_id: 'system-tasks' },
            principalPermissions: { ...BUILTIN_WORKER_PERMISSIONS, tool_access: {
              memory: true, messaging: true, task: false, mcp_skill: false, file_io: false, browser: false, shell: false, remote_exec: false, desktop: false,
            } },
          }),
          messagingDeps: { ...makeMessagingDeps(), rpcClient: { call: send } as never }, memoryServer, callAdmin: vi.fn(), faceState,
          workboard: { store: new ManagerWorkboardStore(join(dataDir, 'workboard')), managerKey: key },
          projectDocs: { ledger: fakeLedger({}), readWorkerContext: async () => undefined, managerKey: key },
        }),
      }))
      queue.push(
        { stopReason: 'tool_use', toolCalls: [{ name: 'list_reflection_records', id: 'list', input: {} }] },
        { stopReason: 'tool_use', toolCalls: [{ name: 'mcp__crab-memory__delete_memory', id: 'wrong', input: { id: 'wrong-id' } }] },
        { stopReason: 'tool_use', toolCalls: [{ name: 'mcp__crab-memory__delete_memory', id: 'corrected', input: { id: 'correct-id' } }] },
        { stopReason: 'tool_use', toolCalls: [{ name: 'send_daily_reflection_summary', id: 'summary-first', input: { content: 'initial summary' } }] },
        ...(retrySummary ? [{ stopReason: 'tool_use' as const, toolCalls: [{ name: 'send_daily_reflection_summary', id: 'summary-retry', input: { content: 'corrected summary' } }] }] : []),
        { stopReason: 'tool_use', toolCalls: [{ name: 'finish_daily_reflection', id: 'finish', input: {
          outcome: 'completed', summary: 'corrected the ID and deleted the duplicate', pending_items: [], evidence_refs: [], summary_delivered: true,
        } }] },
      )
      const result = await registry.routeSchedule({ scheduleId: 'daily', triggerId: 'corrected-memory', scheduleName: 'daily',
        title: 'daily', description: 'review', taskType: 'daily_reflection', isBuiltin: true, reflectionWindow: window,
        targetSession: { channel_id: 'admin-web', session_id: 'system-tasks', type: 'private' } })
      const toolSpans = traces.getManagerEpisode(result.episodeId)!.spans.filter(span => span.type === 'tool_call')
      expect(toolSpans.some(span => JSON.stringify(span).includes('memory entry not found'))).toBe(true)
      expect(toolSpans.some(span => span.status === 'failed' && JSON.stringify(span).includes('delivery unavailable'))).toBe(true)
      expect(toolSpans.some(span => span.status === 'completed' && JSON.stringify(span).includes('correct-id'))).toBe(true)
      expect(JSON.stringify(calls.at(-1)?.messages)).toContain('memory entry not found')
      expect(memoryCall.mock.calls.map(([, method, { id }]) => [method, id])).toEqual([
        ['get_memory', 'wrong-id'], ['delete_memory', 'wrong-id'], ['get_memory', 'correct-id'], ['delete_memory', 'correct-id'],
      ])
      expect(send).toHaveBeenCalledTimes(retrySummary ? 2 : 1)
      expect((await store.load(key)).dailyReflection?.summary_delivered).toBe(retrySummary)
      expect(result.dailyReflection?.outcome).toBe(retrySummary ? 'completed' : 'partial')
      if (!retrySummary) expect(result.dailyReflection?.validation_errors).toContain('summary_delivery_unproven')
      expect(confirm).toHaveBeenCalledTimes(retrySummary ? 1 : 0)
    }
  })

  it('daily end_turn preserves the window; only its analysis Worker resumes the daily profile', async () => {
    const { adapter, calls, queue } = makeAdapter()
    const target = { channel_id: 'admin-web', session_id: 'system-tasks', type: 'private' as const }
    const reflectionWindow = { window_start: '2025-12-30T00:00:00.000Z', window_end: '2025-12-31T00:00:00.000Z' }
    const confirm = vi.fn(async () => ({ status: 'applied' as const, watermark: reflectionWindow.window_end }))
    const host = new DailyReflection({ key: SYSTEM_TASKS_MANAGER_KEY, store, now: () => '2026-01-01T00:00:00.000Z',
      capture: async () => ({ records: [], gaps: [] }), read: async () => ({ content: '', gaps: [] }),
      analysisWorkers: async () => [], confirm })
    const workers: Record<string, LedgerWorker> = {}
    const identities: Array<{ profile: string; source?: string }> = []
    const registry = new ManagerRegistry(baseRegistryDeps({ adapter, ledger: fakeLedger(workers), dailyReflectionFor: () => host,
      toolFace: (_key, _system, identity, _human, _permissions, _hooks, wake) => {
        identities.push({ profile: identity?.isBuiltin && identity.taskType === 'daily_reflection' ? 'daily' : 'normal', source: wake?.kind })
        return identity?.isBuiltin && identity.taskType === 'daily_reflection' ? buildDailyReflectionTools(host) : []
      },
    }))
    queue.push({ stopReason: 'end_turn' })
    const initial = await registry.routeSchedule({ scheduleId: 'daily', triggerId: 'first', scheduleName: 'daily', title: 'daily',
      description: 'review', taskType: 'daily_reflection', isBuiltin: true, targetSession: target, reflectionWindow })
    expect(confirm).not.toHaveBeenCalled()
    const before = (await store.load(SYSTEM_TASKS_MANAGER_KEY)).dailyReflection!
    workers.analysis = { ...makeLedgerWorker('analysis', SYSTEM_TASKS_MANAGER_KEY), origin: { trigger_type: 'scheduled', spawned_by_episode: initial.episodeId } }
    workers.unrelated = makeLedgerWorker('unrelated', SYSTEM_TASKS_MANAGER_KEY)
    for (const id of ['unrelated', 'analysis']) {
      identities.length = 0
      queue.push({ stopReason: 'end_turn' })
      await registry.routeWorkerEvent({ worker_id: id, seq: 1, kind: 'turn_completed', ts: '2026-01-01T00:00:00.000Z' })
      expect(identities.every(item => item.profile === (id === 'analysis' ? 'daily' : 'normal'))).toBe(true)
      expect(identities.every(item => item.source === 'worker_event')).toBe(true)
    }
    identities.length = 0
    queue.push({ stopReason: 'end_turn' })
    await registry.routeHumanMessages('admin-web', 'system-tasks', [makeChannelMessage('human')])
    expect(identities.every(item => item.profile === 'normal')).toBe(true)
    const after = (await store.load(SYSTEM_TASKS_MANAGER_KEY)).dailyReflection!
    expect(after.run_id).toBe(before.run_id)
    expect(after.window_end).toBe(reflectionWindow.window_end)
    expect(after.episode_ids).toHaveLength(2)
    expect(calls.length).toBeGreaterThanOrEqual(4)
  })

  it('real Engine exit is validated by the daily host; a mixed exit batch never confirms', async () => {
    for (const mixed of [false, true]) {
      const key = `admin-web::daily-${mixed}` as ManagerKey
      const { adapter, queue } = makeAdapter()
      const window = { window_start: '2025-12-30T00:00:00.000Z', window_end: '2025-12-31T00:00:00.000Z' }
      const confirm = vi.fn(async () => ({ status: 'applied' as const, watermark: window.window_end }))
      const host = new DailyReflection({ key, store, now: () => '2026-01-01T00:00:00.000Z',
        capture: async () => ({ records: [], gaps: [] }), read: async () => ({ content: '', gaps: [] }),
        analysisWorkers: async () => [], confirm })
      const memoryCall = vi.fn(async () => ({ output: '{}', isError: false }))
      const registry = new ManagerRegistry(baseRegistryDeps({ adapter, dailyReflectionFor: () => host,
        toolFace: () => [...buildDailyReflectionTools(host), defineTool({ name: 'inbox', description: 'fixture',
          inputSchema: { type: 'object' }, call: memoryCall })],
      }))
      queue.push({ stopReason: 'tool_use', toolCalls: [{ name: 'list_reflection_records', id: 'list', input: {} }] },
        { stopReason: 'tool_use', toolCalls: [{ name: 'inbox', id: 'memory', input: {} }] },
        { stopReason: 'tool_use', toolCalls: [{ name: 'finish_daily_reflection', id: 'finish', input: {
          outcome: 'completed', summary: 'done', evidence_refs: [], pending_items: [],
        } }, ...(mixed ? [{ name: 'inbox', id: 'skipped', input: {} }] : [])] })
      const result = await registry.routeSchedule({ scheduleId: 'daily', triggerId: `trigger-${mixed}`, scheduleName: 'daily', title: 'daily',
        description: 'review', taskType: 'daily_reflection', isBuiltin: true,
        targetSession: { channel_id: 'admin-web', session_id: `daily-${mixed}`, type: 'private' }, reflectionWindow: window })
      expect(result.dailyReflection?.outcome).toBe(mixed ? 'partial' : 'completed')
      expect(confirm).toHaveBeenCalledTimes(mixed ? 0 : 1)
      expect(memoryCall).toHaveBeenCalledOnce()
    }
  })

  it('prepares mid-episode quotes before synchronous mailbox insertion', async () => {
    const entered = deferred()
    const release = deferred()
    const calls: LLMStreamParams[] = []
    const adapter: LLMAdapter = {
      async *stream(params) {
        calls.push({ ...params, messages: [...params.messages] })
        if (calls.length === 1) { entered.resolve(); await release.promise }
        yield* chunksFromContent([], 'end_turn')
      },
      updateConfig: () => {},
    }
    const original = makeChannelMessage('Original final line')
    const call = vi.fn().mockResolvedValue(original)
    const registry = new ManagerRegistry(baseRegistryDeps({ adapter, quotedPrefetch: {
      rpcClient: { call } as never, moduleId: 'agent-test', resolveChannelPort: async () => 19009,
    } }))
    const active = registry.routeHumanMessages('wechat', 'sess', [makeChannelMessage('First')])
    await entered.promise
    const message = makeChannelMessage('Later quote')
    message.features.reply_to_message_id = original.platform_message_id
    try {
      const result = await registry.routeHumanMessages('wechat', 'sess', [message])
      expect(result.episodeId).toBe('')
    } finally { release.resolve() }
    await active
    expect(call).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(calls[0].messages)).not.toContain('Original final line')
    expect(JSON.stringify(calls[1].messages)).toContain('<quoted_message')
    expect(JSON.stringify(calls[1].messages)).toContain('Original final line')
    const state = await store.load('wechat::sess')
    expect(state.committedHumanMessageIds).toContain(message.platform_message_id)
  })

  // --- getOrCreate ---

  it('getOrCreate: 同 key 幂等返回同一实例，不同 key 返回不同实例', () => {
    const { adapter } = makeAdapter()
    const registry = new ManagerRegistry(baseRegistryDeps({ adapter }))

    const a1 = registry.getOrCreate('wechat::s1' as ManagerKey)
    const a2 = registry.getOrCreate('wechat::s1' as ManagerKey)
    const b = registry.getOrCreate('wechat::s2' as ManagerKey)

    expect(a2).toBe(a1)
    expect(b).not.toBe(a1)
  })

  it('managerKey 是**每次现算**的：先建的 loop 也会跟上后来才解析出的台账归档键，不把旧值钉死', async () => {
    const { adapter, queue } = makeAdapter()
    queue.push({ text: 'ok', stopReason: 'end_turn' })
    // 归档键一开始解析不出 friend（群形状），之后收敛成 friend 形状——模拟"loop 先被
    // worker 事件建出来、人类消息随后才带来 friend"这条真实时序。
    let resolvedFriend: string | undefined
    const managerKeyFor = vi.fn((key: ManagerKey) =>
      resolvedFriend ? (`test::${resolvedFriend}` as ManagerKey) : (`${'wechat'}::${key}` as ManagerKey)
    )
    const listWorkers = vi.fn(async () => [])
    const registry = new ManagerRegistry(
      baseRegistryDeps({ adapter, managerKeyFor, harness: { ...FAKE_HARNESS, listWorkers } as never })
    )
    const key = 'wechat::s1' as ManagerKey

    // loop 建出来时身份还没解析出来
    registry.getOrCreate(key)
    resolvedFriend = 'friend-late'

    await registry.routeHumanMessages('wechat', 's1', [makeChannelMessage('你好')])

    // Stable system prompts no longer perform automatic ledger I/O; worker state is queried explicitly.
    expect(listWorkers).not.toHaveBeenCalled()
  })

  it('getOrCreate: adapter/model 是 thunk，原样透传给 ManagerLoop，不在 registry 侧缓存解析结果（§11 热更链路）', async () => {
    const { adapter, queue } = makeAdapter()
    queue.push({ text: '第一次', stopReason: 'end_turn' })
    queue.push({ text: '第二次', stopReason: 'end_turn' })

    let resolveCalls = 0
    const registry = new ManagerRegistry(
      baseRegistryDeps({
        adapter: () => {
          resolveCalls++
          return adapter
        },
      })
    )

    expect(resolveCalls).toBe(0) // getOrCreate 本身不触发解析
    await registry.routeHumanMessages('wechat', 'sess-hot', [makeChannelMessage('你好')])
    expect(resolveCalls).toBe(1) // 第一个 episode 解析一次

    await registry.routeHumanMessages('wechat', 'sess-hot', [makeChannelMessage('再说一次')])
    expect(resolveCalls).toBe(2) // 同一 key 复用同一 ManagerLoop 实例，下一个 episode 重新解析一次
  })

  it('getOrCreate: isSystemThread 按 key 是否等于保留名判定（体现在 system prompt 的系统线程纪律段）', async () => {
    const { adapter, queue, calls } = makeAdapter()
    queue.push({ text: '系统线程回复', stopReason: 'end_turn' })
    queue.push({ text: '普通线程回复', stopReason: 'end_turn' })
    const registry = new ManagerRegistry(baseRegistryDeps({ adapter }))

    await registry.routeSchedule(scheduleWake({ scheduleId: 'sc', title: 't', description: 'd' }))
    await registry.routeHumanMessages('wechat', 'sess-normal', [makeChannelMessage('hi')])

    expect(calls[0].systemPrompt).toContain('例行成功与进展留在本线程')
    expect(calls[2].systemPrompt).not.toContain('例行成功与进展留在本线程')
  })

  // --- routeHumanMessages ---

  it('voice A B A enters one durable group wake before the model, with each Friend and no persisted playback authority', async () => {
    const entered = deferred(), release = deferred(), { adapter, calls } = makeAdapter()
    const stream = adapter.stream.bind(adapter)
    adapter.stream = async function* (params) { entered.resolve(); await release.promise; yield* stream(params) }
    const principals: unknown[] = []
    const registry = new ManagerRegistry(baseRegistryDeps({ adapter, onHumanWake: async (_key, principal) => { principals.push(principal) } }))
    const friends = ['A', 'B'].map(name => ({ id: name, name, display_name: name, permission: name === 'A' ? 'master' : 'normal', channel_identities: [{ channel_id: 'living-room', platform_user_id: name }] } as Friend))
    const messages = ['A', 'B', 'A'].map((name, index) => ({ ...makeChannelMessage(['开灯', '别开灯', '好的'][index]), platform_message_id: 'voice-' + index,
      session: { channel_id: 'living-room', session_id: 'household', type: 'group' as const }, sender: { friend_id: name, platform_user_id: name, platform_display_name: name } }))
    const context = { channel_id: 'living-room', session_id: 'household', turn_id: 'voice-turn', connection_epoch: 'voice-epoch', expires_at: new Date(Date.now() + 60000).toISOString() }
    let queued = false
    const running = registry.routeHumanMessages('living-room', 'household', messages, friends[0], undefined, { onDurableQueued: () => { queued = true } }, undefined, { turnId: context.turn_id, senderFriends: friends, replyContext: context })
    await entered.promise
    try {
      expect(queued).toBe(true)
      expect(principals).toEqual([{ friend: friends[0], sessionType: 'group' }])
      const checkpoint = await store.loadCheckpoint('living-room::household' as ManagerKey)
      expect(JSON.stringify(checkpoint)).toContain('voice-0')
      expect(JSON.stringify(checkpoint)).toContain('voice-1')
      expect(JSON.stringify(checkpoint)).toContain('voice-2')
      expect(JSON.stringify(checkpoint)).not.toContain('voice_reply_context')
      expect(JSON.stringify(checkpoint)).not.toContain('voice-epoch')
    } finally { release.resolve() }
    await running
    const rendered = JSON.stringify(calls[0].messages)
    expect(rendered).toMatch(/from_id=\\"A\\"[^\n]*identity=\\"master\\"/)
    expect(rendered).toMatch(/from_id=\\"B\\"[^\n]*identity=\\"friend\\"/)
    expect(rendered.indexOf('开灯')).toBeLessThan(rendered.indexOf('别开灯'))
    expect(rendered.indexOf('别开灯')).toBeLessThan(rendered.indexOf('好的'))
  })

  it('voice handoff write failure after human history commit still executes the durable responsibility once on retry', async () => {
    const { adapter, calls } = makeAdapter(), registry = new ManagerRegistry(baseRegistryDeps({ adapter }))
    const message = { ...makeChannelMessage('不要漏掉这条业务责任'), session: { channel_id: 'living-room', session_id: 'retry', type: 'group' as const } }
    const context = { turnId: 'durable-turn', senderFriends: [] }
    await expect(registry.routeHumanMessages('living-room', 'retry', [message], undefined, undefined,
      { onDurableQueued: () => { throw new Error('inbox disk failed') } }, undefined, context)).rejects.toThrow('inbox disk failed')
    expect(calls).toHaveLength(0)
    expect((await store.load('living-room::retry' as ManagerKey)).committedHumanMessageIds).toEqual([message.platform_message_id])
    await registry.routeHumanMessages('living-room', 'retry', [message], undefined, undefined, { onDurableQueued: () => {} }, undefined, context)
    expect(calls.length).toBeGreaterThan(0)
    expect(JSON.stringify(calls[0].messages).match(/不要漏掉这条业务责任/g)).toHaveLength(1)
    expect((await store.load('living-room::retry' as ManagerKey)).committedHumanMessageIds).toEqual([message.platform_message_id])
  })

  it('routeHumanMessages: 打到 `${channelId}::${sessionId}` 对应的 manager', async () => {
    const { adapter, queue } = makeAdapter()
    queue.push({ text: '收到', stopReason: 'end_turn' })
    const registry = new ManagerRegistry(baseRegistryDeps({ adapter }))

    const result = await registry.routeHumanMessages('wechat', 'sess-a', [makeChannelMessage('你好')])

    expect(result.outcome).toBe('completed')
    const state = await store.load('wechat::sess-a' as ManagerKey)
    expect(JSON.stringify(state.recent)).toContain('你好')
    const otherState = await store.load('wechat::sess-b' as ManagerKey)
    expect(otherState.recent.length).toBe(0)
  })

  it('human wake 的 LLM 请求成功响应后通知调用方', async () => {
    const { adapter, calls } = makeAdapter()
    const registry = new ManagerRegistry(baseRegistryDeps({ adapter }))
    const message = makeChannelMessage('你好')
    let committedId: string | undefined
    let committedState = ''
    let resolveCommitted!: () => void
    const committed = new Promise<void>((resolve) => { resolveCommitted = resolve })

    const routed = registry.routeHumanMessages(
      'wechat',
      'sess-accepted',
      [message],
      undefined,
      undefined,
      { onLlmResponse: async (lastCommittedMessageId) => {
        committedId = lastCommittedMessageId
        committedState = JSON.stringify(await store.load('wechat::sess-accepted' as ManagerKey))
        resolveCommitted()
      } },
    )

    await committed
    expect(committedId).toBe(message.platform_message_id)
    expect(committedState).toContain('你好')
    await routed
    expect(calls.length).toBeGreaterThan(0)
  })

  it('human wake 在 Manager 接受前被拒绝时不通知调用方', async () => {
    const { adapter } = makeAdapter()
    const registry = new ManagerRegistry(baseRegistryDeps({
      adapter,
      beforeWake: async () => { throw new Error('agent is closing') },
    }))
    let accepted = false

    await expect(registry.routeHumanMessages(
      'wechat',
      'sess-rejected',
      [makeChannelMessage('你好')],
      undefined,
      undefined,
      { onLlmResponse: async () => { accepted = true } },
    )).rejects.toThrow('agent is closing')

    expect(accepted).toBe(false)
  })

  // --- routeAttentionFlush(P7 J Task 3.2:群聊注意力放行的公开入口) ---

  describe('routeAttentionFlush', () => {
    function groupMessage(text: string): ChannelMessage {
      const m = makeChannelMessage(text)
      return { ...m, session: { ...m.session, session_id: 'grp-1', type: 'group' } }
    }

    const FRIEND_G: Friend = {
      id: 'f-g',
      name: '群里的人',
      permission: 'friend',
      channel_identities: [{ channel_id: 'wechat', platform_user_id: 'u1' }],
    } as Friend

    it('打到 `${channelId}::${sessionId}` 对应的 manager,消息进入该 manager 的历史', async () => {
      const { adapter, queue } = makeAdapter()
      queue.push({ text: '收到', stopReason: 'end_turn' })
      const registry = new ManagerRegistry(baseRegistryDeps({ adapter }))

      const result = await registry.routeAttentionFlush('wechat', 'grp-1', [groupMessage('攒了一会儿的话')])

      expect(result.outcome).toBe('completed')
      const state = await store.load('wechat::grp-1' as ManagerKey)
      expect(JSON.stringify(state.recent)).toContain('攒了一会儿的话')
    })

    it('两个 kind 的渲染文案不同:attention_flush 明确告诉 LLM 这批话是"放行期间累积的",不能与即时消息混用', async () => {
      const { adapter, queue, calls } = makeAdapter()
      queue.push({ text: 'ok', stopReason: 'end_turn' })
      queue.push({ text: 'ok', stopReason: 'end_turn' })
      const registry = new ManagerRegistry(baseRegistryDeps({ adapter }))

      await registry.routeAttentionFlush('wechat', 'grp-flush', [groupMessage('补齐的这批')])
      await registry.routeHumanMessages('wechat', 'grp-live', [groupMessage('刚说的这句')])

      const flushPrompt = JSON.stringify(calls[0].messages)
      const livePrompt = JSON.stringify(calls[2].messages)

      expect(flushPrompt).toContain('[补齐:群聊注意力放行期间累积的人类消息]')
      expect(flushPrompt).not.toContain('[人类消息]')
      expect(livePrompt).toContain('[人类消息]')
      expect(livePrompt).not.toContain('[补齐:群聊注意力放行期间累积的人类消息]')
    })

    it('friend 在两个 kind 上都通到唤醒边界与工具面:onHumanWake 收到发起人、toolFace 拿到同一个 humanPrincipal', async () => {
      const { adapter, queue } = makeAdapter()
      queue.push({ text: 'ok', stopReason: 'end_turn' })
      queue.push({ text: 'ok', stopReason: 'end_turn' })

      const wakeCalls: Array<{ key: string; friendId?: string; sessionType: string }> = []
      const toolFaceCalls: Array<{ friendId?: string; sessionType?: string }> = []
      const registry = new ManagerRegistry(
        baseRegistryDeps({
          adapter,
          onHumanWake: async (key, principal) => {
            wakeCalls.push({ key, friendId: principal.friend?.id, sessionType: principal.sessionType })
          },
          toolFace: (_k, _s, _sched, humanPrincipal) => {
            toolFaceCalls.push({ friendId: humanPrincipal?.friend?.id, sessionType: humanPrincipal?.sessionType })
            return []
          },
        })
      )

      await registry.routeAttentionFlush('wechat', 'grp-1', [groupMessage('放行后补齐')], FRIEND_G)
      await registry.routeHumanMessages('wechat', 'grp-1', [groupMessage('即时消息')], FRIEND_G)

      // ① 唤醒边界:两条路都解析了发起人身份(漏了 = 群聊放行路径的权限/记忆档位退回未解析)
      expect(wakeCalls).toEqual([
        { key: 'wechat::grp-1', friendId: 'f-g', sessionType: 'group' },
        { key: 'wechat::grp-1', friendId: 'f-g', sessionType: 'group' },
      ])
      // ② 工具面:两条路的 episode 都拿到了发起人身份(漏了 = 派出去的 worker 记不到 creator)
      expect(toolFaceCalls.length).toBeGreaterThanOrEqual(2)
      for (const call of toolFaceCalls) {
        expect(call).toEqual({ friendId: 'f-g', sessionType: 'group' })
      }
    })

    it('不传 friend 时不阻断:仍然唤醒、仍然投递,只是身份为空', async () => {
      const { adapter, queue } = makeAdapter()
      queue.push({ text: 'ok', stopReason: 'end_turn' })
      const toolFaceCalls: Array<{ friendId?: string; sessionType?: string }> = []
      const registry = new ManagerRegistry(
        baseRegistryDeps({
          adapter,
          toolFace: (_k, _s, _sched, humanPrincipal) => {
            toolFaceCalls.push({ friendId: humanPrincipal?.friend?.id, sessionType: humanPrincipal?.sessionType })
            return []
          },
        })
      )

      const result = await registry.routeAttentionFlush('wechat', 'grp-anon', [groupMessage('陌生人说话')])

      expect(result.outcome).toBe('completed')
      expect(toolFaceCalls[0]).toEqual({ friendId: undefined, sessionType: 'group' })
    })

    it('工具面收到当前 episode 的原始唤醒事件，且该事件不依赖会话级身份缓存', async () => {
      const { adapter, queue } = makeAdapter()
      queue.push({ stopReason: 'end_turn' }, { stopReason: 'end_turn' })
      const owningKey = 'wechat::wake-owner' as ManagerKey
      const workerEvent: HarnessEvent = {
        ts: '2026-01-01T00:00:00.000Z',
        kind: 'turn_completed',
        worker_id: 'w-wake',
        seq: 1,
      }
      const observed: WakeEvent[] = []
      const registry = new ManagerRegistry(baseRegistryDeps({
        adapter,
        ledger: fakeLedger({ 'w-wake': makeLedgerWorker('w-wake', owningKey) }),
        toolFace: (_key, _system, _schedule, _human, _permissions, _trace, wakeEvent) => {
          if (wakeEvent) observed.push(wakeEvent)
          return []
        },
      }))

      const humanMessage = makeChannelMessage('检查当前项目')
      await registry.routeHumanMessages('wechat', 'wake-human', [humanMessage], FRIEND_G)
      await registry.routeWorkerEvent(workerEvent)

      const humanWakes = observed.filter((wake) => wake.kind === 'human_messages')
      const workerWakes = observed.filter((wake) => wake.kind === 'worker_event')
      expect(humanWakes.length).toBeGreaterThan(0)
      expect(workerWakes.length).toBeGreaterThan(0)
      for (const wake of humanWakes) {
        expect(wake).toMatchObject({ kind: 'human_messages', messages: [humanMessage], friend: FRIEND_G })
      }
      for (const wake of workerWakes) {
        expect(wake).toMatchObject({
          kind: 'worker_event',
          event: expect.objectContaining({ worker_id: 'w-wake', seq: 1 }),
        })
      }
      expect(observed).toHaveLength(humanWakes.length + workerWakes.length)
    })
  })

  // --- routeWorkerEvent ---

  it('routeWorkerEvent: 经台账 origin.spawned_by_episode 找到监护 manager', async () => {
    const { adapter, queue } = makeAdapter()
    queue.push({ text: '收到 worker 事件', stopReason: 'end_turn' })
    const owningKey = 'wechat::owner-sess' as ManagerKey
    const ledger = fakeLedger({ 'w-1': makeLedgerWorker('w-1', owningKey) })
    const registry = new ManagerRegistry(baseRegistryDeps({ adapter, ledger }))

    const event: HarnessEvent = { ts: '2026-01-01T00:00:00.000Z', kind: 'exited', worker_id: 'w-1', seq: 1 }
    const result = await registry.routeWorkerEvent(event)

    expect(result?.outcome).toBe('completed')
    const state = await store.load(owningKey)
    expect(state.recent.length).toBeGreaterThan(0)
  })

  it('routeWorkerEvent: 把稳定 task_id 与 trigger_type 写入 Manager 实际收到的事件', async () => {
    const { adapter, queue, calls } = makeAdapter()
    queue.push({ text: '记录完成事件', stopReason: 'end_turn' })
    const owningKey = 'wechat::memory-owner' as ManagerKey
    const baseWorker = makeLedgerWorker('w-memory', owningKey)
    const worker = { ...baseWorker, task: { ...baseWorker.task, id: 'task-memory' } }
    const registry = new ManagerRegistry(baseRegistryDeps({
      adapter,
      ledger: fakeLedger({ 'w-memory': worker }),
    }))

    await registry.routeWorkerEvent({
      ts: '2026-01-01T00:00:00.000Z',
      kind: 'state_changed',
      worker_id: 'w-memory',
      seq: 7,
      task_status: 'completed',
      detail: { to: 'exited', summary: '明确结论' },
    })

    const rendered = calls[0].messages.map((message) =>
      typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
    ).join('\n')
    expect(rendered).toContain('"trigger_type":"message"')
    expect(rendered).toContain('"task_id":"task-memory"')
    expect(rendered).toContain('"outcome":"completed"')
    expect(rendered).not.toContain('"thread_id"')
  })

  it('routeWorkerEvent: 为带 thread_id 的 Worker 在事件 detail 中透出 thread_id', async () => {
    const { adapter, queue, calls } = makeAdapter()
    queue.push({ text: '已收到话题执行器完成事件', stopReason: 'end_turn' })
    const owningKey = 'feishu::group-thread' as ManagerKey
    const baseWorker = makeLedgerWorker('w-threaded', owningKey)
    const worker = {
      ...baseWorker,
      report_to: { ...baseWorker.report_to, thread_id: 'om_thread_1' },
    }
    const registry = new ManagerRegistry(baseRegistryDeps({
      adapter,
      ledger: fakeLedger({ 'w-threaded': worker }),
    }))

    await registry.routeWorkerEvent({
      ts: '2026-01-01T00:00:00.000Z',
      kind: 'state_changed',
      worker_id: 'w-threaded',
      seq: 2,
      task_status: 'completed',
      detail: { to: 'exited', summary: '话题处理完毕' },
    })

    const rendered = calls[0].messages.map((message) =>
      typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
    ).join('\n')
    expect(rendered).toContain('"thread_id":"om_thread_1"')
  })

  it('routeWorkerEvent: 台账查不到该 worker 时落系统线程', async () => {
    const { adapter, queue } = makeAdapter()
    queue.push({ text: '未知 worker 的事件', stopReason: 'end_turn' })
    const registry = new ManagerRegistry(baseRegistryDeps({ adapter, ledger: fakeLedger({}) }))

    const event: HarnessEvent = { ts: '2026-01-01T00:00:00.000Z', kind: 'exited', worker_id: 'ghost', seq: 1 }
    await registry.routeWorkerEvent(event)

    const state = await store.load(SYSTEM_TASKS_MANAGER_KEY)
    expect(state.recent.length).toBeGreaterThan(0)
  })

  describe('待回复义务', () => {
    function deliveryToolFace(): ManagerRegistryDeps['toolFace'] {
      return (_key, _isSystemThread, _scheduleIdentity, _humanPrincipal, _permissions, traceHooks) => [
        defineTool({
          name: 'send_message',
          description: 'deliver',
          inputSchema: { type: 'object', properties: {} },
          call: async (input) => {
            if (input.fail === true) return { output: 'failed', isError: true }
            traceHooks?.onSuccessfulSendMessage({
              channel_id: input.channel_id as string,
              session_id: input.session_id as string,
            })
            return { output: 'sent', isError: false }
          },
        }),
        defineTool({
          name: 'send_private_message',
          description: 'deliver elsewhere',
          inputSchema: { type: 'object', properties: {} },
          call: async () => ({ output: 'sent privately', isError: false }),
        }),
      ]
    }

    it.each([
      {
        name: '当前会话 send_message 成功',
        toolName: 'send_message',
        input: { channel_id: 'wechat', session_id: 'reply-owner' },
        reminderExpected: false,
      },
      {
        name: 'send_message 成功但目标是其它会话',
        toolName: 'send_message',
        input: { channel_id: 'wechat', session_id: 'other-session' },
        reminderExpected: true,
      },
      {
        name: '当前会话 send_message 失败',
        toolName: 'send_message',
        input: { channel_id: 'wechat', session_id: 'reply-owner', fail: true },
        reminderExpected: true,
      },
      {
        name: 'send_private_message 成功',
        toolName: 'send_private_message',
        input: {},
        reminderExpected: true,
      },
    ])('$name 后的执行器事件按义务状态决定是否复核', async ({ toolName, input, reminderExpected }) => {
      const { adapter, queue, calls } = makeAdapter()
      const key = 'wechat::reply-owner' as ManagerKey
      queue.push(
        { toolCalls: [{ name: toolName, id: 'delivery-1', input }], stopReason: 'tool_use' },
        // 未清义务时，human episode 的 silent end_turn 会耗尽 3 次引擎追问后才能结束。
        ...Array.from({ length: reminderExpected ? 4 : 1 }, () => ({ stopReason: 'end_turn' as const })),
        { text: '执行器事件的内部文字', stopReason: 'end_turn' },
      )
      const registry = new ManagerRegistry(baseRegistryDeps({
        adapter,
        ledger: fakeLedger({ 'w-reply': makeLedgerWorker('w-reply', key) }),
        toolFace: deliveryToolFace(),
      }))

      await registry.routeHumanMessages('wechat', 'reply-owner', [makeChannelMessage('请处理')])
      await registry.routeWorkerEvent({
        ts: '2026-01-01T00:00:00.000Z',
        kind: 'exited',
        worker_id: 'w-reply',
        seq: 1,
      })

      const reminders = calls.filter(isAssistantTextEndTurnReminder)
      expect(reminders).toHaveLength(reminderExpected ? 1 : 0)
      expect(calls).toHaveLength(reminderExpected ? 7 : 3)
    })

    it('Loop 空闲回收后义务仍在', async () => {
      const { adapter, queue, calls } = makeAdapter()
      const key = 'wechat::reply-evicted' as ManagerKey
      let nowMs = Date.parse('2026-01-01T00:00:00.000Z')
      queue.push({ stopReason: 'end_turn' })
      const registry = new ManagerRegistry(baseRegistryDeps({
        adapter,
        now: () => new Date(nowMs),
        ledger: fakeLedger({ 'w-evicted': makeLedgerWorker('w-evicted', key) }),
      }))

      await registry.routeHumanMessages('wechat', 'reply-evicted', [makeChannelMessage('稍后告诉我结果')])
      const before = registry.getOrCreate(key)
      nowMs += 10_000
      expect(registry.evictIdle(1_000, nowMs)).toBe(1)
      expect(registry.getOrCreate(key)).not.toBe(before)

      queue.push({ text: '回收后拿到结果', stopReason: 'end_turn' })
      await registry.routeWorkerEvent({
        ts: '2026-01-01T00:00:10.000Z',
        kind: 'exited',
        worker_id: 'w-evicted',
        seq: 1,
      })

      expect(calls.filter(isAssistantTextEndTurnReminder)).toHaveLength(1)
    })

    it('人类消息 episode 失败后义务仍在', async () => {
      const base = makeAdapter()
      const key = 'wechat::reply-after-failure' as ManagerKey
      let failed = false
      const adapter: LLMAdapter = {
        async *stream(params) {
          if (!failed) {
            failed = true
            throw new Error('provider unavailable')
          }
          yield* base.adapter.stream(params)
        },
        updateConfig: () => {},
      }
      base.queue.push({ text: '失败后收到的执行器结果', stopReason: 'end_turn' })
      const registry = new ManagerRegistry(baseRegistryDeps({
        adapter,
        ledger: fakeLedger({ 'w-after-failure': makeLedgerWorker('w-after-failure', key) }),
      }))

      const first = await registry.routeHumanMessages(
        'wechat',
        'reply-after-failure',
        [makeChannelMessage('稍后告诉我结果')],
      )
      expect(first.outcome).toBe('failed')

      await registry.routeWorkerEvent({
        ts: '2026-01-01T00:00:01.000Z',
        kind: 'exited',
        worker_id: 'w-after-failure',
        seq: 1,
      })

      expect(base.calls.filter(isAssistantTextEndTurnReminder)).toHaveLength(1)
    })

    it('Registry 关闭并重建后不从历史恢复义务', async () => {
      const key = 'wechat::reply-restart' as ManagerKey
      const firstAdapter = makeAdapter()
      firstAdapter.queue.push({ stopReason: 'end_turn' })
      const first = new ManagerRegistry(baseRegistryDeps({ adapter: firstAdapter.adapter }))
      await first.routeHumanMessages('wechat', 'reply-restart', [makeChannelMessage('重启前的问题')])
      first.dispose()

      const secondAdapter = makeAdapter()
      secondAdapter.queue.push({ text: '只是一条内部执行器记录', stopReason: 'end_turn' })
      const second = new ManagerRegistry(baseRegistryDeps({
        adapter: secondAdapter.adapter,
        ledger: fakeLedger({ 'w-restart': makeLedgerWorker('w-restart', key) }),
      }))
      await second.routeWorkerEvent({
        ts: '2026-01-01T00:00:00.000Z',
        kind: 'exited',
        worker_id: 'w-restart',
        seq: 1,
      })

      expect(secondAdapter.calls).toHaveLength(1)
      expect(secondAdapter.calls.filter(isAssistantTextEndTurnReminder)).toHaveLength(0)
    })
  })

  it('routeOperationNotification: turn_completed 等非 activity 通知同样注入 task_id / trigger_type(detail 形态与通道无关)', async () => {
    const { adapter, queue, calls } = makeAdapter()
    queue.push({ text: '记录回合完成', stopReason: 'end_turn' })
    const owningKey = 'wechat::op-memory-owner' as ManagerKey
    const baseWorker = makeLedgerWorker('w-op-memory', owningKey)
    const worker = { ...baseWorker, task: { ...baseWorker.task, id: 'task-op-memory' } }
    const registry = new ManagerRegistry(baseRegistryDeps({
      adapter,
      ledger: fakeLedger({ 'w-op-memory': worker }),
    }))

    await registry.routeOperationNotification(owningKey, {
      ts: '2026-01-01T00:00:00.000Z',
      kind: 'turn_completed',
      worker_id: 'w-op-memory',
      seq: 3,
      task_status: 'halted',
      detail: { turn_id: 'turn-1', turn_pending: true, summary: '明确结论' },
    })

    const rendered = calls[0].messages.map((message) =>
      typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
    ).join('\n')
    expect(rendered).toContain('"trigger_type":"message"')
    expect(rendered).toContain('"task_id":"task-op-memory"')
    expect(rendered).toContain('"outcome":"halted"')
  })

  it('operation notification 在 owning Manager 正执行时进入当前 mailbox，下一轮 LLM 批量读取', async () => {
    const calls: LLMStreamParams[] = []
    const entered = deferred()
    const release = deferred()
    let turn = 0
    const adapter: LLMAdapter = {
      async *stream(params) {
        calls.push({ ...params, messages: [...params.messages] })
        if (isAssistantTextEndTurnReminder(params)) {
          yield* chunksFromContent([], 'end_turn', { inputTokens: 1, outputTokens: 1 })
          return
        }
        turn++
        if (turn === 1) {
          entered.resolve()
          await release.promise
        }
        yield* chunksFromContent([{ type: 'text', text: 'ok' }], 'end_turn', { inputTokens: 1, outputTokens: 1 })
      },
      updateConfig: () => {},
    }
    const registry = new ManagerRegistry(baseRegistryDeps({ adapter }))
    const key = 'wechat::operation-owner' as ManagerKey
    const event: HarnessEvent = {
      ts: '2026-01-01T00:00:00.000Z',
      kind: 'input_delivery_failed',
      worker_id: 'w-operation',
      seq: 1,
      detail: { delivery_id: 'delivery-1' },
    }
    const secondEvent: HarnessEvent = {
      ...event,
      detail: { delivery_id: 'delivery-2', reason_code: 'input_surface_timeout' },
    }

    const active = registry.routeHumanMessages('wechat', 'operation-owner', [makeChannelMessage('先处理这条')])
    await entered.promise
    await expect(registry.routeOperationNotification(key, event)).resolves.toEqual({ consumed: true })
    await expect(registry.routeOperationNotification(key, secondEvent)).resolves.toEqual({ consumed: true })
    expect(calls).toHaveLength(1)

    release.resolve()
    await active
    expect(calls.length).toBeGreaterThan(1)
    expect(JSON.stringify(calls[1].messages)).toContain('delivery-1')
    expect(JSON.stringify(calls[1].messages)).toContain('delivery-2')
  })

  it('activity notification 在活跃 episode 中只注册 receipt，下一次 LLM 输入才确认', async () => {
    const calls: LLMStreamParams[] = []
    const entered = deferred()
    const release = deferred()
    let turn = 0
    const adapter: LLMAdapter = {
      async *stream(params) {
        calls.push({ ...params, messages: [...params.messages] })
        turn += 1
        if (turn === 1) {
          entered.resolve()
          await release.promise
        }
        yield* chunksFromContent([], 'end_turn', { inputTokens: 1, outputTokens: 1 })
      },
      updateConfig: () => {},
    }
    const admit = vi.fn(async () => undefined)
    const reject = vi.fn(async () => undefined)
    const receipt: ActivityContextAdmissionReceipt = {
      notification_id: 'activity-notification-1',
      activity_through: 'opaque-through',
      admit,
      reject,
    }
    const registry = new ManagerRegistry(baseRegistryDeps({ adapter }))
    const key = 'wechat::activity-owner' as ManagerKey
    const event: HarnessEvent = {
      ts: '2026-01-01T00:00:00.000Z',
      kind: 'activity_available',
      worker_id: 'w-activity',
      seq: 1,
      detail: {
        from_cursor: 'opaque-from',
        through_cursor: 'opaque-through',
        preview: 'automatic compaction failed',
        has_error: true,
      },
    }

    const active = registry.routeHumanMessages('wechat', 'activity-owner', [makeChannelMessage('先处理这条')])
    await entered.promise
    await expect(registry.routeOperationNotification(key, event, receipt)).resolves.toEqual({
      consumed: false,
      registered: true,
    })
    expect(admit).not.toHaveBeenCalled()
    expect(reject).not.toHaveBeenCalled()

    release.resolve()
    await active

    expect(admit).toHaveBeenCalledOnce()
    expect(reject).not.toHaveBeenCalled()
    expect(calls.some((call) => JSON.stringify(call.messages).includes('activity_available'))).toBe(true)
  })

  it('failed episode 收口期间到达的 activity 会在最后一个活跃 episode 退出时 reject', async () => {
    const firstRejectEntered = deferred()
    const releaseFirstReject = deferred()
    const firstReject = vi.fn(async () => {
      firstRejectEntered.resolve()
      await releaseFirstReject.promise
    })
    const secondReject = vi.fn(async () => undefined)
    const registry = new ManagerRegistry(baseRegistryDeps({
      adapter: () => { throw new Error('manager model unavailable') },
    }))
    const key = 'wechat::activity-failure-race' as ManagerKey
    const event = (workerId: string, through: string): HarnessEvent => ({
      ts: '2026-01-01T00:00:00.000Z',
      kind: 'activity_available',
      worker_id: workerId,
      seq: 1,
      detail: {
        incarnation_id: `inc-${workerId}`,
        from_cursor: `from-${through}`,
        through_cursor: through,
        preview: 'worker error',
        has_error: true,
      },
    })
    const receipt = (
      notificationId: string,
      through: string,
      reject: () => Promise<void>,
    ): ActivityContextAdmissionReceipt => ({
      notification_id: notificationId,
      activity_through: through,
      admit: vi.fn(async () => undefined),
      reject,
    })

    await expect(registry.routeOperationNotification(
      key,
      event('w-first', 'through-first'),
      receipt('notification-first', 'through-first', firstReject),
    )).resolves.toEqual({ consumed: false, registered: true })
    await firstRejectEntered.promise

    await expect(registry.routeOperationNotification(
      key,
      event('w-second', 'through-second'),
      receipt('notification-second', 'through-second', secondReject),
    )).resolves.toEqual({ consumed: false, registered: true })
    releaseFirstReject.resolve()

    await vi.waitFor(() => expect(secondReject).toHaveBeenCalledOnce())
  })

  it('scheduled episode 失败收口期间到达的 activity 也会 reject', async () => {
    const entered = deferred()
    const release = deferred()
    const reject = vi.fn(async () => undefined)
    const { adapter } = makeAdapter()
    const registry = new ManagerRegistry(baseRegistryDeps({
      adapter,
      beforeWake: async () => {
        entered.resolve()
        await release.promise
        throw new Error('scheduled wake failed')
      },
    }))
    const key = 'wechat::scheduled-activity-failure' as ManagerKey
    const schedule = registry.routeSchedule(scheduleWake({
      scheduleId: 'scheduled-failure',
      title: 'scheduled failure',
      description: 'scheduled failure',
      targetSession: { channel_id: 'wechat', session_id: 'scheduled-activity-failure' },
    }))
    await entered.promise

    await expect(registry.routeOperationNotification(key, {
      ts: '2026-01-01T00:00:00.000Z',
      kind: 'activity_available',
      worker_id: 'w-scheduled-failure',
      seq: 1,
      detail: {
        incarnation_id: 'inc-scheduled-failure',
        from_cursor: 'from-scheduled-failure',
        through_cursor: 'through-scheduled-failure',
        preview: 'worker error',
        has_error: true,
      },
    }, {
      notification_id: 'notification-scheduled-failure',
      activity_through: 'through-scheduled-failure',
      admit: vi.fn(async () => undefined),
      reject,
    })).resolves.toEqual({ consumed: false, registered: true })

    release.resolve()
    await expect(schedule).rejects.toThrow('scheduled wake failed')
    await vi.waitFor(() => expect(reject).toHaveBeenCalledOnce())
  })

  // --- routeSchedule ---

  it('routeSchedule: 有 targetSession → 该 session 的 manager', async () => {
    const { adapter, queue } = makeAdapter()
    queue.push({ text: '定时任务已处理', stopReason: 'end_turn' })
    const registry = new ManagerRegistry(baseRegistryDeps({ adapter }))

    await registry.routeSchedule(scheduleWake({
      scheduleId: 'sc-1',
      title: '标题',
      description: '描述',
      targetSession: { channel_id: 'wechat', session_id: 'sess-target' },
    }))

    const state = await store.load('wechat::sess-target' as ManagerKey)
    expect(state.recent.length).toBeGreaterThan(0)
    const systemState = await store.load(SYSTEM_TASKS_MANAGER_KEY)
    expect(systemState.recent.length).toBe(0)
  })

  it('routeSchedule: canonical system target → 系统线程 manager', async () => {
    const { adapter, queue } = makeAdapter()
    queue.push({ text: '系统任务已处理', stopReason: 'end_turn' })
    const registry = new ManagerRegistry(baseRegistryDeps({ adapter }))

    await registry.routeSchedule(scheduleWake({ scheduleId: 'sc-2', title: '标题', description: '描述' }))

    const state = await store.load(SYSTEM_TASKS_MANAGER_KEY)
    expect(state.recent.length).toBeGreaterThan(0)
  })

  it('routeSchedule 将 taskType 作为未渲染 metadata 传给本次工具面', async () => {
    const { adapter, queue } = makeAdapter()
    queue.push({ text: '已处理', stopReason: 'end_turn' })
    const identities: Array<{ taskType?: string; isBuiltin?: boolean } | undefined> = []
    const registry = new ManagerRegistry(baseRegistryDeps({
      adapter,
      toolFace: (_key, _isSystemThread, scheduleIdentity) => {
        identities.push(scheduleIdentity)
        return []
      },
    }))

    await registry.routeSchedule(scheduleWake({
      scheduleId: 'daily',
      title: '每日反思',
      description: 'reflect',
      taskType: 'daily_reflection',
      isBuiltin: true,
    }))

    expect(identities.length).toBeGreaterThan(0)
    for (const identity of identities) {
      expect(identity).toMatchObject({ taskType: 'daily_reflection', isBuiltin: true })
    }
  })

  it('异步身份、worker 查找和 schedule 解析等待期间不改写入口时间', async () => {
    const { adapter, queue, calls } = makeAdapter()
    queue.push(
      { text: 'human ok', stopReason: 'end_turn' },
      { text: 'worker ok', stopReason: 'end_turn' },
      { text: 'schedule ok', stopReason: 'end_turn' },
    )
    let nowMs = Date.parse('2026-08-10T01:00:00.000Z')
    const humanEntered = deferred()
    const humanRelease = deferred()
    const workerEntered = deferred()
    const workerRelease = deferred()
    const scheduleEntered = deferred()
    const scheduleRelease = deferred()
    const owner = 'wechat::timed-owner' as ManagerKey
    const worker = makeLedgerWorker('w-timed', owner)
    const registry = new ManagerRegistry(baseRegistryDeps({
      adapter,
      now: () => new Date(nowMs),
      timezone: () => 'Asia/Shanghai',
      onHumanWake: async () => {
        humanEntered.resolve()
        await humanRelease.promise
      },
      ledger: {
        findWorker: async () => {
          workerEntered.resolve()
          await workerRelease.promise
          return { managerKey: owner, worker }
        },
      } as unknown as LedgerStore,
      onScheduleWake: async () => {
        scheduleEntered.resolve()
        await scheduleRelease.promise
      },
    }))

    const human = registry.routeHumanMessages('wechat', 'timed-human', [makeChannelMessage('human')])
    await humanEntered.promise
    nowMs = Date.parse('2026-08-10T01:01:00.000Z')
    humanRelease.resolve()
    await human
    expect(JSON.stringify(calls[0].messages)).toContain('received_at=\\"2026-08-10T09:00:00+08:00\\"')

    const workerWake = registry.routeWorkerEvent({
      ts: '2026-08-10T00:59:30.000Z',
      kind: 'state_changed',
      worker_id: 'w-timed',
      seq: 2,
    })
    await workerEntered.promise
    nowMs = Date.parse('2026-08-10T01:02:00.000Z')
    workerRelease.resolve()
    await workerWake
    const workerCall = calls.find((call) => JSON.stringify(call.messages).includes('worker_id=\\"w-timed\\"'))
    expect(workerCall).toBeDefined()
    const workerMessages = JSON.stringify(workerCall!.messages)
    expect(workerMessages).toContain('received_at=\\"2026-08-10T09:01:00+08:00\\"')
    expect(workerMessages).toContain('occurred_at=\\"2026-08-10T00:59:30.000Z\\"')

    const schedule = registry.routeSchedule(scheduleWake({ scheduleId: 'timed', title: 't', description: 'd' }))
    await scheduleEntered.promise
    nowMs = Date.parse('2026-08-10T01:03:00.000Z')
    scheduleRelease.resolve()
    await schedule
    const scheduleCall = calls.find((call) => JSON.stringify(call.messages).includes('[定时任务触发] scheduleId=timed'))
    expect(scheduleCall).toBeDefined()
    const scheduleMessages = JSON.stringify(scheduleCall!.messages)
    expect(scheduleMessages).toContain('received_at=\\"2026-08-10T09:02:00+08:00\\"')
    expect(scheduleMessages).not.toContain('occurred_at=')
  })

  it('同一 ManagerKey episode 运行中到达的后到人类消息注入当前 episode,并保留各自入口时间', async () => {
    const calls: LLMStreamParams[] = []
    const firstTurnEntered = deferred()
    const releaseFirstTurn = deferred()
    let turn = 0
    const adapter: LLMAdapter = {
      async *stream(params) {
        calls.push({ ...params, messages: [...params.messages] })
        if (isAssistantTextEndTurnReminder(params)) {
          yield* chunksFromContent([], 'end_turn', { inputTokens: 10, outputTokens: 5 })
          return
        }
        turn++
        if (turn === 1) {
          firstTurnEntered.resolve()
          await releaseFirstTurn.promise
        }
        yield* chunksFromContent([{ type: 'text', text: 'ok' }], 'end_turn', { inputTokens: 10, outputTokens: 5 })
      },
      updateConfig: () => {},
    }
    let nowMs = Date.parse('2026-08-10T02:00:00.000Z')
    const registry = new ManagerRegistry(baseRegistryDeps({
      adapter,
      now: () => new Date(nowMs),
      timezone: () => 'Asia/Shanghai',
    }))

    const first = registry.routeHumanMessages('wechat', 'same-key', [makeChannelMessage('first')])
    await firstTurnEntered.promise
    nowMs = Date.parse('2026-08-10T02:00:30.000Z')
    // episode 在跑:后到消息注入当前 episode(turn 间隙),不再排队等独立 episode
    const second = await registry.routeHumanMessages('wechat', 'same-key', [makeChannelMessage('second')])
    expect(second).toMatchObject({ outcome: 'completed', episodeId: '' })
    nowMs = Date.parse('2026-08-10T02:05:00.000Z')
    releaseFirstTurn.resolve()
    await first

    // turn1 只见 first;turn2(注入后)见 second,且后到消息的入口时间原样保留
    expect(JSON.stringify(calls[0].messages)).toContain('received_at=\\"2026-08-10T10:00:00+08:00\\"')
    expect(JSON.stringify(calls[1].messages)).toContain('received_at=\\"2026-08-10T10:00:30+08:00\\"')
    expect(JSON.stringify(calls[1].messages)).toContain('second')
  })

  it.each([
    { scheduleId: 'daily', taskType: 'daily_reflection', fails: false },
    { scheduleId: 'daily', taskType: 'daily_reflection', fails: true },
    { scheduleId: 'memory-graph-rebuild', taskType: undefined, fails: false },
    { scheduleId: 'memory-graph-rebuild', taskType: undefined, fails: true },
  ])('跨 profile 人类输入独立排队、提交和领取回复关联: $scheduleId / fails=$fails', async ({ scheduleId, taskType, fails }) => {
    const entered = deferred()
    const release = deferred()
    const releaseHuman = deferred()
    const calls: LLMStreamParams[] = []
    const claims: string[][] = []
    let registry: ManagerRegistry
    const adapter: LLMAdapter = {
      async *stream(params) {
        calls.push({ ...params, messages: [...params.messages] })
        if (calls.length === 1) {
          entered.resolve()
          await release.promise
          claims.push(registry.getOrCreate(SYSTEM_TASKS_MANAGER_KEY).claimAdminChatRequestIds())
          if (fails) throw new Error('specialized episode failed')
        } else {
          claims.push(registry.getOrCreate(SYSTEM_TASKS_MANAGER_KEY).claimAdminChatRequestIds())
          await releaseHuman.promise
        }
        yield* chunksFromContent([], 'end_turn')
      },
      updateConfig: () => {},
    }
    registry = new ManagerRegistry(baseRegistryDeps({ adapter }))
    const loop = registry.getOrCreate(SYSTEM_TASKS_MANAGER_KEY)
    const wakeUp = vi.spyOn(loop, 'wakeUp')
    const schedule = registry.routeSchedule(scheduleWake({
      scheduleId, taskType, title: 'builtin', description: 'specialized work', isBuiltin: true,
    }))
    await entered.promise
    const message = makeChannelMessage('queued-human-input')
    message.session = { channel_id: 'admin-web', session_id: 'system-tasks', type: 'private' }
    const committed = vi.fn()
    const responded = vi.fn(async () => undefined)
    const injectedSettled = vi.fn()
    const human = registry.routeHumanMessages(
      'admin-web', 'system-tasks', [message], undefined,
      { admin_chat_request_ids: ['queued-human-request'] },
      { onInitialInputCommitted: committed, onLlmResponse: responded }, injectedSettled,
    )
    try {
      await vi.waitFor(() => expect(wakeUp).toHaveBeenCalledOnce())
      expect(committed).not.toHaveBeenCalled()
      expect(responded).not.toHaveBeenCalled()
      expect(loop.claimAdminChatRequestIds()).toEqual([])
      expect((await store.load(SYSTEM_TASKS_MANAGER_KEY)).committedHumanMessageIds ?? [])
        .not.toContain(message.platform_message_id)
      release.resolve()
      const result = await schedule
      expect(result.outcome).toBe(fails ? 'failed' : 'completed')
      await vi.waitFor(() => expect(calls).toHaveLength(2))
      expect(claims).toEqual([[], ['queued-human-request']])
      expect(JSON.stringify(calls[0].messages)).not.toContain('queued-human-input')
      expect(JSON.stringify(calls[1].messages)).toContain('queued-human-input')
      expect(committed).toHaveBeenCalledOnce()
      expect(responded).not.toHaveBeenCalled()
      expect(injectedSettled).not.toHaveBeenCalled()
      releaseHuman.resolve()
      expect(await human).toMatchObject({ outcome: 'completed', consumedEvents: true, turns: 1 })
      expect((await human).episodeId).not.toBe(result.episodeId)
      expect(responded).toHaveBeenCalledOnce()
      expect(responded).toHaveBeenCalledWith(message.platform_message_id)
      const state = await store.load(SYSTEM_TASKS_MANAGER_KEY)
      expect(state.committedHumanMessageIds?.filter((id) => id === message.platform_message_id)).toHaveLength(1)
      expect(loop.hasPendingMailbox).toBe(false)
    } finally {
      release.resolve()
      releaseHuman.resolve()
      await schedule
      await human
      await vi.waitFor(() => expect(registry.isEpisodeActive(SYSTEM_TASKS_MANAGER_KEY)).toBe(false))
    }
  })

  it('routeHumanMessages 注入在跑 episode 时 onEpisodeSettled 以真实收尾 result 触发(含失败),占位 result 不带真实值', async () => {
    const firstTurnEntered = deferred()
    const releaseFirstTurn = deferred()
    let turn = 0
    const adapter: LLMAdapter = {
      async *stream(params) {
        if (isAssistantTextEndTurnReminder(params)) {
          yield* chunksFromContent([], 'end_turn', { inputTokens: 10, outputTokens: 5 })
          return
        }
        turn++
        if (turn === 1) {
          firstTurnEntered.resolve()
          await releaseFirstTurn.promise
          yield* chunksFromContent([{ type: 'text', text: 'ok' }], 'end_turn', { inputTokens: 10, outputTokens: 5 })
          return
        }
        throw new Error('llm down')
      },
      updateConfig: () => {},
    }
    const registry = new ManagerRegistry(baseRegistryDeps({ adapter }))

    const first = registry.routeHumanMessages('wechat', 'settle-key', [makeChannelMessage('first')])
    await firstTurnEntered.promise

    const settlements: EpisodeResult[] = []
    const second = await registry.routeHumanMessages(
      'wechat',
      'settle-key',
      [makeChannelMessage('second')],
      undefined,
      undefined,
      undefined,
      (settled) => { settlements.push(settled) },
    )
    // 占位:outcome 是编造的 completed,不带真实 episodeId
    expect(second).toMatchObject({ outcome: 'completed', episodeId: '' })
    expect(settlements).toHaveLength(0)

    releaseFirstTurn.resolve()
    const firstResult = await first
    // turn2 抛错 → episode failed;注入消息的 settle 回调以真实 result 触发,
    // 调用方(processDirectBatch/processAdminChatMessage)据此补发 fail-loud
    expect(firstResult.outcome).toBe('failed')
    expect(settlements).toHaveLength(1)
    expect(settlements[0].outcome).toBe('failed')
    expect(settlements[0].episodeId).not.toBe('')
  })

  // --- evictIdle ---

  it('evictIdle: 回收超过 idleMs 且无 episode 在跑的实例；不动盘上状态，回收后再 wakeUp 能恢复历史', async () => {
    const { adapter, queue } = makeAdapter()
    queue.push({ text: '第一次回复', stopReason: 'end_turn' })
    let nowMs = Date.parse('2026-01-01T00:00:00.000Z')
    const registry = new ManagerRegistry(baseRegistryDeps({ adapter, now: () => new Date(nowMs) }))
    const key = 'wechat::sess-evict' as ManagerKey

    await registry.routeHumanMessages('wechat', 'sess-evict', [makeChannelMessage('你好')])
    const loopBefore = registry.getOrCreate(key)
    loopBefore.recordObservedSessionTargets([
      { channel_id: 'telegram', session_id: 'observed-before-eviction' },
    ])
    expect(loopBefore.sessionChannelsFor('observed-before-eviction')).toEqual(new Set(['telegram']))

    nowMs += 10 * 60 * 1000 // 10 分钟后
    const evicted = registry.evictIdle(5 * 60 * 1000, nowMs) // 5 分钟阈值
    expect(evicted).toBe(1)

    queue.push({ text: '回收后再次回复', stopReason: 'end_turn' })
    const result = await registry.routeHumanMessages('wechat', 'sess-evict', [makeChannelMessage('还在吗')])
    expect(result.outcome).toBe('completed')

    // 回收后再次唤醒重建了新的 ManagerLoop 实例，运行时归属索引不持久化。
    const loopAfter = registry.getOrCreate(key)
    expect(loopAfter).not.toBe(loopBefore)
    expect(loopAfter.sessionChannelsFor('observed-before-eviction')).toBeUndefined()

    // 但盘上历史连续，两次唤醒的内容都还在
    const state = await store.load(key)
    const serialized = JSON.stringify(state.recent)
    expect(serialized).toContain('你好')
    expect(serialized).toContain('还在吗')
  })

  it('evictIdle: 不回收当前正有 episode 在跑的实例', async () => {
    const key = 'wechat::sess-busy' as ManagerKey
    let registry!: ManagerRegistry
    let evictedDuringEpisode: number | undefined
    const adapter: LLMAdapter = {
      async *stream(params: LLMStreamParams) {
        // episode 正在跑（mutex 被 wakeUp 持有）：即使 idleMs 给到负数（任何非负时间差都判
        // "已超时"），仍不应该被回收——唯一能阻止的只有 activeEpisodes 这道判据。
        evictedDuringEpisode = registry.evictIdle(-1, Date.parse('2026-01-01T00:00:00.000Z'))
        yield* chunksFromContent([{ type: 'text', text: '仍在忙' }], 'end_turn', { inputTokens: 10, outputTokens: 5 })
      },
      updateConfig: () => {},
    }
    registry = new ManagerRegistry(baseRegistryDeps({ adapter, now: () => new Date(Date.parse('2026-01-01T00:00:00.000Z')) }))
    registry.getOrCreate(key)

    await registry.routeHumanMessages('wechat', 'sess-busy', [makeChannelMessage('忙碌中')])

    expect(evictedDuringEpisode).toBe(0)
  })

  it('evictIdle: 同 key 两个并发 wakeUp 重叠在途——第一个 resolve 但第二个仍在 ManagerLoop 内跑时不得回收（activeEpisodes 必须是引用计数，不是布尔/Set 的有无标记）', async () => {
    const key = 'wechat::sess-concurrent' as ManagerKey
    let bEnteredResolve!: () => void
    const bEntered = new Promise<void>((resolve) => {
      bEnteredResolve = resolve
    })
    let releaseB!: () => void
    const bGate = new Promise<void>((resolve) => {
      releaseB = resolve
    })

    let callCount = 0
    // mutex 保证严格串行：第一次 adapter.stream 调用必然对应第一个唤醒（A），第二次对应
    // 第二个唤醒（B）——不依赖猜测的微任务计数，只依赖 ManagerLoop 内部 mutex 的既有语义。
    const adapter: LLMAdapter = {
      async *stream(params) {
        if (isAssistantTextEndTurnReminder(params)) {
          yield* chunksFromContent([], 'end_turn', { inputTokens: 10, outputTokens: 5 })
          return
        }
        callCount++
        if (callCount === 1) {
          yield* chunksFromContent([{ type: 'text', text: 'A 完成' }], 'end_turn', { inputTokens: 10, outputTokens: 5 })
          return
        }
        // B：先宣布"已经真正进入自己的 episode"，再卡住等测试放行——用真实 Promise 信号
        // 证明 B 在 A resolve 之后仍然处于"在跑"状态，不靠固定延时猜测时间窗口。
        bEnteredResolve()
        await bGate
        yield* chunksFromContent([{ type: 'text', text: 'B 完成' }], 'end_turn', { inputTokens: 10, outputTokens: 5 })
      },
      updateConfig: () => {},
    }

    const registry = new ManagerRegistry(baseRegistryDeps({ adapter }))
    const loopBefore = registry.getOrCreate(key)

    // 同 key 连续发起两次唤醒、不等第一次完成——B 在 ManagerLoop 内部 mutex 上排队等 A。
    // routeHumanMessages 在 episode 运行中已改为 mailbox 注入并立即返回(不再排队),
    // 因此这里用 routeSchedule 触发两个真正排队的在途 episode,保留对 activeEpisodes
    // 引用计数的保护意图。
    // runWake 内部在第一个 await 之前就已经同步完成 activeEpisodes 计数 +1，
    // 因此这里不需要额外同步手段就能保证两次唤醒都已经"在途"。
    const pA = registry.routeSchedule(scheduleWake({ scheduleId: 'concurrent-a', title: 'A', description: 'A', targetSession: { channel_id: 'wechat', session_id: 'sess-concurrent' } }))
    const pB = registry.routeSchedule(scheduleWake({ scheduleId: 'concurrent-b', title: 'B', description: 'B', targetSession: { channel_id: 'wechat', session_id: 'sess-concurrent' } }))

    const resultA = await pA // A 的 episode 已经 resolve：引用计数应从 2 降到 1，而不是被误删到 0
    expect(resultA.outcome).toBe('completed')
    await bEntered // B 已经真正进入自己的 episode（轮到它拿到 mutex、adapter.stream 已被调用）

    // 复现点：A resolve 之后 B 仍在跑。旧实现（Set）在 A 的 finally 里无条件 delete(key)，
    // 会把 B 仍然占用的标记一起抹掉——evictIdle 会误判该 key 空闲并回收 this.loops 的引用，
    // 之后新事件经 getOrCreate 会新建一个持有独立 mutex 的 ManagerLoop，与仍在跑的 B 并发
    // 读写同一份 ManagerSessionStore 记录（split-brain）。
    const evictedWhileBRunning = registry.evictIdle(-1, Date.parse('2026-01-01T00:00:00.000Z'))
    expect(evictedWhileBRunning).toBe(0)
    expect(registry.getOrCreate(key)).toBe(loopBefore)

    releaseB()
    const resultB = await pB
    expect(resultB.outcome).toBe('completed')

    // 两个都结束后引用计数应归零——此时才真正允许回收。
    const evictedAfterBothDone = registry.evictIdle(-1, Date.parse('2026-01-01T00:00:00.000Z'))
    expect(evictedAfterBothDone).toBe(1)
  })

  // --- mailbox 停滞窗口 / 回收丢失窗口（P7 阻塞项 #5） ---

  it('shutdown 在异步唤醒准备期间开始时，不创建新的 Manager episode', async () => {
    const { adapter, calls } = makeAdapter()
    const entered = deferred()
    const release = deferred()
    let closing = false
    const registry = new ManagerRegistry(baseRegistryDeps({
      adapter,
      isClosing: () => closing,
      onScheduleWake: async () => {
        entered.resolve()
        await release.promise
      },
    }))

    const wake = registry.routeSchedule(scheduleWake({ scheduleId: 'closing', title: 't', description: 'd' }))
    await entered.promise
    closing = true
    release.resolve()

    await expect(wake).rejects.toThrow('AGENT_SHUTTING_DOWN')
    expect(calls).toHaveLength(0)
  })

  it('shutdown 开始后，episode 收口不再为残留 mailbox 自唤醒', async () => {
    const key = 'wechat::sess-closing-self-wake' as ManagerKey
    const { adapter, calls } = makeAdapter()
    let closing = false
    const registry = new ManagerRegistry(baseRegistryDeps({
      adapter,
      isClosing: () => closing,
    }))

    const origAppend = store.appendEpisodeLog.bind(store)
    vi.spyOn(store, 'appendEpisodeLog').mockImplementation(async (managerKey, episodeId, messages) => {
      await origAppend(managerKey, episodeId, messages)
      await registry.routeMediaNotification({
        channelId: 'wechat',
        sessionId: 'sess-closing-self-wake',
        text: 'late notification',
      })
      closing = true
    })

    await registry.routeHumanMessages('wechat', 'sess-closing-self-wake', [makeChannelMessage('开始')])
    await new Promise(resolve => setTimeout(resolve, 50))

    expect(calls).toHaveLength(2)
    expect(registry.evictIdle(-1, Date.parse('2026-01-01T00:00:00.000Z'))).toBe(0)
    expect(registry.getOrCreate(key).hasPendingMailbox).toBe(true)
  })

  it('mailbox 停滞：注入落在 engine 最后一次 drain 之后（episode 仍在途）→ episode 收口时必须自唤醒把它处理掉，不得躺在 mailbox 无人问津', async () => {
    const key = 'wechat::sess-stall' as ManagerKey
    const { adapter, queue } = makeAdapter()
    queue.push({ text: '第一个 episode 收口', stopReason: 'end_turn' })
    queue.push({ text: '自唤醒 episode 的回复', stopReason: 'end_turn' })

    const registry = new ManagerRegistry(baseRegistryDeps({ adapter }))

    // 复现窗口：query-loop 在 end_turn 收口前做**最后一次** drainPending（query-loop.ts:551），
    // 此后到达的注入没有任何消费者在等。这里用 store.appendEpisodeLog 作确定性锚点——它在
    // runEngine 已经返回之后、wakeUp 尚未 resolve 之前被调用（loop.ts runEpisodeBody），
    // 此刻 registry 仍把该 key 计为在途（activeEpisodes > 0），因此普通媒体通知走
    // enqueueDuringEpisode 分支。不靠定时器猜时间窗口。
    const origAppend = store.appendEpisodeLog.bind(store)
    let injected = false
    vi.spyOn(store, 'appendEpisodeLog').mockImplementation(async (k, episodeId, messages) => {
      await origAppend(k, episodeId, messages)
      if (!injected) {
        injected = true
        void registry.routeMediaNotification({
          channelId: 'wechat',
          sessionId: 'sess-stall',
          text: 'late notification',
        })
      }
    })

    await registry.routeHumanMessages('wechat', 'sess-stall', [makeChannelMessage('侧问一下 worker')])
    expect(injected).toBe(true)

    // 语义不变量（§4.1 至少一次投递）：这条注入必须最终被投递给 LLM 并落进持久历史，
    // 且只投递一次。旧实现里它永远停在 mailbox 里等一个不会到来的下次唤醒。
    await vi.waitFor(
      async () => {
        const state = await store.load(key)
        expect(JSON.stringify(state.recent)).toContain('late notification')
      },
      { timeout: 2000, interval: 10 }
    )
    const occurrences = (JSON.stringify((await store.load(key)).recent).match(/late notification/g) ?? []).length
    expect(occurrences).toBe(1)
  })

  it('episode 失败后，已提交人类输入可随空 mailbox 一起回收，下一次从 history 继续', async () => {
    const key = 'wechat::sess-evict-loss' as ManagerKey
    let failNext = true
    const adapter: LLMAdapter = {
      async *stream() {
        if (failNext) throw new Error('boom: simulated non-retryable failure')
        yield* chunksFromContent([{ type: 'text', text: '收到' }], 'end_turn', { inputTokens: 10, outputTokens: 5 })
      },
      updateConfig: () => {},
    }
    let nowMs = Date.parse('2026-01-01T00:00:00.000Z')
    const registry = new ManagerRegistry(baseRegistryDeps({ adapter, now: () => new Date(nowMs) }))

    // episode 失败后，原输入已经在 durable history，不再依赖 ManagerLoop mailbox。
    const first = await registry.routeHumanMessages('wechat', 'sess-evict-loss', [makeChannelMessage('救命，这条不能丢')])
    expect(first.consumedEvents).toBe(false)
    const loopBefore = registry.getOrCreate(key)

    // 此时实例空闲且已超过 idleMs，可以安全回收。
    nowMs += 10 * 60 * 1000
    const evicted = registry.evictIdle(5 * 60 * 1000, nowMs)

    // 下次新 wake 从磁盘 history 同时看到旧输入与新输入。
    failNext = false
    const second = await registry.routeHumanMessages('wechat', 'sess-evict-loss', [makeChannelMessage('还在吗')])
    expect(second.consumedEvents).toBe(true)
    const serialized = JSON.stringify((await store.load(key)).recent)
    expect(serialized).toContain('救命，这条不能丢')
    expect(serialized).toContain('还在吗')

    expect(evicted).toBe(1)
    expect(registry.getOrCreate(key)).not.toBe(loopBefore)
  })

  it('自唤醒不覆盖失败路径：已提交人类输入失败后不得立即重开 episode', async () => {
    let streamCalls = 0
    const adapter: LLMAdapter = {
      async *stream() {
        streamCalls++
        if (streamCalls > 0) throw new Error('boom: LLM 持续故障') // 恒真;写成条件只为让它仍是合法 generator
        yield* chunksFromContent([{ type: 'text', text: '不可达' }], 'end_turn')
      },
      updateConfig: () => {},
    }
    const registry = new ManagerRegistry(baseRegistryDeps({ adapter }))

    const result = await registry.routeHumanMessages('wechat', 'sess-no-hot-retry', [makeChannelMessage('你好')])
    expect(result.consumedEvents).toBe(false)

    // 给自唤醒足够的宏任务窗口去发生（如果它错误地覆盖了失败路径的话）。
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(streamCalls).toBe(1) // 只有那一次失败的 episode，没有自动重试

    expect(registry.evictIdle(-1, Date.parse('2026-01-01T00:00:00.000Z'))).toBe(1)
  })

  it('自唤醒有上限：每个 episode 都产生新残留时，连锁自唤醒最多 MAX_SELF_WAKE_CHAIN 次；到顶后残留不丢（不被回收 + 下次真实唤醒投递）', async () => {
    const key = 'wechat::sess-chain' as ManagerKey
    const { adapter, calls } = makeAdapter()

    const registry = new ManagerRegistry(baseRegistryDeps({ adapter }))

    // 病态注入源：**每个** episode 收口后都再产生一条普通通知。没有上限的话这就是
    // 一条无限的 episode 链。
    let keepInjecting = true
    let injections = 0
    const origAppend = store.appendEpisodeLog.bind(store)
    vi.spyOn(store, 'appendEpisodeLog').mockImplementation(async (k, episodeId, messages) => {
      await origAppend(k, episodeId, messages)
      if (keepInjecting) {
        injections++
        void registry.routeMediaNotification({
          channelId: 'wechat',
          sessionId: 'sess-chain',
          text: `notification-${injections}`,
        })
      }
    })

    await registry.routeHumanMessages('wechat', 'sess-chain', [makeChannelMessage('开始')])

    // 1 次真实唤醒 + 至多 MAX_SELF_WAKE_CHAIN 次连锁自唤醒，然后必须停下。
    await vi.waitFor(() => expect(calls.length).toBe(2 * (1 + MAX_SELF_WAKE_CHAIN)), { timeout: 2000, interval: 10 })
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(calls.length).toBe(2 * (1 + MAX_SELF_WAKE_CHAIN)) // 停住了，没有继续滚
    expect(injections).toBe(1 + MAX_SELF_WAKE_CHAIN)

    // 到顶时最后一条注入仍留在 mailbox：不丢、不被回收，由下一次真实唤醒顺带投递。
    const loopBefore = registry.getOrCreate(key)
    expect(registry.evictIdle(-1, Date.parse('2026-01-01T00:00:00.000Z'))).toBe(0)
    expect(registry.getOrCreate(key)).toBe(loopBefore)

    keepInjecting = false
    await registry.routeHumanMessages('wechat', 'sess-chain', [makeChannelMessage('还在吗')])
    const lastCall = calls[calls.length - 1]
    expect(JSON.stringify(lastCall.messages)).toContain(`notification-${1 + MAX_SELF_WAKE_CHAIN}`)
  })

  describe('任务板空闲自省', () => {
    const HOUR_MS = 60 * 60 * 1000

    beforeEach(() => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-09-07T00:00:00.000Z'))
    })

    afterEach(() => {
      vi.clearAllTimers()
      vi.useRealTimers()
    })

    function withCurrentObjectives(deps: ManagerRegistryDeps, value: () => boolean = () => true): ManagerRegistryDeps {
      const updated_at = new Date().toISOString()
      return Object.assign(deps, {
        readCurrentWorkboard: async (key: ManagerKey) => ({
          manager_key: key,
          objectives: value() ? [{ objective_id: 'objective', title: '目标', completion_criteria: ['完成'], work_items: [], updated_at }] : [],
          archive: [],
        }),
      })
    }

    async function waitForIdleReview(key: ManagerKey, calls: ReadonlyArray<unknown>, expectedCalls: number): Promise<void> {
      await vi.waitFor(() => expect(calls).toHaveLength(expectedCalls))
      await vi.waitFor(async () => expect(await store.loadCheckpoint(key)).toBeUndefined())
    }

    it('两个阻塞项及无新输出的running Shell不再每小时重复调用模型，八小时复核', async () => {
      const key = 'wechat::unchanged-running' as ManagerKey
      const board = new ManagerWorkboardStore(join(dataDir, 'workboards'))
      const objective = await board.createObjective(key, { title: '部署', completion_criteria: ['完成'] })
      for (const title of ['等待决定', '等待文件']) await board.createWorkItem(key, objective.value.objective_id,
        { title, status: 'blocked', current_judgement: '确实需要人类提供', blocker: title, next_action: '收到人类输入后继续' })
      const { adapter, calls, queue } = makeAdapter()
      queue.push({ stopReason: 'end_turn' })
      for (let i = 0; i < 2; i++) queue.push(
        { stopReason: 'tool_use', toolCalls: [{ name: 'inspect_workboard', id: `board-${i}`, input: {} }] },
        { stopReason: 'end_turn' })
      const facts = vi.fn(async () => ({ fingerprint: 'same-running-shell', canSkip: true }))
      const appendLog = vi.spyOn(store, 'appendEpisodeLog')
      const registry = new ManagerRegistry(baseRegistryDeps({ adapter, now: () => new Date(),
        harness: { readManagerReviewFacts: facts } as unknown as WorkerHarness,
        readCurrentWorkboard: () => board.load(key), toolFace: () => buildWorkboardTools({ store: board, managerKey: key }),
      }))
      await registry.routeHumanMessages('wechat', 'unchanged-running', [makeChannelMessage('继续')])
      await vi.advanceTimersByTimeAsync(HOUR_MS)
      await waitForIdleReview(key, calls, 3)
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
      const state = await store.load(key)
      const writes = appendLog.mock.calls.length
      for (let i = 0; i < 7; i++) {
        await vi.advanceTimersByTimeAsync(HOUR_MS)
        await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
      }
      expect(calls).toHaveLength(3)
      expect(await store.load(key)).toEqual(state)
      expect(appendLog).toHaveBeenCalledTimes(writes)
      expect(vi.getTimerCount()).toBe(1)
      await vi.advanceTimersByTimeAsync(HOUR_MS)
      await waitForIdleReview(key, calls, 5)
      registry.dispose()
    })

    it('真实后台和Harness中的历史中断child允许七次小时跳过，未closed父级和新pending仍正确处理', async () => {
      const key = 'wechat::terminal-review' as ManagerKey
      const board = new ManagerWorkboardStore(join(dataDir, 'workboards'))
      const objective = await board.createObjective(key, { title: '等待材料', completion_criteria: ['交付'] })
      await board.createWorkItem(key, objective.value.objective_id,
        { title: '人类提供材料', status: 'blocked', current_judgement: '等待人类提供材料', blocker: '材料未到', next_action: '收到后继续' })
      const ledger = new LedgerStore(join(dataDir, 'worker-ledgers'))
      const worker = makeLedgerWorker('worker-history', key)
      worker.incarnations = [{ incarnation_id: 'inc-history', seq: 1, impl: 'builtin', state: 'idle',
        workspace: join(dataDir, 'workspace'), session_ref: 'test', started_at: '2026-09-01T00:00:00Z' }]
      await ledger.upsertWorker(key, worker.worker_id, () => worker)
      const backgrounds = new BgEntityRegistry(join(dataDir, 'backgrounds.json'))
      await backgrounds.register({ type: 'agent', entity_id: 'agent_history', status: 'stalled',
        owner: { worker_id: worker.worker_id, friend_id: '__builtin_worker__' }, spawned_by_task_id: worker.worker_id,
        spawned_at: '2026-09-01T00:00:00Z', last_activity_at: '2026-09-01T01:00:00Z',
        ended_at: '2026-09-01T01:00:00Z', exit_code: null, task_description: '旧工作已中断',
        messages_log_file: 'unused', result_file: null,
        exit_notification: { status: 'delivered', attempts: 1, updated_at: '2026-09-01T01:00:01Z' } })
      const childAdapter = { capabilities: () => ({ subagent: true }), listSubagents: async () => [{
        worker_id: worker.worker_id, subagent_id: 'agent_history', executor_impl: 'builtin', name: 'history', status: 'interrupted',
      }] } as unknown as WorkerAdapter
      const backgroundFile = await fs.readFile(join(dataDir, 'backgrounds.json'), 'utf8')
      const harness = new WorkerHarness({ ledger, adapters: new Map([['builtin', childAdapter]]), defaultImpl: 'builtin',
        workspaces: new WorkspaceManager(join(dataDir, 'workspaces')), workersDir: join(dataDir, 'workers'), now: () => new Date().toISOString(),
        listWorkerBackground: async () => (await backgrounds.list()).map(({ entity_id, status, ended_at }) => ({ entity_id, status, ended_at })),
        hasPendingWorkerNotification: async () => (await backgrounds.list()).some(record => record.exit_notification?.status === 'pending'),
        readReviewBackgrounds: ids => readReviewBackgrounds(backgrounds, new TraceStore(), ids),
      })
      const { adapter, calls, queue } = makeAdapter()
      queue.push({ stopReason: 'end_turn' })
      for (let i = 0; i < 3; i++) queue.push(
        { stopReason: 'tool_use', toolCalls: [{ name: 'inspect_workboard', id: `terminal-board-${i}`, input: {} }] },
        { stopReason: 'end_turn' })
      const registry = new ManagerRegistry(baseRegistryDeps({ adapter, harness, ledger, now: () => new Date(),
        readCurrentWorkboard: () => board.load(key), toolFace: () => buildWorkboardTools({ store: board, managerKey: key }) }))
      try {
        await registry.routeHumanMessages('wechat', 'terminal-review', [makeChannelMessage('继续')])
        await vi.advanceTimersByTimeAsync(HOUR_MS)
        await waitForIdleReview(key, calls, 3)
        await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
        const state = await store.load(key)
        for (let i = 0; i < 7; i++) {
          await vi.advanceTimersByTimeAsync(HOUR_MS)
          await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
          expect(calls).toHaveLength(3)
        }
        expect(await store.load(key)).toEqual(state)
        expect(await fs.readFile(join(dataDir, 'backgrounds.json'), 'utf8')).toBe(backgroundFile)
        expect((await ledger.findWorker(worker.worker_id))?.worker.task.status).toBe('running')
        await vi.advanceTimersByTimeAsync(HOUR_MS)
        await waitForIdleReview(key, calls, 5)
        await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
        await backgrounds.register({ ...(await backgrounds.get('agent_history'))!,
          exit_notification: { status: 'pending', attempts: 0, updated_at: new Date().toISOString() } })
        await vi.advanceTimersByTimeAsync(HOUR_MS)
        await waitForIdleReview(key, calls, 7)
        expect((await backgrounds.get('agent_history'))?.exit_notification?.status).toBe('pending')
      } finally { registry.dispose() }
    })

    async function reviewFixture() {
      const key = 'wechat::review-changes' as ManagerKey
      const board = new ManagerWorkboardStore(join(dataDir, 'workboards'))
      const objective = await board.createObjective(key, { title: '原目标', completion_criteria: ['交付'] })
      await board.createWorkItem(key, objective.value.objective_id, { title: 'A', status: 'ready', next_action: '继续' })
      const { adapter, queue, calls } = makeAdapter()
      queue.push({ stopReason: 'end_turn' })
      for (let i = 0; i < 4; i++) queue.push(
        { stopReason: 'tool_use', toolCalls: [{ name: 'inspect_workboard', id: `read-${i}`, input: {} }] },
        { stopReason: 'end_turn' })
      const state = { fingerprint: 'original', canSkip: true, config: 0, fail: false }
      const facts = vi.fn(async () => {
        if (state.fail) throw new Error('local facts unavailable')
        return { fingerprint: state.fingerprint, canSkip: state.canSkip }
      })
      const registry = new ManagerRegistry(baseRegistryDeps({ adapter, now: () => new Date(),
        runtimeConfigAppliedGeneration: () => state.config,
        harness: { readManagerReviewFacts: facts } as unknown as WorkerHarness,
        readCurrentWorkboard: () => board.load(key), toolFace: () => buildWorkboardTools({ store: board, managerKey: key }),
      }))
      await registry.routeHumanMessages('wechat', 'review-changes', [makeChannelMessage('继续')])
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
      await vi.advanceTimersByTimeAsync(HOUR_MS)
      await waitForIdleReview(key, calls, 3)
      await vi.waitFor(() => expect(facts).toHaveBeenCalledTimes(2))
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
      return { key, board, objective, state, facts, registry, calls }
    }

    it.each(['activity', 'pending', 'config', 'board', 'read-error'] as const)('%s变化后不复用旧基线', async change => {
      const f = await reviewFixture()
      if (change === 'activity') f.state.fingerprint = 'child-new-text'
      if (change === 'pending') f.state.canSkip = false
      if (change === 'config') f.state.config++
      if (change === 'board') await f.board.reviseObjective(f.key, f.objective.value.objective_id,
        { title: '新目标', completion_criteria: ['交付'] })
      if (change === 'read-error') f.state.fail = true
      await vi.advanceTimersByTimeAsync(HOUR_MS)
      await waitForIdleReview(f.key, f.calls, 5)
      f.registry.dispose()
    })

    it('Loop回收保留基线，但新消息立即处理并失效旧基线', async () => {
      const f = await reviewFixture()
      const before = f.registry.getOrCreate(f.key)
      expect(f.registry.evictIdle(0, Date.now() + 1)).toBe(1)
      expect(f.registry.getOrCreate(f.key)).not.toBe(before)
      await vi.advanceTimersByTimeAsync(HOUR_MS)
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
      expect(f.calls).toHaveLength(3)
      await f.registry.routeHumanMessages('wechat', 'review-changes', [makeChannelMessage('改变要求')])
      expect(JSON.stringify(f.calls.at(-1)?.messages)).toContain('改变要求')
      expect(f.calls.length).toBeGreaterThan(3)
      f.registry.dispose()
    })

    it('基线采集失败不改变成功回合或其下一次计时', async () => {
      const f = await reviewFixture()
      f.state.fingerprint = 'new-progress'
      let failed = false
      f.facts.mockImplementation(async () => {
        if (failed) throw new Error('post-review read failed')
        failed = true
        return { fingerprint: f.state.fingerprint, canSkip: true }
      })
      await vi.advanceTimersByTimeAsync(HOUR_MS)
      await waitForIdleReview(f.key, f.calls, 5)
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
      await vi.advanceTimersByTimeAsync(HOUR_MS)
      await waitForIdleReview(f.key, f.calls, 7)
      f.registry.dispose()
    })

    it('复核期间出现的新执行事实不能登记成已经检查过的基线', async () => {
      const f = await reviewFixture()
      f.state.fingerprint = 'before-review'
      f.facts.mockImplementationOnce(async () => ({ fingerprint: 'before-review', canSkip: true }))
        .mockImplementationOnce(async () => {
          f.state.fingerprint = 'during-review'
          return { fingerprint: 'during-review', canSkip: true }
        })
      await vi.advanceTimersByTimeAsync(HOUR_MS)
      await waitForIdleReview(f.key, f.calls, 5)
      await vi.waitFor(() => expect(f.facts).toHaveBeenCalledTimes(4))
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
      await vi.advanceTimersByTimeAsync(HOUR_MS)
      await waitForIdleReview(f.key, f.calls, 7)
      f.registry.dispose()
    })

    it('比较期间的新输入使旧检查作废，不取消新周期', async () => {
      const f = await reviewFixture()
      const entered = deferred()
      const release = deferred()
      f.facts.mockImplementationOnce(async () => {
        entered.resolve()
        await release.promise
        return { fingerprint: 'original', canSkip: true }
      })
      const due = vi.advanceTimersByTimeAsync(HOUR_MS)
      await entered.promise
      await f.registry.routeHumanMessages('wechat', 'review-changes', [makeChannelMessage('纠偏')])
      release.resolve()
      await due
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
      expect(JSON.stringify(f.calls.at(-1)?.messages)).toContain('纠偏')
      expect(await store.loadCheckpoint(f.key)).toBeUndefined()
      f.registry.dispose()
    })

    it.each([true, false])('任务 A 更新不遮蔽停滞任务 B（同目标=%s）', async (sameObjective) => {
      const key = 'wechat::independent-items' as ManagerKey
      const board = new ManagerWorkboardStore(join(dataDir, 'workboards'))
      const objective = await board.createObjective(key, { title: '目标 A', completion_criteria: ['完成 A'] })
      const other = sameObjective ? objective : await board.createObjective(key, { title: '目标 B', completion_criteria: ['完成 B'] })
      const draft = { title: '事项 A', status: 'ready' as const, next_action: '继续 A' }
      const item = await board.createWorkItem(key, objective.value.objective_id, draft)
      await board.createWorkItem(key, other.value.objective_id, { ...draft, title: '事项 B' })
      const { adapter, calls, queue } = makeAdapter()
      queue.push(...Array.from({ length: 4 }, () => ({ stopReason: 'end_turn' as const })))
      const registry = new ManagerRegistry(baseRegistryDeps({ adapter, now: () => new Date(),
        readCurrentWorkboard: () => board.load(key),
      }))
      await registry.routeHumanMessages('wechat', 'independent-items', [makeChannelMessage('推进两个事项')])
      await vi.advanceTimersByTimeAsync(HOUR_MS - 60_000)
      await board.reviseWorkItem(key, item.value.work_item_id, undefined, { ...draft, next_action: 'A 的下一步' })
      await registry.routeMediaNotification({ channelId: 'wechat', sessionId: 'independent-items', text: 'A 已推进' })
      await vi.advanceTimersByTimeAsync(60_000)
      await waitForIdleReview(key, calls, 3)
      registry.dispose()
    })

    it('任务板未更新时正常自省至少间隔一小时继续，清空后停止', async () => {
      const key = 'wechat::repeat-review' as ManagerKey
      const board = new ManagerWorkboardStore(join(dataDir, 'workboards'))
      const objective = await board.createObjective(key, { title: '待完成目标', completion_criteria: ['完成'] })
      const { adapter, calls, queue } = makeAdapter()
      queue.push(...Array.from({ length: 4 }, () => ({ stopReason: 'end_turn' as const })))
      const registry = new ManagerRegistry(baseRegistryDeps({ adapter, now: () => new Date(),
        readCurrentWorkboard: () => board.load(key),
      }))
      await registry.routeHumanMessages('wechat', 'repeat-review', [makeChannelMessage('继续')])
      await vi.advanceTimersByTimeAsync(HOUR_MS)
      await waitForIdleReview(key, calls, 2)
      await vi.advanceTimersByTimeAsync(HOUR_MS - 1000)
      expect(calls).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(1000)
      await waitForIdleReview(key, calls, 3)
      await board.archiveObjective(key, objective.value.objective_id, 'completed')
      await vi.advanceTimersByTimeAsync(HOUR_MS * 2)
      expect(calls).toHaveLength(3)
      registry.dispose()
    })

    it('修改与归档最早对象只保留一个计时器，旧回调不能再次唤醒', async () => {
      const key = 'wechat::replace-timer' as ManagerKey
      let registry: ManagerRegistry | undefined
      const board = new ManagerWorkboardStore(join(dataDir, 'workboards'), () => new Date().toISOString(),
        (changedKey) => registry?.onWorkboardChanged(changedKey))
      const objective = await board.createObjective(key, { title: '目标', completion_criteria: ['完成'] })
      const draft = { title: '事项', status: 'ready' as const, next_action: '继续' }
      const item = await board.createWorkItem(key, objective.value.objective_id, draft)
      const { adapter, queue, calls } = makeAdapter()
      queue.push({ stopReason: 'end_turn' }, { stopReason: 'end_turn' })
      registry = new ManagerRegistry(baseRegistryDeps({ adapter, now: () => new Date(), readCurrentWorkboard: () => board.load(key) }))
      const timeout = vi.spyOn(globalThis, 'setTimeout')
      await registry.routeHumanMessages('wechat', 'replace-timer', [makeChannelMessage('开始')])
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
      const oldCallback = timeout.mock.calls.find((call) => Number(call[1]) > HOUR_MS / 2)![0] as () => Promise<void>
      await vi.advanceTimersByTimeAsync(HOUR_MS / 2)
      await board.reviseWorkItem(key, item.value.work_item_id, undefined, { ...draft, next_action: '下一步' })
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
      await oldCallback()
      await vi.advanceTimersByTimeAsync(HOUR_MS / 2)
      expect(calls).toHaveLength(1)
      await board.archiveWorkItem(key, item.value.work_item_id, 'completed')
      await board.archiveObjective(key, objective.value.objective_id, 'completed')
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(0))
      await oldCallback()
      await vi.advanceTimersByTimeAsync(HOUR_MS * 2)
      expect(calls).toHaveLength(1)
      registry.dispose()
    })

    it.each(['ready', 'in_progress', 'blocked'] as const)('只按当前事项期限计时，不按父目标或状态计时（%s）', async (status) => {
      const key = 'wechat::item-status' as ManagerKey
      const { adapter, queue, calls } = makeAdapter()
      queue.push({ stopReason: 'end_turn' }, { stopReason: 'end_turn' })
      const updated_at = new Date(Date.now() + HOUR_MS / 2).toISOString()
      const registry = new ManagerRegistry(baseRegistryDeps({ adapter, now: () => new Date(), readCurrentWorkboard: async () => ({
        manager_key: key, archive: [], objectives: [{
          objective_id: 'objective', title: '目标', completion_criteria: ['完成'], updated_at: '2026-09-06T00:00:00.000Z',
          work_items: [{ work_item_id: 'item', title: '事项', status, updated_at, next_action: '继续',
            current_judgement: '待复核', ...(status === 'blocked' ? { blocker: '等待输入' } : {}) }],
        }],
      }) }))
      await registry.routeHumanMessages('wechat', 'item-status', [makeChannelMessage('开始')])
      await vi.advanceTimersByTimeAsync(HOUR_MS)
      expect(calls).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(HOUR_MS / 2)
      await waitForIdleReview(key, calls, 2)
      registry.dispose()
    })

    it('只有 archive 时无计时，重建 Registry 不扫描尚未到期的任务板', async () => {
      const key = 'wechat::restart-timer' as ManagerKey
      const board = new ManagerWorkboardStore(join(dataDir, 'workboards'))
      const objective = await board.createObjective(key, { title: '归档目标', completion_criteria: ['完成'] })
      await board.archiveObjective(key, objective.value.objective_id, 'completed')
      const { adapter, queue, calls } = makeAdapter()
      queue.push({ stopReason: 'end_turn' }, { stopReason: 'end_turn' })
      const readCurrentWorkboard = vi.fn(() => board.load(key))
      const deps = baseRegistryDeps({ adapter, now: () => new Date(), readCurrentWorkboard })
      const registry = new ManagerRegistry(deps)
      await registry.routeHumanMessages('wechat', 'restart-timer', [makeChannelMessage('归档已完成')])
      await vi.advanceTimersByTimeAsync(HOUR_MS)
      expect(calls).toHaveLength(1)
      expect(vi.getTimerCount()).toBe(0)
      await board.createObjective(key, { title: '新目标', completion_criteria: ['完成'] })
      await registry.routeHumanMessages('wechat', 'restart-timer', [makeChannelMessage('继续新目标')])
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
      registry.dispose()
      readCurrentWorkboard.mockClear()
      const restarted = new ManagerRegistry(deps)
      restarted.getOrCreate(key)
      await vi.advanceTimersByTimeAsync(HOUR_MS * 2)
      expect(calls).toHaveLength(2)
      expect(readCurrentWorkboard).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
      restarted.dispose()
    })

    it.each(['preparation', 'provider'] as const)('自省失败后不重试、不留下下一次计时（%s）', async (phase) => {
      const key = 'wechat::failed-review' as ManagerKey
      let providerCalls = 0
      let reviewPreparations = 0
      const registry = new ManagerRegistry(withCurrentObjectives(baseRegistryDeps({
        now: () => new Date(),
        beforeWake: async (_key, envelope) => {
          if (envelope?.wake.kind !== 'workboard_idle_review') return
          reviewPreparations += 1
          if (phase === 'preparation') throw new Error('principal unavailable')
        },
        adapter: { async *stream() {
          providerCalls += 1
          if (providerCalls > 1) throw new Error('provider unavailable')
          yield* chunksFromContent([], 'end_turn')
        }, updateConfig: () => {} },
      })))
      await registry.routeHumanMessages('wechat', 'failed-review', [makeChannelMessage('开始')])
      await vi.advanceTimersByTimeAsync(HOUR_MS)
      await vi.waitFor(() => expect(reviewPreparations).toBe(1))
      await vi.waitFor(() => expect(providerCalls).toBe(phase === 'provider' ? 2 : 1))
      await vi.waitFor(async () => expect(await store.loadCheckpoint(key)).toBeUndefined())
      await vi.advanceTimersByTimeAsync(HOUR_MS * 3)
      expect(reviewPreparations).toBe(1)
      expect(providerCalls).toBe(phase === 'provider' ? 2 : 1)
      expect(vi.getTimerCount()).toBe(0)
      registry.dispose()
    })

    it.each([false, true])('期限到达时正在执行，收口后按当前对象期限重算（已更新=%s）', async (updated) => {
      const key = 'wechat::busy-deadline' as ManagerKey
      const entered = deferred()
      const release = deferred()
      const board = new ManagerWorkboardStore(join(dataDir, 'workboards'))
      const objective = await board.createObjective(key, { title: '目标', completion_criteria: ['完成'] })
      const calls: LLMStreamParams[] = []
      const registry = new ManagerRegistry(baseRegistryDeps({ now: () => new Date(), readCurrentWorkboard: () => board.load(key),
        adapter: { async *stream(params) {
          calls.push(params)
          if (calls.length === 2) {
            entered.resolve()
            await release.promise
          }
          yield* chunksFromContent([], 'end_turn')
        }, updateConfig: () => {} },
      }))
      await registry.routeHumanMessages('wechat', 'busy-deadline', [makeChannelMessage('开始')])
      await vi.advanceTimersByTimeAsync(HOUR_MS - 60_000)
      const active = registry.routeMediaNotification({ channelId: 'wechat', sessionId: 'busy-deadline', text: '新活动' })
      await entered.promise
      await vi.advanceTimersByTimeAsync(120_000)
      expect(calls).toHaveLength(2)
      expect(registry.isEpisodeActive(key)).toBe(true)
      if (updated) await board.reviseObjective(key, objective.value.objective_id, { title: '目标', completion_criteria: ['新验收'] })
      release.resolve()
      await active
      await vi.advanceTimersByTimeAsync(1)
      if (updated) {
        expect(calls).toHaveLength(2)
        await vi.advanceTimersByTimeAsync(HOUR_MS)
      }
      await waitForIdleReview(key, calls, 3)
      registry.dispose()
    })

    it('逐项期限不足一小时不触发，正常自省后继续等待一小时', async () => {
      const { adapter, queue, calls } = makeAdapter()
      queue.push(...Array.from({ length: 4 }, () => ({ stopReason: 'end_turn' as const })))
      const registry = new ManagerRegistry(withCurrentObjectives(baseRegistryDeps({
        adapter,
        now: () => new Date(),
      })))

      await registry.routeHumanMessages('wechat', 'idle-review', [makeChannelMessage('开始处理')])
      await vi.advanceTimersByTimeAsync(HOUR_MS - 1)
      expect(calls).toHaveLength(1)

      await vi.advanceTimersByTimeAsync(1)
      await waitForIdleReview('wechat::idle-review' as ManagerKey, calls, 2)
      expect(calls[1].messages.at(-1)?.content).toContain('任务板中至少有一项尚未收口的工作已一小时没有更新')

      await vi.advanceTimersByTimeAsync(HOUR_MS)
      await waitForIdleReview('wechat::idle-review' as ManagerKey, calls, 3)
      await vi.advanceTimersByTimeAsync(HOUR_MS)
      await waitForIdleReview('wechat::idle-review' as ManagerKey, calls, 4)
    })

    it('新真实输入使旧回调失效，但未更新任务板时不推迟期限', async () => {
      const { adapter, queue, calls } = makeAdapter()
      queue.push({ stopReason: 'end_turn' }, { stopReason: 'end_turn' }, { stopReason: 'end_turn' })
      const registry = new ManagerRegistry(withCurrentObjectives(baseRegistryDeps({
        adapter,
        now: () => new Date(),
      })))

      await registry.routeHumanMessages('wechat', 'idle-reset', [makeChannelMessage('第一件事')])
      await vi.advanceTimersByTimeAsync(HOUR_MS - 60_000)
      await registry.routeMediaNotification({ channelId: 'wechat', sessionId: 'idle-reset', text: '新的结果' })

      await vi.advanceTimersByTimeAsync(60_000)
      await waitForIdleReview('wechat::idle-reset' as ManagerKey, calls, 3)
      expect(calls[2].messages.at(-1)?.content).toContain('任务板中至少有一项尚未收口的工作已一小时没有更新')
    })

    it('任务板读取耗时不顺延对象自身期限', async () => {
      const readStarted = deferred()
      const releaseRead = deferred()
      const { adapter, queue, calls } = makeAdapter()
      queue.push({ stopReason: 'end_turn' }, { stopReason: 'end_turn' })
      const readBoard = withCurrentObjectives(baseRegistryDeps({ adapter })).readCurrentWorkboard
      const registry = new ManagerRegistry(baseRegistryDeps({
        adapter,
        now: () => new Date(),
        readCurrentWorkboard: async (key) => {
          readStarted.resolve()
          await releaseRead.promise
          return readBoard(key)
        },
      }))

      await registry.routeHumanMessages('wechat', 'idle-board-read', [makeChannelMessage('开始处理')])
      await readStarted.promise
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
      releaseRead.resolve()
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))

      await vi.advanceTimersByTimeAsync(50 * 60 * 1000 - 1)
      expect(calls).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      await waitForIdleReview('wechat::idle-board-read' as ManagerKey, calls, 2)
    })

    it('空板不登记；Loop 被回收后计时仍可重建同一会话执行自省', async () => {
      let hasObjectives = false
      const { adapter, queue, calls } = makeAdapter()
      queue.push({ stopReason: 'end_turn' }, { stopReason: 'end_turn' }, { stopReason: 'end_turn' })
      const registry = new ManagerRegistry(withCurrentObjectives(baseRegistryDeps({
        adapter,
        now: () => new Date(),
      }), () => hasObjectives))

      await registry.routeHumanMessages('wechat', 'idle-evict', [makeChannelMessage('空板回合')])
      await vi.advanceTimersByTimeAsync(HOUR_MS)
      expect(calls).toHaveLength(1)

      hasObjectives = true
      await registry.routeHumanMessages('wechat', 'idle-evict', [makeChannelMessage('建立目标')])
      const key = 'wechat::idle-evict' as ManagerKey
      const oldLoop = registry.getOrCreate(key)
      expect(registry.evictIdle(-1, Date.now())).toBe(1)

      await vi.advanceTimersByTimeAsync(HOUR_MS)
      await waitForIdleReview(key, calls, 3)
      expect(registry.getOrCreate(key)).not.toBe(oldLoop)
      expect(calls[2].messages.at(-1)?.content).toContain('任务板中至少有一项尚未收口的工作已一小时没有更新')
    })

    it('失败 episode、系统任务线程和 builtin 每日反思均不登记自省', async () => {
      const failedCalls: LLMStreamParams[] = []
      const failed = new ManagerRegistry(withCurrentObjectives(baseRegistryDeps({
        adapter: {
          async *stream(params) {
            failedCalls.push(params)
            throw new Error('provider unavailable')
          },
          updateConfig: () => {},
        },
        now: () => new Date(),
      })))
      const failedResult = await failed.routeHumanMessages('wechat', 'idle-failed', [makeChannelMessage('会失败')])
      expect(failedResult.consumedEvents).toBe(false)

      const { adapter, queue, calls } = makeAdapter()
      queue.push({ stopReason: 'end_turn' }, { stopReason: 'end_turn' })
      const excluded = new ManagerRegistry(withCurrentObjectives(baseRegistryDeps({ adapter, now: () => new Date() })))
      await excluded.routeSchedule(scheduleWake({ scheduleId: 'system', title: '系统任务', description: '系统任务' }))
      await excluded.routeSchedule(scheduleWake({
        scheduleId: 'reflection',
        title: '每日反思',
        description: '每日反思',
        taskType: 'daily_reflection',
        isBuiltin: true,
        targetSession: { channel_id: 'wechat', session_id: 'daily-reflection' },
      }))

      await vi.advanceTimersByTimeAsync(HOUR_MS * 2)
      expect(failedCalls).toHaveLength(1)
      expect(calls).toHaveLength(2)
    })

    it('真实 episode 正在异步准备时不误判为空闲，收口后已到期就立即自省', async () => {
      const entered = deferred()
      const release = deferred()
      let blockWake = false
      const { adapter, queue, calls } = makeAdapter()
      queue.push({ stopReason: 'end_turn' }, { stopReason: 'end_turn' }, { stopReason: 'end_turn' })
      const registry = new ManagerRegistry(withCurrentObjectives(baseRegistryDeps({
        adapter,
        now: () => new Date(),
        beforeWake: async () => {
          if (!blockWake) return
          entered.resolve()
          await release.promise
        },
      })))

      await registry.routeHumanMessages('wechat', 'idle-preparing', [makeChannelMessage('开始')])
      await vi.advanceTimersByTimeAsync(HOUR_MS - 1)
      blockWake = true
      const scheduled = registry.routeSchedule(scheduleWake({
        scheduleId: 'queued',
        title: '排队事件',
        description: '排队事件',
        targetSession: { channel_id: 'wechat', session_id: 'idle-preparing' },
      }))
      await entered.promise

      await vi.advanceTimersByTimeAsync(HOUR_MS)
      expect(calls).toHaveLength(1)

      release.resolve()
      await scheduled
      blockWake = false
      expect(calls).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(1)
      await waitForIdleReview('wechat::idle-preparing' as ManagerKey, calls, 3)
    })

    it('自省期间到达的真实输入在主体解析完成前阻止提前计时', async () => {
      const idleReviewEntered = deferred()
      const releaseIdleReview = deferred()
      const principalLookupEntered = deferred()
      const releasePrincipalLookup = deferred()
      const calls: LLMStreamParams[] = []
      let invocation = 0
      let principalLookups = 0
      const adapter: LLMAdapter = {
        async *stream(params) {
          calls.push({ ...params, messages: [...params.messages] })
          invocation += 1
          if (invocation === 2) {
            idleReviewEntered.resolve()
            await releaseIdleReview.promise
          }
          yield* chunksFromContent([], 'end_turn')
        },
        updateConfig: () => {},
      }
      const registry = new ManagerRegistry(withCurrentObjectives(baseRegistryDeps({
        adapter,
        now: () => new Date(),
        onHumanWake: async () => {
          principalLookups += 1
          if (principalLookups === 2) {
            principalLookupEntered.resolve()
            await releasePrincipalLookup.promise
          }
          return undefined
        },
      })))

      await registry.routeHumanMessages('wechat', 'idle-principal-race', [makeChannelMessage('开始')])
      const firstDue = vi.advanceTimersByTimeAsync(HOUR_MS)
      await idleReviewEntered.promise
      const humanWake = registry.routeHumanMessages(
        'wechat',
        'idle-principal-race',
        [makeChannelMessage('新的真实输入')],
      )
      await principalLookupEntered.promise

      releaseIdleReview.resolve()
      await firstDue
      const key = 'wechat::idle-principal-race' as ManagerKey
      await waitForIdleReview(key, calls, 2)
      await vi.advanceTimersByTimeAsync(HOUR_MS)
      expect(calls).toHaveLength(2)

      releasePrincipalLookup.resolve()
      await humanWake
      expect(calls).toHaveLength(3)
      await vi.advanceTimersByTimeAsync(1)
      await waitForIdleReview(key, calls, 4)
    })

    it('episode 运行中进入的新真实事件仍开启下一轮一小时检查', async () => {
      const entered = deferred()
      const release = deferred()
      const calls: LLMStreamParams[] = []
      let firstCall = true
      const adapter: LLMAdapter = {
        async *stream(params) {
          calls.push({ ...params, messages: [...params.messages] })
          if (firstCall) {
            firstCall = false
            entered.resolve()
            await release.promise
          }
          yield* chunksFromContent([], 'end_turn')
        },
        updateConfig: () => {},
      }
      const registry = new ManagerRegistry(withCurrentObjectives(baseRegistryDeps({ adapter, now: () => new Date() })))
      const first = registry.routeHumanMessages('wechat', 'idle-injected', [makeChannelMessage('开始')])
      await entered.promise
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000)
      await registry.routeMediaNotification({
        channelId: 'wechat',
        sessionId: 'idle-injected',
        text: '执行结果已到达',
      })
      release.resolve()
      await first

      const key = 'wechat::idle-injected' as ManagerKey
      await vi.waitFor(async () => {
        expect(JSON.stringify((await store.load(key)).recent)).toContain('执行结果已到达')
      })
      const callsBeforeIdleReview = calls.length
      await vi.advanceTimersByTimeAsync(HOUR_MS / 2 - 1_000)
      expect(calls).toHaveLength(callsBeforeIdleReview)
      await vi.advanceTimersByTimeAsync(1_000)
      await waitForIdleReview(key, calls, callsBeforeIdleReview + 1)
      expect(calls.at(-1)?.messages.at(-1)?.content).toContain('任务板中至少有一项尚未收口的工作已一小时没有更新')
    })

    it('到期时任务板已无目标则静默结束；dispose 后也不再触发', async () => {
      let hasObjectives = true
      const { adapter, queue, calls } = makeAdapter()
      queue.push({ stopReason: 'end_turn' }, { stopReason: 'end_turn' })
      const registry = new ManagerRegistry(withCurrentObjectives(baseRegistryDeps({
        adapter,
        now: () => new Date(),
      }), () => hasObjectives))

      await registry.routeHumanMessages('wechat', 'idle-expiry-board', [makeChannelMessage('第一个周期')])
      hasObjectives = false
      await vi.advanceTimersByTimeAsync(HOUR_MS)
      expect(calls).toHaveLength(1)

      hasObjectives = true
      await registry.routeHumanMessages('wechat', 'idle-expiry-board', [makeChannelMessage('第二个周期')])
      registry.dispose()
      await vi.advanceTimersByTimeAsync(HOUR_MS * 2)
      expect(calls).toHaveLength(2)
    })

    it('到期准入的异步刷新期间进入真实事件时，旧检查失效且只保留新周期', async () => {
      const refreshEntered = deferred()
      const releaseRefresh = deferred()
      let blockIdleRefresh = false
      const { adapter, queue, calls } = makeAdapter()
      queue.push({ stopReason: 'end_turn' }, { stopReason: 'end_turn' }, { stopReason: 'end_turn' })
      const registry = new ManagerRegistry(withCurrentObjectives(baseRegistryDeps({
        adapter,
        now: () => new Date(),
        beforeWake: async (_key, envelope) => {
          if (!blockIdleRefresh || envelope?.wake.kind !== 'workboard_idle_review') return
          refreshEntered.resolve()
          await releaseRefresh.promise
        },
      })))

      await registry.routeHumanMessages('wechat', 'idle-race', [makeChannelMessage('旧周期')])
      blockIdleRefresh = true
      const due = vi.advanceTimersByTimeAsync(HOUR_MS)
      await refreshEntered.promise

      await registry.routeMediaNotification({ channelId: 'wechat', sessionId: 'idle-race', text: '新事件' })
      releaseRefresh.resolve()
      await due
      blockIdleRefresh = false
      expect(calls).toHaveLength(2)

      await vi.advanceTimersByTimeAsync(1)
      await waitForIdleReview('wechat::idle-race' as ManagerKey, calls, 3)
      const idlePrompts = calls.filter((call) => JSON.stringify(call.messages).includes('任务板中至少有一项尚未收口的工作已一小时没有更新'))
      expect(idlePrompts).toHaveLength(1)
      registry.dispose()
    })

    it('自省触发时附带最久未更新 Top-10 只读索引与客观计数，且不注入事项正文', async () => {
      const key = 'wechat::idle-index' as ManagerKey
      let nowMs = Date.parse('2026-09-07T00:00:00.000Z')
      vi.setSystemTime(new Date(nowMs))
      const board = new ManagerWorkboardStore(join(dataDir, 'workboards'), () => new Date(nowMs).toISOString())
      const obj = await board.createObjective(key, { title: '多事项积压目标', completion_criteria: ['清理归档'] })
      const staleIds: string[] = []
      for (let idx = 1; idx <= 11; idx++) {
        nowMs += 60_000
        vi.setSystemTime(new Date(nowMs))
        const isBlocked = idx % 2 === 1
        const item = await board.createWorkItem(key, obj.value.objective_id, {
          title: idx === 1 ? '最老事项\n换行标题' : `陈旧事项-${String(idx).padStart(2, '0')}`,
          status: isBlocked ? 'blocked' : 'in_progress',
          current_judgement: `正文秘密判断-${idx}`,
          next_action: `正文秘密动作-${idx}`,
          ...(isBlocked ? { blocker: `正文秘密阻塞-${idx}` } : {}),
        })
        staleIds.push(item.value.work_item_id)
      }
      const { adapter, queue, calls } = makeAdapter()
      queue.push({ stopReason: 'end_turn' }, { stopReason: 'end_turn' })
      const registry = new ManagerRegistry(baseRegistryDeps({
        adapter,
        now: () => new Date(nowMs),
        readCurrentWorkboard: () => board.load(key),
      }))

      await registry.routeHumanMessages('wechat', 'idle-index', [makeChannelMessage('先停一下')])
      nowMs += HOUR_MS / 2
      vi.setSystemTime(new Date(nowMs))
      await vi.advanceTimersByTimeAsync(HOUR_MS / 2)
      const freshItem = await board.createWorkItem(key, obj.value.objective_id, {
        title: '刚新建热事项',
        status: 'in_progress',
        current_judgement: '刚建立继续中',
        next_action: '立即推进',
      })
      nowMs += HOUR_MS / 2
      vi.setSystemTime(new Date(nowMs))
      await vi.advanceTimersByTimeAsync(HOUR_MS / 2)
      await waitForIdleReview(key, calls, 2)

      const tail = calls[1].messages.at(-1)?.content
      expect(typeof tail).toBe('string')
      expect(tail).toContain('当前活跃：共 1 个目标、12 个事项，其中 11 项已超 1 小时未更新。')
      expect(tail).toContain(`- [事项 ${staleIds[0]}]`)
      expect(tail).toContain('最老事项 换行标题')
      expect(tail).not.toContain(staleIds[10])
      expect(tail).not.toContain(freshItem.value.work_item_id)
      expect(tail).toContain('另有 1 项超期未列出')
      expect(tail).not.toContain('正文秘密判断-')
      expect(tail).not.toContain('正文秘密动作-')
      expect(tail).not.toContain('正文秘密阻塞-')
      registry.dispose()
    })
  })

  // --- media notification: 独立 manager 唤醒，不伪装 schedule/bg ---

  it('media notification: 空闲 manager 走独立 wake，事件文本不是 schedule 或 bg notification', async () => {
    const { adapter, queue } = makeAdapter()
    queue.push({ text: '媒体已处理', stopReason: 'end_turn' })
    const registry = new ManagerRegistry(baseRegistryDeps({ adapter }))
    const key = 'wechat::media-idle' as ManagerKey
    const loop = registry.getOrCreate(key)
    const wakeUpSpy = vi.spyOn(loop, 'wakeUp')

    await registry.routeMediaNotification({
      channelId: 'wechat',
      sessionId: 'media-idle',
      text: 'fm-1 ready',
      occurredAt: '2025-12-31T23:59:30.000Z',
    })

    expect(wakeUpSpy).toHaveBeenCalledWith(expect.objectContaining({
      wake: { kind: 'media_notification', text: 'fm-1 ready' },
      received_at: expect.any(String),
      timezone: expect.any(String),
      occurred_at: '2025-12-31T23:59:30.000Z',
    }))
    const state = await store.load(key)
    expect(JSON.stringify(state.recent)).toContain('[媒体下载完成]')
    expect(JSON.stringify(state.recent)).not.toContain('<bg-notification>')
    expect(JSON.stringify(state.recent)).not.toContain('[定时任务触发]')
  })

  it('media notification: episode 运行中只入 mailbox，不额外 route schedule/wake', async () => {
    const key = 'wechat::media-active' as ManagerKey
    let registry: ManagerRegistry
    let injected = false
    const adapter: LLMAdapter = {
      async *stream() {
        if (!injected) {
          injected = true
          await registry.routeMediaNotification({ channelId: 'wechat', sessionId: 'media-active', text: 'fm-2 ready' })
        }
        yield* chunksFromContent([{ type: 'text', text: '收到' }], 'end_turn', { inputTokens: 10, outputTokens: 5 })
      },
      updateConfig: () => {},
    }
    registry = new ManagerRegistry(baseRegistryDeps({ adapter }))
    const loop = registry.getOrCreate(key)
    const enqueueSpy = vi.spyOn(loop, 'enqueueDuringEpisode')
    const wakeUpSpy = vi.spyOn(loop, 'wakeUp')

    await registry.routeHumanMessages('wechat', 'media-active', [makeChannelMessage('开始')])

    expect(enqueueSpy).toHaveBeenCalledWith(expect.objectContaining({
      wake: { kind: 'media_notification', text: 'fm-2 ready' },
      received_at: expect.any(String),
      timezone: expect.any(String),
    }))
    expect(wakeUpSpy).toHaveBeenCalledTimes(1)
  })

  // --- query_worker 同步建立错误 ---

  it('真实工具面调用 query_worker 建立失败时，同一次调用返回结构化错误且不注入 synthetic wake', async () => {
    const key = 'wechat::sess-e2e-toolface' as ManagerKey
    const fakeHarness = {
      listWorkers: async (): Promise<LedgerWorker[]> => [],
      findWorker: async (): Promise<{ managerKey: ManagerKey; worker: LedgerWorker }> => ({
        managerKey: key,
        worker: {
          worker_id: 'w-codex-1', manager_key: key,
          task: { id: 'w-codex-1', title: 'codex', status: 'running', created_at: '2026-01-01T00:00:00.000Z' },
          origin: { trigger_type: 'message' }, report_to: { channel_id: 'wechat', session_id: 'sess-e2e-toolface' },
          incarnations: [], updated_at: '2026-01-01T00:00:00.000Z',
        },
      }),
      queryWorker: async (): Promise<never> => {
        throw new QueryEstablishmentError(
          'query-e2e',
          'fork_capability_unavailable',
          'codex does not support fork',
          'not_started',
        )
      },
    } as unknown as WorkerHarness

    let triggered = false
    let toolResult: Awaited<ReturnType<ToolDefinition['call']>> | undefined
    const adapter: LLMAdapter = {
      async *stream(params: LLMStreamParams) {
        if (!triggered) {
          triggered = true
          // 从真实 LLMStreamParams.tools 里取出 registry 装配出的 query_worker 工具本身
          // （而不是自己手搓一个），证明调用的是生产链路上真正会喂给 LLM 的那个工具定义。
          const queryWorkerTool = params.tools.find((t) => t.name === 'query_worker')
          expect(queryWorkerTool).toBeDefined()
          toolResult = await queryWorkerTool!.call(
            { worker_id: 'w-codex-1', question: '现在进展如何？' },
            {} as never,
          )
          expect(toolResult.isError).toBe(true)
        }
        yield* chunksFromContent([{ type: 'text', text: '收到' }], 'end_turn', { inputTokens: 10, outputTokens: 5 })
      },
      updateConfig: () => {},
    }

    const registry = new ManagerRegistry(
      baseRegistryDeps({
        adapter,
        harness: fakeHarness,
        toolFace: (k, isSystemThread) =>
          buildManagerToolFace({
            harness: fakeHarness,
            workerContext: () => ({
              managerKey: k,
              reportTo: { channel_id: 'wechat', session_id: 'sess-e2e-toolface' },
            }),
            messagingDeps: makeMessagingDeps(),
            memoryServer: makeMemoryServer(),
            callAdmin: async () => ({}),
            isSystemThread,
            workboard: {
              store: new ManagerWorkboardStore(join(dataDir, 'manager-workboards')),
              managerKey: k,
            },
            projectDocs: {
              ledger: fakeLedger({}),
              readWorkerContext: async () => undefined,
              managerKey: k,
            },
          }),
      })
    )
    const loop = registry.getOrCreate(key)
    const enqueueSpy = vi.spyOn(loop, 'enqueueDuringEpisode')

    const result = await registry.routeHumanMessages('wechat', 'sess-e2e-toolface', [makeChannelMessage('侧问一下 worker')])

    expect(result.outcome).toBe('completed')
    expect(toolResult).toMatchObject({ isError: true })
    expect(JSON.parse(toolResult!.output)).toEqual({
      query_id: 'query-e2e',
      reason_code: 'fork_capability_unavailable',
      reason: 'codex does not support fork',
      certainty: 'not_started',
    })
    expect(enqueueSpy).not.toHaveBeenCalled()
  })
})

describe('inbound-adapters', () => {
  it('laneBatchToWakeEvent: 私聊 lane 批 → human_messages WakeEvent', () => {
    const m1 = makeChannelMessage('a')
    const m2 = makeChannelMessage('b')
    const event = laneBatchToWakeEvent([{ message: m1 }, { message: m2 }])
    expect(event).toEqual({ kind: 'human_messages', messages: [m1, m2] })
  })

  it('attentionFlushToWakeEvent: 群聊注意力 flush → attention_flush WakeEvent', () => {
    const m1 = makeChannelMessage('a')
    const event = attentionFlushToWakeEvent([m1])
    expect(event).toEqual({ kind: 'attention_flush', messages: [m1] })
  })

  it('shouldWakeOnHarnessEvent: 过滤 input_sent 与 legacy_imported，其余 kind 一律唤醒', () => {
    const base = { ts: '2026-01-01T00:00:00.000Z', worker_id: 'w-1', seq: 1 }
    expect(shouldWakeOnHarnessEvent({ ...base, kind: 'input_sent' })).toBe(false)
    expect(shouldWakeOnHarnessEvent({ ...base, kind: 'legacy_imported' })).toBe(false)

    const otherKinds: HarnessEventKind[] = [
      'lifecycle_changed',
      'state_changed',
      'exited',
      'interaction_required',
      'liveness_stall',
      'query_failed',
    ]
    for (const kind of otherKinds) {
      expect(shouldWakeOnHarnessEvent({ ...base, kind })).toBe(true)
    }
  })
})

describe('ManagerRegistry pending-reply edge gaps & async delegation lifecycle', () => {
  let dataDir: string
  let store: ManagerSessionStore

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(join(tmpdir(), 'manager-registry-async-'))
    store = new ManagerSessionStore(join(dataDir, 'manager-sessions'))
  })

  afterEach(async () => {
    await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  function localBaseDeps(adapter: LLMAdapter, nowMs = Date.parse('2026-01-01T00:00:00.000Z')): ManagerRegistryDeps {
    return {
      store,
      policy: { keepRecent: 100, hardCapTokens: 1_000_000 },
      harness: FAKE_HARNESS,
      ledger: fakeLedger({}),
      now: () => new Date(nowMs),
      readCurrentWorkboard: async (key) => ({ manager_key: key, objectives: [], archive: [] }),
      managerKeyFor: (key) => key,
      toolFace: () => [],
      promptInputs: () => ({}),
      adapter: () => adapter,
      model: () => 'test-model',
    }
  }

  it('retains pendingReplies epoch and recent input summaries across evictIdle, then clears on send_message', async () => {
    const { adapter, queue, calls } = makeAdapter()
    const stream = adapter.stream.bind(adapter)
    const nonSettlingAdapter: LLMAdapter = {
      updateConfig() {},
      async *stream(params) {
        if (isAssistantTextEndTurnReminder(params)) {
          calls.push({ ...params, messages: [...params.messages] })
          yield* chunksFromContent(
            [{ type: 'tool_use', id: 'send-after-evict', name: 'send_message', input: { channel_id: 'wechat', session_id: 'sess-evict-epoch', content: '补发答复' } }],
            'tool_use',
          )
          return
        }
        yield* stream(params)
      },
    }
    let sendCalls = 0
    const registry = new ManagerRegistry({
      ...localBaseDeps(nonSettlingAdapter),
      toolFace: (_k, _sys, _id, _hp, _perms, hooks) => [
        defineTool({
          name: 'send_message',
          description: 'send',
          inputSchema: { type: 'object', properties: { content: { type: 'string' } } },
          call: async () => {
            sendCalls++
            hooks?.onSuccessfulSendMessage({ channel_id: 'wechat', session_id: 'sess-evict-epoch' })
            return { output: 'sent' }
          },
        }),
      ],
    })
    queue.push(
      { text: '首轮只写了纯文本', stopReason: 'end_turn' },
      { stopReason: 'end_turn' },
      // evictIdle 后的 worker_event 唤醒产生纯文本，跨 loop 仍携带原待回复摘要
      { text: '跨回收后的内部文字', stopReason: 'end_turn' },
      { stopReason: 'end_turn' },
    )
    const msg = {
      ...makeChannelMessage('查一下账号状态'),
      session: { channel_id: 'wechat', session_id: 'sess-evict-epoch', type: 'private' as const },
      sender: { platform_user_id: 'u1', platform_display_name: '陈明' },
    }
    // 第一轮模拟模型在 reminder 仍忽略发送（或改由后续 worker_event 才发送）——用 autoSettle false 的单独场景先测试跨 evict
    queue.length = 0
    let turn = 0
    const epAdapter: LLMAdapter = {
      updateConfig() {},
      async *stream(params) {
        calls.push({ ...params, messages: [...params.messages] })
        turn++
        if (turn === 1) yield* chunksFromContent([{ type: 'text', text: '内部判断' }], 'end_turn')
        else if (turn === 2) yield* chunksFromContent([{ type: 'text', text: '仍不调用工具' }], 'end_turn')
        else if (turn === 3) yield* chunksFromContent([{ type: 'text', text: 'worker 后纯文本' }], 'end_turn')
        else if (turn === 4) yield* chunksFromContent([{ type: 'tool_use', id: 'send-2', name: 'send_message', input: { content: '终于发出' } }], 'tool_use')
        else yield* chunksFromContent([], 'end_turn')
      },
    }
    const registry2 = new ManagerRegistry({
      ...localBaseDeps(epAdapter),
      toolFace: (_k, _sys, _id, _perms, hooks) => [
        defineTool({
          name: 'send_message',
          description: 'send',
          inputSchema: { type: 'object', properties: { content: { type: 'string' } } },
          call: async () => {
            sendCalls++
            hooks?.onSuccessfulSendMessage({ channel_id: 'wechat', session_id: 'sess-evict-epoch' })
            return { output: 'sent' }
          },
        }),
      ],
    })
    try {
      await registry2.routeHumanMessages('wechat', 'sess-evict-epoch', [msg])
      expect(sendCalls).toBe(0)
      expect(registry2.evictIdle(0, Date.parse('2026-01-01T00:00:01.000Z'))).toBe(1)

      await registry2.routeWorkerEvent({
        kind: 'state_changed',
        worker_id: 'w-evict',
        seq: 1,
        ts: '2026-01-01T00:00:02.000Z',
        detail: { to: 'idle' },
      }).catch(() => {})
      // 用 exact key 的 schedule 或 worker ledger 触发同一 key
      const loop2 = registry2.getOrCreate('wechat::sess-evict-epoch' as ManagerKey)
      expect(loop2).toBeDefined()
      await registry2.routeAttentionFlush('wechat', 'sess-evict-epoch', [{
        ...makeChannelMessage('旁观群消息不应递增 epoch 或破坏原有摘要'),
        platform_message_id: 'pm-bystander',
        session: { channel_id: 'wechat', session_id: 'sess-evict-epoch', type: 'group' },
      }])
      const reminderCall = calls.find(c => String(c.messages.at(-1)?.content ?? '').includes('陈明: 查一下账号状态'))
      expect(reminderCall).toBeDefined()
      expect(sendCalls).toBe(1)
    } finally {
      await registry.dispose()
      await registry2.dispose()
    }
  })

  it('evictIdle refuses to evict a key with an in-flight background delegation review until it finishes', async () => {
    let releaseReview!: () => void
    const reviewGate = new Promise<void>(resolve => { releaseReview = resolve })
    const adapter: LLMAdapter = {
      updateConfig() {},
      async *stream(params) {
        if (params.systemPrompt.startsWith('DELEGATION_FIDELITY_REVIEW')) {
          await reviewGate
          yield* chunksFromContent([{ type: 'text', text: '{"verdict":"allow","issues":[]}' }], 'end_turn')
          return
        }
        const hasToolResult = params.messages.some(m => 'toolResults' in m)
        if (!hasToolResult) {
          yield* chunksFromContent([{ type: 'tool_use', id: 'sp-ev', name: 'spawn_worker', input: { title: '长任务', prompt: 'run' } }], 'tool_use')
        } else {
          yield* chunksFromContent([{ type: 'text', text: '已交给后台复核。' }], 'end_turn')
        }
      },
    }
    const registry = new ManagerRegistry({
      ...localBaseDeps(adapter),
      toolFace: () => [
        defineTool({
          name: 'spawn_worker',
          description: 'spawn',
          inputSchema: { type: 'object', properties: {} },
          call: async () => ({ output: JSON.stringify({ worker_id: 'w-ev', status: 'spawned' }) }),
        }),
      ],
    })
    try {
      const ep = await registry.routeHumanMessages('wechat', 'sess-inflight-evict', [makeChannelMessage('派工')])
      expect(ep.outcome).toBe('completed')
      expect(registry.isExecuting('wechat::sess-inflight-evict' as ManagerKey)).toBe(false)
      // 在途复核未完成时，evictIdle 必须跳过
      expect(registry.evictIdle(-1, Date.parse('2026-01-01T01:00:00.000Z'))).toBe(0)

      releaseReview()
      await registry.waitForPendingDelegations('wechat::sess-inflight-evict' as ManagerKey)
      expect(registry.evictIdle(-1, Date.parse('2026-01-01T01:00:00.000Z'))).toBe(1)
    } finally {
      releaseReview()
      await registry.waitForPendingDelegations().catch(() => {})
      registry.dispose()
    }
  })

  it('preserves pending-delegations.json on dispose() and wakes manager with interrupted_by_restart on resumeInterruptedEpisodes()', async () => {
    let releaseReview!: () => void
    const reviewGate = new Promise<void>(resolve => { releaseReview = resolve })
    const slowAdapter: LLMAdapter = {
      updateConfig() {},
      async *stream(params) {
        if (params.systemPrompt.startsWith('DELEGATION_FIDELITY_REVIEW')) {
          await reviewGate
          yield* chunksFromContent([{ type: 'text', text: '{"verdict":"allow","issues":[]}' }], 'end_turn')
          return
        }
        const hasToolResult = params.messages.some(m => 'toolResults' in m)
        if (!hasToolResult) {
          yield* chunksFromContent([{ type: 'tool_use', id: 'sp-rs', name: 'spawn_worker', input: { title: '重启测试', prompt: 'run' } }], 'tool_use')
        } else {
          yield* chunksFromContent([{ type: 'text', text: '正在复核。' }], 'end_turn')
        }
      },
    }
    const dispatchSpy = vi.fn(async () => ({ output: JSON.stringify({ worker_id: 'w-rs' }) }))
    const registry1 = new ManagerRegistry({
      ...localBaseDeps(slowAdapter),
      toolFace: () => [
        defineTool({ name: 'spawn_worker', description: 'spawn', inputSchema: { type: 'object', properties: {} }, call: dispatchSpy }),
      ],
    })
    const key = 'wechat::sess-restart-delegation' as ManagerKey
    await registry1.routeHumanMessages('wechat', 'sess-restart-delegation', [makeChannelMessage('帮我重启测试派工')])
    expect(await store.loadPendingDelegations(key)).toHaveLength(1)

    registry1.dispose()
    releaseReview()
    await registry1.waitForPendingDelegations(key)
    expect(dispatchSpy).not.toHaveBeenCalled()
    expect(await store.loadPendingDelegations(key)).toHaveLength(1)

    // 重启后恢复注册表
    const { adapter: awakeAdapter, calls: awakeCalls, queue: awakeQueue } = makeAdapter()
    awakeQueue.push({ text: '已了解重启中断，未重复派工。', stopReason: 'end_turn' })
    const registry2 = new ManagerRegistry(localBaseDeps(awakeAdapter))
    try {
      await registry2.resumeInterruptedEpisodes()
      expect(await store.loadPendingDelegations(key)).toEqual([])
      expect(awakeCalls.length).toBeGreaterThanOrEqual(1)
      const wakeText = JSON.stringify(awakeCalls[0].messages)
      expect(wakeText).toContain('[后台派工复核结果]')
      expect(wakeText).toContain('interrupted_by_restart')
      expect(wakeText).toContain('reviewing')
    } finally {
      registry2.dispose()
    }
  })
})
