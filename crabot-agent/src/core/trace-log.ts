import fs from 'node:fs'
import path from 'node:path'
import type { AgentSpan, AgentSpanDetails, AgentTrace, ResumeCheckpoint } from '../types.js'
import type { ManagerEpisodeSpan, ManagerEpisodeTrace } from '../manager/trace-types.js'

// Append-only trace log. One file per trace; every mutation is one small record.
// The in-memory trace is a fold; the ending record is the only "closed" marker.
// Line format is newline-delimited JSON. A trailing partial line is ignored on read.

export type TraceKind = 'agent' | 'manager_episode'
type Trace = AgentTrace | ManagerEpisodeTrace
type Span = AgentSpan | ManagerEpisodeSpan

interface Base {
  v: 1
  trace_id: string
  seq: number
  ts: string
}

export type TraceLogRecord =
  | (Base & { type: 'trace_start'; kind: TraceKind; trace: Trace })
  | (Base & { type: 'snapshot'; kind: TraceKind; trace: Trace })
  | (Base & { type: 'span_upsert'; span: Span })
  | (Base & { type: 'span_patch'; span_id: string; patch: { status?: 'completed' | 'failed'; ended_at?: string; duration_ms?: number; details?: unknown } })
  | (Base & { type: 'checkpoint'; checkpoint: ResumeCheckpoint })
  | (Base & { type: 'outcome_patch'; outcome: NonNullable<AgentTrace['outcome']> })
  | (Base & { type: 'trace_end'; status: 'completed' | 'failed'; ended_at: string; duration_ms?: number; outcome?: AgentTrace['outcome']; total_usage?: AgentTrace['total_usage'] })

type RecordInput = { [K in TraceLogRecord['type']]: Omit<Extract<TraceLogRecord, { type: K }>, 'v' | 'trace_id' | 'seq' | 'ts'> }[TraceLogRecord['type']] & { ts?: string }

export interface FoldedTrace {
  kind: TraceKind
  trace: Trace
  ended: boolean
  /** span_id -> seq of its last upsert; used for seq windows. */
  seqs: Map<string, number>
}

const END_MARKER_BYTES = 16 * 1024
const WINDOW_CACHE_LIMIT = 64

interface WindowCacheEntry {
  file: string
  dev: bigint
  ino: bigint
  size: number
  mtimeNs: bigint
  ctimeNs: bigint
  /** Byte offset immediately after the last complete '\n' applied into `state`. */
  offset: number
  state: FoldedTrace | undefined
  spanIndices: Map<string, number>
  lastSeq: number
}

function clone<T>(value: T): T { return structuredClone(value) }

/** Folds complete records; malformed lines and a partial trailing line are skipped. */
function apply(
  state: FoldedTrace | undefined,
  record: TraceLogRecord,
  spanIndices?: Map<string, number>,
): FoldedTrace | undefined {
  if (record.type === 'trace_start' || record.type === 'snapshot') {
    const next: FoldedTrace = { kind: record.kind, trace: clone(record.trace), ended: false, seqs: new Map() }
    if (record.type === 'trace_start') next.trace.status = 'running'
    if (spanIndices) {
      spanIndices.clear()
      const spans = next.trace.spans as Span[]
      for (let i = 0; i < spans.length; i++) spanIndices.set(spans[i].span_id, i)
    }
    return next
  }
  if (!state) return undefined
  const trace = state.trace as AgentTrace & ManagerEpisodeTrace
  switch (record.type) {
    case 'span_upsert': {
      const spans = trace.spans as Span[]
      const index = spanIndices
        ? (spanIndices.get(record.span.span_id) ?? -1)
        : spans.findIndex((span) => span.span_id === record.span.span_id)
      const cloned = clone(record.span)
      if (index < 0) {
        if (spanIndices) spanIndices.set(cloned.span_id, spans.length)
        spans.push(cloned)
      } else {
        spans[index] = cloned
      }
      state.seqs.set(record.span.span_id, record.seq)
      break
    }
    case 'span_patch': {
      const spans = trace.spans as Span[]
      const index = spanIndices
        ? (spanIndices.get(record.span_id) ?? -1)
        : spans.findIndex((item) => item.span_id === record.span_id)
      if (index < 0) break
      const span = { ...spans[index] }
      if (record.patch.status) span.status = record.patch.status
      if (record.patch.ended_at) span.ended_at = record.patch.ended_at
      if (record.patch.duration_ms !== undefined) span.duration_ms = record.patch.duration_ms
      if (record.patch.details !== undefined) span.details = clone(record.patch.details) as AgentSpanDetails
      spans[index] = span
      break
    }
    case 'checkpoint': trace.resume_checkpoint = clone(record.checkpoint); break
    case 'outcome_patch': trace.outcome = { ...(trace.outcome ?? { summary: '' }), ...clone(record.outcome) }; break
    case 'trace_end':
      trace.status = record.status
      trace.ended_at = record.ended_at
      if (record.duration_ms !== undefined) trace.duration_ms = record.duration_ms
      if (record.outcome) trace.outcome = clone(record.outcome)
      if (record.total_usage) trace.total_usage = clone(record.total_usage)
      state.ended = true
      break
  }
  return state
}

function parseRecords(content: string, completeOnly = false): TraceLogRecord[] {
  const records: TraceLogRecord[] = []
  const lines = content.split('\n')
  const limit = completeOnly ? lines.length - 1 : lines.length
  const warnBefore = completeOnly ? limit : lines.length - 2
  for (let index = 0; index < limit; index++) {
    const line = lines[index]
    if (!line.trim()) continue
    try {
      const parsed = JSON.parse(line) as TraceLogRecord
      if (parsed.v !== 1 || typeof parsed.type !== 'string') throw new Error('invalid record')
      records.push(parsed)
    } catch {
      // A tail left by a crash is expected; any other bad line is reported but never blocks the trace.
      if (index < warnBefore) console.warn(`[TraceLog] skipping corrupt line ${index + 1}`)
    }
  }
  return records
}

function applyCompleteBuffer(
  buffer: Buffer,
  lastNl: number,
  state: FoldedTrace | undefined,
  spanIndices: Map<string, number>,
  lastSeq: number,
): { state: FoldedTrace | undefined; lastSeq: number } {
  for (const record of parseRecords(buffer.toString('utf-8', 0, lastNl + 1), true)) {
    state = apply(state, record, spanIndices)
    lastSeq = record.seq
  }
  return { state, lastSeq }
}

function readHandleRangeSync(handle: number, offset: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0)
  const buffer = Buffer.allocUnsafe(length)
  let total = 0
  while (total < length) {
    const read = fs.readSync(handle, buffer, total, length - total, offset + total)
    if (read === 0) break
    total += read
  }
  return total === length ? buffer : buffer.subarray(0, total)
}

function readRangeSync(file: string, offset: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0)
  const handle = fs.openSync(file, 'r')
  try { return readHandleRangeSync(handle, offset, length) } finally { fs.closeSync(handle) }
}

export class TraceLog {
  private readonly nextSeq = new Map<string, number>()
  private readonly handles = new Map<string, number>()
  private readonly known = new Set<string>()
  private readonly activeIds = new Set<string>()
  private readonly directories = new Set<string>()
  private readonly windowCache = new Map<string, WindowCacheEntry>()
  constructor(private readonly root: string) {}

  private v4Root(): string { return path.join(this.root, 'traces-v4') }
  private activeDir(): string { return path.join(this.v4Root(), '_active') }
  private activeReadyPath(): string { return path.join(this.v4Root(), '.active-ready') }
  private activeRefPath(traceId: string): string {
    return path.join(this.activeDir(), `${encodeURIComponent(traceId)}.ref`)
  }

  private ensureDir(directory: string): void {
    if (this.directories.has(directory)) return
    fs.mkdirSync(directory, { recursive: true })
    this.directories.add(directory)
  }

  private markActive(traceId: string, startedAt: string): void {
    const dir = this.activeDir()
    this.ensureDir(dir)
    const rel = `${startedAt.slice(0, 10)}/${traceId}.jsonl`
    fs.writeFileSync(this.activeRefPath(traceId), JSON.stringify({ file: rel }) + '\n', 'utf-8')
    this.activeIds.add(traceId)
  }

  ensureActive(traceId: string, startedAt: string): void {
    if (this.activeIds.has(traceId)) return
    if (fs.existsSync(this.activeRefPath(traceId))) {
      this.activeIds.add(traceId)
      return
    }
    this.markActive(traceId, startedAt)
  }

  private clearActive(traceId: string): void {
    this.activeIds.delete(traceId)
    try { fs.rmSync(this.activeRefPath(traceId), { force: true }) } catch { /* best effort */ }
  }

  isActiveIndexReady(): boolean {
    return fs.existsSync(this.activeReadyPath())
  }

  markActiveIndexReady(): void {
    const v4 = this.v4Root()
    if (!fs.existsSync(v4) || !fs.statSync(v4).isDirectory()) return
    fs.writeFileSync(this.activeReadyPath(), '1\n', 'utf-8')
  }

  removeActiveRef(refFile: string): void {
    try { fs.rmSync(refFile, { force: true }) } catch { /* best effort */ }
  }

  activeFiles(): Array<{ refFile: string; file: string; traceId: string }> {
    const activeDir = this.activeDir()
    if (!fs.existsSync(activeDir)) return []
    const v4Root = path.resolve(this.v4Root())
    const result: Array<{ refFile: string; file: string; traceId: string }> = []
    for (const name of fs.readdirSync(activeDir).sort()) {
      if (!name.endsWith('.ref')) continue
      const refFile = path.join(activeDir, name)
      try {
        const traceId = decodeURIComponent(name.slice(0, -'.ref'.length))
        const parsed = JSON.parse(fs.readFileSync(refFile, 'utf-8')) as { file?: unknown }
        if (typeof parsed.file !== 'string' || !parsed.file) {
          this.removeActiveRef(refFile)
          continue
        }
        const resolved = path.resolve(v4Root, parsed.file)
        const rel = path.relative(v4Root, resolved)
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !rel.endsWith('.jsonl')) {
          this.removeActiveRef(refFile)
          continue
        }
        if (!fs.existsSync(resolved)) {
          this.removeActiveRef(refFile)
          continue
        }
        result.push({ refFile, file: resolved, traceId })
      } catch {
        this.removeActiveRef(refFile)
      }
    }
    return result
  }

  /** Whether this process already created the file (still verified by the caller on first use). */
  has(file: string): boolean { return this.known.has(file) }

  /** A readable first record is a header; a crash can leave the file without a complete one. */
  hasHeader(file: string): boolean {
    let handle: number
    try { handle = fs.openSync(file, 'r') } catch { return false }
    try {
      const buffer = Buffer.alloc(4096)
      const read = fs.readSync(handle, buffer, 0, buffer.length, 0)
      const first = buffer.toString('utf-8', 0, read).split('\n').find((line) => line.trim())
      if (!first) return false
      const record = JSON.parse(first) as TraceLogRecord
      return record.type === 'trace_start' || record.type === 'snapshot'
    } catch { return false } finally { fs.closeSync(handle) }
  }

  /** Drops a partial tail left by a crash so the next append cannot strand a bad line mid-file. */
  private repairTail(file: string): void {
    let size: number
    try { size = fs.statSync(file).size } catch { return }
    if (!size) return
    const handle = fs.openSync(file, 'r')
    try {
      const last = Buffer.alloc(1)
      fs.readSync(handle, last, 0, 1, size - 1)
      if (last[0] === 0x0a) return
      const chunk = 4096
      for (let end = size; end > 0;) {
        const start = Math.max(0, end - chunk)
        const buffer = Buffer.alloc(end - start)
        fs.readSync(handle, buffer, 0, buffer.length, start)
        const newline = buffer.lastIndexOf(0x0a)
        if (newline >= 0) {
          fs.truncateSync(file, start + newline + 1)
          this.invalidateWindowFile(file)
          console.warn(`[TraceLog] truncated partial tail in ${path.basename(file)}`)
          return
        }
        end = start
      }
      fs.truncateSync(file, 0)
      this.invalidateWindowFile(file)
    } finally { fs.closeSync(handle) }
  }

  private invalidateWindowFile(file: string): void {
    for (const [id, entry] of this.windowCache) {
      if (entry.file === file) this.windowCache.delete(id)
    }
  }

  private setWindowCache(traceId: string, entry: WindowCacheEntry): void {
    this.windowCache.delete(traceId)
    this.windowCache.set(traceId, entry)
    if (this.windowCache.size > WINDOW_CACHE_LIMIT) {
      const oldest = this.windowCache.keys().next().value
      if (oldest !== undefined) this.windowCache.delete(oldest)
    }
  }

  private write(file: string, line: string): void {
    let handle = this.handles.get(file)
    if (handle === undefined) {
      this.repairTail(file)
      handle = fs.openSync(file, 'a')
      this.handles.set(file, handle)
    }
    const bytes = Buffer.from(line)
    let written = 0
    while (written < bytes.length) written += fs.writeSync(handle, bytes, written)
  }

  /** Releases the append handle; later appends reopen the file. */
  close(traceId: string, startedAt: string): void {
    const file = this.file(traceId, startedAt)
    const handle = this.handles.get(file)
    if (handle === undefined) return
    this.handles.delete(file)
    try { fs.closeSync(handle) } catch { /* already closed */ }
  }

  private directory(startedAt: string): string {
    return path.join(this.root, 'traces-v4', startedAt.slice(0, 10))
  }

  /** Finds a trace file without an index; dates are scanned in order. */
  find(traceId: string): string | undefined {
    const root = path.join(this.root, 'traces-v4')
    if (!fs.existsSync(root)) return undefined
    for (const date of fs.readdirSync(root)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue
      const file = path.join(root, date, `${traceId}.jsonl`)
      if (fs.existsSync(file)) return file
    }
    return undefined
  }

  file(traceId: string, startedAt: string): string {
    return path.join(this.directory(startedAt), `${traceId}.jsonl`)
  }

  start(traceId: string, startedAt: string, kind: TraceKind, trace: Trace): void {
    const file = this.file(traceId, startedAt)
    const freshV4 = !fs.existsSync(this.v4Root())
    this.ensureDir(path.dirname(file))
    this.known.add(file)
    // Mark active before creating the log so a crash right after write is discoverable.
    this.markActive(traceId, startedAt)
    if (freshV4) this.markActiveIndexReady()
    this.write(file, JSON.stringify({ v: 1, trace_id: traceId, seq: 0, ts: new Date().toISOString(), type: 'trace_start', kind, trace }) + '\n')
    this.nextSeq.set(traceId, 1)
  }

  append(traceId: string, startedAt: string, record: RecordInput): number {
    const file = this.file(traceId, startedAt)
    if (record.type === 'trace_start' || record.type === 'snapshot') this.markActive(traceId, startedAt)
    else if (record.type !== 'trace_end' && record.type !== 'outcome_patch') this.ensureActive(traceId, startedAt)
    const seq = this.nextSeq.get(traceId) ?? this.lastSeq(traceId, startedAt) + 1
    this.write(file, JSON.stringify({ ...record, v: 1, trace_id: traceId, seq, ts: record.ts ?? new Date().toISOString() }) + '\n')
    this.nextSeq.set(traceId, seq + 1)
    if (record.type === 'trace_end') this.clearActive(traceId)
    return seq
  }

  read(traceId: string, startedAt: string, fromSeq = 0): TraceLogRecord[] {
    try {
      return parseRecords(fs.readFileSync(this.file(traceId, startedAt), 'utf-8')).filter((record) => record.seq >= fromSeq)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }

  fold(traceId: string, startedAt: string): FoldedTrace | undefined {
    let state: FoldedTrace | undefined
    const spanIndices = new Map<string, number>()
    const records = this.read(traceId, startedAt)
    for (const record of records) state = apply(state, record, spanIndices)
    const last = records.at(-1)
    if (last) this.nextSeq.set(traceId, last.seq + 1)
    return state
  }

  /** Spans upserted at or after fromSeq, with their seqs; undefined when the file is missing. */
  window(traceId: string, startedAt: string, fromSeq: number): { spans: Array<{ span: Span; seq: number }>; lastSeq: number } | undefined {
    const file = this.file(traceId, startedAt)
    let stat: fs.BigIntStats
    try { stat = fs.statSync(file, { bigint: true }) } catch {
      this.windowCache.delete(traceId)
      return undefined
    }
    const size = Number(stat.size)
    let cached = this.windowCache.get(traceId)
    if (
      cached &&
      cached.file === file &&
      cached.dev === stat.dev &&
      cached.ino === stat.ino &&
      cached.size === size &&
      cached.mtimeNs === stat.mtimeNs &&
      cached.ctimeNs === stat.ctimeNs
    ) {
      this.windowCache.delete(traceId)
      this.windowCache.set(traceId, cached)
    } else if (
      cached &&
      cached.file === file &&
      cached.dev === stat.dev &&
      cached.ino === stat.ino &&
      size >= cached.offset
    ) {
      const expectedDelta = size - cached.offset
      const delta = readRangeSync(file, cached.offset, expectedDelta)
      if (delta.length === expectedDelta) {
        const lastNl = delta.lastIndexOf(0x0a)
        if (lastNl >= 0) {
          const foldedDelta = applyCompleteBuffer(delta, lastNl, cached.state, cached.spanIndices, cached.lastSeq)
          cached.state = foldedDelta.state
          cached.lastSeq = foldedDelta.lastSeq
          cached.offset += lastNl + 1
        }
        cached.size = size
        cached.mtimeNs = stat.mtimeNs
        cached.ctimeNs = stat.ctimeNs
        this.windowCache.delete(traceId)
        this.windowCache.set(traceId, cached)
      } else {
        cached = undefined
      }
    } else {
      cached = undefined
    }
    if (!cached) {
      let raw: Buffer
      try { raw = readRangeSync(file, 0, size) } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          this.windowCache.delete(traceId)
          return undefined
        }
        throw error
      }
      const lastNl = raw.lastIndexOf(0x0a)
      const spanIndices = new Map<string, number>()
      const folded = lastNl >= 0
        ? applyCompleteBuffer(raw, lastNl, undefined, spanIndices, 0)
        : { state: undefined, lastSeq: 0 }
      cached = {
        file,
        dev: stat.dev,
        ino: stat.ino,
        size: raw.length,
        mtimeNs: stat.mtimeNs,
        ctimeNs: stat.ctimeNs,
        offset: lastNl >= 0 ? lastNl + 1 : 0,
        state: folded.state,
        spanIndices,
        lastSeq: folded.lastSeq,
      }
      this.setWindowCache(traceId, cached)
    }
    const folded = cached.state
    if (!folded) return undefined
    const spans: Array<{ span: Span; seq: number }> = []
    for (const span of folded.trace.spans as Span[]) {
      const seq = folded.seqs.get(span.span_id) ?? 0
      if (seq >= fromSeq) spans.push({ span, seq })
    }
    const lastSeq = cached.lastSeq
    this.nextSeq.set(traceId, lastSeq + 1)
    return { spans, lastSeq }
  }

  foldFile(file: string): FoldedTrace | undefined {
    let state: FoldedTrace | undefined
    const spanIndices = new Map<string, number>()
    const records = parseRecords(fs.readFileSync(file, 'utf-8'))
    for (const record of records) state = apply(state, record, spanIndices)
    const last = records.at(-1)
    if (last) this.nextSeq.set(last.trace_id, last.seq + 1)
    return state
  }

  /** Background-index variant of foldFile: yields the event loop in bounded slices. */
  async foldFileChunked(file: string, budgetMs = 50): Promise<FoldedTrace | undefined> {
    let state: FoldedTrace | undefined
    const spanIndices = new Map<string, number>()
    const records = parseRecords(fs.readFileSync(file, 'utf-8'))
    let lastYield = Date.now()
    for (const record of records) {
      state = apply(state, record, spanIndices)
      if (Date.now() - lastYield >= budgetMs) {
        await new Promise<void>((resolve) => setImmediate(resolve))
        lastYield = Date.now()
      }
    }
    const last = records.at(-1)
    if (last) this.nextSeq.set(last.trace_id, last.seq + 1)
    return state
  }

  /** Last complete record's seq; a partial tail is ignored. */
  lastSeq(traceId: string, startedAt: string): number {
    const file = this.file(traceId, startedAt)
    let handle: number
    try { handle = fs.openSync(file, 'r') } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
      throw error
    }
    try {
      const size = fs.fstatSync(handle).size
      if (!size) return 0
      for (let windowSize = 64 * 1024; ; windowSize *= 2) {
        const start = Math.max(0, size - windowSize)
        const buffer = readHandleRangeSync(handle, start, size - start)
        let text: string
        if (start > 0) {
          const firstNl = buffer.indexOf(0x0a)
          if (firstNl < 0) continue
          text = buffer.toString('utf-8', firstNl + 1)
        } else {
          text = buffer.toString('utf-8')
        }
        const lines = text.split('\n')
        for (let index = lines.length - 1; index >= 0; index--) {
          const line = lines[index]
          if (!line.trim()) continue
          try {
            const parsed = JSON.parse(line) as Partial<TraceLogRecord>
            if (parsed.v === 1 && typeof parsed.type === 'string' && typeof parsed.seq === 'number') {
              return parsed.seq
            }
          } catch { continue }
        }
        if (start === 0) return 0
      }
    } finally { fs.closeSync(handle) }
  }

  ended(file: string): { ended: boolean; ended_at?: string; size: number } {
    const stat = fs.statSync(file)
    const start = Math.max(0, stat.size - END_MARKER_BYTES)
    let tail = ''
    try {
      const handle = fs.openSync(file, 'r')
      try {
        const buffer = Buffer.alloc(stat.size - start)
        fs.readSync(handle, buffer, 0, buffer.length, start)
        tail = buffer.toString('utf-8')
      } finally { fs.closeSync(handle) }
    } catch { /* treat as active */ }
    const lines = tail.split('\n').filter((line) => line.trim())
    for (let index = lines.length - 1; index >= 0; index--) {
      try {
        const record = JSON.parse(lines[index]) as TraceLogRecord
        if (record.type === 'trace_end') return { ended: true, ended_at: record.ended_at, size: stat.size }
        // A new header reopens the trace; outcome/metadata patches do not.
        if (record.type === 'trace_start' || record.type === 'snapshot') return { ended: false, size: stat.size }
      } catch { continue }
    }
    return { ended: false, size: stat.size }
  }

  /** Rewrites an active file, keeping the header, the latest checkpoint and everything after it. */
  compact(traceId: string, startedAt: string, maxTailBytes: number): boolean {
    const file = this.file(traceId, startedAt)
    this.close(traceId, startedAt)
    let records: TraceLogRecord[]
    try { records = parseRecords(fs.readFileSync(file, 'utf-8')) } catch { return false }
    if (!records.length) return false
    const startIndex = records.findIndex((record) => record.type === 'trace_start' || record.type === 'snapshot')
    if (startIndex < 0) return false
    let checkpointIndex = -1
    for (let index = records.length - 1; index >= 0; index--) {
      if (records[index].type === 'checkpoint') { checkpointIndex = index; break }
    }
    // Always keep the header. With a checkpoint keep it and the record after; otherwise keep a byte budget tail.
    let cut = checkpointIndex > 0 ? checkpointIndex : records.length
    if (checkpointIndex < 0) {
      let bytes = 0
      for (let index = records.length - 1; index > startIndex; index--) {
        bytes += Buffer.byteLength(JSON.stringify(records[index]) + '\n')
        if (bytes > maxTailBytes) { cut = index + 1; break }
      }
    }
    if (cut <= startIndex + 1) return false
    const kept = [records[startIndex], ...records.slice(cut)]
    if (kept.length >= records.length) return false
    const temporary = `${file}.compact-${process.pid}`
    fs.writeFileSync(temporary, kept.map((record) => JSON.stringify(record)).join('\n') + '\n', 'utf-8')
    for (let attempt = 0; ; attempt++) {
      try { fs.renameSync(temporary, file); this.windowCache.delete(traceId); return true }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? ''
        if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(code) || attempt >= 8) {
          fs.rmSync(temporary, { force: true }); throw error
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * 2 ** attempt)
      }
    }
  }

  private dateDirectories(): Array<{ date: string; dir: string }> {
    const directory = this.v4Root()
    if (!fs.existsSync(directory)) return []
    const result: Array<{ date: string; dir: string }> = []
    for (const date of fs.readdirSync(directory)) {
      const day = path.join(directory, date)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue
      try { if (!fs.statSync(day).isDirectory()) continue } catch { continue }
      result.push({ date, dir: day })
    }
    return result.sort((a, b) => a.date.localeCompare(b.date))
  }

  files(): string[] {
    const result: string[] = []
    for (const { dir } of this.dateDirectories()) {
      for (const name of fs.readdirSync(dir)) if (name.endsWith('.jsonl')) result.push(path.join(dir, name))
    }
    return result
  }

  recentFiles(days: number, now = new Date()): { files: string[]; hasOlderDates: boolean } {
    const span = Math.max(1, Math.floor(days))
    const cutoffDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (span - 1)))
      .toISOString()
      .slice(0, 10)
    const files: string[] = []
    let hasOlderDates = false
    for (const { date, dir } of this.dateDirectories()) {
      if (date < cutoffDate) {
        hasOlderDates = true
        continue
      }
      for (const name of fs.readdirSync(dir)) if (name.endsWith('.jsonl')) files.push(path.join(dir, name))
    }
    return { files, hasOlderDates }
  }

  /** Finished traces older than cutoff, oldest first. Active files are never returned. */
  deletable(cutoffMs: number): Array<{ file: string; ended_ms: number; size: number }> {
    const result: Array<{ file: string; ended_ms: number; size: number }> = []
    for (const file of this.files()) {
      const state = this.ended(file)
      if (!state.ended) continue
      const endedMs = state.ended_at ? Date.parse(state.ended_at) : fs.statSync(file).mtimeMs
      if (!Number.isFinite(endedMs) || endedMs >= cutoffMs) continue
      result.push({ file, ended_ms: endedMs, size: state.size })
    }
    return result.sort((a, b) => a.ended_ms - b.ended_ms)
  }

  remove(file: string): void {
    this.known.delete(file)
    const traceId = path.basename(file, '.jsonl')
    this.nextSeq.delete(traceId)
    this.windowCache.delete(traceId)
    this.clearActive(traceId)
    for (const [path, handle] of this.handles) {
      if (path !== file) continue
      this.handles.delete(path)
      try { fs.closeSync(handle) } catch { /* already closed */ }
    }
    fs.rmSync(file, { force: true })
  }
}
