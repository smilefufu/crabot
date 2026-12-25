import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { HarnessUsageLedger } from '../../src/core/usage-ledger.js'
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

  it('persists desensitized records idempotently and survives trace file deletion (retention immunity)', async () => {
    const dayDir = path.join(tracesDir, 'traces-v4', '2026-12-24')
    await fs.mkdir(dayDir, { recursive: true })
    const traceFile = path.join(dayDir, 'ep-1.jsonl')
    const secretPrompt = 'SUPER_SECRET_USER_PROMPT_DO_NOT_STORE_998877'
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
      // Snapshot repeats the same span — must NOT double count!
      JSON.stringify({
        v: 1,
        trace_id: 'ep-1',
        seq: 2,
        type: 'snapshot',
        kind: 'manager_episode',
        trace: {
          trace_id: 'ep-1',
          manager_key: 'wechat-prod::secret-friend-openid-123',
          spans: [
            {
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
          ],
        },
      }),
    ]
    await fs.writeFile(traceFile, lines.join('\n') + '\n', 'utf8')

    const ledger = new HarnessUsageLedger(ledgerDir)
    await ledger.initialize({ tracesDir })
    // Add one live estimated event from a provider without usage
    ledger.record({
      id: 'req:live-est-1',
      ts: '2026-12-25T02:30:00.000Z',
      duration_ms: 1500,
      actor_kind: 'builtin_worker',
      purpose: 'inference',
      provider_id: 'prov-local',
      format: 'openai',
      model_id: 'qwen3-coder-local',
      manager_key: 'feishu-team::group-abc',
      worker_id: 'w-101',
      input_tokens: 1500,
      output_tokens: 500,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      usage_source: 'estimated',
      tool_calls: 3,
    })
    // Duplicate id must be ignored
    expect(
      ledger.record({
        id: 'req:req-uuid-1',
        ts: '2026-12-24T15:09:14.000Z',
        actor_kind: 'manager',
        purpose: 'inference',
        model_id: 'gemini-3.8-flash-high',
        input_tokens: 8000,
        output_tokens: 200,
        cache_read_tokens: 6000,
        cache_creation_tokens: 0,
        usage_source: 'provider',
        tool_calls: 0,
      }),
    ).toBe(false)
    await ledger.flush()

    // Verify zero PII or secret prompt leaked into ledger files
    const persistedRaw = await fs.readFile(path.join(ledgerDir, 'events-2026-12.jsonl'), 'utf8')
    expect(persistedRaw).not.toContain(secretPrompt)
    expect(persistedRaw).not.toContain('secret-friend-openid-123')
    expect(persistedRaw).not.toContain('group-abc')
    expect(persistedRaw).toContain('"channel_platform":"wechat"')
    expect(persistedRaw).toContain('"channel_platform":"feishu"')

    // Simulate ObservabilityRetention deleting the entire traces directory!
    await fs.rm(tracesDir, { recursive: true, force: true })

    // Reload a fresh ledger instance from disk
    const reloaded = new HarnessUsageLedger(ledgerDir)
    await reloaded.initialize({ tracesDir })
    const summary = reloaded.querySummary({
      period: '30d',
      timezone: 'Asia/Shanghai',
      now: new Date('2026-12-25T12:00:00+08:00'),
    })

    // 8000 + 200 + 6000 = 14200 exact; 1500 + 500 = 2000 estimated => 16200 total
    expect(summary.totals.total_tokens).toBe(16200)
    expect(summary.totals.cache_read_tokens).toBe(6000)
    expect(summary.totals.precision.exact_tokens).toBe(14200)
    expect(summary.totals.precision.estimated_tokens).toBe(2000)
    expect(summary.totals.precision.exact_calls).toBe(1)
    expect(summary.totals.precision.estimated_calls).toBe(1)
    expect(summary.totals.precision.has_estimated).toBe(true)
    expect(summary.totals.active_days).toBe(2)
    expect(summary.totals.longest_streak_days).toBe(2)
    expect(summary.by_model.map((m) => m.model_id)).toEqual(['gemini-3.8-flash-high', 'qwen3-coder-local'])

    // Custom date filter: only 2026-12-25 in Asia/Shanghai
    const dec25Only = reloaded.querySummary({
      start: '2026-12-25',
      end: '2026-12-25',
      timezone: 'Asia/Shanghai',
      now: new Date('2026-12-25T12:00:00+08:00'),
    })
    expect(dec25Only.window.period).toBe('custom')
    expect(dec25Only.totals.total_tokens).toBe(2000)
    expect(dec25Only.totals.call_count).toBe(1)
  })

  it('harvests Harness-managed Claude Code and Codex external workers without double-counting cached tokens', async () => {
    const claudeProjectsDir = path.join(tempDir, 'claude-projects')
    const codexHomeDir = path.join(tempDir, 'codex-home')
    const workspaceRoot = '/tmp/proj-alpha'
    const slug = workspaceRoot.replace(/[^a-zA-Z0-9-]/g, '-')
    const ccSessionDir = path.join(claudeProjectsDir, slug)
    await fs.mkdir(ccSessionDir, { recursive: true })
    await fs.writeFile(
      path.join(ccSessionDir, 'cc-sess-1.jsonl'),
      [
        // Streaming partial + final with same message.id must deduplicate to max!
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

    const codexSessionsDir = path.join(codexHomeDir, 'sessions', '2026', '12', '25')
    await fs.mkdir(codexSessionsDir, { recursive: true })
    await fs.writeFile(
      path.join(codexSessionsDir, 'rollout-codex-sess-1.jsonl'),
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
        // Codex gross input_tokens = 3000 (includes 2000 cached_input_tokens) => uncached = 1000, cached = 2000, output = 150 => total = 3150!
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
    // Watermark check: second sync on unchanged files does zero work and adds 0
    const addedSecond = await ledger.syncExternalHarnessWorkers(workers, { claudeProjectsDir, codexHomeDir })
    expect(addedSecond).toBe(0)

    const summary = ledger.querySummary({ period: 'all', timezone: 'Asia/Shanghai' })
    // Claude Code: 500 + 80 + 2000 + 100 = 2680; Codex: 1000 + 150 + 2000 = 3150 => Total = 5830
    expect(summary.totals.total_tokens).toBe(5830)
    expect(summary.totals.input_tokens).toBe(1500)
    expect(summary.totals.cache_read_tokens).toBe(4000)
    expect(summary.totals.cache_creation_tokens).toBe(100)
    expect(summary.totals.output_tokens).toBe(230)
    expect(summary.totals.tool_call_count).toBe(2)
    // 100% worker tokens => commander persona when call_count >= 3, here call_count=2 with high cache hit => architect
    expect(['architect', 'commander']).toContain(summary.persona.archetype)
    expect(summary.persona.delegation_ratio).toBe(1)
  })
})
