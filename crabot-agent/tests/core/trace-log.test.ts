import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { TraceLog } from '../../src/core/trace-log.js'
import type { AgentSpan, AgentTrace, ResumeCheckpoint } from '../../src/types.js'

let root: string
let log: TraceLog
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-log-')); log = new TraceLog(root) })
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }) })

const started_at = '2026-11-16T01:02:03.000Z'
function trace(): AgentTrace {
  return { trace_id: 't-1', module_id: 'agent', started_at, status: 'running', trigger: { type: 'task', summary: 'w' }, spans: [] }
}
function span(id: string): AgentSpan {
  return { span_id: id, trace_id: 't-1', type: 'tool_call', started_at, status: 'running', details: { tool_name: 'Read', input_summary: 'x' } }
}
function checkpoint(): ResumeCheckpoint {
  return { agent_version: '1', system_prompt: 's', messages: [], worker_state: { todo_items: [] } }
}

function appendScript() {
  log.start('t-1', started_at, 'agent', trace())
  log.append('t-1', started_at, { type: 'span_upsert', span: span('a') })
  log.append('t-1', started_at, { type: 'span_patch', span_id: 'a', patch: { status: 'completed', ended_at: started_at, duration_ms: 5 } })
  log.append('t-1', started_at, { type: 'checkpoint', checkpoint: checkpoint() })
  log.append('t-1', started_at, { type: 'span_upsert', span: span('b') })
  log.append('t-1', started_at, { type: 'trace_end', status: 'completed', ended_at: started_at })
}

describe('append-only trace log', () => {
  it('folds span upserts/patches, checkpoint and end into a trace', () => {
    appendScript()
    const folded = log.fold('t-1', started_at)
    expect(folded?.ended).toBe(true)
    expect(folded?.trace.status).toBe('completed')
    expect(folded?.trace.spans).toHaveLength(2)
    expect(folded?.trace.spans[0]).toMatchObject({ span_id: 'a', status: 'completed', duration_ms: 5 })
    expect((folded?.trace as AgentTrace).resume_checkpoint?.agent_version).toBe('1')
  })

  it('chunked fold produces the same trace as the synchronous fold', async () => {
    appendScript()
    const file = log.file('t-1', started_at)
    const sync = new TraceLog(root).foldFile(file)
    const chunked = await new TraceLog(root).foldFileChunked(file, 0)
    expect(chunked?.ended).toBe(sync?.ended)
    expect(chunked?.trace).toEqual(sync?.trace)
    expect(chunked?.seqs).toEqual(sync?.seqs)
  })

  it('ignores one partial trailing line and keeps earlier records', () => {
    appendScript()
    const file = log.file('t-1', started_at)
    fs.appendFileSync(file, '{"v":1,"type":"span_up', 'utf-8')
    expect(log.fold('t-1', started_at)?.ended).toBe(true)
    expect(log.lastSeq('t-1', started_at)).toBe(5)
  })

  it('detects a missing or partial header', () => {
    log.start('t-1', started_at, 'agent', trace())
    expect(log.hasHeader(log.file('t-1', started_at))).toBe(true)
    fs.truncateSync(log.file('t-1', started_at), 5)
    expect(log.hasHeader(log.file('t-1', started_at))).toBe(false)
  })

  it('keeps seq strictly increasing across window reads', () => {
    log.start('t-1', started_at, 'agent', trace())
    expect(log.append('t-1', started_at, { type: 'span_upsert', span: span('a') })).toBe(1)
    log.window('t-1', started_at, 0)
    expect(log.append('t-1', started_at, { type: 'span_upsert', span: span('b') })).toBe(2)
    expect(log.append('t-1', started_at, { type: 'span_upsert', span: span('c') })).toBe(3)
  })

  it('truncates a partial tail before a restarted writer appends', () => {
    log.start('t-1', started_at, 'agent', trace())
    log.append('t-1', started_at, { type: 'span_upsert', span: span('a') })
    fs.appendFileSync(log.file('t-1', started_at), '{"v":1,"tra', 'utf-8')
    const restarted = new TraceLog(root)
    restarted.append('t-1', started_at, { type: 'span_upsert', span: span('b') })
    expect(restarted.fold('t-1', started_at)?.trace.spans.map((item) => item.span_id)).toEqual(['a', 'b'])
  })

  it('skips a corrupt middle line but keeps later records', () => {
    log.start('t-1', started_at, 'agent', trace())
    log.append('t-1', started_at, { type: 'span_upsert', span: span('a') })
    fs.appendFileSync(log.file('t-1', started_at), 'not json\n', 'utf-8')
    log.append('t-1', started_at, { type: 'span_upsert', span: span('b') })
    expect(log.fold('t-1', started_at)?.trace.spans.map((item) => item.span_id)).toEqual(['a', 'b'])
  })

  it('expires only finished traces and never an active one', () => {
    const old = Date.now() - 8 * 86_400_000
    const oldIso = new Date(old).toISOString()
    log.start('t-1', started_at, 'agent', trace())
    log.append('t-1', started_at, { type: 'trace_end', status: 'completed', ended_at: oldIso, ts: oldIso })
    log.start('t-2', started_at, 'agent', { ...trace(), trace_id: 't-2' })
    const deletable = log.deletable(Date.now() - 7 * 86_400_000)
    expect(deletable.map(item => path.basename(item.file))).toEqual(['t-1.jsonl'])
  })

  it('treats an outcome patch after the end marker as finished, and a new header as reopened', () => {
    appendScript()
    log.append('t-1', started_at, { type: 'outcome_patch', outcome: { summary: 'later metadata' } })
    expect(log.ended(log.file('t-1', started_at)).ended).toBe(true)
    log.append('t-1', started_at, { type: 'trace_start', kind: 'agent', trace: { ...trace(), status: 'running' } })
    expect(log.ended(log.file('t-1', started_at)).ended).toBe(false)
  })

  it('compacts at the latest checkpoint and keeps the resume state', () => {
    appendScript()
    expect(log.compact('t-1', started_at, 1)).toBe(true)
    const folded = log.fold('t-1', started_at)
    expect(folded?.trace.spans.map(item => item.span_id)).toEqual(['b'])
    expect(folded?.trace.resume_checkpoint?.agent_version).toBe('1')
    expect(folded?.ended).toBe(true)
  })

  it('compacts without a checkpoint by keeping a tail budget', () => {
    log.start('t-1', started_at, 'agent', trace())
    for (let index = 0; index < 20; index++) log.append('t-1', started_at, { type: 'span_upsert', span: span(String(index)) })
    const before = log.fold('t-1', started_at)!
    log.compact('t-1', started_at, 800)
    const after = log.fold('t-1', started_at)!
    expect(after.trace.spans.length).toBeLessThan(before.trace.spans.length)
    expect(after.trace.spans.length).toBeGreaterThan(0)
    expect(after.trace.spans.at(-1)).toMatchObject({ span_id: '19' })
  })

  it('window() reads appended deltas incrementally without full-file readFileSync', () => {
    log.start('t-1', started_at, 'agent', trace())
    expect(log.window('t-1', started_at, 0)).toEqual({ spans: [], lastSeq: 0 })

    const readSpy = vi.spyOn(fs, 'readFileSync')
    readSpy.mockClear()

    expect(log.window('t-1', started_at, 0)).toEqual({ spans: [], lastSeq: 0 })
    log.append('t-1', started_at, { type: 'span_upsert', span: span('a') })
    const w1 = log.window('t-1', started_at, 0)
    log.append('t-1', started_at, { type: 'span_patch', span_id: 'a', patch: { status: 'completed', ended_at: started_at, duration_ms: 5, details: { output_summary: '中文增量输出' } } })
    const w2 = log.window('t-1', started_at, 1)
    log.append('t-1', started_at, { type: 'checkpoint', checkpoint: checkpoint() })
    const w3 = log.window('t-1', started_at, 0)
    log.append('t-1', started_at, { type: 'outcome_patch', outcome: { summary: 'done' } })
    log.append('t-1', started_at, { type: 'trace_end', status: 'completed', ended_at: started_at })
    const w4 = log.window('t-1', started_at, 0)
    const w5 = log.window('t-1', started_at, 0)

    expect(readSpy).not.toHaveBeenCalled()
    readSpy.mockRestore()

    expect(w1).toMatchObject({ lastSeq: 1, spans: [{ seq: 1, span: { span_id: 'a', status: 'running' } }] })
    expect(w2?.spans[0].span.status).toBe('completed')
    expect(w2?.spans[0].span.details).toMatchObject({ output_summary: '中文增量输出' })
    expect(w3).toEqual({ spans: w2?.spans, lastSeq: 3 })
    expect(w4).toEqual(new TraceLog(root).window('t-1', started_at, 0))
    expect(w5).toEqual(w4)
  })

  it('window() resets folded state cleanly when trace_start or snapshot reopens incrementally', () => {
    log.start('t-1', started_at, 'agent', trace())
    log.append('t-1', started_at, { type: 'span_upsert', span: span('a') })
    expect(log.window('t-1', started_at, 0)?.spans.map(item => item.span.span_id)).toEqual(['a'])

    log.append('t-1', started_at, { type: 'snapshot', kind: 'agent', trace: { ...trace(), spans: [span('seed')] } })
    log.append('t-1', started_at, { type: 'span_patch', span_id: 'seed', patch: { status: 'completed', duration_ms: 12 } })
    log.append('t-1', started_at, { type: 'span_upsert', span: span('b') })

    const updated = log.window('t-1', started_at, 0)
    expect(updated).toEqual(new TraceLog(root).window('t-1', started_at, 0))
    expect(updated?.spans.map(item => item.span.span_id)).toEqual(['seed', 'b'])
    expect(updated?.spans[0].span).toMatchObject({ status: 'completed', duration_ms: 12 })

    log.append('t-1', started_at, { type: 'trace_start', kind: 'agent', trace: { ...trace(), spans: [] } })
    const reopened = log.window('t-1', started_at, 0)
    expect(reopened).toEqual(new TraceLog(root).window('t-1', started_at, 0))
    expect(reopened?.spans).toEqual([])
    expect(reopened?.lastSeq).toBe(5)
  })

  it('window() ignores partial trailing bytes and recovers after another writer repairs the tail', () => {
    log.start('t-1', started_at, 'agent', trace())
    log.append('t-1', started_at, { type: 'span_upsert', span: span('a') })
    const file = log.file('t-1', started_at)
    expect(log.window('t-1', started_at, 0)?.spans.map(item => item.span.span_id)).toEqual(['a'])

    fs.appendFileSync(file, '{"v":1,"type":"span_up', 'utf-8')
    expect(log.window('t-1', started_at, 0)).toEqual({ spans: [expect.objectContaining({ seq: 1 })], lastSeq: 1 })

    new TraceLog(root).append('t-1', started_at, { type: 'span_upsert', span: span('b') })
    const afterRepair = log.window('t-1', started_at, 0)
    expect(afterRepair?.spans.map(item => item.span.span_id)).toEqual(['a', 'b'])
    expect(afterRepair).toEqual(new TraceLog(root).window('t-1', started_at, 0))
  })

  it('window() invalidates cache on compact()', () => {
    log.start('t-1', started_at, 'agent', trace())
    log.append('t-1', started_at, { type: 'span_upsert', span: span('a') })
    log.append('t-1', started_at, { type: 'checkpoint', checkpoint: checkpoint() })
    log.append('t-1', started_at, { type: 'span_upsert', span: span('b') })
    expect(log.window('t-1', started_at, 0)?.spans.map(item => item.span.span_id)).toEqual(['a', 'b'])

    expect(log.compact('t-1', started_at, 1)).toBe(true)
    const afterCompact = log.window('t-1', started_at, 0)
    expect(afterCompact?.spans.map(item => item.span.span_id)).toEqual(['b'])
    expect(afterCompact).toEqual(new TraceLog(root).window('t-1', started_at, 0))
  })

  it('lastSeq() reads tail chunks without full-file readFileSync even across large records', () => {
    expect(log.lastSeq('missing', started_at)).toBe(0)
    log.start('t-1', started_at, 'agent', trace())
    for (let i = 0; i < 600; i++) {
      log.append('t-1', started_at, {
        type: 'span_upsert',
        span: { ...span(`s-${i}`), details: { tool_name: 'Read', input_summary: 'x'.repeat(200) } },
      })
    }
    const largeSeq = log.append('t-1', started_at, {
      type: 'checkpoint',
      checkpoint: { agent_version: '1', system_prompt: 'p'.repeat(90_000), messages: [], worker_state: { todo_items: [] } },
    })
    const file = log.file('t-1', started_at)
    expect(fs.statSync(file).size).toBeGreaterThan(150_000)
    fs.appendFileSync(file, '{"v":1,"broken":', 'utf-8')

    const readSpy = vi.spyOn(fs, 'readFileSync')
    readSpy.mockClear()

    expect(new TraceLog(root).lastSeq('t-1', started_at)).toBe(largeSeq)
    expect(readSpy).not.toHaveBeenCalled()

    const emptyFile = log.file('t-empty', started_at)
    fs.mkdirSync(path.dirname(emptyFile), { recursive: true })
    fs.writeFileSync(emptyFile, '', 'utf-8')
    expect(new TraceLog(root).lastSeq('t-empty', started_at)).toBe(0)
  })

  it('tracks _active refs, .active-ready, outcome_patch, and cleans invalid refs', () => {
    expect(log.isActiveIndexReady()).toBe(false)
    // Does not create traces-v4 directory eagerly when absent.
    log.markActiveIndexReady()
    expect(fs.existsSync(path.join(root, 'traces-v4'))).toBe(false)

    log.start('t-1', started_at, 'agent', trace())
    expect(log.isActiveIndexReady()).toBe(true)
    expect(log.activeFiles().map((entry) => entry.traceId)).toEqual(['t-1'])

    log.append('t-1', started_at, { type: 'trace_end', status: 'completed', ended_at: started_at })
    expect(log.activeFiles()).toEqual([])

    log.append('t-1', started_at, { type: 'outcome_patch', outcome: { summary: 'patched after end' } })
    expect(log.activeFiles()).toEqual([])

    log.ensureActive('t-1', started_at)
    expect(log.activeFiles().map((entry) => entry.traceId)).toEqual(['t-1'])
    log.remove(log.file('t-1', started_at))
    expect(log.activeFiles()).toEqual([])

    const activeDir = path.join(root, 'traces-v4', '_active')
    fs.mkdirSync(activeDir, { recursive: true })
    fs.writeFileSync(path.join(activeDir, 'escape.ref'), JSON.stringify({ file: '../outside.jsonl' }))
    fs.writeFileSync(path.join(activeDir, 'broken.ref'), '{bad json')
    fs.writeFileSync(path.join(activeDir, 'missing.ref'), JSON.stringify({ file: '2026-11-16/missing.jsonl' }))
    expect(log.activeFiles()).toEqual([])
    expect(fs.readdirSync(activeDir)).toEqual([])
  })

  it('recentFiles(days) filters UTC date directories and reports hasOlderDates', () => {
    log.start('t-old', '2026-11-10T01:02:03.000Z', 'agent', { ...trace(), trace_id: 't-old', started_at: '2026-11-10T01:02:03.000Z' })
    log.start('t-yest', '2026-11-15T01:02:03.000Z', 'agent', { ...trace(), trace_id: 't-yest', started_at: '2026-11-15T01:02:03.000Z' })
    log.start('t-today', '2026-11-16T01:02:03.000Z', 'agent', { ...trace(), trace_id: 't-today', started_at: '2026-11-16T01:02:03.000Z' })

    const recent2 = log.recentFiles(2, new Date('2026-11-16T08:00:00.000Z'))
    expect(recent2.hasOlderDates).toBe(true)
    expect(recent2.files.map((f) => path.basename(f, '.jsonl')).sort()).toEqual(['t-today', 't-yest'])

    const recent10 = log.recentFiles(10, new Date('2026-11-16T08:00:00.000Z'))
    expect(recent10.hasOlderDates).toBe(false)
    expect(recent10.files.map((f) => path.basename(f, '.jsonl')).sort()).toEqual(['t-old', 't-today', 't-yest'])
  })
})
