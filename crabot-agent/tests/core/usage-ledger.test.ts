import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { HarnessUsageLedger } from '../../src/core/usage-ledger.js'
import { TraceStore } from '../../src/core/trace-store.js'
import { recordEngineLlmResponse } from '../../src/engine/sub-agent-trace.js'
import { ManagerLoop } from '../../src/manager/loop.js'
import { ManagerSessionStore } from '../../src/manager/session-store.js'
import { wrapAdapterWithUsageScope, type LLMAdapter } from '../../src/engine/llm-adapter-types.js'
import type { StreamChunk } from '../../src/engine/types.js'
import type { ManagerKey } from '../../src/manager/types.js'
import type { WorkerHarness } from '../../src/workers/harness/harness.js'
import type { LedgerWorker } from '../../src/workers/harness/ledger-types.js'

describe('HarnessUsageLedger', () => {
  let tempDir: string
  let ledgerDir: string
  let tracesDir: string

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-usage-ledger-'))
    ledgerDir = path.join(tempDir, 'usage-ledger')
    tracesDir = path.join(tempDir, 'traces')
    await fs.mkdir(tracesDir, { recursive: true })
  })

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true })
  })

  it('does NOT scan traces at startup; manual recalculateFromHistory backfills multi-trace archives, subagent traces, and memory ledger idempotently', async () => {
    const dayDir = path.join(tracesDir, 'traces-v4', '2026-12-24')
    await fs.mkdir(dayDir, { recursive: true })
    const secretPrompt = 'SUPER_SECRET_USER_PROMPT_DO_NOT_STORE_998877'

    // Combined archive file holding TWO distinct traces (one manager episode + one subagent trace)
    // to verify per-trace_id attribution never leaks the last trace's identity onto earlier traces.
    const archiveFile = path.join(dayDir, 'traces-2026-12-24.jsonl')
    const lines = [
      JSON.stringify({
        v: 1,
        trace_id: 'ep-1',
        seq: 0,
        type: 'trace_start',
        kind: 'manager_episode',
        trace: {
          trace_id: 'ep-1',
          manager_key: 'wechat-prod::secret-friend-openid-123',
          started_at: '2026-12-24T15:09:06.000Z',
          status: 'running',
          trigger: { type: 'human_message', summary: secretPrompt },
          spans: [],
          spawned_worker_ids: [],
        },
      }),
      JSON.stringify({
        v: 1,
        trace_id: 'ep-1',
        seq: 1,
        type: 'span_upsert',
        span: {
          span_id: 'llm-ep-1-r1',
          type: 'llm_call',
          status: 'completed',
          started_at: '2026-12-24T15:09:07.000Z',
          ended_at: '2026-12-24T15:09:14.000Z',
          duration_ms: 7000,
          details: {
            request_id: 'req-uuid-1',
            response_id: 'resp-1',
            provider_id: 'prov-1',
            model_id: 'gemini-3.8-flash-high',
            format: 'openai',
            usage: { inputTokens: 8000, outputTokens: 200, cacheReadTokens: 6000 },
          },
        },
      }),
      // Second trace in the SAME file: a UUID-based subagent trace
      JSON.stringify({
        v: 1,
        trace_id: 'a7b3c9d0-1111-4222-8333-444455556666',
        seq: 0,
        type: 'trace_start',
        trace: {
          trace_id: 'a7b3c9d0-1111-4222-8333-444455556666',
          module_id: 'sub-agent',
          related_task_id: 'w-101',
          trigger: { type: 'sub_agent_call', summary: '[code_writer] fix bug' },
          spans: [
            {
              span_id: 'llm-sub-1',
              type: 'llm_call',
              status: 'completed',
              started_at: '2026-12-24T15:10:00.000Z',
              ended_at: '2026-12-24T15:10:04.000Z',
              duration_ms: 4000,
              details: {
                request_id: 'req-sub-uuid-1',
                response_id: 'resp-sub-1',
                model_id: 'claude-sonnet-4-6',
                usage: { inputTokens: 1000, outputTokens: 250, cacheReadTokens: 500 },
              },
            },
          ],
        },
      }),
    ]
    await fs.writeFile(archiveFile, lines.join('\n') + '\n', 'utf8')

    // Pre-populate a memory-YYYY-MM.jsonl written by independent crabot-memory Python process
    await fs.mkdir(ledgerDir, { recursive: true })
    await fs.writeFile(
      path.join(ledgerDir, 'memory-2026-12.jsonl'),
      JSON.stringify({
        v: 1,
        id: 'mem:001',
        ts: '2026-12-24T16:00:00.000Z',
        duration_ms: 420,
        actor_kind: 'memory',
        purpose: 'memory',
        format: 'openai',
        model_id: 'gpt-4o-mini',
        input_tokens: 400,
        output_tokens: 100,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        total_tokens: 500,
        usage_source: 'provider',
        tool_calls: 0,
      }) + '\n',
      'utf8',
    )

    // Startup initialize() only loads persisted ledger & memory files — zero trace scanning!
    const ledger = new HarnessUsageLedger(ledgerDir)
    await ledger.initialize()
    expect(ledger.size()).toBe(1) // only mem:001

    // Live subagent event recorded BEFORE manual recalculate using the exact same req:req-sub-uuid-1 ID
    ledger.record({
      id: 'req:req-sub-uuid-1',
      ts: '2026-12-24T15:10:04.000Z',
      duration_ms: 4000,
      actor_kind: 'subagent',
      purpose: 'inference',
      model_id: 'claude-sonnet-4-6',
      manager_key: 'feishu-team::group-abc',
      worker_id: 'w-101',
      input_tokens: 1000,
      output_tokens: 250,
      cache_read_tokens: 500,
      cache_creation_tokens: 0,
      usage_source: 'provider',
      tool_calls: 1,
    })

    // Manual on-demand recalculation backfills ep-1 (1 new record) and deduplicates req-sub-uuid-1 (no 2x billing!)
    const recalc1 = await ledger.recalculateFromHistory({ tracesDir })
    expect(recalc1.added_from_traces).toBe(1)
    expect(recalc1.total_records).toBe(3) // mem:001 + req:req-sub-uuid-1 + req:req-uuid-1

    // Second recalculation is strictly idempotent
    const recalc2 = await ledger.recalculateFromHistory({ tracesDir })
    expect(recalc2.added_from_traces).toBe(0)
    expect(recalc2.total_records).toBe(3)

    // Verify zero PII or secret prompt leaked into ledger files
    const persistedRaw = await fs.readFile(path.join(ledgerDir, 'events-2026-12.jsonl'), 'utf8')
    expect(persistedRaw).not.toContain(secretPrompt)
    expect(persistedRaw).not.toContain('secret-friend-openid-123')
    expect(persistedRaw).not.toContain('group-abc')
    expect(persistedRaw).toContain('"channel_platform":"wechat"')
    expect(persistedRaw).toContain('"channel_platform":"feishu"')

    // Simulate ObservabilityRetention deleting the entire traces directory
    await fs.rm(tracesDir, { recursive: true, force: true })

    const reloaded = new HarnessUsageLedger(ledgerDir)
    await reloaded.initialize()
    const summary = reloaded.querySummary({
      period: '30d',
      timezone: 'Asia/Shanghai',
      now: new Date('2026-12-25T12:00:00+08:00'),
    })

    // ep-1 (manager): 14200, sub-1 (subagent): 1750, mem:001 (memory): 500 => total 16450
    expect(summary.totals.total_tokens).toBe(16450)
    expect(summary.totals.call_count).toBe(3)
    const actors = Object.fromEntries(summary.by_actor.map((r) => [r.actor_kind, r.total_tokens]))
    expect(actors).toEqual({
      manager: 14200,
      subagent: 1750,
      memory: 500,
    })
  })

  it('records live manager usage directly during a real ManagerLoop conversation turn without any trace backfill', async () => {
    const ledger = new HarnessUsageLedger(ledgerDir)
    await ledger.initialize()

    const rawAdapter: LLMAdapter = {
      traceIdentity: { providerId: 'prov-live', format: 'openai' },
      updateConfig: () => {},
      async *stream(): AsyncGenerator<StreamChunk> {
        yield { type: 'message_start', messageId: 'msg-live-mgr' }
        yield { type: 'text_delta', text: '收到，实时记录中。' }
        yield {
          type: 'message_end',
          stopReason: 'end_turn',
          usage: { inputTokens: 1200, outputTokens: 180, cacheReadTokens: 3000 },
        }
      },
    }
    const scopedAdapter = wrapAdapterWithUsageScope(
      rawAdapter,
      {
        recorder: (ev) => { ledger.record(ev) },
        actorKind: 'manager',
        purpose: 'inference',
      },
      { providerId: 'prov-live', format: 'openai' },
    )

    const store = new ManagerSessionStore(path.join(tempDir, 'manager-sessions'))
    const key: ManagerKey = 'feishu-prod::chat-live-1'
    const fakeHarness = { listWorkers: async (): Promise<LedgerWorker[]> => [] } as unknown as WorkerHarness

    const loop = new ManagerLoop({
      key,
      isSystemThread: false,
      managerKey: () => key,
      store,
      policy: { keepRecent: 3, hardCapTokens: 1_000_000 },
      adapter: () => scopedAdapter,
      model: () => 'live-manager-model',
      toolFace: () => [],
      promptInputs: () => ({}),
      harness: fakeHarness,
      now: () => new Date('2026-12-28T10:00:00.000Z'),
      markPendingReply: () => {},
      hasPendingReply: () => false,
    })

    await loop.wakeUp({
      wake: {
        kind: 'human_messages',
        messages: [
          {
            platform_message_id: 'm-live-1',
            sender: { platform_user_id: 'u-1', platform_display_name: 'Alice' },
            session: { session_id: 'chat-live-1', channel_id: 'feishu-prod', type: 'private' },
            content: { type: 'text', text: '你好，测试实时记账' },
            features: { is_mention_crab: false },
            platform_timestamp: '2026-12-28T10:00:00.000Z',
          },
        ],
      },
      received_at: '2026-12-28T18:00:00+08:00',
      timezone: 'Asia/Shanghai',
    })
    await ledger.flush()

    const summary = ledger.querySummary({ period: 'all', timezone: 'Asia/Shanghai' })
    expect(summary.totals.call_count).toBe(1)
    expect(summary.totals.total_tokens).toBe(4380)
    expect(summary.by_actor).toHaveLength(1)
    expect(summary.by_actor[0].actor_kind).toBe('manager')
    expect(summary.by_channel[0].channel_platform).toBe('feishu')
    expect(summary.by_model[0].model_id).toBe('live-manager-model')
  })

  it('backfills completed Subagent calls from real running upserts and completion patches exactly once', async () => {
    const store = new TraceStore(100, tracesDir)
    const trace = store.startTrace({ module_id: 'sub-agent', trigger: { type: 'sub_agent_call', summary: 'test' } })
    recordEngineLlmResponse(store, trace.trace_id, {
      responseId: 'r1', turnNumber: 1, assistantText: 'hello', stopReason: 'end_turn', toolCallsCount: 0,
      llmStartedAtMs: Date.now(), llmCallMs: 1, modelId: 'test', usage: { inputTokens: 100, outputTokens: 10 },
    })
    store.endTrace(trace.trace_id, 'completed')
    const ledger = new HarnessUsageLedger(ledgerDir)
    expect((await ledger.recalculateFromHistory({ tracesDir })).added_from_traces).toBe(1)
    expect((await ledger.recalculateFromHistory({ tracesDir })).added_from_traces).toBe(0)
    expect(ledger.querySummary({ period: 'all' }).by_actor).toMatchObject([
      { actor_kind: 'subagent', total_tokens: 110 },
    ])
  })

  it('estimates nonempty historical replies with placeholder usage and preserves cached provider usage', async () => {
    const spans = [0, 10].map(cache => ({
      type: 'llm_call', span_id: 's' + cache, status: 'completed',
      details: { assistant_text: 'hello', usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: cache } },
    }))
    await fs.writeFile(path.join(tracesDir, 'history.jsonl'), JSON.stringify({ trace_id: 't', spans }) + '\n')
    const ledger = new HarnessUsageLedger(ledgerDir)
    await ledger.recalculateFromHistory({ tracesDir })
    const { totals } = ledger.querySummary({ period: 'all' })
    expect(totals.precision).toMatchObject({ exact_calls: 1, estimated_calls: 1 })
    expect(totals.total_tokens).toBeGreaterThan(10)
  })

  function codexWorker(closed = false): LedgerWorker {
    const now = new Date().toISOString()
    return {
      worker_id: 'w1', manager_key: 'admin-web::admin-chat' as LedgerWorker['manager_key'],
      task: { id: 't1', title: 'Codex', status: closed ? 'closed' : 'running', created_at: now },
      origin: { trigger_type: 'message' },
      report_to: { channel_id: 'admin-web', session_id: 'admin-chat' },
      incarnations: [{
        seq: 1, impl: 'codex', session_ref: 'sess-1', workspace: path.join(tempDir, 'project'),
        state: closed ? 'exited' : 'running', started_at: now,
      }],
      updated_at: now,
    }
  }

  const count = { type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: { input_tokens: 100, output_tokens: 10 },
  } } }

  it.each(['codex_home', 'runtime_root', 'default'])('retries missing closed Codex rollouts using %s', async source => {
    const runtime = source === 'default' ? path.join(tempDir, 'worker-runtime', 'w1') : path.join(tempDir, 'isolated')
    const home = source === 'codex_home' ? path.join(tempDir, 'provider') : path.join(runtime, '.codex')
    const dir = path.join(tempDir, 'worker-adapters', 'codex', 'w1')
    if (source !== 'default') {
      await fs.mkdir(dir, { recursive: true })
      const meta = { session_id: 'sess-1', runtime_root: runtime, codex_home: source === 'codex_home' ? home : undefined }
      await fs.writeFile(path.join(dir, 'meta-1.json'), JSON.stringify(meta))
    }
    const sessions = path.join(home, 'sessions')
    const ledger = new HarnessUsageLedger(ledgerDir)
    const workers = [codexWorker(true)]
    const externalOptions = { codexHomeDir: path.join(tempDir, 'empty') }
    await ledger.initialize()
    expect(await ledger.syncExternalHarnessWorkers(workers, externalOptions)).toBe(0)
    await fs.mkdir(sessions, { recursive: true })
    await fs.writeFile(path.join(sessions, 'rollout-sess-1.jsonl'), JSON.stringify(count) + '\n')
    expect(await ledger.syncExternalHarnessWorkers(workers, externalOptions)).toBe(1)
    await ledger.recalculateFromHistory({ workers, externalOptions })
    expect(ledger.querySummary({ period: 'all' }).totals.total_tokens).toBe(110)
  })

  it.each([false, true])('replaces earlier Codex sources across reads, recalculation and restart (closed=%s)', async closed => {
    const workers = [codexWorker(closed)]
    const externalOptions = { codexHomeDir: tempDir }
    const sessions = path.join(tempDir, 'sessions')
    await fs.mkdir(sessions)
    const ledger = new HarnessUsageLedger(ledgerDir)
    await ledger.initialize()
    const append = async (event: object) => {
      await fs.appendFile(path.join(sessions, 'rollout-sess-1.jsonl'), JSON.stringify(event) + '\n')
      await ledger.syncExternalHarnessWorkers(workers, externalOptions)
      await ledger.flush()
      return ledger.querySummary({ period: 'all' }).totals
    }
    const message = { type: 'response_item', payload: { type: 'message', role: 'assistant', content: 'hi' } }
    expect((await append(message)).precision.estimated_calls).toBe(1)
    expect(await append(count)).toMatchObject({ call_count: 1, total_tokens: 110 })
    const usage = { type: 'token_usage_record', payload: { response_id: 'r1', usage: { input_tokens: 30, output_tokens: 5 } } }
    expect(await append(usage)).toMatchObject({ call_count: 1, total_tokens: 35 })
    expect(await append({ ...usage, payload: { ...usage.payload, response_id: 'r2' } })).toMatchObject({ call_count: 2, total_tokens: 70 })
    expect((await ledger.recalculateFromHistory({ workers, externalOptions })).added_from_external_workers).toBe(0)
    const restored = new HarnessUsageLedger(ledgerDir)
    await restored.initialize()
    expect(restored.querySummary({ period: 'all' }).totals).toMatchObject({
      call_count: 2, total_tokens: 70, precision: { exact_calls: 2, estimated_calls: 0 },
    })
  })

  it('harvests Claude Code and Codex workers with mutually exclusive Codex token events (no double-counting)', async () => {
    const claudeProjectsDir = path.join(tempDir, 'claude-projects')
    const codexHomeDir = path.join(tempDir, 'codex-home')
    const workspaceRoot = '/tmp/proj-alpha'
    const slug = workspaceRoot.replace(/[^a-zA-Z0-9-]/g, '-')
    const ccSessionDir = path.join(claudeProjectsDir, slug)
    await fs.mkdir(ccSessionDir, { recursive: true })
    await fs.writeFile(
      path.join(ccSessionDir, 'cc-sess-1.jsonl'),
      [
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-25T03:00:00.000Z',
          message: {
            id: 'msg_cc_1',
            model: 'claude-sonnet-4-6',
            content: [{ type: 'text', text: 'Working...' }],
            usage: { input_tokens: 500, output_tokens: 20, cache_read_input_tokens: 2000, cache_creation_input_tokens: 100 },
          },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-25T03:00:02.000Z',
          message: {
            id: 'msg_cc_1',
            model: 'claude-sonnet-4-6',
            content: [
              { type: 'text', text: 'Done!' },
              { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'pnpm test' } },
            ],
            usage: { input_tokens: 500, output_tokens: 80, cache_read_input_tokens: 2000, cache_creation_input_tokens: 100 },
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    // Codex rollout file containing BOTH `token_usage_record` AND `event_msg(token_count)` — must NOT double count!
    const codexSessionsDir = path.join(codexHomeDir, 'sessions', '2026', '12', '25')
    await fs.mkdir(codexSessionsDir, { recursive: true })
    await fs.writeFile(
      path.join(codexSessionsDir, 'rollout-opaque-name.jsonl'),
      [
        JSON.stringify({
          type: 'session_meta',
          timestamp: '2026-12-25T04:00:00.000Z',
          payload: { id: 'codex-sess-1', model: 'gpt-5.2-codex' },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-25T04:00:01.000Z',
          payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"ls"}' },
        }),
        JSON.stringify({
          type: 'token_usage_record',
          timestamp: '2026-12-25T04:00:02.000Z',
          payload: {
            response_id: 'resp-codex-1',
            model: 'gpt-5.2-codex',
            usage: { input_tokens: 3000, cached_input_tokens: 2000, output_tokens: 150 },
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-25T04:00:02.000Z',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 3000, cached_input_tokens: 2000, output_tokens: 150 },
            },
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    const workers: LedgerWorker[] = [
      {
        worker_id: 'w-cc-1',
        manager_key: 'admin-web::admin-chat' as LedgerWorker['manager_key'],
        task: { id: 't1', title: 'CC Task', status: 'closed', created_at: '2026-12-25T03:00:00.000Z' },
        origin: { trigger_type: 'message' },
        report_to: { channel_id: 'admin-web', session_id: 'admin-chat' },
        incarnations: [
          {
            incarnation_id: 'inc-cc-1',
            seq: 1,
            impl: 'claude-code',
            state: 'exited',
            workspace: workspaceRoot,
            started_at: '2026-12-25T03:00:00.000Z',
            ended_at: '2026-12-25T03:01:00.000Z',
            session_ref: 'cc-sess-1',
          },
        ],
        updated_at: '2026-12-25T03:01:00.000Z',
      },
      {
        worker_id: 'w-codex-1',
        manager_key: 'admin-web::admin-chat' as LedgerWorker['manager_key'],
        task: { id: 't2', title: 'Codex Task', status: 'closed', created_at: '2026-12-25T04:00:00.000Z' },
        origin: { trigger_type: 'message' },
        report_to: { channel_id: 'admin-web', session_id: 'admin-chat' },
        incarnations: [
          {
            incarnation_id: 'inc-codex-1',
            seq: 1,
            impl: 'codex',
            state: 'exited',
            workspace: workspaceRoot,
            started_at: '2026-12-25T04:00:00.000Z',
            ended_at: '2026-12-25T04:01:00.000Z',
            session_ref: 'codex-sess-1',
          },
        ],
        updated_at: '2026-12-25T04:01:00.000Z',
      },
    ]

    const ledger = new HarnessUsageLedger(ledgerDir)
    await ledger.initialize()
    const addedFirst = await ledger.syncExternalHarnessWorkers(workers, { claudeProjectsDir, codexHomeDir })
    expect(addedFirst).toBe(2)
    // Terminal workers are skipped on subsequent routine queries
    const addedSecond = await ledger.syncExternalHarnessWorkers(workers, { claudeProjectsDir, codexHomeDir })
    expect(addedSecond).toBe(0)

    const summary = ledger.querySummary({ period: 'all', timezone: 'Asia/Shanghai' })
    // Claude Code: 2680; Codex: 3150 (NOT 6300!) => Total = 5830
    expect(summary.totals.total_tokens).toBe(5830)
    expect(summary.totals.input_tokens).toBe(1500)
    expect(summary.totals.cache_read_tokens).toBe(4000)
    expect(summary.totals.cache_creation_tokens).toBe(100)
    expect(summary.totals.output_tokens).toBe(230)
    expect(summary.totals.tool_call_count).toBe(2)
    expect(summary.persona.delegation_ratio).toBe(1)
  })
})
