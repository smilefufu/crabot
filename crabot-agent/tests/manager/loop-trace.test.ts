/**
 * P6-A 阶段 2：ManagerLoop trace 接线测试。
 * admission 顺序（ensureSession → startEpisode → LLM）、trigger 映射、
 * onTurn span、usage 聚合、失败收口与 mailbox 重投、空自唤醒无 trace。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { ManagerLoop, type WakeEvent, type TimedWakeEnvelope, type ManagerLoopDeps } from '../../src/manager/loop.js'
import { ManagerSessionStore } from '../../src/manager/session-store.js'
import { DailyReflection, buildDailyReflectionTools } from '../../src/manager/daily-reflection.js'
import type { CompleteDailyReflectionResult, ReflectionRecord } from '../../src/manager/daily-reflection-types.js'
import { TraceStore } from '../../src/core/trace-store.js'
import type { ManagerTraceWriter } from '../../src/manager/trace-types.js'
import type { CompactionPolicy } from '../../src/manager/compaction.js'
import type { ManagerKey } from '../../src/manager/types.js'
import type { ChannelMessage } from '../../src/types.js'
import type { WorkerHarness } from '../../src/workers/harness/harness.js'
import type { LedgerWorker } from '../../src/workers/harness/ledger-types.js'
import type { LLMAdapter, LLMStreamParams } from '../../src/engine/index.js'
import { chunksFromContent } from '../engine/helpers/mock-stream.js'
import { createUserMessage } from '../../src/engine/types.js'
import { defineTool } from '../../src/engine/tool-framework.js'
import { HttpResponseError, StreamTimeoutError } from '../../src/engine/retry-utils.js'

const KEY: ManagerKey = 'wechat::sess-trace'
const FIXED_RECEIVED_AT = '2026-01-01T08:00:00+08:00'
function timed(wake: WakeEvent): TimedWakeEnvelope { return { wake, received_at: FIXED_RECEIVED_AT, timezone: 'Asia/Shanghai' } }

function isAssistantTextEndTurnReminder(params: LLMStreamParams): boolean {
  const last = params.messages[params.messages.length - 1]
  return typeof last?.content === 'string' && last.content.startsWith('[系统提醒] 你刚才直接输出了一段文字')
}

function makeAdapter(opts: { fail?: boolean } = {}): { adapter: LLMAdapter; calls: LLMStreamParams[] } {
  const calls: LLMStreamParams[] = []
  const adapter: LLMAdapter = {
    traceIdentity: { providerId: 'provider-a', format: 'openai' },
    async *stream(params: LLMStreamParams) {
      calls.push({ ...params, messages: [...params.messages] })
      if (isAssistantTextEndTurnReminder(params)) {
        yield* chunksFromContent([], 'end_turn', { inputTokens: 10, outputTokens: 5 })
        return
      }
      if (opts.fail) throw new Error('llm exploded')
      yield* chunksFromContent([{ type: 'text', text: '好的' }], 'end_turn', { inputTokens: 10, outputTokens: 5 })
    },
    updateConfig: () => {},
  }
  return { adapter, calls }
}

function makeMessage(text: string): ChannelMessage {
  return {
    platform_message_id: `pm-${Math.random().toString(36).slice(2)}`,
    session: { session_id: 'sess-trace', channel_id: 'wechat', type: 'private' },
    sender: { platform_user_id: 'u1', platform_display_name: 'u1' },
    content: { type: 'text', text },
    features: { is_mention_crab: false },
    platform_timestamp: new Date().toISOString(),
  }
}

const FAKE_HARNESS = { listWorkers: async (): Promise<LedgerWorker[]> => [] } as unknown as WorkerHarness

describe('ManagerLoop episode trace wiring', () => {
  let dataDir: string
  let store: ManagerSessionStore
  let traceStore: TraceStore
  let traceWriter: ManagerTraceWriter

  function deps(adapter: LLMAdapter, trace?: ManagerTraceWriter): ManagerLoopDeps {
    return {
      key: KEY,
      isSystemThread: false,
      managerKey: () => KEY,
      store,
      policy: { keepRecent: 3, hardCapTokens: 1_000_000 },
      toolFace: () => [],
      promptInputs: () => ({}),
      harness: FAKE_HARNESS,
      now: () => new Date(),
      markPendingReply: () => {},
      hasPendingReply: () => true,
      adapter: () => adapter,
      model: () => 'test-model',
      ...(trace ? { traceWriter: trace } : {}),
    }
  }

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(join(tmpdir(), 'manager-loop-trace-'))
    store = new ManagerSessionStore(join(dataDir, 'manager-sessions'))
    traceStore = new TraceStore(100, join(dataDir, 'traces'), 'traces-running.jsonl', 'traces-v3-')
    traceWriter = traceStore.managerTraceWriter((text) => text)
  })

  afterEach(async () => {
    await fs.rm(dataDir, { recursive: true, force: true })
  })

  it.each([false, true])('writes current episode evidence while preserving full session history (debug=%s)', async debug => {
    const previous = process.env.CRABOT_DEBUG
    try {
      if (debug) process.env.CRABOT_DEBUG = '1'; else delete process.env.CRABOT_DEBUG
      store = new ManagerSessionStore(join(dataDir, 'manager-sessions'))
      const { adapter } = makeAdapter()
      const loop = new ManagerLoop(deps(adapter, traceWriter))
      await loop.wakeUp(timed({ kind: 'human_messages', messages: [makeMessage('first-only-history')] }))
      const result = await loop.wakeUp(timed({ kind: 'human_messages', messages: [makeMessage('second-current-input')] }))
      const file = join(dataDir, 'manager-sessions', 'wechat%3A%3Asess-trace', 'episodes', result.episodeId + '.jsonl')
      const text = await fs.readFile(file, 'utf8')
      expect(text).toContain('second-current-input')
      expect(text.includes('first-only-history')).toBe(debug)
      expect(JSON.stringify((await store.load(KEY)).recent)).toContain('first-only-history')
      expect(traceStore.getManagerEpisode(result.episodeId)?.spans).toContainEqual(expect.objectContaining({
        details: { kind: 'episode_log', mode: debug ? 'debug_full' : 'incremental' },
      }))
    } finally { if (previous === undefined) delete process.env.CRABOT_DEBUG; else process.env.CRABOT_DEBUG = previous }
  })

  it.each([false, true])('persists mid-episode human inputs through reload (failure=%s)', async (fail) => {
    const messages = ['继续', '现在修复吧', '我不是说了让你现在修复吗？！'].map((text, index) => ({ ...makeMessage(text), platform_timestamp: `2026-09-20T14:0${index}:00.000Z` }))
    let loop: ManagerLoop
    let first = true
    const { adapter } = makeAdapter()
    const original = adapter.stream.bind(adapter)
    adapter.stream = async function* (params) {
      if (first) {
        first = false
        loop.enqueueHumanWakeDuringActiveEpisode(timed({ kind: 'human_messages', messages: messages.slice(1) }))
        expect(traceStore.listManagerEpisodes(KEY, { page: 1, page_size: 20 }).items[0].human_inputs?.items).toHaveLength(1)
      } else if (fail) throw new Error('PERMANENT_PROVIDER_REJECTION')
      yield* original(params)
    }
    loop = new ManagerLoop(deps(adapter, traceWriter))
    const result = await loop.wakeUp(timed({ kind: 'human_messages', messages: messages.slice(0, 1) }))
    const restored = new TraceStore(100, join(dataDir, 'traces'), 'traces-running.jsonl', 'traces-v3-')
    const episode = restored.getManagerEpisode(result.episodeId)!
    expect(episode.status).toBe(fail ? 'failed' : 'completed')
    expect(episode.trigger.summary).toBe('人类消息 x1：继续')
    expect(episode.human_inputs?.coverage).toBe('complete')
    expect(episode.human_inputs?.items.map(item => item.preview)).toEqual(messages.map(item => item.content.text))
    expect(episode.human_inputs?.items.map(item => item.platform_message_id)).toEqual(messages.map(item => item.platform_message_id))
  })

  it.each([false, true])('marks undrained input history partial through reload (throw=%s)', async (throwAtFinalization) => {
    let loop: ManagerLoop
    const pending = makeMessage('still queued')
    const { adapter } = makeAdapter({ fail: true })
    const original = adapter.stream.bind(adapter)
    adapter.stream = async function* (params) {
      loop.enqueueHumanWakeDuringActiveEpisode(timed({ kind: 'human_messages', messages: [pending] }))
      yield* original(params)
    }
    if (throwAtFinalization) vi.spyOn(store, 'appendEpisodeLog').mockRejectedValueOnce(new Error('episode log unavailable'))
    loop = new ManagerLoop(deps(adapter, traceWriter))
    const result = loop.wakeUp(timed({ kind: 'human_messages', messages: [makeMessage('original')] }))
    if (throwAtFinalization) await expect(result).rejects.toThrow('episode log unavailable')
    else expect((await result).outcome).toBe('failed')
    const restored = new TraceStore(100, join(dataDir, 'traces'), 'traces-running.jsonl', 'traces-v3-')
    const episode = restored.listManagerEpisodes(KEY, { page: 1, page_size: 20 }).items[0]
    expect(episode.human_inputs?.coverage).toBe('partial')
    expect(loop.snapshotHumanInbound()).toEqual([])
    expect(episode.status).toBe('failed')
    expect(episode.human_inputs?.items.map(item => item.preview)).toEqual(['original'])
    expect((await store.load(KEY)).committedHumanMessageIds).toContain(pending.platform_message_id)
  })

  it('retries an observation failure at finalization without retrying business execution', async () => {
    const { adapter, calls } = makeAdapter()
    const record = vi.fn(traceWriter.recordHumanInputs).mockImplementationOnce(() => { throw new Error('observation unavailable') })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const loop = new ManagerLoop(deps(adapter, { ...traceWriter, recordHumanInputs: record }))
      const result = await loop.wakeUp(timed({ kind: 'human_messages', messages: [makeMessage('keep input')] }))
      expect(result.outcome).toBe('completed')
      expect(calls).toHaveLength(2)
      expect(record).toHaveBeenCalledTimes(2)
      expect(traceStore.getManagerEpisode(result.episodeId)?.human_inputs?.items.map(item => item.preview)).toEqual(['keep input'])
    } finally { warn.mockRestore() }
  })

  it('confirmation-only wakes expose unresolved watermark confirmation without replaying the model', async () => {
    const { adapter, calls } = makeAdapter()
    const window = { window_start: '2026-09-16T18:00:00.000Z', window_end: '2026-09-17T18:00:00.000Z' }
    const target = { channel_id: 'wechat', session_id: 'sess-trace', type: 'private' as const }
    const confirm = vi.fn(async (): Promise<CompleteDailyReflectionResult> => { throw new Error('CONFLICT: watermark changed') })
    const host = new DailyReflection({ key: KEY, store, now: () => window.window_end,
      capture: async () => ({ records: [], gaps: [] }), read: async () => ({ content: '', gaps: [] }),
      analysisWorkers: async () => [], confirm })
    await host.admit({ ...window, target_session: target, schedule_id: 'daily', trigger_id: 'original' }, 'original-episode')
    await store.updateDailyReflection(KEY, current => ({ ...current!, confirmation_pending: true,
      result: { ...window, run_id: current!.run_id, outcome: 'completed', summary: 'analysis done', pending_items: [],
        evidence_refs: [], completed_at: window.window_end, validation_errors: [] } }))
    const loop = new ManagerLoop({ ...deps(adapter, traceWriter), dailyReflection: host })
    const wake = (triggerId: string) => timed({ kind: 'schedule', scheduleId: 'daily', triggerId, scheduleName: 'daily',
      title: 'daily', description: 'daily', targetSession: target, taskType: 'daily_reflection', isBuiltin: true, reflectionWindow: window })
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (const trigger of ['retry-one', 'retry-two']) {
        const result = await loop.wakeUp(wake(trigger))
        const product = traceStore.getManagerEpisode(result.episodeId)?.outcome?.daily_reflection
        expect(product?.outcome).toBe('partial')
        expect(product?.validation_errors.join(' ')).toContain('CONFLICT: watermark changed')
      }
      expect(diagnostic).toHaveBeenCalledTimes(2)
      expect((await store.load(KEY)).dailyReflection?.result?.outcome).toBe('completed')
      confirm.mockResolvedValueOnce({ status: 'already_applied', watermark: window.window_end })
      const recovered = await loop.wakeUp(wake('confirmation-recovered'))
      expect(traceStore.getManagerEpisode(recovered.episodeId)?.outcome?.daily_reflection?.outcome).toBe('completed')
      expect((await store.load(KEY)).dailyReflection?.confirmation_pending).toBe(false)
      expect(calls).toHaveLength(0)
    } finally { diagnostic.mockRestore() }
  })

  it('episode 先落最小 session identity + trace，再调用 LLM', async () => {
    const { adapter, calls } = makeAdapter()
    const loop = new ManagerLoop(deps(adapter, traceWriter))
    const result = await loop.wakeUp(timed({ kind: 'human_messages', messages: [makeMessage('你好')] }))
    expect(result.outcome).toBe('completed')
    expect(calls.length).toBeGreaterThan(0)

    // session identity 与 trace 都已持久化
    const keys = await store.listManagerKeys()
    expect(keys).toContain(KEY)
    const episodes = traceStore.listManagerEpisodes(KEY, { page: 1, page_size: 20 })
    expect(episodes.items).toHaveLength(1)
    expect(episodes.items[0].trace_id).toBe(result.episodeId)
    expect(episodes.items[0].status).toBe('completed')
    expect(episodes.items[0].trigger.type).toBe('human_message')
    expect(episodes.items[0].trigger.summary).toBe('人类消息 x1：你好')
    // root span 随 episode 收口
    expect(episodes.items[0].spans.some((span) => span.type === 'agent_loop' && span.status === 'completed')).toBe(true)
    // llm_call span + usage 聚合
    expect(episodes.items[0].spans.some((span) => span.type === 'llm_call')).toBe(true)
    expect(episodes.items[0].total_usage).toMatchObject({ input_tokens: 20, output_tokens: 10 })
    expect(episodes.items[0].total_usage).not.toHaveProperty('cache_read_tokens')
    expect(episodes.items[0].total_usage).not.toHaveProperty('cache_creation_tokens')
  })

  it.each([false, true])('continues through real Engine tools after losing directory history; known gap=%s', async gap => {
    const window = { window_start: '2026-09-16T18:00:00.000Z', window_end: '2026-09-17T18:00:00.000Z' }
    const target = { channel_id: 'wechat', session_id: 'sess-trace', type: 'private' as const }
    const records: ReflectionRecord[] = Array.from({ length: 45 }, (_, i) => ({ record_ref: `ref-${i}`,
      kind: 'manager_episode', source_id: `source-${i}`, activity_at: window.window_start, summary: 'fixture', digest: '',
      gaps: gap && i === 0 ? ['source unavailable'] : [],
      source: { kind: 'manager_episode', manager_key: KEY, episode_id: `source-${i}`, log_bytes: 1, span_ids: [] } }))
    const confirm = vi.fn(async (): Promise<CompleteDailyReflectionResult> => ({ status: 'applied', watermark: window.window_end }))
    const dailyDeps = { key: KEY, store, now: () => window.window_end,
      capture: vi.fn(async () => ({ records, gaps: [] })), read: async () => ({ content: 'fixture evidence', gaps: [] }),
      analysisWorkers: async () => [], confirm }
    const original = new DailyReflection(dailyDeps)
    await original.admit({ ...window, target_session: target, schedule_id: 'daily', trigger_id: 'original' }, 'original-episode')
    const first = await original.list()
    await original.list(first.next_cursor)
    // The next Engine starts with no earlier tool results or cursor in its history.
    const host = new DailyReflection({ ...dailyDeps, store: new ManagerSessionStore(join(dataDir, 'manager-sessions')) })
    let request = 0
    let selectedRef = ''
    const { adapter } = makeAdapter()
    adapter.stream = async function* (params) {
      const last = params.messages.at(-1)
      if (last && 'toolResults' in last) expect(last.toolResults[0].is_error, last.toolResults[0].content).toBe(false)
      const content = last && 'toolResults' in last ? last.toolResults[0].content : undefined
      const output = content ? JSON.parse(content.slice(content.indexOf('\n') + 1)) : undefined
      const step = request++
      let name = 'list_reflection_records'
      let input: Record<string, unknown> = {}
      if (step === 1) {
        expect(output.progress.directory_read).toBe(40)
        input = { cursor: output.progress.resume_cursor }
      } else if (step === 2) {
        expect(output.records[0].record_ref).toBe('ref-20')
        input = { cursor: output.next_cursor }
      } else if (step === 3) {
        expect(output.records[0].record_ref).toBe('ref-40')
        expect(output.progress.directory_complete).toBe(true)
        selectedRef = output.records[0].record_ref
        name = 'read_reflection_record'; input = { record_ref: selectedRef }
      } else if (step === 4) {
        expect(output.gaps).toEqual([])
        name = 'finish_daily_reflection'; input = { outcome: 'completed', summary: 'fixture reviewed', pending_items: [], evidence_refs: [selectedRef] }
      } else if (step > 4) throw new Error('unexpected extra LLM request')
      yield* chunksFromContent([{ type: 'tool_use', id: `call-${step}`, name, input }], 'tool_use')
    }
    const loop = new ManagerLoop({ ...deps(adapter, traceWriter), dailyReflection: host,
      toolFace: () => buildDailyReflectionTools(host) })
    const result = await loop.wakeUp(timed({ kind: 'schedule', scheduleId: 'daily', triggerId: 'new-trigger', scheduleName: 'daily',
      title: 'daily', description: 'daily', targetSession: target, taskType: 'daily_reflection', isBuiltin: true,
      reflectionWindow: { ...window, window_end: '2026-09-18T18:00:00.000Z' } }))
    const product = traceStore.getManagerEpisode(result.episodeId)?.outcome?.daily_reflection
    expect(product?.window_end).toBe(window.window_end)
    expect(product?.outcome).toBe(gap ? 'partial' : 'completed')
    expect(product?.validation_errors).toEqual(gap ? ['known_evidence_gaps'] : [])
    expect(request).toBe(5)
    expect(dailyDeps.capture).toHaveBeenCalledOnce()
    if (gap) expect(confirm).not.toHaveBeenCalled()
    else expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ trigger_id: 'original', ...window }))
  })

  it('records rejected finishes and permits partial only after a real source failure in one Manager episode', async () => {
    const window = { window_start: '2026-09-16T18:00:00.000Z', window_end: '2026-09-17T18:00:00.000Z' }
    const confirm = vi.fn()
    const host = new DailyReflection({ key: KEY, store, now: () => window.window_end,
      capture: async () => { throw new Error('inventory I/O failure') }, read: async () => ({ content: '', gaps: [] }),
      analysisWorkers: async () => [], confirm })
    let requests = 0
    const { adapter } = makeAdapter()
    adapter.stream = async function* (params) {
      if (requests++ === 1) {
        expect((await store.load(KEY)).dailyReflection?.result).toBeUndefined()
        expect(confirm).not.toHaveBeenCalled()
        expect(params.messages.at(-1)).toMatchObject({ toolResults: [{ is_error: true,
          content: expect.stringContaining('mem-invalid') }] })
      }
      if (requests === 3) {
        expect(params.messages.at(-1)).toMatchObject({ toolResults: [{ is_error: true,
          content: expect.stringContaining('actionable_evidence_remaining') }] })
        expect((await store.load(KEY)).dailyReflection?.result).toBeUndefined()
      }
      if (requests > 4) throw new Error('unexpected extra LLM request')
      yield* chunksFromContent([{ type: 'tool_use', id: `call-${requests}`,
        name: requests === 3 ? 'list_reflection_records' : 'finish_daily_reflection', input: requests === 3 ? {} : {
        outcome: 'partial', summary: 'execution evidence unavailable', pending_items: ['continue evidence review'],
        evidence_refs: requests === 1 ? ['mem-invalid'] : [],
      } }], 'tool_use')
    }
    const loop = new ManagerLoop({ ...deps(adapter, traceWriter), dailyReflection: host,
      toolFace: () => buildDailyReflectionTools(host) })
    const result = await loop.wakeUp(timed({ kind: 'schedule', scheduleId: 'daily', triggerId: 'trigger', scheduleName: 'daily',
      title: 'daily', description: 'daily', taskType: 'daily_reflection', isBuiltin: true, reflectionWindow: window,
      targetSession: { channel_id: 'wechat', session_id: 'sess-trace', type: 'private' } }))
    const episode = traceStore.getManagerEpisode(result.episodeId)!
    const tools = episode.spans.filter(span => span.type === 'tool_call')
    expect(requests).toBe(4)
    expect(tools.map(span => span.status)).toEqual(['failed', 'failed', 'failed', 'completed'])
    expect(JSON.stringify(tools[0])).toContain('unread_evidence_reference')
    expect(JSON.stringify(tools[1])).toContain('actionable_evidence_remaining')
    expect(JSON.stringify(tools[2])).toContain('inventory I/O failure')
    expect(episode.outcome?.daily_reflection).toMatchObject({ outcome: 'partial', evidence_refs: [],
      validation_errors: ['directory_not_fully_read'] })
    const state = await store.load(KEY)
    expect(state.dailyReflection?.episode_ids).toEqual([result.episodeId])
    expect(JSON.stringify(state.recent)).toContain('unread_evidence_reference')
    expect(confirm).not.toHaveBeenCalled()
  })

  it('trace start 失败：零 LLM 调用，但人类输入已提交且不重投', async () => {
    const failingWriter: ManagerTraceWriter = {
      ...traceWriter,
      startEpisode: () => { throw new Error('disk full') },
    }
    const { adapter, calls } = makeAdapter()
    const loop = new ManagerLoop(deps(adapter, failingWriter))
    await expect(loop.wakeUp(timed({ kind: 'human_messages', messages: [makeMessage('hello')] }))).rejects.toThrow('disk full')
    expect(calls).toHaveLength(0)
    expect(JSON.stringify((await store.load(KEY)).recent)).toContain('hello')
    expect(loop.hasPendingMailbox).toBe(false)

    // 修好 writer 后由新 wake 继续；原消息只从 history 出现，不作为新 wake 重放。
    const { adapter: adapter2, calls: calls2 } = makeAdapter()
    const loop2 = new ManagerLoop(deps(adapter2, traceWriter))
    const result = await loop2.wakeUp(timed({ kind: 'human_messages', messages: [makeMessage('new message')] }))
    expect(calls2.length).toBeGreaterThan(0)
    expect(result.consumedEvents).toBe(true)
  })

  it('空 mailbox 自唤醒不创建 trace、不调 LLM', async () => {
    const { adapter, calls } = makeAdapter()
    const loop = new ManagerLoop(deps(adapter, traceWriter))
    const result = await loop.drainMailbox()
    expect(result.turns).toBe(0)
    expect(calls).toHaveLength(0)
    expect(traceStore.listManagerEpisodes(KEY, {}).items).toHaveLength(0)
  })

  it('trigger 映射：schedule / worker_event / attention_flush / 任务板空闲自省', async () => {
    const { adapter } = makeAdapter()
    const loop = new ManagerLoop(deps(adapter, traceWriter))
    await loop.wakeUp(timed({ kind: 'schedule', scheduleId: 'sc-1', title: '日报', description: 'd' }))
    await loop.wakeUp(timed({ kind: 'worker_event', event: { kind: 'exited', worker_id: 'w-9', ts: new Date().toISOString() } as never }))
    await loop.wakeUp(timed({ kind: 'attention_flush', messages: [makeMessage('群消息')] }))
    await loop.wakeUp(timed({
      kind: 'workboard_idle_review',
      overdueSummary: {
        totalObjectives: 1,
        totalWorkItems: 2,
        overdueCount: 1,
        oldest: [{ kind: 'work_item', id: '00000000-0000-4000-8000-000000000011', title: '陈旧事项', status: 'blocked', staleDuration: '3天' }],
      },
    }))
    const episodes = traceStore.listManagerEpisodes(KEY, { page: 1, page_size: 20 })
    expect(episodes.items.map((item) => item.trigger.type).sort()).toEqual(['attention_flush', 'schedule', 'system', 'worker_event'])
    expect(episodes.items.find((item) => item.trigger.type === 'system')?.trigger.summary).toBe('任务板空闲自省')
  })

  it('persists requires_reply per message semantics across TraceStore reload', async () => {
    const rpcClient = {
      call: vi.fn(async () => ({
        platform_message_id: 'pm-manager-self',
        sender: { platform_user_id: 'self', platform_display_name: 'Crabot' },
        content: { type: 'text', text: '助手原文' },
        features: {},
        platform_timestamp: '2026-01-01T08:00:00.000Z',
      })),
    }
    const { adapter } = makeAdapter()
    const loop = new ManagerLoop({
      ...deps(adapter, traceWriter),
      quotedPrefetch: {
        rpcClient: rpcClient as never,
        moduleId: 'test',
        resolveChannelPort: async () => 1234,
      },
    })

    const privateMsg = makeMessage('私聊需回复')
    const groupBystander: ChannelMessage = {
      ...makeMessage('群聊旁观消息'),
      platform_timestamp: '2026-08-01T10:00:00.000Z',
      session: { session_id: 'sess-trace', channel_id: 'wechat', type: 'group' },
      features: { is_mention_crab: false },
    }
    const groupMention: ChannelMessage = {
      ...makeMessage('群聊 @ 主控'),
      platform_timestamp: '2026-08-01T10:00:01.000Z',
      session: { session_id: 'sess-trace', channel_id: 'wechat', type: 'group' },
      features: { is_mention_crab: true },
    }
    const groupReplyToAssistant: ChannelMessage = {
      ...makeMessage('群聊引用回复主控'),
      session: { session_id: 'sess-trace', channel_id: 'wechat', type: 'group' },
      features: { is_mention_crab: false, reply_to_message_id: 'pm-manager-self' },
    }

    const r1 = await loop.wakeUp(timed({ kind: 'human_messages', messages: [privateMsg] }))
    const r2 = await loop.wakeUp(timed({ kind: 'attention_flush', messages: [groupBystander, groupMention] }))
    const r3 = await loop.wakeUp(timed({ kind: 'attention_flush', messages: [groupReplyToAssistant] }))

    const restored = new TraceStore(100, join(dataDir, 'traces'), 'traces-running.jsonl', 'traces-v3-')
    expect(restored.getManagerEpisode(r1.episodeId)?.human_inputs?.items.map((item) => ({
      preview: item.preview, requires_reply: item.requires_reply,
    }))).toEqual([{ preview: '私聊需回复', requires_reply: true }])
    expect(restored.getManagerEpisode(r2.episodeId)?.human_inputs?.items.map((item) => ({
      preview: item.preview, requires_reply: item.requires_reply,
    }))).toEqual([
      { preview: '群聊旁观消息', requires_reply: false },
      { preview: '群聊 @ 主控', requires_reply: true },
    ])
    expect(restored.getManagerEpisode(r3.episodeId)?.human_inputs?.items.map((item) => ({
      preview: item.preview, requires_reply: item.requires_reply,
    }))).toEqual([{ preview: '群聊引用回复主控', requires_reply: true }])
  })

  it('episode 失败：trace 收口 failed，但已提交人类输入不重投', async () => {
    const { adapter } = makeAdapter({ fail: true })
    const loop = new ManagerLoop(deps(adapter, traceWriter))
    await loop.wakeUp(timed({ kind: 'human_messages', messages: [makeMessage('hi')] }))
    const episode = traceStore.listManagerEpisodes(KEY, {}).items[0]
    expect(episode.status).toBe('failed')
    expect(episode.outcome?.error).toBeDefined()
    expect(JSON.stringify((await store.load(KEY)).recent)).toContain('hi')
    expect(loop.hasPendingMailbox).toBe(false)
    const requests = episode.spans.filter(span => (span.details as any)?.kind === 'llm_request')
    expect(requests).toHaveLength(1)
    expect(requests[0].status).toBe('failed')
    expect(requests[0].details).not.toHaveProperty('usage')
    expect(episode.spans.filter(span => span.type === 'llm_call')).toHaveLength(0)
  })

  it('请求身份随真实重试切换，观察不额外确认人类输入', async () => {
    const { adapter } = makeAdapter()
    let generation = 0
    adapter.stream = async function* () {
      generation++
      throw Object.assign(new Error('temporary failure'), { status: 503 })
    }
    const replacement: LLMAdapter = {
      traceIdentity: { providerId: 'provider-b', format: 'anthropic' },
      async *stream() { yield* chunksFromContent([], 'end_turn', { inputTokens: 5, outputTokens: 1 }) },
      updateConfig() {},
    }
    const onHumanInputResponded = vi.fn(async () => {})
    const loop = new ManagerLoop({
      ...deps(adapter, traceWriter), adapter: () => generation ? replacement : adapter,
      model: () => generation ? 'model-b' : 'model-a', runtimeConfigAppliedGeneration: () => generation,
    })
    await loop.wakeUp(timed({ kind: 'human_messages', messages: [makeMessage('private user text')] }), onHumanInputResponded)
    const episode = traceStore.listManagerEpisodes(KEY, {}).items[0]
    const requests = episode.spans.filter(span => (span.details as any)?.kind === 'llm_request')
    expect(requests).toHaveLength(2)
    expect(requests[0]).toMatchObject({ status: 'failed', details: { provider_id: 'provider-a', model_id: 'model-a', attempt: 1 } })
    expect(requests[1]).toMatchObject({ status: 'completed', details: { provider_id: 'provider-b', model_id: 'model-b', attempt: 2 } })
    const responses = episode.spans.filter(span => span.type === 'llm_call')
    expect(responses).toHaveLength(1)
    expect(responses[0].details).toMatchObject({ provider_id: 'provider-b', model_id: 'model-b', request_id: (requests[1].details as any).request_id })
    expect(onHumanInputResponded).toHaveBeenCalledOnce()
    expect(JSON.stringify(requests)).not.toMatch(/private user text|temporary failure|endpoint|apikey/)
  })

  it('摘要压缩独立计量，不伪造 llm_call 或多算普通成功响应', async () => {
    const state = await store.load(KEY)
    await store.save({ ...state, recent: ['old one', 'old two', 'old three'].map(text => createUserMessage(text.repeat(100))) })
    let calls = 0
    const { adapter } = makeAdapter()
    adapter.stream = async function* () {
      calls++
      yield* chunksFromContent(calls === 2 ? [{ type: 'text', text: 'private summary' }] : [],
        calls === 1 ? 'max_tokens' : 'end_turn', { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0 })
    }
    const loop = new ManagerLoop({ ...deps(adapter, traceWriter), policy: { keepRecent: 2, hardCapTokens: 1_000_000 } })
    await loop.wakeUp(timed({ kind: 'human_messages', messages: [makeMessage('continue')] }))
    const episode = traceStore.listManagerEpisodes(KEY, {}).items[0]
    const requests = episode.spans.filter(span => (span.details as any)?.kind === 'llm_request')
    expect(requests).toHaveLength(3)
    expect(requests.map(span => (span.details as any).purpose)).toEqual(['inference', 'compaction', 'inference'])
    expect(requests[1].details).toMatchObject({ visible_tool_count: 0, usage: { inputTokens: 10, cacheReadTokens: 0 } })
    expect(episode.spans.filter(span => span.type === 'llm_call')).toHaveLength(2)
    expect(JSON.stringify(requests)).not.toContain('private summary')
  })

  it('重启后遗留 running episode 被收口 failed/interrupted 且 spans 保留', async () => {
    const { adapter } = makeAdapter({ fail: true })
    // 制造一个 running 态 episode（start 后永不 finish）：直接写底层 store
    traceStore.startManagerEpisode('ep-orphan', KEY, { type: 'human_message', summary: '遗留' })
    const restarted = new TraceStore(100, join(dataDir, 'traces'), 'traces-running.jsonl', 'traces-v3-')
    restarted.reconcileInterruptedManagerEpisodes()
    const episode = restarted.getManagerEpisode('ep-orphan')!
    expect(episode.status).toBe('failed')
    expect(episode.outcome?.summary).toContain('interrupted')
  })

  it('无 traceWriter 时 episode 照常运行（降级静默）', async () => {
    const { adapter, calls } = makeAdapter()
    const loop = new ManagerLoop(deps(adapter))
    const result = await loop.wakeUp(timed({ kind: 'human_messages', messages: [makeMessage('hi')] }))
    expect(result.outcome).toBe('completed')
    expect(calls.length).toBeGreaterThan(0)
  })

  it('请求 span 写入失败只留下计量缺口，不重试请求或改变 episode', async () => {
    const { adapter, calls } = makeAdapter()
    const writer: ManagerTraceWriter = { ...traceWriter, appendSpan: (id, span) => {
      if ((span.details as any)?.kind === 'llm_request') throw new Error('request write failed')
      traceWriter.appendSpan(id, span)
    } }
    const loop = new ManagerLoop(deps(adapter, writer))
    const result = await loop.wakeUp(timed({ kind: 'human_messages', messages: [makeMessage('hi')] }))
    expect(result.outcome).toBe('completed')
    expect(calls).toHaveLength(2)
    const episode = traceStore.listManagerEpisodes(KEY, {}).items[0]
    expect(episode.spans.find(span => (span.details as any)?.kind === 'llm_request_coverage')?.details)
      .toMatchObject({ request_count: 2 })
    expect(episode.spans.filter(span => (span.details as any)?.kind === 'llm_request')).toHaveLength(0)
  })

  it.each([0, 1])('第 %i 条响应缺少整份 usage 时，缓存汇总不能伪装完整的零命中', async missingIndex => {
    let request = 0
    const { adapter } = makeAdapter()
    adapter.stream = async function* () {
      const usage = request === missingIndex ? undefined : { inputTokens: 10, outputTokens: 1, cacheReadTokens: 0 }
      yield* chunksFromContent(request++ === 0 ? [{ type: 'text', text: 'reply' }] : [], 'end_turn', usage)
    }
    await new ManagerLoop(deps(adapter, traceWriter)).wakeUp(timed({ kind: 'human_messages', messages: [makeMessage('hello')] }))
    expect(traceStore.listManagerEpisodes(KEY, {}).items[0].total_usage).not.toHaveProperty('cache_read_tokens')
  })

  it('首轮正常期间配置变更后，后续轮遇可重试失败立即切到新 provider', async () => {
    const listeners = new Set<() => void>()
    let generation = 0
    let turnCount = 0
    const readTool = defineTool({
      name: 'Read', description: 'Read', inputSchema: {}, isReadOnly: true,
      call: async () => ({ output: 'ok', isError: false }),
    })
    const { adapter } = makeAdapter()
    adapter.stream = async function* () {
      if (turnCount++ === 0) {
        generation = 1
        for (const listener of [...listeners]) listener()
        yield* chunksFromContent([{ type: 'tool_use', id: 'tc-1', name: 'Read', input: {} }], 'tool_use',
          { inputTokens: 10, outputTokens: 2 })
        return
      }
      throw new HttpResponseError(429, 'rate limited', 'test', 60_000)
    }
    const replacement: LLMAdapter = {
      traceIdentity: { providerId: 'provider-b', format: 'anthropic' },
      async *stream(params) {
        yield* chunksFromContent(isAssistantTextEndTurnReminder(params) ? [] : [{ type: 'text', text: '切配完成' }],
          'end_turn', { inputTokens: 5, outputTokens: 1 })
      },
      updateConfig() {},
    }
    const loop = new ManagerLoop({
      ...deps(adapter, traceWriter),
      toolFace: () => [readTool],
      adapter: () => generation >= 1 ? replacement : adapter,
      model: () => generation >= 1 ? 'model-b' : 'model-a',
      onRuntimeConfigApplied: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      runtimeConfigAppliedGeneration: () => generation,
    })

    const result = await loop.wakeUp(timed({ kind: 'human_messages', messages: [makeMessage('check switch')] }))

    expect(result.outcome).toBe('completed')
    const episode = traceStore.listManagerEpisodes(KEY, {}).items[0]
    const requests = episode.spans.filter(span => (span.details as any)?.kind === 'llm_request')
    expect(requests.map(span => ({ status: span.status, provider_id: (span.details as any).provider_id, model_id: (span.details as any).model_id }))).toEqual([
      { status: 'completed', provider_id: 'provider-a', model_id: 'model-a' },
      { status: 'failed', provider_id: 'provider-a', model_id: 'model-a' },
      { status: 'completed', provider_id: 'provider-b', model_id: 'model-b' },
      { status: 'completed', provider_id: 'provider-b', model_id: 'model-b' },
    ])
    expect(listeners.size).toBe(0)
  })

  it('同一次调用内连续两次热更新均可提前唤醒重试睡眠', async () => {
    const listeners = new Set<() => void>()
    let generation = 0
    const bumpSoon = (nextGen: number) => {
      setTimeout(() => {
        generation = nextGen
        for (const listener of [...listeners]) listener()
      }, 15)
    }
    const adapterA: LLMAdapter = {
      traceIdentity: { providerId: 'provider-a', format: 'openai' },
      async *stream() {
        bumpSoon(1)
        throw new HttpResponseError(429, 'rate limited', 'test', 60_000)
      },
      updateConfig() {},
    }
    const adapterB: LLMAdapter = {
      traceIdentity: { providerId: 'provider-b', format: 'openai' },
      async *stream() {
        bumpSoon(2)
        throw new HttpResponseError(429, 'rate limited', 'test', 60_000)
      },
      updateConfig() {},
    }
    const adapterC: LLMAdapter = {
      traceIdentity: { providerId: 'provider-c', format: 'anthropic' },
      async *stream(params) {
        yield* chunksFromContent(isAssistantTextEndTurnReminder(params) ? [] : [{ type: 'text', text: '第三次切配成功' }],
          'end_turn', { inputTokens: 5, outputTokens: 1 })
      },
      updateConfig() {},
    }
    const loop = new ManagerLoop({
      ...deps(adapterA, traceWriter),
      adapter: () => generation === 0 ? adapterA : generation === 1 ? adapterB : adapterC,
      model: () => `model-${generation}`,
      onRuntimeConfigApplied: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      runtimeConfigAppliedGeneration: () => generation,
    })

    const result = await loop.wakeUp(timed({ kind: 'human_messages', messages: [makeMessage('double switch')] }))

    expect(result.outcome).toBe('completed')
    const episode = traceStore.listManagerEpisodes(KEY, {}).items[0]
    const requests = episode.spans.filter(span => (span.details as any)?.kind === 'llm_request')
    expect(requests.map(span => ({ status: span.status, provider_id: (span.details as any).provider_id }))).toEqual([
      { status: 'failed', provider_id: 'provider-a' },
      { status: 'failed', provider_id: 'provider-b' },
      { status: 'completed', provider_id: 'provider-c' },
      { status: 'completed', provider_id: 'provider-c' },
    ])
    expect(listeners.size).toBe(0)
  })

  it('Turn 间 turn_compaction 重试期间切换模型，唤醒切到新 provider 且后续推理延续新模型', async () => {
    const listeners = new Set<() => void>()
    let generation = 0
    let turnCount = 0
    const readTool = defineTool({
      name: 'Read', description: 'Read', inputSchema: {}, isReadOnly: true,
      call: async () => ({ output: '详细上下文内容 '.repeat(200), isError: false }),
    })
    const { adapter } = makeAdapter()
    adapter.stream = async function* (params) {
      if (params.tools.length === 0) {
        setTimeout(() => {
          generation = 1
          for (const listener of [...listeners]) listener()
        }, 15)
        throw new StreamTimeoutError('idle', 120_000)
      }
      if (turnCount++ === 0) {
        yield* chunksFromContent([{ type: 'tool_use', id: 'tc-1', name: 'Read', input: {} }], 'tool_use',
          { inputTokens: 90_000, outputTokens: 20 })
        return
      }
      throw new Error('unexpected inference call on old provider after compaction swap')
    }
    const replacement: LLMAdapter = {
      traceIdentity: { providerId: 'provider-b', format: 'anthropic' },
      async *stream(params) {
        if (params.tools.length === 0) {
          yield* chunksFromContent([{ type: 'text', text: '摘要' }], 'end_turn', { inputTokens: 10, outputTokens: 2 })
          return
        }
        yield* chunksFromContent(isAssistantTextEndTurnReminder(params) ? [] : [{ type: 'text', text: '压缩切配完成' }],
          'end_turn', { inputTokens: 10, outputTokens: 2 })
      },
      updateConfig() {},
    }
    const loop = new ManagerLoop({
      ...deps(adapter, traceWriter),
      toolFace: () => [readTool],
      contextWindowTokens: () => 100_000,
      adapter: () => generation >= 1 ? replacement : adapter,
      model: () => generation >= 1 ? 'model-b' : 'model-a',
      onRuntimeConfigApplied: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      runtimeConfigAppliedGeneration: () => generation,
    })

    const result = await loop.wakeUp(timed({ kind: 'human_messages', messages: [makeMessage('上下文 '.repeat(200))] }))

    expect(result.outcome).toBe('completed')
    const episode = traceStore.listManagerEpisodes(KEY, {}).items[0]
    const requests = episode.spans.filter(span => (span.details as any)?.kind === 'llm_request')
    expect(requests.map(span => ({
      purpose: (span.details as any).purpose,
      status: span.status,
      provider_id: (span.details as any).provider_id,
      model_id: (span.details as any).model_id,
    }))).toEqual([
      { purpose: 'inference', status: 'completed', provider_id: 'provider-a', model_id: 'model-a' },
      { purpose: 'compaction', status: 'failed', provider_id: 'provider-a', model_id: 'model-a' },
      { purpose: 'compaction', status: 'completed', provider_id: 'provider-b', model_id: 'model-b' },
      { purpose: 'inference', status: 'completed', provider_id: 'provider-b', model_id: 'model-b' },
      { purpose: 'inference', status: 'completed', provider_id: 'provider-b', model_id: 'model-b' },
    ])
    const retrySpans = episode.spans.filter(span => (span.details as any)?.kind === 'llm_retry')
    expect(retrySpans.length).toBeGreaterThanOrEqual(1)
    expect(listeners.size).toBe(0)
  }, 5_000)

  it('唤醒前 applyFoldWithSpan 压缩重试期间切换模型，后续 runAttempt 推理直接使用新模型', async () => {
    const listeners = new Set<() => void>()
    let generation = 0
    const onLlmRetry = vi.fn()
    await store.save({
      key: KEY,
      foldedCount: 0,
      recent: [
        createUserMessage('旧背景 '.repeat(4_000)),
        ...Array.from({ length: 3 }, (_, idx) => createUserMessage(`保留近期消息 ${idx}`)),
      ],
    })
    const { adapter } = makeAdapter()
    adapter.stream = async function* (params) {
      if (params.tools.length === 0) {
        setTimeout(() => {
          generation = 1
          for (const listener of [...listeners]) listener()
        }, 15)
        throw new StreamTimeoutError('idle', 120_000)
      }
      throw new Error('unexpected inference call on old provider after wake fold swap')
    }
    const replacement: LLMAdapter = {
      traceIdentity: { providerId: 'provider-b', format: 'anthropic' },
      async *stream(params) {
        if (params.tools.length === 0) {
          yield* chunksFromContent([{ type: 'text', text: '摘要' }], 'end_turn', { inputTokens: 10, outputTokens: 2 })
          return
        }
        yield* chunksFromContent(isAssistantTextEndTurnReminder(params) ? [] : [{ type: 'text', text: '唤醒折叠切配完成' }],
          'end_turn', { inputTokens: 10, outputTokens: 2 })
      },
      updateConfig() {},
    }
    const loop = new ManagerLoop({
      ...deps(adapter, traceWriter),
      policy: { keepRecent: 3, hardCapTokens: 2_500 },
      adapter: () => generation >= 1 ? replacement : adapter,
      model: () => generation >= 1 ? 'model-b' : 'model-a',
      onRuntimeConfigApplied: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      runtimeConfigAppliedGeneration: () => generation,
      onLlmRetry,
    })

    const result = await loop.wakeUp(timed({ kind: 'human_messages', messages: [makeMessage('继续')] }))

    expect(result.outcome).toBe('completed')
    const episode = traceStore.listManagerEpisodes(KEY, {}).items[0]
    const requests = episode.spans.filter(span => (span.details as any)?.kind === 'llm_request')
    expect(requests.map(span => ({
      purpose: (span.details as any).purpose,
      status: span.status,
      provider_id: (span.details as any).provider_id,
      model_id: (span.details as any).model_id,
    }))).toEqual([
      { purpose: 'compaction', status: 'failed', provider_id: 'provider-a', model_id: 'model-a' },
      { purpose: 'compaction', status: 'completed', provider_id: 'provider-b', model_id: 'model-b' },
      { purpose: 'inference', status: 'completed', provider_id: 'provider-b', model_id: 'model-b' },
      { purpose: 'inference', status: 'completed', provider_id: 'provider-b', model_id: 'model-b' },
    ])
    const retrySpans = episode.spans.filter(span => (span.details as any)?.kind === 'llm_retry')
    expect(retrySpans.length).toBeGreaterThanOrEqual(1)
    expect(onLlmRetry).toHaveBeenCalledTimes(1)
    expect(listeners.size).toBe(0)
  }, 5_000)

  it('marks quoted Feishu/Bot message as identity="assistant" and requires_reply=true using crabSelfHandle/crabDisplayName', async () => {
    const rpcClient = {
      call: vi.fn(async () => ({
        platform_message_id: 'om_bot',
        sender: { platform_user_id: 'ou_bot', platform_display_name: '棉花糖' },
        content: { type: 'text', text: '收到，我在。有什么要办的直接说。' },
        features: { is_mention_crab: false },
        platform_timestamp: '2026-12-14T08:06:27.000Z',
      })),
    }
    const { adapter, calls } = makeAdapter()
    const loop = new ManagerLoop({
      ...deps(adapter, traceWriter),
      quotedPrefetch: {
        rpcClient: rpcClient as never,
        moduleId: 'test',
        resolveChannelPort: async () => 1234,
        getCrabDisplayName: () => '棉花糖',
        getCrabSelfHandle: () => '@ou_bot',
      },
    })

    const replyToBot: ChannelMessage = {
      ...makeMessage('看看话题里的内容你能不能收到'),
      session: { session_id: 'sess-trace', channel_id: 'wechat', type: 'group' },
      features: { is_mention_crab: false, reply_to_message_id: 'om_bot', thread_id: 'omt_1' },
    }

    const result = await loop.wakeUp(timed({ kind: 'attention_flush', messages: [replyToBot] }))
    const promptText = calls[0].messages.map(m => typeof m.content === 'string' ? m.content : '').join('\n')
    expect(promptText).toMatch(/<quoted_message\b[^>]*\bidentity="assistant"/)
    expect(promptText).not.toMatch(/<quoted_message\b[^>]*\bidentity="stranger"/)

    const restored = new TraceStore(100, join(dataDir, 'traces'), 'traces-running.jsonl', 'traces-v3-')
    expect(restored.getManagerEpisode(result.episodeId)?.human_inputs?.items.map((item) => ({
      preview: item.preview, requires_reply: item.requires_reply,
    }))).toEqual([{ preview: '看看话题里的内容你能不能收到', requires_reply: true }])
  })
})
