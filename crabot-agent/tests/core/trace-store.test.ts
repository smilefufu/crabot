import { describe, it, expect, vi } from 'vitest'
import { constants as bufferConstants } from 'node:buffer'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { TraceStore, forEachJsonlLineSync, forEachJsonlLineAsync } from '../../src/core/trace-store'
import { TraceLog } from '../../src/core/trace-log'

describe('TraceStore', () => {
  describe('startTrace with related_task_id', () => {
    it('accepts related_task_id in params', () => {
      const store = new TraceStore(10)
      const trace = store.startTrace({
        module_id: 'agent-1',
        trigger: { type: 'task', summary: 'execute task' },
        related_task_id: 'task-456',
      })
      expect(trace.related_task_id).toBe('task-456')
    })

    it('defaults related_task_id to undefined', () => {
      const store = new TraceStore(10)
      const trace = store.startTrace({
        module_id: 'agent-1',
        trigger: { type: 'message', summary: 'msg' },
      })
      expect(trace.related_task_id).toBeUndefined()
    })
  })

  describe('updateTrace', () => {
    it('updates related_task_id on an existing trace', () => {
      const store = new TraceStore(10)
      const trace = store.startTrace({
        module_id: 'agent-1',
        trigger: { type: 'message', summary: 'test msg' },
      })
      expect(trace.related_task_id).toBeUndefined()

      store.updateTrace(trace.trace_id, { related_task_id: 'task-123' })

      const updated = store.getTrace(trace.trace_id)
      expect(updated?.related_task_id).toBe('task-123')
    })

    it('does nothing for non-existent trace', () => {
      const store = new TraceStore(10)
      // Should not throw
      store.updateTrace('non-existent', { related_task_id: 'task-123' })
    })
  })

  describe('in-flight trace persistence (survives SIGKILL)', () => {
    function makeTempDir(): string {
      return fs.mkdtempSync(path.join(os.tmpdir(), 'trace-store-flush-'))
    }

    it('keeps every span in the trace log and never touches a legacy running file', () => {
      const dir = makeTempDir()
      try {
        const legacyPath = path.join(dir, 'traces-running.jsonl')
        fs.writeFileSync(legacyPath, '{"legacy":true}\n')
        const before = fs.readFileSync(legacyPath, 'utf8')
        const store = new TraceStore(10, dir, 'traces-running-v3.jsonl')
        const trace = store.startTrace({ module_id: 'agent-1', trigger: { type: 'task', summary: 'new' } })
        store.startSpan(trace.trace_id, { type: 'llm_call', details: { iteration: 1 } })
        const logFile = path.join(dir, 'traces-v4', trace.started_at.slice(0, 10), trace.trace_id + '.jsonl')
        expect(fs.readFileSync(logFile, 'utf8')).toContain('span_upsert')
        expect(fs.existsSync(path.join(dir, 'traces-running-v3.jsonl'))).toBe(false)
        expect(fs.readFileSync(legacyPath, 'utf8')).toBe(before)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    })

    it('uses a v3 archive prefix while keeping legacy archives readable and outside retention writes', () => {
      const dir = makeTempDir()
      try {
        const legacyPath = path.join(dir, 'traces-2020-01-01.jsonl')
        const oldV3Path = path.join(dir, 'traces-v3-2020-01-01.jsonl')
        const legacyTrace = {
          trace_id: 'legacy-trace',
          module_id: 'legacy-agent',
          trigger: { type: 'task', summary: 'legacy' },
          started_at: '2020-01-01T00:00:00.000Z',
          status: 'completed',
          spans: [],
        }
        const oldV3Trace = { ...legacyTrace, trace_id: 'old-v3-trace', module_id: 'v3-agent' }
        fs.writeFileSync(legacyPath, `${JSON.stringify(legacyTrace)}\n`)
        fs.writeFileSync(oldV3Path, `${JSON.stringify(oldV3Trace)}\n`)
        const legacyBefore = fs.readFileSync(legacyPath)

        const store = new TraceStore(
          10,
          dir,
          'traces-running-v3.jsonl',
          'traces-v3-',
          ['traces-', 'traces-v3-'],
        )
        expect(store.searchTraces({}).traces.map((trace) => trace.trace_id)).toEqual(
          expect.arrayContaining(['legacy-trace', 'old-v3-trace']),
        )

        const trace = store.startTrace({ module_id: 'v3-agent', trigger: { type: 'task', summary: 'new' } })
        store.endTrace(trace.trace_id, 'completed')
        expect(fs.existsSync(path.join(dir, 'traces-v4', trace.started_at.slice(0, 10), trace.trace_id + '.jsonl'))).toBe(true)
        expect(fs.readFileSync(legacyPath)).toEqual(legacyBefore)

        store.cleanupOldTraces(1, false)
        expect(fs.existsSync(oldV3Path)).toBe(false)
        expect(fs.readFileSync(legacyPath)).toEqual(legacyBefore)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    })

    it('flushed in-flight trace is visible after store recreation (simulates SIGKILL + restart)', () => {
      const dir = makeTempDir()
      try {
        const store1 = new TraceStore(10, dir)
        const trace = store1.startTrace({
          module_id: 'agent-1',
          trigger: { type: 'task', summary: 'long-running task' },
          related_task_id: 'task-victim',
        })
        // 模拟一个跑了几轮 turn 的 trace（in-flight，未 endTrace）
        store1.startSpan(trace.trace_id, { type: 'llm_call', details: { iteration: 1 } })
        // 触发 flush（私有方法用 any 绕过）

        // 不调 endTrace —— 模拟 SIGKILL
        // 新进程启动，新 store 从同一 dir 加载
        const store2 = new TraceStore(10, dir)
        const result = store2.searchTraces({ task_id: 'task-victim' })
        expect(result.traces.length).toBe(1)
        expect(result.traces[0].trace_id).toBe(trace.trace_id)
        // 重启后 in-flight trace 被标为 failed (interrupted)，不保持 running
        expect(result.traces[0].status).toBe('failed')

        // getTrace 也应该能拿到完整数据（spans 等）
        const full = store2.getTrace(trace.trace_id)
        expect(full).toBeDefined()
        expect(full?.spans?.length ?? 0).toBeGreaterThan(0)
        expect(full?.outcome?.summary).toContain('interrupted')
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    })

    it('endTrace + next flush clears the trace from running file', () => {
      const dir = makeTempDir()
      try {
        const store = new TraceStore(10, dir)
        const trace = store.startTrace({
          module_id: 'agent-1',
          trigger: { type: 'task', summary: 'done task' },
        })

        // 完成 trace → 走 append 到 traces-{date}.jsonl
        store.endTrace(trace.trace_id, 'completed', { summary: 'ok' })
        // 再触发 flush：running 文件应该清掉这条

        const runningPath = path.join(dir, 'traces-running.jsonl')
        const content = fs.existsSync(runningPath) ? fs.readFileSync(runningPath, 'utf-8') : ''
        expect(content).toBe('')

        // 新 store 加载时不会再误把已完成的 trace 当 running 加进去
        const store2 = new TraceStore(10, dir)
        const completed = store2.searchTraces({})
        expect(completed.traces.filter(t => t.trace_id === trace.trace_id && t.status === 'running').length).toBe(0)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    })

  })
})

describe('TraceStore index', () => {
  it('finds the latest resume checkpoint for a completed worker trace by related task id', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-test-'))
    try {
      const older = {
        trace_id: 'trace-old',
        related_task_id: 'task-done',
        module_id: 'agent-1',
        started_at: '2026-04-13T10:00:00.000Z',
        ended_at: '2026-04-13T10:01:00.000Z',
        status: 'completed',
        trigger: { type: 'task', summary: 'older worker' },
        spans: [],
        resume_checkpoint: {
          agent_version: '1.0.0',
          system_prompt: 'SP-old',
          messages: [{ id: 'old', role: 'user', content: 'old', timestamp: 1 }],
          worker_state: { todo_items: [] },
        },
      }
      const newer = {
        trace_id: 'trace-new',
        related_task_id: 'task-done',
        module_id: 'agent-1',
        started_at: '2026-04-13T11:00:00.000Z',
        ended_at: '2026-04-13T11:01:00.000Z',
        status: 'completed',
        trigger: { type: 'task', summary: 'newer worker' },
        spans: [],
        resume_checkpoint: {
          agent_version: '1.0.0',
          system_prompt: 'SP-new',
          messages: [{ id: 'new', role: 'user', content: 'new', timestamp: 2 }],
          worker_state: { todo_items: [] },
        },
      }
      const dispatcher = {
        trace_id: 'trace-dispatcher',
        related_task_id: 'task-done',
        module_id: 'agent-1',
        started_at: '2026-04-13T12:00:00.000Z',
        ended_at: '2026-04-13T12:01:00.000Z',
        status: 'completed',
        trigger: { type: 'message', summary: 'supplement dispatch' },
        spans: [],
      }
      fs.writeFileSync(
        path.join(dir, 'traces-2026-04-13.jsonl'),
        [older, newer, dispatcher].map(t => JSON.stringify(t)).join('\n') + '\n',
      )

      const store = new TraceStore(10, dir)
      const result = store.findLatestResumeCheckpointByTaskId('task-done')

      expect(result?.traceId).toBe('trace-new')
      expect(result?.checkpoint.system_prompt).toBe('SP-new')
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('rebuilds index from JSONL files on init', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-test-'))
    try {
      const trace = {
        trace_id: 'trace-001',
        related_task_id: 'task-abc',
        module_id: 'agent-1',
        started_at: '2026-04-13T10:00:00.000Z',
        ended_at: '2026-04-13T10:01:00.000Z',
        duration_ms: 60000,
        status: 'completed',
        trigger: { type: 'task', summary: '翻译文档' },
        outcome: { summary: '翻译完成' },
        spans: [{ span_id: 's1', trace_id: 'trace-001', type: 'llm_call', started_at: '2026-04-13T10:00:01.000Z', status: 'completed', details: {} }],
      }
      fs.writeFileSync(path.join(dir, 'traces-2026-04-13.jsonl'), JSON.stringify(trace) + '\n')

      const store = new TraceStore(10, dir)
      const result = store.searchTraces({ task_id: 'task-abc' })
      expect(result.traces).toHaveLength(1)
      expect(result.traces[0].trace_id).toBe('trace-001')
      expect(result.traces[0].trigger_summary).toBe('翻译文档')
      expect(result.traces[0].span_count).toBe(1)
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('defers historical archive indexing until the background build', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-test-'))
    try {
      const trace = {
        trace_id: 'trace-deferred',
        related_task_id: 'task-deferred',
        module_id: 'agent-1',
        started_at: '2026-04-13T10:00:00.000Z',
        ended_at: '2026-04-13T10:01:00.000Z',
        duration_ms: 60000,
        status: 'completed',
        trigger: { type: 'task', summary: 'deferred archive' },
        outcome: { summary: 'done' },
        spans: [],
      }
      fs.writeFileSync(path.join(dir, 'traces-v3-2026-04-13.jsonl'), JSON.stringify(trace) + '\n')

      const store = new TraceStore(10, dir, 'traces-running.jsonl', 'traces-v3-', ['traces-', 'traces-v3-'], false, true)
      expect(store.searchTraces({ task_id: 'task-deferred' }).total).toBe(0)

      const full = await store.getFullTrace('trace-deferred')
      expect(full?.trace_id).toBe('trace-deferred')
      expect(store.searchTraces({ task_id: 'task-deferred' }).traces).toHaveLength(1)
      await expect(store.whenIndexed()).resolves.toBeUndefined()
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('yields the event loop between archived trace files during the background index build', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-test-'))
    const originalFold = TraceLog.prototype.foldFileChunked
    const events: string[] = []
    let beating = true
    try {
      const dayDir = path.join(dir, 'traces-v4', '2026-04-13')
      fs.mkdirSync(dayDir, { recursive: true })
      for (let index = 0; index < 6; index++) {
        fs.writeFileSync(path.join(dayDir, `trace-${index}.jsonl`), '')
      }

      const store = new TraceStore(10, dir, 'traces-running.jsonl', 'traces-v3-', ['traces-', 'traces-v3-'], false, true)
      vi.spyOn(TraceLog.prototype, 'foldFileChunked').mockImplementation(function (this: TraceLog, file: string) {
        events.push('fold')
        return originalFold.call(this, file)
      })
      const beat = (): void => {
        events.push('tick')
        if (beating) setImmediate(beat)
      }
      setImmediate(beat)

      await store.whenIndexed()

      expect(events.filter((event) => event === 'fold').length).toBeGreaterThan(1)
      expect(events.join(',')).not.toMatch(/fold,fold/)
    } finally {
      beating = false
      vi.restoreAllMocks()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps a deferred running snapshot until the archive index decides it is interrupted', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-test-'))
    try {
      const store = new TraceStore(10, dir)
      const trace = store.startTrace({
        module_id: 'agent-1',
        trigger: { type: 'task', summary: 'crashed task' },
        related_task_id: 'task-crashed',
      })

      const restarted = new TraceStore(10, dir, 'traces-running.jsonl', 'traces-v3-', ['traces-', 'traces-v3-'], false, true)
      const result = restarted.searchTraces({ task_id: 'task-crashed' })
      await restarted.whenIndexed()
      expect(result.traces).toHaveLength(1)
      expect(result.traces[0].status).toBe('failed')
      expect(result.traces[0].outcome_summary).toContain('interrupted')
      expect(restarted.getTrace(trace.trace_id)?.status).toBe('failed')
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('reconciles an untouched deferred builtin snapshot after the index finishes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-test-'))
    try {
      const store = new TraceStore(10, dir)
      const trace = store.startTrace({
        module_id: 'agent-1',
        trigger: { type: 'task', summary: 'crashed builtin' },
      })

      const restarted = new TraceStore(10, dir, 'traces-running.jsonl', 'traces-v3-', ['traces-', 'traces-v3-'], true, true)
      await restarted.whenIndexed()
      expect(restarted.getTrace(trace.trace_id)?.status).toBe('failed')
      expect(restarted.getTrace(trace.trace_id)?.outcome?.summary).toContain('interrupted')
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('lets a terminal archive replace an interrupted manager snapshot after indexing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-test-'))
    try {
      const store = new TraceStore(10, dir)
      store.startManagerEpisode('ep-archived', 'chat::one' as never, { type: 'human_message', summary: 'episode' })
      store.finishManagerEpisode('ep-archived', { status: 'completed' })

      const restarted = new TraceStore(10, dir, 'traces-running.jsonl', 'traces-v3-', ['traces-', 'traces-v3-'], false, true)
      expect(restarted.getManagerEpisode('ep-archived')).toBeUndefined()
      await restarted.whenIndexed()
      expect(restarted.getManagerEpisode('ep-archived')?.status).toBe('completed')
      restarted.reconcileInterruptedManagerEpisodes()
      expect(restarted.getManagerEpisode('ep-archived')?.status).toBe('completed')
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('does not reconcile a manager episode opened after the startup snapshot', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-test-'))
    try {
      const store = new TraceStore(10, dir, 'traces-running.jsonl', 'traces-v3-', ['traces-', 'traces-v3-'], false, true)
      const startupIds = new Set(store.activeManagerEpisodeIds())
      expect(startupIds.size).toBe(0)

      // register 后、索引完成前新开的 episode。
      store.startManagerEpisode('ep-new', 'chat::one' as never, { type: 'human_message', summary: 'new episode' })
      await store.whenIndexed()
      store.reconcileInterruptedManagerEpisodes(new Set(), startupIds)

      expect(store.getManagerEpisode('ep-new')?.status).toBe('running')
      store.finishManagerEpisode('ep-new', { status: 'completed' })
      expect(store.getManagerEpisode('ep-new')?.status).toBe('completed')
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('reconciles an archive-only running episode loaded by the index', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-test-'))
    try {
      // 只在归档留下 start 行，不写 running 文件：模拟 episode 开始后、首次 flush 前崩溃。
      const seed = new TraceStore(10, dir)
      seed.startManagerEpisode('ep-archive-only', 'chat::one' as never, { type: 'human_message', summary: 'crashed before flush' })

      const restarted = new TraceStore(10, dir, 'traces-running.jsonl', 'traces-v3-', ['traces-', 'traces-v3-'], false, true)
      const startupIds = new Set(restarted.activeManagerEpisodeIds())
      await restarted.whenIndexed()

      const candidates = new Set([...startupIds, ...restarted.archivedRunningManagerEpisodeIds()])
      expect(candidates.has('ep-archive-only')).toBe(true)
      restarted.reconcileInterruptedManagerEpisodes(new Set(), candidates)
      expect(restarted.getManagerEpisode('ep-archive-only')?.status).toBe('failed')
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('searches by keyword in trigger_summary and outcome_summary', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-test-'))
    try {
      const traces = [
        { trace_id: 't1', module_id: 'a', started_at: '2026-04-13T10:00:00Z', status: 'completed', trigger: { type: 'task', summary: '翻译文档' }, outcome: { summary: '完成' }, spans: [] },
        { trace_id: 't2', module_id: 'a', started_at: '2026-04-13T11:00:00Z', status: 'completed', trigger: { type: 'task', summary: '代码审查' }, outcome: { summary: '发现3个问题' }, spans: [] },
      ]
      fs.writeFileSync(path.join(dir, 'traces-2026-04-13.jsonl'), traces.map(t => JSON.stringify(t)).join('\n') + '\n')

      const store = new TraceStore(10, dir)
      const result = store.searchTraces({ keyword: '翻译' })
      expect(result.traces).toHaveLength(1)
      expect(result.traces[0].trace_id).toBe('t1')
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('searches by time_range', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-test-'))
    try {
      const traces = [
        { trace_id: 't1', module_id: 'a', started_at: '2026-04-12T10:00:00Z', status: 'completed', trigger: { type: 'message', summary: 'msg1' }, spans: [] },
        { trace_id: 't2', module_id: 'a', started_at: '2026-04-13T10:00:00Z', status: 'completed', trigger: { type: 'message', summary: 'msg2' }, spans: [] },
      ]
      fs.writeFileSync(path.join(dir, 'traces-2026-04-12.jsonl'), JSON.stringify(traces[0]) + '\n')
      fs.writeFileSync(path.join(dir, 'traces-2026-04-13.jsonl'), JSON.stringify(traces[1]) + '\n')

      const store = new TraceStore(10, dir)
      const result = store.searchTraces({ time_range: { start: '2026-04-13T00:00:00Z', end: '2026-04-14T00:00:00Z' } })
      expect(result.traces).toHaveLength(1)
      expect(result.traces[0].trace_id).toBe('t2')
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('indexes traces persisted at runtime', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-test-'))
    try {
      const store = new TraceStore(10, dir)
      const trace = store.startTrace({
        module_id: 'a',
        trigger: { type: 'task', summary: '运行时任务' },
        related_task_id: 'task-rt',
      })
      store.endTrace(trace.trace_id, 'completed', { summary: '完成了' })

      const result = store.searchTraces({ task_id: 'task-rt' })
      expect(result.traces).toHaveLength(1)
      expect(result.traces[0].outcome_summary).toBe('完成了')
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('includes running traces from ring buffer in search results', () => {
    const store = new TraceStore(10)
    const trace = store.startTrace({
      module_id: 'a',
      trigger: { type: 'task', summary: '正在运行' },
    })
    // trace 还在 running 状态，没有 persistTrace
    void trace

    const result = store.searchTraces({ keyword: '运行' })
    expect(result.traces).toHaveLength(1)
    expect(result.traces[0].status).toBe('running')
  })

  it('allows internal callers to request up to 1000 trace index entries', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-test-'))
    try {
      const traces = Array.from({ length: 150 }, (_, i) => ({
        trace_id: `trace-${String(i).padStart(3, '0')}`,
        related_task_id: `task-${i}`,
        module_id: 'a',
        started_at: `2026-04-13T10:${String(i % 60).padStart(2, '0')}:${String(Math.floor(i / 60)).padStart(2, '0')}Z`,
        status: 'completed',
        trigger: { type: 'message', summary: `补充 ${i}` },
        spans: [],
      }))
      fs.writeFileSync(path.join(dir, 'traces-2026-04-13.jsonl'), traces.map(t => JSON.stringify(t)).join('\n') + '\n')

      const store = new TraceStore(10, dir)
      const result = store.searchTraces({ limit: 1000 })

      expect(result.total).toBe(150)
      expect(result.traces).toHaveLength(150)
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })
})

describe('TraceStore getFullTrace', () => {
  it('loads trace from ring buffer if available', async () => {
    const store = new TraceStore(10)
    const trace = store.startTrace({
      module_id: 'agent-1',
      trigger: { type: 'message', summary: 'test' },
    })
    store.startSpan(trace.trace_id, { type: 'llm_call', details: { iteration: 1, input_summary: 'hi' } })
    store.endTrace(trace.trace_id, 'completed', { summary: 'done' })

    const full = await store.getFullTrace(trace.trace_id)
    expect(full).toBeDefined()
    expect(full!.spans).toHaveLength(1)
  })

  it('loads trace from JSONL when evicted from ring buffer', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-full-'))
    try {
      const store = new TraceStore(2, dir)

      const t1 = store.startTrace({ module_id: 'a', trigger: { type: 'message', summary: 't1' } })
      store.startSpan(t1.trace_id, { type: 'llm_call', details: { iteration: 1, input_summary: 'x' } })
      store.endTrace(t1.trace_id, 'completed', { summary: 'r1' })

      // Create 2 more traces to evict t1
      const t2 = store.startTrace({ module_id: 'a', trigger: { type: 'message', summary: 't2' } })
      store.endTrace(t2.trace_id, 'completed')
      const t3 = store.startTrace({ module_id: 'a', trigger: { type: 'message', summary: 't3' } })
      store.endTrace(t3.trace_id, 'completed')

      // t1 should be evicted from ring buffer
      expect(store.getTrace(t1.trace_id)).toBeUndefined()

      const full = await store.getFullTrace(t1.trace_id)
      expect(full).toBeDefined()
      expect(full!.trace_id).toBe(t1.trace_id)
      expect(full!.spans).toHaveLength(1)
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })
})

describe('TraceStore getTraceTree', () => {
  it('groups traces by role (fronts/worker/subagents)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-tree-'))
    try {
      const traces = [
        { trace_id: 'front-1', module_id: 'a', related_task_id: 'task-1', started_at: '2026-04-13T10:00:00Z', status: 'completed', trigger: { type: 'message', summary: 'create task' }, spans: [] },
        { trace_id: 'worker-1', module_id: 'a', related_task_id: 'task-1', started_at: '2026-04-13T10:01:00Z', status: 'completed', trigger: { type: 'task', summary: 'do work' }, spans: [] },
        { trace_id: 'sub-1', module_id: 'a', related_task_id: 'task-1', parent_trace_id: 'worker-1', started_at: '2026-04-13T10:02:00Z', status: 'completed', trigger: { type: 'sub_agent_call', summary: 'delegate' }, spans: [] },
        { trace_id: 'front-2', module_id: 'a', related_task_id: 'task-1', started_at: '2026-04-13T10:03:00Z', status: 'completed', trigger: { type: 'message', summary: 'supplement' }, spans: [] },
      ]
      fs.writeFileSync(path.join(dir, 'traces-2026-04-13.jsonl'), traces.map(t => JSON.stringify(t)).join('\n') + '\n')

      const store = new TraceStore(10, dir)
      const tree = store.getTraceTree('task-1')

      expect(tree.task_id).toBe('task-1')
      expect(tree.tree.fronts).toHaveLength(2)
      expect(tree.tree.workers).toHaveLength(1)
      expect(tree.tree.workers[0]?.trace_id).toBe('worker-1')
      expect(tree.tree.subagents).toHaveLength(1)
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('returns the worker when a task spans more than one trace search page', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-tree-large-'))
    try {
      const taskId = 'task-large'
      const baseTime = new Date('2026-04-13T10:00:00.000Z').getTime()
      const worker = {
        trace_id: 'worker-oldest',
        module_id: 'a',
        related_task_id: taskId,
        started_at: new Date(baseTime).toISOString(),
        status: 'running',
        trigger: { type: 'task', summary: 'long-running worker' },
        spans: [],
      }
      const subagents = Array.from({ length: 1000 }, (_, index) => ({
        trace_id: `sub-${index}`,
        module_id: 'a',
        related_task_id: taskId,
        parent_trace_id: worker.trace_id,
        started_at: new Date(baseTime + (index + 1) * 1000).toISOString(),
        status: 'completed',
        trigger: { type: 'sub_agent_call', summary: `delegate ${index}` },
        spans: [],
      }))
      fs.writeFileSync(
        path.join(dir, 'traces-2026-04-13.jsonl'),
        [worker, ...subagents].map(trace => JSON.stringify(trace)).join('\n') + '\n',
      )

      const store = new TraceStore(10, dir)
      const tree = store.getTraceTree(taskId)

      expect(tree.tree.workers.map(trace => trace.trace_id)).toEqual(['worker-oldest'])
      expect(tree.tree.subagents).toHaveLength(1000)
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('返回一个 task 的全部 worker run（resume 续起的多条 trace 不被合并丢弃），按时间升序', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-tree-multi-'))
    try {
      const traces = [
        { trace_id: 'front-1', module_id: 'a', related_task_id: 'task-1', started_at: '2026-04-13T10:00:00Z', status: 'completed', trigger: { type: 'message', summary: 'create' }, spans: [] },
        // 重启后那条 run（时间更晚）写在前面，验证返回时被按时间升序排
        { trace_id: 'worker-post', module_id: 'a', related_task_id: 'task-1', started_at: '2026-04-13T10:05:00Z', status: 'completed', trigger: { type: 'task', summary: 'resumed' }, spans: [] },
        { trace_id: 'worker-pre', module_id: 'a', related_task_id: 'task-1', started_at: '2026-04-13T10:01:00Z', status: 'completed', trigger: { type: 'task', summary: 'pre-restart' }, spans: [] },
      ]
      fs.writeFileSync(path.join(dir, 'traces-2026-04-13.jsonl'), traces.map(t => JSON.stringify(t)).join('\n') + '\n')

      const store = new TraceStore(10, dir)
      const tree = store.getTraceTree('task-1')

      expect(tree.tree.workers).toHaveLength(2)                       // 两条 worker run 都在
      expect(tree.tree.workers.map(w => w.trace_id)).toEqual(['worker-pre', 'worker-post']) // 时间升序
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('returns empty tree for unknown task_id', () => {
    const store = new TraceStore(10)
    const tree = store.getTraceTree('nonexistent')
    expect(tree.tree.fronts).toHaveLength(0)
    expect(tree.tree.workers).toHaveLength(0)
    expect(tree.tree.subagents).toHaveLength(0)
  })

  it('includes dispatch action outcomes in trace tree entries', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-tree-actions-'))
    try {
      const store = new TraceStore(10, dir)
      const trace = store.startTrace({
        module_id: 'agent-1',
        related_task_id: 'task-1',
        trigger: { type: 'message', summary: 'revive task' },
      })
      const span = store.startSpan(trace.trace_id, {
        type: 'dispatch_action',
        details: {
          kind: 'supplement',
          target_task_id: 'task-1',
        },
      })

      store.endSpan(trace.trace_id, span.span_id, 'completed', {
        outcome: 'terminal_task_revived',
        target_task_status: 'completed',
        target_task_completed_at: '2026-07-06T15:23:13.854Z',
      } as never)
      store.endTrace(trace.trace_id, 'completed', { summary: 'dispatched (1 actions)' })

      const tree = store.getTraceTree('task-1')

      expect(tree.tree.fronts[0]!.dispatch_actions).toEqual([
        {
          kind: 'supplement',
          outcome: 'terminal_task_revived',
          target_task_id: 'task-1',
          target_task_completed_at: '2026-07-06T15:23:13.854Z',
        },
      ])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('TraceStore cleanupOldFiles', () => {
  it('removes JSONL files older than retention days', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-cleanup-'))
    try {
      const oldDateStr = new Date(Date.now() - 86400_000 * 60).toISOString().slice(0, 10)
      const newDateStr = new Date(Date.now() - 86400_000 * 5).toISOString().slice(0, 10)
      fs.writeFileSync(path.join(dir, `traces-${oldDateStr}.jsonl`), JSON.stringify({ trace_id: 'old', module_id: 'a', started_at: `${oldDateStr}T00:00:00Z`, status: 'completed', trigger: { type: 'message', summary: 'old' }, spans: [] }) + '\n')
      fs.writeFileSync(path.join(dir, `traces-${newDateStr}.jsonl`), JSON.stringify({ trace_id: 'new', module_id: 'a', started_at: `${newDateStr}T00:00:00Z`, status: 'completed', trigger: { type: 'message', summary: 'new' }, spans: [] }) + '\n')

      const store = new TraceStore(10, dir)
      // Both should be in index
      expect(store.searchTraces({}).total).toBe(2)

      const removed = store.cleanupOldFiles(30)
      expect(removed).toBe(1)
      expect(fs.existsSync(path.join(dir, `traces-${oldDateStr}.jsonl`))).toBe(false)
      expect(fs.existsSync(path.join(dir, `traces-${newDateStr}.jsonl`))).toBe(true)

      // Index should be updated
      expect(store.searchTraces({}).total).toBe(1)
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('returns 0 when no files are expired', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-cleanup-'))
    try {
      const newDateStr = new Date(Date.now() - 86400_000 * 5).toISOString().slice(0, 10)
      fs.writeFileSync(path.join(dir, `traces-${newDateStr}.jsonl`), JSON.stringify({ trace_id: 'new', module_id: 'a', started_at: `${newDateStr}T00:00:00Z`, status: 'completed', trigger: { type: 'message', summary: 'new' }, spans: [] }) + '\n')

      const store = new TraceStore(10, dir)
      const removed = store.cleanupOldFiles(30)
      expect(removed).toBe(0)
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })
})

describe('TraceStore.getDiskUsage', () => {
  it('returns total bytes + trace count + mtime range', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-disk-'))
    try {
      const store = new TraceStore(10, dir)
      const t1 = store.startTrace({ module_id: 'a', trigger: { type: 'message', summary: 'msg2' } })
      store.endTrace(t1.trace_id, 'completed')

      const usage = store.getDiskUsage()
      expect(usage.total_bytes).toBeGreaterThan(0)
      expect(usage.trace_count).toBeGreaterThanOrEqual(1)
      expect(usage.oldest_iso).toBeTruthy()
      expect(usage.newest_iso).toBeTruthy()
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('returns zero stats when directory empty', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-disk-empty-'))
    try {
      const store = new TraceStore(10, dir)
      const usage = store.getDiskUsage()
      expect(usage.total_bytes).toBe(0)
      expect(usage.trace_count).toBe(0)
      expect(usage.oldest_iso).toBeUndefined()
      expect(usage.newest_iso).toBeUndefined()
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

})

describe('TraceStore.cleanupOldTraces', () => {
  it('dryRun=true returns stats without deleting', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-clean-dry-'))
    try {
      const oldDate = new Date(Date.now() - 86400_000 * 60)
      const oldDateStr = oldDate.toISOString().slice(0, 10)
      const fname = `traces-${oldDateStr}.jsonl`
      fs.writeFileSync(path.join(dir, fname), JSON.stringify({
        trace_id: 'old1', module_id: 'a', started_at: oldDate.toISOString(),
        status: 'completed', trigger: { type: 'message', summary: 'old' }, spans: []
      }) + '\n')

      const store = new TraceStore(10, dir)
      const result = store.cleanupOldTraces(30, true)
      expect(result.affected_count).toBe(1)
      expect(result.affected_bytes).toBeGreaterThan(0)
      expect(result.deleted_trace_ids).toEqual([]) // dryRun 不删

      // 文件仍在
      expect(fs.existsSync(path.join(dir, fname))).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('dryRun=false actually deletes + returns trace ids', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-clean-real-'))
    try {
      const oldDate = new Date(Date.now() - 86400_000 * 60)
      const oldDateStr = oldDate.toISOString().slice(0, 10)
      const fname = `traces-${oldDateStr}.jsonl`
      fs.writeFileSync(path.join(dir, fname), JSON.stringify({
        trace_id: 'old1', module_id: 'a', started_at: oldDate.toISOString(),
        status: 'completed', trigger: { type: 'message', summary: 'old' }, spans: []
      }) + '\n' + JSON.stringify({
        trace_id: 'old2', module_id: 'a', started_at: oldDate.toISOString(),
        status: 'completed', trigger: { type: 'message', summary: 'old' }, spans: []
      }) + '\n')

      const store = new TraceStore(10, dir)
      const result = store.cleanupOldTraces(30, false)
      expect(result.affected_count).toBe(2) // 一文件含 2 trace
      expect(result.deleted_trace_ids).toEqual(expect.arrayContaining(['old1', 'old2']))
      expect(fs.existsSync(path.join(dir, fname))).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('returns zero when no file older than days', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-clean-none-'))
    try {
      const todayStr = new Date().toISOString().slice(0, 10)
      const fname = `traces-${todayStr}.jsonl`
      fs.writeFileSync(path.join(dir, fname), JSON.stringify({
        trace_id: 'new1', module_id: 'a', started_at: new Date().toISOString(),
        status: 'completed', trigger: { type: 'message', summary: 'new' }, spans: []
      }) + '\n')

      const store = new TraceStore(10, dir)
      const result = store.cleanupOldTraces(30, false)
      expect(result.affected_count).toBe(0)
      expect(result.deleted_trace_ids).toEqual([])
      expect(fs.existsSync(path.join(dir, fname))).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('returns zero when retentionDays <= 0', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-clean-zero-'))
    try {
      const store = new TraceStore(10, dir)
      const result = store.cleanupOldTraces(0, false)
      expect(result.affected_count).toBe(0)
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('indexes, reads evicted episodes/traces, and deletes daily archives larger than MAX_STRING_LENGTH', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-clean-large-'))
    try {
      const oldDateStr = '2020-01-02'
      const fname = `traces-${oldDateStr}.jsonl`
      const filePath = path.join(dir, fname)
      const startedAt = `${oldDateStr}T01:02:03.000Z`
      const targetEpisode = {
        kind: 'manager_episode',
        trace: {
          trace_id: 'ep-first',
          manager_key: 'wechat::large',
          started_at: startedAt,
          ended_at: `${oldDateStr}T01:02:04.000Z`,
          duration_ms: 1000,
          status: 'completed',
          trigger: { type: 'human_message', summary: '多字节中文测试-first' },
          spans: [],
          spawned_worker_ids: [],
        },
      }
      const firstTrace = {
        trace_id: 'trace-first',
        module_id: 'agent',
        started_at: startedAt,
        status: 'completed',
        trigger: { type: 'message', summary: '多字节中文测试-trace-first' },
        spans: [],
      }
      const padLine = JSON.stringify({
        trace_id: 'trace-pad',
        module_id: 'agent',
        started_at: startedAt,
        status: 'completed',
        trigger: { type: 'message', summary: 'x'.repeat(10 * 1024 * 1024) },
        spans: [],
      }) + '\n'
      const padBuf = Buffer.from(padLine, 'utf-8')
      const lastTrace = {
        trace_id: 'trace-last',
        module_id: 'agent',
        started_at: `${oldDateStr}T23:59:59.000Z`,
        status: 'completed',
        trigger: { type: 'message', summary: '多字节中文测试-trace-last' },
        spans: [],
      }

      const fd = fs.openSync(filePath, 'w')
      let totalBytes = 0
      const writeChunk = (buf: Buffer) => {
        let written = 0
        while (written < buf.length) {
          written += fs.writeSync(fd, buf, written, buf.length - written)
        }
        totalBytes += buf.length
      }
      try {
        writeChunk(Buffer.from(JSON.stringify(targetEpisode) + '\n' + JSON.stringify(firstTrace) + '\n', 'utf-8'))
        for (let i = 0; i < 1005; i++) {
          writeChunk(Buffer.from(JSON.stringify({
            kind: 'manager_episode',
            trace: {
              ...targetEpisode.trace,
              trace_id: `ep-evict-${i}`,
            },
          }) + '\n', 'utf-8'))
        }
        const targetSize = bufferConstants.MAX_STRING_LENGTH + 4 * 1024 * 1024
        while (totalBytes < targetSize) {
          writeChunk(padBuf)
        }
        writeChunk(Buffer.from(JSON.stringify(lastTrace) + '\n', 'utf-8'))
      } finally {
        fs.closeSync(fd)
      }

      expect(fs.statSync(filePath).size).toBeGreaterThan(bufferConstants.MAX_STRING_LENGTH)

      const store = new TraceStore(10, dir)
      const loadedEp = await store.readManagerEpisode('ep-first')
      expect(loadedEp?.trigger.summary).toBe('多字节中文测试-first')
      const loadedLast = await store.getFullTrace('trace-last')
      expect(loadedLast?.trigger.summary).toBe('多字节中文测试-trace-last')

      const result = store.cleanupOldTraces(30, false)
      expect(result.affected_count).toBeGreaterThan(2)
      expect(result.deleted_trace_ids).toEqual(expect.arrayContaining(['trace-first', 'trace-last']))
      expect(fs.existsSync(filePath)).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)

  it('reconstructs UTF-8 across chunk boundaries, tracks byte offsets, and skips oversized lines in sync and async JSONL scanners', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-jsonl-chunks-'))
    try {
      const filePath = path.join(dir, 'sample.jsonl')
      const line1 = '{"id":"一","emoji":"🚀"}\r\n'
      const line2 = '{"oversized":"' + 'a'.repeat(80) + '"}\n'
      const line3 = '{"id":"二","text":"中文结尾"}'
      fs.writeFileSync(filePath, line1 + line2 + line3, 'utf-8')

      const expectedOffsets = [0, Buffer.byteLength(line1, 'utf-8') + Buffer.byteLength(line2, 'utf-8')]
      const syncRows: Array<{ id: string; offset: number }> = []
      forEachJsonlLineSync(filePath, (line, offset) => {
        if (!line.trim()) return
        const parsed = JSON.parse(line) as { id: string }
        syncRows.push({ id: parsed.id, offset })
      }, { chunkBytes: 7, maxLineBytes: 64 })
      expect(syncRows).toEqual([
        { id: '一', offset: expectedOffsets[0] },
        { id: '二', offset: expectedOffsets[1] },
      ])

      const asyncRows: Array<{ id: string; offset: number }> = []
      await forEachJsonlLineAsync(filePath, (line, offset) => {
        if (!line.trim()) return
        const parsed = JSON.parse(line) as { id: string }
        asyncRows.push({ id: parsed.id, offset })
      }, { highWaterMark: 7, maxLineBytes: 64 })
      expect(asyncRows).toEqual(syncRows)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

})

describe('TraceStore cleanup of append-only traces', () => {
  it('deletes only finished traces past retention and never an active trace', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-clean-v4-'))
    try {
      const store = new TraceStore(10, dir)
      const active = store.startTrace({ module_id: 'a', trigger: { type: 'task', summary: 'active' } })
      const activeFile = path.join(dir, 'traces-v4', active.started_at.slice(0, 10), active.trace_id + '.jsonl')
      const oldDir = path.join(dir, 'traces-v4', '2020-01-01')
      fs.mkdirSync(oldDir, { recursive: true })
      const oldFile = path.join(oldDir, 'old-trace.jsonl')
      const start = { v: 1, trace_id: 'old-trace', seq: 0, ts: '2020-01-01T00:00:00.000Z', type: 'trace_start', kind: 'agent',
        trace: { trace_id: 'old-trace', module_id: 'a', started_at: '2020-01-01T00:00:00.000Z', status: 'running', trigger: { type: 'task', summary: 'old' }, spans: [] } }
      const end = { v: 1, trace_id: 'old-trace', seq: 1, ts: '2020-01-01T00:01:00.000Z', type: 'trace_end',
        status: 'completed', ended_at: '2020-01-01T00:01:00.000Z' }
      fs.writeFileSync(oldFile, JSON.stringify(start) + '\n' + JSON.stringify(end) + '\n')

      const result = store.cleanupOldTraces(1, false)
      expect(result.deleted_trace_ids).toContain('old-trace')
      expect(fs.existsSync(oldFile)).toBe(false)
      expect(fs.existsSync(activeFile)).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('TraceStore.cleanupOldTracesByCount', () => {
  // 给 traces-* 文件准备指定 trace_id 列表的 helper
  const writeTracesFile = (dir: string, dateStr: string, traceIds: string[]) => {
    const fname = `traces-${dateStr}.jsonl`
    const lines = traceIds.map(id => JSON.stringify({
      trace_id: id, module_id: 'a', started_at: `${dateStr}T00:00:00.000Z`,
      status: 'completed', trigger: { type: 'message', summary: id }, spans: [],
    }))
    fs.writeFileSync(path.join(dir, fname), lines.join('\n') + '\n')
    return fname
  }

  it('returns zero when total <= maxCount', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-clean-count-le-'))
    try {
      writeTracesFile(dir, '2026-06-01', ['a', 'b'])
      const store = new TraceStore(10, dir)
      const result = store.cleanupOldTracesByCount(5, false)
      expect(result.affected_count).toBe(0)
      expect(result.deleted_trace_ids).toEqual([])
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('deletes whole older files when total > maxCount', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-clean-count-trim-'))
    try {
      writeTracesFile(dir, '2026-05-01', ['old1', 'old2'])
      writeTracesFile(dir, '2026-05-15', ['mid1'])
      writeTracesFile(dir, '2026-06-01', ['new1', 'new2'])

      const store = new TraceStore(10, dir)
      // total=5，保留最近 3 条：边界条在 2026-05-15（按 started_at 倒序第 3 条）
      // 比 2026-05-15 老的整文件删 → 删 2026-05-01（含 old1/old2）
      const result = store.cleanupOldTracesByCount(3, false)
      expect(result.affected_count).toBe(2)
      expect(result.deleted_trace_ids.sort()).toEqual(['old1', 'old2'])
      expect(fs.existsSync(path.join(dir, 'traces-2026-05-01.jsonl'))).toBe(false)
      expect(fs.existsSync(path.join(dir, 'traces-2026-05-15.jsonl'))).toBe(true)
      expect(fs.existsSync(path.join(dir, 'traces-2026-06-01.jsonl'))).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('dryRun=true returns stats without deleting', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-clean-count-dry-'))
    try {
      writeTracesFile(dir, '2026-05-01', ['old1'])
      writeTracesFile(dir, '2026-06-01', ['new1', 'new2'])

      const store = new TraceStore(10, dir)
      const result = store.cleanupOldTracesByCount(2, true)
      expect(result.affected_count).toBe(1)
      expect(result.deleted_trace_ids).toEqual([])
      expect(fs.existsSync(path.join(dir, 'traces-2026-05-01.jsonl'))).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('returns zero when maxCount <= 0', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-clean-count-zero-'))
    try {
      writeTracesFile(dir, '2026-05-01', ['old1'])
      const store = new TraceStore(10, dir)
      const result = store.cleanupOldTracesByCount(0, false)
      expect(result.affected_count).toBe(0)
      expect(fs.existsSync(path.join(dir, 'traces-2026-05-01.jsonl'))).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('does not split same-day file (over-retention is OK)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-clean-count-sameday-'))
    try {
      // 一天 5 条；maxCount=2 不能切割文件，整天保留
      writeTracesFile(dir, '2026-06-01', ['a', 'b', 'c', 'd', 'e'])
      const store = new TraceStore(10, dir)
      const result = store.cleanupOldTracesByCount(2, false)
      expect(result.affected_count).toBe(0)
      expect(fs.existsSync(path.join(dir, 'traces-2026-06-01.jsonl'))).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })
})

describe('flushWorkerCheckpoint', () => {
  function tmpDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'tracestore-'))
  }

  it('原子写 per-task 文件，含 messages + worker_state', () => {
    const dir = tmpDir()
    const store = new TraceStore(100, dir)
    const trace = store.startTrace({
      module_id: 'agent-1',
      trigger: { type: 'task', summary: 't' },
      related_task_id: 'task-1',
    })
    store.flushWorkerCheckpoint('task-1', trace.trace_id, {
      agent_version: '1.0.0',
      system_prompt: 'SP',
      messages: [{ id: 'm1', role: 'user', content: 'hi', timestamp: 1 }],
      worker_state: { todo_items: [] },
    })
    const file = path.join(dir, 'traces-v4', trace.started_at.slice(0, 10), trace.trace_id + '.jsonl')
    const parsed = fs.readFileSync(file, 'utf-8').trim().split('\n').map(line => JSON.parse(line))
      .filter(record => record.type === 'checkpoint').at(-1)
    expect(parsed.trace_id).toBe(trace.trace_id)
    expect(parsed.checkpoint.messages).toHaveLength(1)
    expect(parsed.checkpoint.system_prompt).toBe('SP')
  })
})

describe('loadResumableCheckpoints', () => {
  it('启动时把 per-task running 文件读进可 resume 集合，不写日期文件', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracestore-'))
    const trace = {
      trace_id: 'tr-1', module_id: 'agent-1', started_at: new Date(0).toISOString(),
      status: 'running', trigger: { type: 'task', summary: 't' }, related_task_id: 'task-9',
      spans: [],
      resume_checkpoint: { agent_version: '1.0.0', system_prompt: 'SP',
        messages: [{ id: 'm1', role: 'user', content: 'hi', timestamp: 1 }], worker_state: { todo_items: [] } },
    }
    fs.writeFileSync(path.join(dir, 'traces-running-task-9.jsonl'), JSON.stringify(trace) + '\n')

    const store = new TraceStore(100, dir)
    const cp = store.getResumableCheckpoint('task-9')
    expect(cp).toBeDefined()
    expect(cp!.checkpoint.messages).toHaveLength(1)
    const today = new Date().toISOString().slice(0, 10)
    expect(fs.existsSync(path.join(dir, `traces-${today}.jsonl`))).toBe(false)

    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('为可 resume trace 中未收口的工具调用补 interrupted result', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracestore-'))
    try {
      const trace = {
        trace_id: 'tr-tool', module_id: 'agent-1', started_at: new Date(0).toISOString(),
        status: 'running', trigger: { type: 'task', summary: 't' }, related_task_id: 'task-tool',
        spans: [{
          span_id: 'span-call', trace_id: 'tr-tool', type: 'tool_call',
          started_at: new Date(1_000).toISOString(), ended_at: new Date(1_000).toISOString(),
          duration_ms: 0, status: 'completed',
          details: { call_id: 'engine-call', tool_use_id: 'provider-call', tool_name: 'Read', input_summary: '{}' },
        }],
        resume_checkpoint: { agent_version: '1.0.0', system_prompt: 'SP',
          messages: [{ id: 'm1', role: 'user', content: 'hi', timestamp: 1 }], worker_state: { todo_items: [] } },
      }
      fs.writeFileSync(path.join(dir, 'traces-running-task-tool.jsonl'), JSON.stringify(trace) + '\n')

      const store = new TraceStore(100, dir)
      const loaded = store.getTrace('tr-tool')
      expect(store.getResumableCheckpoint('task-tool')).toBeDefined()
      expect(loaded?.status).toBe('running')
      expect(loaded?.spans.filter((span) => span.type === 'tool_call')).toHaveLength(1)
      expect(loaded?.spans.filter((span) => span.type === 'tool_result')).toHaveLength(1)
      expect(loaded?.spans.find((span) => span.type === 'tool_result')).toMatchObject({
        status: 'failed',
        details: { call_id: 'engine-call', is_error: true, output_summary: '[interrupted: agent restarted]' },
      })
      const rebuilt = new TraceStore(100, dir)
      expect(rebuilt.getTrace('tr-tool')?.spans.filter((span) => span.type === 'tool_result')).toHaveLength(1)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('可 resume trace 使用全局 in-flight 快照中的较新工具 spans', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracestore-'))
    try {
      const store = new TraceStore(100, dir)
      const trace = store.startTrace({
        module_id: 'agent-1', trigger: { type: 'task', summary: 't' }, related_task_id: 'task-tool',
      })
      store.flushWorkerCheckpoint('task-tool', trace.trace_id, {
        agent_version: '1.0.0', system_prompt: 'SP',
        messages: [{ id: 'm1', role: 'user', content: 'hi', timestamp: 1 }], worker_state: { todo_items: [] },
      })
      const call = store.startSpan(trace.trace_id, {
        type: 'tool_call', started_at_ms: 1_000,
        details: { call_id: 'engine-call', tool_use_id: 'provider-call', tool_name: 'Read', input_summary: '{}' },
      })
      store.endSpan(trace.trace_id, call.span_id, 'completed', undefined, 1_000)

      const rebuilt = new TraceStore(100, dir)
      const loaded = rebuilt.getTrace(trace.trace_id)
      expect(rebuilt.getResumableCheckpoint('task-tool')).toBeDefined()
      expect(loaded?.status).toBe('running')
      expect(loaded?.spans.filter((span) => span.type === 'tool_call')).toHaveLength(1)
      expect(loaded?.spans.filter((span) => span.type === 'tool_result')).toHaveLength(1)
      expect(loaded?.spans.find((span) => span.type === 'tool_result')).toMatchObject({
        status: 'failed',
        details: { call_id: 'engine-call', output_summary: '[interrupted: agent restarted]' },
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('TraceStore getSpansAtDepth', () => {
  it('returns top-level spans with children_count', () => {
    const store = new TraceStore(10)
    const trace = store.startTrace({ module_id: 'a', trigger: { type: 'task', summary: 'test' } })

    const loopSpan = store.startSpan(trace.trace_id, { type: 'agent_loop', details: { loop_label: 'worker' } })
    const llmSpan = store.startSpan(trace.trace_id, {
      type: 'llm_call',
      parent_span_id: loopSpan.span_id,
      details: { iteration: 1, input_summary: 'x' },
    })
    store.startSpan(trace.trace_id, {
      type: 'tool_call',
      parent_span_id: llmSpan.span_id,
      details: { tool_name: 'search', input_summary: 'q' },
    })

    const result = store.getSpansAtDepth(trace.trace_id, {})
    expect(result.spans).toHaveLength(1)
    expect(result.spans[0].span_id).toBe(loopSpan.span_id)
    expect(result.spans[0].children_count).toBe(1)
    expect(result.span_total).toBe(1)
  })

  it('returns children of specific parent span', () => {
    const store = new TraceStore(10)
    const trace = store.startTrace({ module_id: 'a', trigger: { type: 'task', summary: 'test' } })

    const loopSpan = store.startSpan(trace.trace_id, { type: 'agent_loop', details: { loop_label: 'w' } })
    const llm1 = store.startSpan(trace.trace_id, {
      type: 'llm_call', parent_span_id: loopSpan.span_id, details: { iteration: 1, input_summary: 'a' },
    })
    const llm2 = store.startSpan(trace.trace_id, {
      type: 'llm_call', parent_span_id: loopSpan.span_id, details: { iteration: 2, input_summary: 'b' },
    })

    const result = store.getSpansAtDepth(trace.trace_id, { parent_span_id: loopSpan.span_id })
    expect(result.spans).toHaveLength(2)
    expect(result.spans.map(s => s.span_id)).toEqual([llm1.span_id, llm2.span_id])
  })
})

describe('prompts 退役', () => {
  it('TraceStore 不再暴露 appendPromptDump', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-prompts-retire-'))
    try {
      const store = new TraceStore(100, dir)
      expect((store as unknown as Record<string, unknown>).appendPromptDump).toBeUndefined()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('TraceStore reactivateResumableTrace（resume 续写复用旧 trace）', () => {
  function makeTempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'trace-store-reactivate-'))
  }

  it('复用重启前的 trace：保留旧 span、status 仍 running、从 resumableCheckpoints 摘除', () => {
    const dir = makeTempDir()
    try {
      const store1 = new TraceStore(10, dir)
      const trace = store1.startTrace({
        module_id: 'agent-1',
        trigger: { type: 'task', summary: '重启一下整个 crabot 实例' },
        related_task_id: 'task-restart',
      })
      // 重启前那条 run 调了 request_restart（一个 span）
      const span = store1.startSpan(trace.trace_id, { type: 'llm_call', details: { iteration: 1 } })
      store1.endSpan(trace.trace_id, span.span_id, 'completed')
      // 写 per-task checkpoint → traces-running-<taskId>.jsonl（含 resume_checkpoint）
      store1.flushWorkerCheckpoint('task-restart', trace.trace_id, {
        agent_version: 'v1',
        system_prompt: 'sys',
        messages: [{ id: 'm1', role: 'user', content: 'hi', timestamp: 1 }] as never,
        worker_state: { todo_items: [], goal_revision_unlocked: false },
      })

      // 模拟重启：新 store 从同一 dir 加载（loadResumableCheckpoints 连 spans 载入 this.traces）
      const store2 = new TraceStore(10, dir)
      expect(store2.getResumableCheckpoint('task-restart')).toBeDefined()

      const reactivated = store2.reactivateResumableTrace('task-restart')
      expect(reactivated).not.toBeNull()
      expect(reactivated!.trace_id).toBe(trace.trace_id)            // 同一条 trace，非新建
      expect(reactivated!.status).toBe('running')                   // 没被 finalize
      expect(reactivated!.spans?.length ?? 0).toBeGreaterThan(0)    // 旧 span 还在
      expect(store2.getResumableCheckpoint('task-restart')).toBeUndefined() // 已摘除

      // 续写：新 run 的 span 追加到同一条 trace
      const span2 = store2.startSpan(reactivated!.trace_id, { type: 'llm_call', details: { iteration: 2 } })
      store2.endSpan(reactivated!.trace_id, span2.span_id, 'completed')
      const full = store2.getTrace(trace.trace_id)
      expect(full!.spans?.length ?? 0).toBeGreaterThanOrEqual(2)    // 旧+新 span 在同一条 trace
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('无 resumable entry 时返回 null（调用方回退到新建）', () => {
    const store = new TraceStore(10)
    expect(store.reactivateResumableTrace('nope')).toBeNull()
  })

  it('按历史 trace_id 复用已完成 worker trace，供 terminal supplement 续写', () => {
    const dir = makeTempDir()
    try {
      const store1 = new TraceStore(10, dir)
      const trace = store1.startTrace({
        module_id: 'agent-1',
        trigger: { type: 'task', summary: '历史已完成任务' },
        related_task_id: 'task-terminal',
      })
      const span = store1.startSpan(trace.trace_id, { type: 'llm_call', details: { iteration: 1 } })
      store1.endSpan(trace.trace_id, span.span_id, 'completed')
      store1.flushWorkerCheckpoint('task-terminal', trace.trace_id, {
        agent_version: 'v1',
        system_prompt: 'sys',
        messages: [{ id: 'm1', role: 'user', content: 'hi', timestamp: 1 }] as never,
        worker_state: { todo_items: [], goal_revision_unlocked: false },
      })
      store1.endTrace(trace.trace_id, 'completed', { summary: 'done' })
      store1.clearCheckpointFile('task-terminal')

      const store2 = new TraceStore(10, dir)
      const reactivated = store2.reactivateTraceById(trace.trace_id)
      expect(reactivated).not.toBeNull()
      expect(reactivated!.trace_id).toBe(trace.trace_id)
      expect(reactivated!.status).toBe('running')
      expect(reactivated!.outcome).toBeUndefined()
      expect(store2.searchTraces({ task_id: 'task-terminal' }).traces[0]!.status).toBe('running')
      expect(store2.searchTraces({ task_id: 'task-terminal', status: 'completed' }).traces).toHaveLength(0)

      const span2 = store2.startSpan(trace.trace_id, { type: 'llm_call', details: { iteration: 2 } })
      store2.endSpan(trace.trace_id, span2.span_id, 'completed')
      expect(store2.getTrace(trace.trace_id)!.spans).toHaveLength(2)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('重启后 searchTraces 仍以 per-task checkpoint 中的 running trace 状态为准', () => {
    const dir = makeTempDir()
    try {
      const store1 = new TraceStore(10, dir)
      const trace = store1.startTrace({
        module_id: 'agent-1',
        trigger: { type: 'task', summary: '历史已完成任务' },
        related_task_id: 'task-terminal',
      })
      store1.flushWorkerCheckpoint('task-terminal', trace.trace_id, {
        agent_version: 'v1',
        system_prompt: 'sys',
        messages: [{ id: 'm1', role: 'user', content: 'hi', timestamp: 1 }] as never,
        worker_state: { todo_items: [], goal_revision_unlocked: false },
      })
      store1.endTrace(trace.trace_id, 'completed', { summary: 'done' })

      const store2 = new TraceStore(10, dir)
      expect(store2.getTrace(trace.trace_id)).toBeUndefined()
      expect(store2.findLatestResumeCheckpointByTaskId('task-terminal')?.traceId).toBe(trace.trace_id)
      expect(store2.reactivateTraceById(trace.trace_id)?.status).toBe('running')
      expect(store2.searchTraces({ task_id: 'task-terminal' }).traces[0]!.status).toBe('running')
      expect(store2.searchTraces({ task_id: 'task-terminal', status: 'completed' }).traces).toHaveLength(0)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

it('persists and redacts the daily product result through the production Manager writer', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-outcome-trace-'))
  try {
    const store = new TraceStore(10, dir)
    const writer = store.managerTraceWriter(text => text.replaceAll('test-secret', '[REDACTED]'))
    writer.startEpisode('daily-outcome', 'admin-web::system-tasks', { type: 'schedule', summary: 'daily' })
    writer.finishEpisode('daily-outcome', { status: 'completed', outcome: { summary: 'episode ended', daily_reflection: {
      outcome: 'partial', summary: 'test-secret pending', pending_items: ['test-secret'], evidence_refs: [],
      run_id: 'run', window_start: '2026-09-16T00:00:00.000Z', window_end: '2026-09-17T00:00:00.000Z',
      completed_at: '2026-09-17T01:00:00.000Z', validation_errors: ['known_evidence_gaps'],
    } } })
    const reloaded = new TraceStore(10, dir)
    const outcome = reloaded.getManagerEpisode('daily-outcome')?.outcome?.daily_reflection
    expect(outcome).toMatchObject({ outcome: 'partial', summary: '[REDACTED] pending', pending_items: ['[REDACTED]'] })
    expect(JSON.stringify(outcome)).not.toContain('test-secret')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

describe('TraceStore D1A active recovery and historical healing', () => {
  it('finalizes unended snapshot sub_agent_call with trace_end and stops restart snowball growth', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-snowball-'))
    try {
      const today = new Date().toISOString().slice(0, 10)
      const startedAt = `${today}T01:00:00.000Z`
      const endedAt = `${today}T01:00:05.000Z`
      const log = new TraceLog(dir)
      const initialTrace = {
        trace_id: 'sub-snowball-1',
        module_id: 'agent',
        started_at: startedAt,
        status: 'running' as const,
        trigger: { type: 'sub_agent_call' as const, summary: 'sub' },
        spans: [],
      }
      log.start(initialTrace.trace_id, startedAt, 'agent', initialTrace)
      // Simulate historical bug: snapshot wrote failed state without trace_end.
      log.append(initialTrace.trace_id, startedAt, {
        type: 'snapshot',
        kind: 'agent',
        trace: {
          ...initialTrace,
          status: 'failed',
          ended_at: endedAt,
          duration_ms: 5000,
          outcome: { summary: '[interrupted: agent restarted]' },
        },
      })
      log.close(initialTrace.trace_id, startedAt)

      const file = log.file(initialTrace.trace_id, startedAt)
      expect(log.ended(file).ended).toBe(false)

      const store1 = new TraceStore(10, dir)
      const healed = store1.getTrace('sub-snowball-1')
      expect(healed?.status).toBe('failed')
      expect(healed?.ended_at).toBe(endedAt)
      expect(healed?.outcome?.summary).toBe('[interrupted: agent restarted]')
      expect(log.ended(file).ended).toBe(true)
      expect(log.activeFiles()).toEqual([])

      const sizeAfterFirstRestart = fs.statSync(file).size
      const store2 = new TraceStore(10, dir)
      expect(fs.statSync(file).size).toBe(sizeAfterFirstRestart)
      expect(store2.searchTraces({}).traces[0]?.trace_id).toBe('sub-snowball-1')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('consumeResumableCheckpoint and finalizeUnresumedCheckpoint write trace_end and clear _active', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-checkpoint-end-'))
    try {
      const store1 = new TraceStore(10, dir)
      const tA = store1.startTrace({ module_id: 'agent', trigger: { type: 'task', summary: 'A' }, related_task_id: 'task-a' })
      const tB = store1.startTrace({ module_id: 'agent', trigger: { type: 'task', summary: 'B' }, related_task_id: 'task-b' })
      const checkpoint = { agent_version: '1', system_prompt: 's', messages: [], worker_state: { todo_items: [] } }
      store1.flushWorkerCheckpoint('task-a', tA.trace_id, checkpoint)
      store1.flushWorkerCheckpoint('task-b', tB.trace_id, checkpoint)

      const store2 = new TraceStore(10, dir)
      store2.consumeResumableCheckpoint('task-a')
      store2.finalizeUnresumedCheckpoint('task-b')

      const log = new TraceLog(dir)
      expect(log.ended(log.file(tA.trace_id, tA.started_at)).ended).toBe(true)
      expect(log.ended(log.file(tB.trace_id, tB.started_at)).ended).toBe(true)
      expect(log.activeFiles()).toEqual([])
      expect(store2.getTrace(tA.trace_id)?.status).toBe('completed')
      expect(store2.getTrace(tB.trace_id)?.status).toBe('failed')
      expect(store2.getTrace(tB.trace_id)?.duration_ms).toBeTypeOf('number')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('skips non-active historical traces at startup once .active-ready exists, then heals them in background', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-ready-skip-'))
    try {
      const store1 = new TraceStore(10, dir)
      const done = store1.startTrace({ module_id: 'agent', trigger: { type: 'message', summary: 'done' } })
      store1.endTrace(done.trace_id, 'completed', { summary: 'ok' })

      const log = new TraceLog(dir)
      expect(log.isActiveIndexReady()).toBe(true)

      const oldStartedAt = '2020-01-01T00:00:00.000Z'
      const stale = {
        trace_id: 'old-non-active-1',
        module_id: 'agent',
        started_at: oldStartedAt,
        status: 'running' as const,
        trigger: { type: 'sub_agent_call' as const, summary: 'stale' },
        spans: [],
      }
      log.start(stale.trace_id, oldStartedAt, 'agent', stale)
      log.close(stale.trace_id, oldStartedAt)
      fs.rmSync(path.join(dir, 'traces-v4', '_active'), { recursive: true, force: true })

      const foldSpy = vi.spyOn(TraceLog.prototype, 'foldFile')
      const store2 = new TraceStore(10, dir, 'traces-running.jsonl', 'traces-', ['traces-'], true, true)
      expect(foldSpy.mock.calls.some(([f]) => String(f).includes('old-non-active-1'))).toBe(false)
      foldSpy.mockRestore()

      await store2.whenIndexed()
      expect(log.ended(log.file('old-non-active-1', oldStartedAt)).ended).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('scans recent 2 days on first upgrade, heals old traces in background, and spares sessionCreatedTraceIds', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-first-upgrade-'))
    try {
      const today = new Date().toISOString().slice(0, 10)
      const oldStartedAt = '2020-01-01T00:00:00.000Z'
      const recentStartedAt = `${today}T01:00:00.000Z`
      const log = new TraceLog(dir)
      log.start('old-unended', oldStartedAt, 'agent', {
        trace_id: 'old-unended',
        module_id: 'agent',
        started_at: oldStartedAt,
        status: 'running',
        trigger: { type: 'sub_agent_call', summary: 'old' },
        spans: [],
      })
      log.start('recent-unended', recentStartedAt, 'agent', {
        trace_id: 'recent-unended',
        module_id: 'agent',
        started_at: recentStartedAt,
        status: 'running',
        trigger: { type: 'sub_agent_call', summary: 'recent' },
        spans: [],
      })
      log.close('old-unended', oldStartedAt)
      log.close('recent-unended', recentStartedAt)
      // Simulate pre-upgrade state without .active-ready and _active/
      fs.rmSync(path.join(dir, 'traces-v4', '_active'), { recursive: true, force: true })
      fs.rmSync(path.join(dir, 'traces-v4', '.active-ready'), { force: true })

      const foldSpy = vi.spyOn(TraceLog.prototype, 'foldFile')
      const store = new TraceStore(10, dir, 'traces-running.jsonl', 'traces-', ['traces-'], true, true)
      expect(foldSpy.mock.calls.some(([f]) => String(f).includes('recent-unended'))).toBe(true)
      expect(foldSpy.mock.calls.some(([f]) => String(f).includes('old-unended'))).toBe(false)
      expect(log.isActiveIndexReady()).toBe(false)
      foldSpy.mockRestore()

      const live = store.startTrace({ module_id: 'agent', trigger: { type: 'message', summary: 'live' } })
      await store.whenIndexed()

      expect(log.isActiveIndexReady()).toBe(true)
      expect(log.ended(log.file('old-unended', oldStartedAt)).ended).toBe(true)
      expect(store.getTrace(live.trace_id)?.status).toBe('running')
      expect(log.ended(log.file(live.trace_id, live.started_at)).ended).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
