import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { promises as fs } from 'node:fs'
import { ManagerSessionStore } from '../../src/manager/session-store.js'
import { DailyReflectionEvidence, type ReflectionEvidenceDeps } from '../../src/manager/daily-reflection-evidence.js'
import { DailyReflection, reflectionDigest } from '../../src/manager/daily-reflection.js'
import { importV2LegacyTasks } from '../../src/workers/legacy-importer.js'
import { LedgerStore } from '../../src/workers/harness/ledger-store.js'
import { WorkspaceManager } from '../../src/workers/harness/workspace-manager.js'
import { WorkerEventLog } from '../../src/workers/harness/worker-events.js'
import { readCompositeWorkerTrace } from '../../src/workers/trace/composite-reader.js'
import { TraceCursorStore } from '../../src/workers/trace/cursor-store.js'
import { NativeTraceCopyStore } from '../../src/workers/trace/native-copy.js'
import { WorkerTurnStore } from '../../src/workers/harness/worker-turn-store.js'
import { TraceStore } from '../../src/core/trace-store.js'
import type { ManagerKey } from '../../src/manager/types.js'
import type { DailyReflectionState, ReflectionRecord } from '../../src/manager/daily-reflection-types.js'
import type { ManagerEpisodeTrace } from '../../src/manager/trace-types.js'
import type { EngineMessage } from '../../src/engine/types.js'
import { listPage, readPage } from './reflection-fixture.js'

const window = { window_start: '2026-09-17T00:00:00.000Z', window_end: '2026-09-18T00:00:00.000Z' }
const activity = '2026-09-17T12:00:00.000Z'
const state = { ...window, run_id: 'run', episode_ids: ['daily'], analysis_worker_ids: [] } as unknown as DailyReflectionState
const dirs: string[] = []
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))) })

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'reflection-evidence-')); dirs.push(root)
  const managersDir = join(root, 'managers')
  const store = new ManagerSessionStore(managersDir)
  const traces = new Map<string, ManagerEpisodeTrace>()
  const workers: any[] = []
  const events = new Map<string, any[]>()
  const deps: ReflectionEvidenceDeps = {
    managersDir, store, turns: new WorkerTurnStore(join(root, 'workers')),
    ledger: { listAllWorkers: async () => workers.map(worker => ({ worker, managerKey: worker.manager_key })) } as any,
    harness: { readWorkerEvents: async id => events.get(id) ?? [] } as any,
    traces: {
      listTraceManagerKeys: () => [...new Set([...traces.values()].map(trace => trace.manager_key))],
      readManagerEpisode: async id => traces.get(id),
      readManagerEpisodes: async function* () { yield* traces.values() },
      whenIndexed: async () => {},
    },
    captureWorkerTrace: vi.fn(async () => ({ source: { seq: 1, incarnation_fingerprint: 'fingerprint', upper_bound: { native: 0, harness: 0, legacy: 0 } }, result: { events: [], next_cursor: 'next' } })),
    readWorkerTrace: vi.fn(async () => ({ events: [], next_cursor: 'next' })),
    redact: text => text.replaceAll('test-secret', '[REDACTED]'),
  }
  const addEpisode = async (id: string, key: string, content: string) => {
    const messages: EngineMessage[] = [{ id: `${id}-human`, role: 'user', content: `[人类消息]\n${content}`, timestamp: Date.parse(activity) }]
    await store.save({ key: key as ManagerKey, recent: messages, foldedCount: 0 })
    await store.appendEpisodeLog(key as ManagerKey, id, messages)
    traces.set(id, { trace_id: id, manager_key: key as ManagerKey, started_at: activity, ended_at: activity,
      status: 'failed', trigger: { type: 'human_message', summary: content }, spawned_worker_ids: [], spans: [] })
  }
  return { root, store, workers, events, traces, deps, addEpisode, provider: new DailyReflectionEvidence(deps) }
}

async function importLegacyWorker(f: Awaited<ReturnType<typeof fixture>>, status = 'completed', completedAt = '2026-07-05T14:15:00.000Z') {
  const adminDataDir = join(f.root, 'admin')
  const agentDataDir = join(f.root, 'agent')
  const traceDir = join(agentDataDir, 'traces')
  await fs.mkdir(adminDataDir, { recursive: true })
  await fs.mkdir(traceDir, { recursive: true })
  await fs.writeFile(join(adminDataDir, 'tasks.json'), JSON.stringify([{
    id: 'old-task', title: 'historical task', status, priority: 'normal',
    created_at: '2026-07-05T14:00:00.000Z',
    ...(status === 'completed' ? { completed_at: completedAt } : {}),
    source: { channel_id: 'chat', session_id: 'one', trigger_type: 'message' },
  }]))
  const ledger = new LedgerStore(join(agentDataDir, 'worker-ledgers'))
  await importV2LegacyTasks({ adminDataDir, agentDataDir, traceDir, ledger,
    workspaces: new WorkspaceManager(join(f.root, 'workspaces')), now: () => activity })
  const [{ worker }] = await ledger.listAllWorkers()
  f.workers.push(worker)
  f.events.set(worker.worker_id, await new WorkerEventLog(join(agentDataDir, 'workers', worker.worker_id)).readAll())
  return worker
}

describe('daily reflection persisted evidence', () => {
  it.each(['recovered', 'current_gap', 'changed', 'no_digest', 'no_trace', 'other_gap', 'throw'])(
    'revalidates stale global legacy diagnostics at the frozen bounds: %s', async scenario => {
      const f = await fixture()
      const events = [{ ts: activity, kind: 'lifecycle' as const, source: 'legacy' as const, summary: 'execution' }]
      const diagnostic = '637 malformed or unreadable legacy trace record(s)'
      const record: ReflectionRecord = { record_ref: 'legacy-ref', kind: 'worker', source_id: 'worker',
        activity_at: activity, summary: 'legacy execution', digest: scenario === 'no_digest' ? '' : reflectionDigest(JSON.stringify(events)),
        gaps: [diagnostic], source: { kind: 'worker', worker_id: 'worker', event_count: 0, turn_ids: [],
          traces: scenario === 'no_trace' ? [] : [{ seq: 1, incarnation_fingerprint: 'legacy', upper_bound: { native: 0, harness: 0, legacy: 1 } }],
          gaps: scenario === 'other_gap' ? [diagnostic, 'source unavailable'] : [diagnostic] } }
      vi.mocked(f.deps.readWorkerTrace).mockResolvedValue({
        events: scenario === 'changed' ? [{ ...events[0], summary: 'changed' }] : events,
        ...(scenario === 'current_gap' ? { unavailable_reason: '1 malformed or unreadable legacy trace record(s)' } : {}),
      })
      if (scenario === 'throw') vi.mocked(f.deps.readWorkerTrace).mockRejectedValue(new Error('read failed'))
      const detail = await f.provider.read(record, state)
      if (scenario === 'recovered' || scenario === 'other_gap' || scenario === 'no_digest') {
        expect(detail.gaps).toEqual(scenario === 'other_gap' ? ['source unavailable'] : [])
        if (scenario !== 'no_digest') expect(reflectionDigest(detail.content)).toBe(record.digest)
      } else {
        expect(detail.gaps).toContain(diagnostic)
        if (scenario === 'current_gap') expect(detail.gaps).toContain('1 malformed or unreadable legacy trace record(s)')
        if (scenario === 'throw') expect(detail.gaps).toContain('read failed')
      }
      expect(record.source.kind === 'worker' && record.source.gaps).toContain(diagnostic)
      if (scenario === 'no_digest') {
        const key = 'chat::daily' as ManagerKey
        const host = new DailyReflection({ key, store: f.store, now: () => activity,
          capture: async () => ({ records: [record], gaps: [] }), read: (item, window) => f.provider.read(item, window),
          analysisWorkers: vi.fn(), confirm: vi.fn() })
        await host.admit({ ...window, schedule_id: 'daily', trigger_id: 'trigger',
          target_session: { channel_id: 'admin-web', session_id: 'system-tasks', type: 'private' } }, 'daily')
        await listPage(host)
        expect(await readPage(host, record.record_ref)).toMatchObject({ content: JSON.stringify(events), gaps: [] })
        const saved = (await f.store.load(key)).dailyReflection!
        expect(saved.manifest!.records[0].digest).toBe(reflectionDigest(JSON.stringify(events)))
        expect(saved.manifest!.records[0].source).toEqual(record.source)
        expect(saved.read_records[record.record_ref]).toBe(true)
      }
    },
  )

  it.each(['pre_spawn', 'spawn', 'legacy', 'started', 'session', 'turn', 'other_seq'])('keeps trace requirements grounded in persisted spawn facts: %s', async scenario => {
    const f = await fixture()
    const workerId = 'failed-worker'
    f.workers.push({ worker_id: workerId, manager_key: 'chat::one', origin: {}, updated_at: activity,
      task: { title: 'failed attempt' }, incarnations: [{ seq: 1, incarnation_id: 'inc-1', impl: 'builtin',
        state: 'exited', ended_reason: 'failed', session_ref: scenario === 'session' ? 'native-session' : '',
        started_at: activity, ended_at: activity }] })
    const failure = { worker_id: workerId, seq: scenario === 'other_seq' ? 2 : 1, kind: 'exited', ts: activity,
      detail: { reason: 'spawn_failed', message: 'credential preparation failed test-secret',
        ...(scenario === 'legacy' ? {} : { spawn_phase: scenario === 'spawn' ? 'spawn' : 'pre_spawn' }) } }
    f.events.set(workerId, [failure, ...(scenario === 'started'
      ? [{ worker_id: workerId, seq: 1, kind: 'lifecycle_changed', ts: activity, detail: { change: 'spawned' } }] : [])])
    if (scenario === 'turn') vi.spyOn(f.deps.turns, 'list').mockResolvedValueOnce([
      { seq: 1, completed_at: activity, turn_id: 'turn-1' } as any,
    ])
    vi.mocked(f.deps.captureWorkerTrace).mockRejectedValue(new Error('no native session'))
    const manifest = await f.provider.capture(state)
    expect(manifest.records).toHaveLength(1)
    const record = manifest.records[0]
    if (scenario === 'pre_spawn') {
      expect(f.deps.captureWorkerTrace).not.toHaveBeenCalled()
      expect(record.gaps).toEqual([])
      expect(record.summary).toContain('credential preparation failed [REDACTED]')
      f.events.get(workerId)!.push({ ...failure, detail: { message: 'later event' } })
      const detail = await f.provider.read(record, state)
      expect(detail.gaps).toEqual([])
      expect(detail.content).toContain('credential preparation failed [REDACTED]')
      expect(detail.content).not.toContain('later event')
      expect(reflectionDigest(detail.content)).toBe(record.digest)
    } else {
      expect(f.deps.captureWorkerTrace).toHaveBeenCalledWith(workerId, 1)
      expect(record.gaps).toContain(`worker_trace_unavailable:${workerId}:1`)
    }
  })

  it('preserves direct archived inputs and enforces bounded 300-record manifest selection', async () => {
    const f = await fixture()
    const traces = new TraceStore(20, join(f.root, 'traces'))
    {
      for (let i = 0; i < 1002; i++) {
        traces.startManagerEpisode(`archived-${i}`, 'chat::one' as ManagerKey, { type: 'human_message', summary: 'archive fixture' })
        traces.finishManagerEpisode(`archived-${i}`, { status: 'completed' })
      }
      const timestamp = Date.now()
      await f.store.save({ key: 'chat::one' as ManagerKey, recent: [], foldedCount: 0 })
      const archiveState = { ...state, window_start: new Date(timestamp - 60_000).toISOString(), window_end: new Date(timestamp + 60_000).toISOString() }
      await f.store.appendEpisodeLog('chat::one' as ManagerKey, 'archived-0', [
        { id: 'human', role: 'user', content: '[人类消息]\narchived input', timestamp },
      ])
      expect(traces.getManagerEpisode('archived-0')).toBeUndefined()
      const provider = new DailyReflectionEvidence({ ...f.deps, traces })
      const manifest = await provider.capture(archiveState)
      expect(manifest.records).toHaveLength(300)
      expect(manifest.truncated_count).toBe(702)
      const record = manifest.records.find(item => item.source_id === 'archived-0')!
      expect(record).toBeDefined()
      expect(record.gaps).toEqual([])
      expect((await provider.read(record, archiveState)).content).toContain('archived input')
      const gapped = manifest.records.find(item => item.source_id !== 'archived-0')!
      expect(gapped.gaps).toEqual(['manager_history_unavailable'])
      expect(traces.getManagerEpisode('archived-0')).toBeUndefined()
    }
  })

  it('retries detail I/O at frozen history bytes without including later messages', async () => {
    const f = await fixture()
    await f.addEpisode('first', 'chat::one', 'frozen history')
    const actualOpen = fs.open
    const open = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      if (String(args[0]).endsWith('/episodes/first.jsonl')) throw new Error('temporary I/O')
      return actualOpen(...args)
    })
    let manifest
    try { manifest = await f.provider.capture(state) } finally { open.mockRestore() }
    expect(manifest.gaps).toEqual([])
    const record = manifest.records.find(item => item.source_id === 'first')!
    expect(record.digest).toBe('')
    expect(record.gaps).toEqual(['temporary I/O'])
    await f.store.appendEpisodeLog('chat::one' as ManagerKey, 'first', [
      { id: 'late', role: 'user', content: '[人类消息]\nlate append', timestamp: Date.parse(activity) },
    ])
    const recovered = await f.provider.read(record, state)
    expect(recovered.gaps).toEqual([])
    expect(recovered.content).toContain('frozen history')
    expect(recovered.content).not.toContain('late append')
  })

  it('includes two sessions and an old task that failed in this window, excludes reflection analysis', async () => {
    const f = await fixture()
    await f.addEpisode('first', 'chat::one', '这个结果错了 test-secret')
    await f.addEpisode('second', 'chat::two', 'success')
    f.workers.push({ worker_id: 'old-worker', manager_key: 'chat::two', origin: {}, incarnations: [],
      task: { title: 'created last month', created_at: '2026-08-01T00:00:00.000Z' }, updated_at: activity })
    f.workers.push({ ...f.workers[0], worker_id: 'analysis', origin: { spawned_by_episode: 'daily' } })
    f.events.set('old-worker', [{ kind: 'error', ts: activity, detail: { message: 'failed test-secret' } }])
    const manifest = await f.provider.capture(state)
    expect(manifest.records.map(record => record.source_id).sort()).toEqual(['first', 'old-worker', 'second'])
    const worker = manifest.records.find(record => record.source_id === 'old-worker')!
    expect(worker.summary).toContain('failed [REDACTED]')
    expect((await f.provider.read(worker, state)).content).toContain('failed [REDACTED]')
    expect(JSON.stringify(manifest)).not.toContain('test-secret')
    const first = manifest.records.find(record => record.source_id === 'first')!
    expect((await f.provider.read(first, state)).content).toContain('这个结果错了')
  })

  it('runtime retry diagnostics remain in trace evidence without crowding out real error summaries', async () => {
    const f = await fixture()
    f.workers.push({ worker_id: 'worker', manager_key: 'chat::one', origin: {}, updated_at: activity,
      task: { title: 'worker task' }, incarnations: [{ seq: 1, incarnation_id: 'inc', impl: 'builtin',
        state: 'running', session_ref: 'session', started_at: activity }] })
    const events = [{ ts: activity, kind: 'error' as const, summary: 'real tool failure' },
      ...Array.from({ length: 4 }, (_, attempt) => ({ ts: activity, kind: 'error' as const,
        summary: `transient retry ${attempt}`, detail: { kind: 'worker_runtime', version: 1, event: 'request_failed',
          runtime: { incarnation_id: 'inc', as_of: activity, phase: 'preparing' } },
      }))]
    vi.mocked(f.deps.captureWorkerTrace).mockResolvedValue({
      source: { seq: 1, incarnation_fingerprint: 'fingerprint', upper_bound: { native: 5, harness: 0, legacy: 0 } },
      result: { events },
    })
    vi.mocked(f.deps.readWorkerTrace).mockResolvedValue({ events })
    const manifest = await f.provider.capture(state)
    expect(manifest.records).toHaveLength(1)
    expect(manifest.records[0].summary).toContain('error: real tool failure')
    expect(manifest.records[0].summary).not.toContain('transient retry')
    expect((await f.provider.read(manifest.records[0], state)).content).toContain('transient retry 3')
  })

  it('excludes a completed historical task whose only current activity is the real v2 migration', async () => {
    const f = await fixture()
    const worker = await importLegacyWorker(f)
    expect(worker.updated_at).toBe(activity)
    expect(f.events.get(worker.worker_id)).toMatchObject([{ kind: 'legacy_imported', ts: activity }])
    expect(await f.provider.capture(state)).toEqual({ records: [], gaps: [] })
    expect(f.deps.captureWorkerTrace).not.toHaveBeenCalled()
  })

  it('labels an old frozen migration-only entry without changing its directory or marking it reviewed', async () => {
    const f = await fixture()
    const worker = await importLegacyWorker(f)
    const original = JSON.stringify(f.events.get(worker.worker_id))
    const record: ReflectionRecord = { record_ref: 'old-ref', kind: 'worker', source_id: worker.worker_id,
      activity_at: activity, summary: 'historical task; turns=0; recorded_llm_calls_by_seq=unknown',
      digest: reflectionDigest(original), gaps: ['frozen_evidence_changed'],
      source: { kind: 'worker', worker_id: worker.worker_id, traces: [], turn_ids: [], event_count: 1, gaps: [] } }
    const key = 'admin-web::system-tasks' as ManagerKey
    const confirm = vi.fn()
    const capture = vi.fn()
    const host = new DailyReflection({ key, store: f.store, now: () => activity, capture,
      read: (item, current) => f.provider.read(item, current), analysisWorkers: async () => [], confirm })
    await host.admit({ ...window, schedule_id: 'daily', trigger_id: 'trigger',
      target_session: { channel_id: 'admin-web', session_id: 'system-tasks', type: 'private' } }, 'daily')
    await f.store.updateDailyReflection(key, current => ({ ...current!, manifest: { records: [record], gaps: [] } }))
    const before = (await f.store.load(key)).dailyReflection!
    f.events.get(worker.worker_id)!.push({ kind: 'error', ts: activity, detail: { message: 'later appended event' } })

    const page = await listPage(host)
    expect(page.records[0].summary).toContain('仅有迁移审计')
    expect(page.records[0].summary).not.toContain('historical task')
    expect(page.records[0].record_ref).toBe(record.record_ref)
    expect(page.progress.directory_total).toBe(1)
    expect((await f.store.load(key)).dailyReflection?.read_records).toEqual({})
    expect((await f.store.load(key)).dailyReflection?.manifest).toEqual(before.manifest)

    const detail = await readPage(host, record.record_ref) as { content: string; gaps: string[] }
    expect(detail).toMatchObject({ content: original, gaps: [] })
    expect(detail.content).not.toContain('later appended event')
    const after = (await f.store.load(key)).dailyReflection!
    expect(after.run_id).toBe(before.run_id)
    expect(after.window_start).toBe(before.window_start)
    expect(after.window_end).toBe(before.window_end)
    expect(after.manifest?.records[0]).toEqual({ ...record, gaps: [] })
    expect(after.read_records[record.record_ref]).toBe(true)
    expect(capture).not.toHaveBeenCalled()
    expect(confirm).not.toHaveBeenCalled()
  })

  it.each(['unchanged', 'changed', 'no_digest', 'truncated', 'gap'])(
    'checks the original digest when reading pre-filter raw and composite migration events: %s', async scenario => {
      const f = await fixture()
      const worker = await importLegacyWorker(f, 'executing')
      const raw = f.events.get(worker.worker_id)![0]
      const composite = { ts: activity, kind: 'lifecycle' as const, source: 'harness' as const, summary: 'legacy_imported' }
      const execution = { ts: activity, kind: 'error' as const, source: 'legacy' as const, summary: 'failed test-secret' }
      const original = f.deps.redact(JSON.stringify([raw, composite, execution]))
      const record: ReflectionRecord = { record_ref: 'old-ref', kind: 'worker', source_id: worker.worker_id,
        activity_at: activity, summary: 'legacy execution', gaps: [],
        digest: scenario === 'no_digest' ? '' : reflectionDigest(original),
        source: { kind: 'worker', worker_id: worker.worker_id, event_count: scenario === 'truncated' ? 2 : 1,
          turn_ids: [], traces: [{ seq: 1, incarnation_fingerprint: 'legacy', upper_bound: { native: 0, harness: 1, legacy: 1 } }],
          gaps: scenario === 'gap' ? ['source unavailable'] : [] } }
      vi.mocked(f.deps.readWorkerTrace).mockResolvedValue({ events: [composite,
        scenario === 'changed' ? { ...execution, summary: 'different execution' } : execution] })

      const detail = await f.provider.read(record, state)
      expect(detail.content).not.toContain('test-secret')
      if (scenario === 'changed' || scenario === 'no_digest') {
        expect(detail.content).not.toContain('legacy_imported')
        expect(reflectionDigest(detail.content)).not.toBe(record.digest)
      } else {
        expect(detail.content).toBe(original)
        expect(reflectionDigest(detail.content)).toBe(record.digest)
      }
      expect(detail.gaps).toEqual(scenario === 'truncated' ? ['worker_events_truncated']
        : scenario === 'gap' ? ['source unavailable'] : [])
    },
  )

  it('does not reintroduce migration-only activity through the composite harness trace', async () => {
    const f = await fixture()
    const worker = await importLegacyWorker(f, 'executing')
    expect(worker.incarnations[0].ended_at).toBe(activity)
    const cursorStore = new TraceCursorStore(join(f.root, 'cursors'))
    let result
    try {
      result = await readCompositeWorkerTrace({
        ledger: { findWorker: async () => ({ worker, managerKey: worker.manager_key }) } as LedgerStore,
        harness: f.deps.harness, adapters: new Map(), cursorStore,
        nativeCopy: new NativeTraceCopyStore(join(f.root, 'native-copy')),
        redact: f.deps.redact, legacyTraceDir: join(f.root, 'agent', 'traces'),
      }, { worker_id: worker.worker_id, seq: 1 })
    } finally { await cursorStore.flush() }
    expect(result.events).toMatchObject([{ ts: activity, kind: 'lifecycle', source: 'harness', summary: 'legacy_imported' }])
    vi.mocked(f.deps.captureWorkerTrace).mockResolvedValueOnce({
      source: { seq: 1, incarnation_fingerprint: 'legacy', upper_bound: { native: 0, harness: 1, legacy: 0 } }, result,
    })
    expect(await f.provider.capture(state)).toEqual({ records: [], gaps: [] })
    expect(f.deps.captureWorkerTrace).toHaveBeenCalledWith(worker.worker_id, 1)
  })

  it('preserves real legacy execution in the window and uses its time instead of migration time', async () => {
    const f = await fixture()
    const worker = await importLegacyWorker(f, 'executing')
    const executedAt = '2026-09-17T10:00:00.000Z'
    const events = [
      { ts: executedAt, kind: 'error' as const, source: 'legacy' as const, summary: 'historical execution failed' },
      { ts: activity, kind: 'lifecycle' as const, source: 'harness' as const, summary: 'legacy_imported' },
    ]
    vi.mocked(f.deps.captureWorkerTrace).mockResolvedValueOnce({
      source: { seq: 1, incarnation_fingerprint: 'legacy', upper_bound: { native: 0, harness: 1, legacy: 1 } }, result: { events },
    })
    vi.mocked(f.deps.readWorkerTrace).mockResolvedValue({ events })
    const manifest = await f.provider.capture(state)
    expect(manifest.records).toHaveLength(1)
    const record = manifest.records[0]
    expect(record).toMatchObject({ source_id: worker.worker_id, activity_at: executedAt, gaps: [] })
    const evidence = await f.provider.read(record, state)
    expect(evidence.content).toContain('historical execution failed')
    expect(evidence.content).not.toContain('legacy_imported')
    expect(record.digest).toBe(reflectionDigest(evidence.content))
  })

  it.each([window.window_start, '2026-09-17T10:00:00.000Z'])(
    'preserves a real legacy completion at %s when execution details are unavailable', async completedAt => {
      const f = await fixture()
      const worker = await importLegacyWorker(f, 'completed', completedAt)
      vi.mocked(f.deps.captureWorkerTrace).mockRejectedValueOnce(new Error('legacy trace unavailable'))
      const manifest = await f.provider.capture(state)
      expect(manifest.records).toHaveLength(1)
      expect(manifest.records[0]).toMatchObject({ source_id: worker.worker_id, activity_at: completedAt,
        gaps: [`worker_trace_unavailable:${worker.worker_id}:1`] })
    },
  )

  it('preserves real input sent to an imported worker, including at the migration timestamp', async () => {
    const f = await fixture()
    const worker = await importLegacyWorker(f)
    f.events.get(worker.worker_id)!.push({ kind: 'input_sent', ts: activity, detail: { delivery_id: 'new-input' } })
    const manifest = await f.provider.capture(state)
    expect(manifest.records).toHaveLength(1)
    expect(manifest.records[0]).toMatchObject({ source_id: worker.worker_id, activity_at: activity })
    const evidence = await f.provider.read(manifest.records[0], state)
    expect(evidence.content).toContain('new-input')
    expect(evidence.content).not.toContain('legacy_imported')
  })

  it('preserves the update fallback after a migrated worker has subsequently changed', async () => {
    const f = await fixture()
    const worker = await importLegacyWorker(f)
    worker.updated_at = '2026-09-17T13:00:00.000Z'
    const manifest = await f.provider.capture(state)
    expect(manifest.records).toHaveLength(1)
    expect(manifest.records[0]).toMatchObject({ source_id: worker.worker_id, activity_at: worker.updated_at })
  })

  it('frozen Manager history ignores appended messages and never emits raw reasoning', async () => {
    const f = await fixture()
    await f.addEpisode('first', 'chat::one', 'first')
    await f.store.appendEpisodeLog('chat::one' as ManagerKey, 'first', [{ id: 'reasoning', role: 'assistant', timestamp: Date.parse(activity),
      stopReason: 'end_turn', content: [{ type: 'raw_reasoning', data: { private: 'never expose' } }, { type: 'text', text: 'visible answer' }] }])
    const manifest = await f.provider.capture(state)
    const record = manifest.records[0]
    await f.store.appendEpisodeLog('chat::one' as ManagerKey, 'first', [{ id: 'late', role: 'user', timestamp: Date.parse(activity), content: 'late append' }])
    const evidence = await f.provider.read(record, state)
    expect(evidence.content).toContain('visible answer')
    expect(evidence.content).not.toMatch(/never expose|late append|raw_reasoning/)
    expect(reflectionDigest(evidence.content)).toBe(record.digest)
  })

  it('persistent human inputs without an episode remain visible, later removal is a gap', async () => {
    const f = await fixture()
    const key = 'chat::unhandled' as ManagerKey
    await f.store.save({ key, foldedCount: 0, recent: [{ id: 'human', role: 'user', timestamp: Date.parse(activity), content: '[人类消息]\n尚未处理的负面反馈' }] })
    const manifest = await f.provider.capture(state)
    expect(manifest.records).toHaveLength(1)
    expect(manifest.records[0].kind).toBe('human_input')
    await f.store.save({ key, foldedCount: 1, recent: [] })
    expect((await f.provider.read(manifest.records[0], state)).gaps).toEqual(['human_input_unavailable:human'])
  })

  it('expired trace/history and unavailable native collection are explicit gaps', async () => {
    const f = await fixture()
    await f.addEpisode('expired', 'chat::one', 'history')
    f.traces.delete('expired')
    f.workers.push({ worker_id: 'worker', manager_key: 'chat::one', origin: {}, incarnations: [{ seq: 1 }], task: { title: 'job' }, updated_at: activity })
    vi.mocked(f.deps.captureWorkerTrace).mockRejectedValueOnce(new Error('native unavailable'))
    const manifest = await f.provider.capture(state)
    expect(manifest.records.find(record => record.source_id === 'expired')?.gaps).toContain('manager_trace_unavailable')
    const worker = manifest.records.find(record => record.source_id === 'worker')!
    expect((await f.provider.read(worker, state)).gaps).toContain('worker_trace_unavailable:worker:1')
  })

  it('does not turn unavailable incarnations wholly outside the period into current evidence gaps', async () => {
    const f = await fixture()
    f.workers.push({ worker_id: 'continued', manager_key: 'chat::one', origin: {}, task: { title: 'continued task' }, updated_at: activity,
      incarnations: [
        { seq: 1, state: 'exited', started_at: '2026-08-01T00:00:00.000Z', ended_at: '2026-08-02T00:00:00.000Z' },
        { seq: 2, state: 'running', started_at: activity },
        { seq: 3, state: 'running', started_at: window.window_end },
      ] })
    vi.mocked(f.deps.captureWorkerTrace).mockImplementation(async (_id, seq) => {
      if (seq !== 2) throw new Error('outside period trace unavailable')
      return { source: { seq, incarnation_fingerprint: 'same', upper_bound: { harness: 0, native: 0, legacy: 0 } }, result: { events: [] } }
    })
    const manifest = await f.provider.capture(state)
    expect(manifest.records).toHaveLength(1)
    expect(manifest.records[0].gaps).toEqual([])
    expect(vi.mocked(f.deps.captureWorkerTrace).mock.calls).toEqual([['continued', 2]])
  })

  it('filters silent background wakes and retains high-signal episodes plus all active workers (#1A)', async () => {
    const f = await fixture()
    const key = 'chat::group' as ManagerKey
    const bystanderMsg: EngineMessage = { id: 'm-bystander', role: 'user', content: '[补齐:群聊注意力放行期间累积的人类消息]\n闲聊', timestamp: Date.parse(activity) }
    const mentionMsg: EngineMessage = { id: 'm-mention', role: 'user', content: '[补齐:群聊注意力放行期间累积的人类消息]\n@crab 帮忙看看', timestamp: Date.parse(activity) + 1 }
    await f.store.save({ key, recent: [bystanderMsg, mentionMsg], foldedCount: 0 })
    await f.store.appendEpisodeLog(key, 'ep-bystander', [bystanderMsg])
    await f.store.appendEpisodeLog(key, 'ep-mention', [mentionMsg])

    const addCompletedLog = async (id: string, text = '[系统]\nroutine') => {
      const msg: EngineMessage = { id: `${id}-m`, role: 'assistant', timestamp: Date.parse(activity), stopReason: 'end_turn', content: [{ type: 'text', text }] }
      await f.store.appendEpisodeLog(key, id, [msg])
    }
    await addCompletedLog('ep-silent-schedule')
    await addCompletedLog('ep-silent-system')
    await addCompletedLog('ep-silent-worker-evt')
    await addCompletedLog('ep-reply-only')
    await addCompletedLog('ep-stop-worker')
    await addCompletedLog('ep-ui-respond')
    await addCompletedLog('ep-resolve-turn')
    await addCompletedLog('ep-tool-err')

    f.traces.set('ep-silent-schedule', { trace_id: 'ep-silent-schedule', manager_key: key, started_at: activity, ended_at: activity, status: 'completed', trigger: { type: 'schedule', summary: '巡检' }, spawned_worker_ids: [], spans: [] })
    f.traces.set('ep-silent-system', { trace_id: 'ep-silent-system', manager_key: key, started_at: activity, ended_at: activity, status: 'completed', trigger: { type: 'system', summary: '空闲自省' }, spawned_worker_ids: [], spans: [] })
    f.traces.set('ep-silent-worker-evt', { trace_id: 'ep-silent-worker-evt', manager_key: key, started_at: activity, ended_at: activity, status: 'completed', trigger: { type: 'worker_event', summary: 'worker exited' }, spawned_worker_ids: [], spans: [] })
    f.traces.set('ep-bystander', { trace_id: 'ep-bystander', manager_key: key, started_at: activity, ended_at: activity, status: 'completed', trigger: { type: 'attention_flush', summary: '闲聊' }, spawned_worker_ids: [], spans: [], human_inputs: { coverage: 'complete', items: [{ platform_message_id: 'pm-b', platform_timestamp: activity, preview: '闲聊', requires_reply: false } as any] } })
    f.traces.set('ep-mention', { trace_id: 'ep-mention', manager_key: key, started_at: activity, ended_at: activity, status: 'completed', trigger: { type: 'attention_flush', summary: '@crab 帮忙看看' }, spawned_worker_ids: [], spans: [], human_inputs: { coverage: 'complete', items: [{ platform_message_id: 'pm-m', platform_timestamp: activity, preview: '@crab 帮忙看看', requires_reply: true } as any] } })
    f.traces.set('ep-reply-only', { trace_id: 'ep-reply-only', manager_key: key, started_at: activity, ended_at: activity, status: 'completed', trigger: { type: 'worker_event', summary: 'worker done' }, spawned_worker_ids: [], spans: [{ span_id: 's1', type: 'tool_call', started_at: activity, ended_at: activity, status: 'completed', details: { name: 'send_message', input_summary: '{"content":"ok"}' } }] })
    f.traces.set('ep-stop-worker', { trace_id: 'ep-stop-worker', manager_key: key, started_at: activity, ended_at: activity, status: 'completed', trigger: { type: 'worker_event', summary: 'stop stuck worker' }, spawned_worker_ids: [], spans: [{ span_id: 's3', type: 'tool_call', started_at: activity, ended_at: activity, status: 'completed', details: { name: 'request_worker_stop', input_summary: '{"worker_id":"w-1"}' } }] })
    f.traces.set('ep-ui-respond', { trace_id: 'ep-ui-respond', manager_key: key, started_at: activity, ended_at: activity, status: 'completed', trigger: { type: 'worker_event', summary: 'interaction required' }, spawned_worker_ids: [], spans: [{ span_id: 's4', type: 'tool_call', started_at: activity, ended_at: activity, status: 'completed', details: { name: 'respond_to_worker_ui', input_summary: '{"worker_id":"w-1","snapshot_id":"snap-1","action_id":"approve"}' } }] })
    f.traces.set('ep-resolve-turn', { trace_id: 'ep-resolve-turn', manager_key: key, started_at: activity, ended_at: activity, status: 'completed', trigger: { type: 'worker_event', summary: 'resolve turn' }, spawned_worker_ids: [], spans: [{ span_id: 's5', type: 'tool_call', started_at: activity, ended_at: activity, status: 'completed', details: { name: 'resolve_worker_turn', input_summary: '{"worker_id":"w-1","turn_id":"t-1","resolution":"suppressed","reason":"duplicate"}' } }] })
    f.traces.set('ep-tool-err', { trace_id: 'ep-tool-err', manager_key: key, started_at: activity, ended_at: activity, status: 'completed', trigger: { type: 'schedule', summary: 'cron' }, spawned_worker_ids: [], spans: [{ span_id: 's2', type: 'tool_call', started_at: activity, ended_at: activity, status: 'completed', details: { name: 'list_tasks', is_error: true } }] })
    f.workers.push({ worker_id: 'w-clean-completed', manager_key: key, origin: {}, incarnations: [], task: { title: 'clean delivery wrong package', status: 'closed', created_at: activity }, updated_at: activity })
    f.events.set('w-clean-completed', [{ ts: activity, kind: 'turn_completed', seq: 1 }])

    const manifest = await f.provider.capture(state)
    expect(manifest.filtered_count).toBe(4)
    expect(manifest.records.map((record) => record.source_id).sort()).toEqual([
      'ep-mention',
      'ep-reply-only',
      'ep-resolve-turn',
      'ep-stop-worker',
      'ep-tool-err',
      'ep-ui-respond',
      'w-clean-completed',
    ])
    expect(manifest.records.find((record) => record.source_id === 'ep-stop-worker')?.signal_bucket).toBe('other')
    expect(manifest.records.find((record) => record.source_id === 'ep-ui-respond')?.signal_bucket).toBe('other')
    expect(manifest.records.find((record) => record.source_id === 'ep-resolve-turn')?.signal_bucket).toBe('other')
  })

  it('guarantees 100/100/100 buckets and 1->2->3 backfill so error storms do not starve human feedback (#3A)', async () => {
    const f = await fixture()
    const key = 'chat::storm' as ManagerKey
    const baseMs = Date.parse('2026-09-17T01:00:00.000Z')
    const msgs: EngineMessage[] = []
    await f.store.save({ key, recent: msgs, foldedCount: 0 })

    // 400 failed cron episodes
    for (let i = 0; i < 400; i++) {
      const id = `err-${String(i).padStart(3, '0')}`
      const ts = new Date(baseMs + i * 1000).toISOString()
      const msg: EngineMessage = { id: `${id}-m`, role: 'assistant', timestamp: Date.parse(ts), stopReason: 'end_turn', content: [{ type: 'text', text: 'err' }] }
      await f.store.appendEpisodeLog(key, id, [msg])
      f.traces.set(id, { trace_id: id, manager_key: key, started_at: ts, ended_at: ts, status: 'failed', trigger: { type: 'schedule', summary: 'err' }, spawned_worker_ids: [], spans: [] })
    }
    // 120 human episodes
    for (let i = 0; i < 120; i++) {
      const id = `hum-${String(i).padStart(3, '0')}`
      const ts = new Date(baseMs + i * 1000).toISOString()
      const msg: EngineMessage = { id: `${id}-m`, role: 'user', content: `[人类消息]\n反馈 ${i}`, timestamp: Date.parse(ts) }
      await f.store.appendEpisodeLog(key, id, [msg])
      f.traces.set(id, { trace_id: id, manager_key: key, started_at: ts, ended_at: ts, status: 'completed', trigger: { type: 'human_message', summary: `反馈 ${i}` }, spawned_worker_ids: [], spans: [] })
    }
    // 80 clean active workers
    for (let i = 0; i < 80; i++) {
      const id = `w-${String(i).padStart(3, '0')}`
      const ts = new Date(baseMs + i * 1000).toISOString()
      f.workers.push({ worker_id: id, manager_key: key, origin: {}, incarnations: [], task: { title: id, status: 'closed', created_at: ts }, updated_at: ts })
      f.events.set(id, [{ ts, kind: 'turn_completed', seq: 1 }])
    }

    const manifest = await f.provider.capture(state)
    expect(manifest.records).toHaveLength(300)
    expect(manifest.truncated_count).toBe(300)
    const errKept = manifest.records.filter((r) => r.source_id.startsWith('err-')).map((r) => r.source_id)
    const humKept = manifest.records.filter((r) => r.source_id.startsWith('hum-')).map((r) => r.source_id)
    const workerKept = manifest.records.filter((r) => r.source_id.startsWith('w-')).map((r) => r.source_id)
    expect(errKept).toHaveLength(120)
    expect(humKept).toHaveLength(100)
    expect(workerKept).toHaveLength(80)
    expect(humKept[0]).toBe('hum-020')
    expect(humKept.at(-1)).toBe('hum-119')
    expect(errKept[0]).toBe('err-280')
    expect(errKept.at(-1)).toBe('err-399')
  })

  it('ordinary absence is an empty directory, while out-of-window evidence is excluded', async () => {
    const f = await fixture()
    expect(await f.provider.capture(state)).toEqual({ records: [], gaps: [] })
    f.workers.push({ worker_id: 'later', manager_key: 'chat::one', origin: {}, incarnations: [], task: { title: 'later' }, updated_at: window.window_end })
    f.events.set('later', [{ kind: 'error', ts: window.window_end }])
    expect((await f.provider.capture(state)).records).toEqual([])
  })
})


it('excludes personal and unverifiable Worker bodies from automatic reflection evidence', async () => {
  const f = await fixture()
  const worker = await importLegacyWorker(f)
  const read = vi.spyOn(f.deps.harness, 'readWorkerEvents')
  worker.origin.request = { schema_version: 1, request_id: 'private', source_sha256: 'hash', execution_scope: 'request' }
  f.events.set(worker.worker_id, [{ ts: activity, kind: 'turn_completed', worker_id: worker.worker_id, seq: 1, detail: { summary: 'PRIVATE_BODY' } }])
  expect((await f.provider.capture(state)).records).toEqual([])
  expect(read).not.toHaveBeenCalled()
  delete worker.origin.request
  f.deps.canReadWorker = async () => false
  expect((await f.provider.capture(state)).records).toEqual([])
  expect(read).not.toHaveBeenCalled()
})
