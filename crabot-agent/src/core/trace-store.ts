/**
 * TraceStore - Agent 执行 Trace 的 Ring Buffer 存储
 *
 * @see crabot-docs/protocols/protocol-agent-v2.md §8
 */

import { constants as bufferConstants } from 'node:buffer'
import * as fs from 'fs'
import * as path from 'path'

class JsonlBufferSplitter {
  private carry: Buffer[] = []
  private carryBytes = 0
  private skippingOversized = false
  private currentLineOffset = 0
  private fileOffset = 0

  constructor(private readonly maxLineBytes: number) {}

  *push(chunk: Buffer): Generator<{ line: string; offset: number }> {
    const chunkFilePos = this.fileOffset
    let start = 0
    while (start < chunk.length) {
      const nlIdx = chunk.indexOf(0x0a, start)
      if (nlIdx === -1) {
        const seg = chunk.subarray(start)
        if (!this.skippingOversized) {
          if (this.carryBytes + seg.length > this.maxLineBytes) {
            this.skippingOversized = true
            this.carry = []
            this.carryBytes = 0
          } else if (seg.length > 0) {
            // 同步读取复用同一块 read buffer，跨 chunk 残留必须拷贝。
            this.carry.push(Buffer.from(seg))
            this.carryBytes += seg.length
          }
        }
        break
      }
      const seg = chunk.subarray(start, nlIdx)
      if (this.skippingOversized || this.carryBytes + seg.length > this.maxLineBytes) {
        this.skippingOversized = false
        this.carry = []
        this.carryBytes = 0
      } else {
        const line = this.decodeLine(seg)
        this.carry = []
        this.carryBytes = 0
        const offset = this.currentLineOffset
        this.currentLineOffset = chunkFilePos + nlIdx + 1
        yield { line, offset }
        start = nlIdx + 1
        continue
      }
      this.currentLineOffset = chunkFilePos + nlIdx + 1
      start = nlIdx + 1
    }
    this.fileOffset += chunk.length
  }

  finish(): { line: string; offset: number } | undefined {
    if (this.skippingOversized || this.carryBytes === 0) return undefined
    const full = this.carry.length === 1 ? this.carry[0] : Buffer.concat(this.carry, this.carryBytes)
    const result = { line: JsonlBufferSplitter.decodeWithoutCr(full), offset: this.currentLineOffset }
    this.carry = []
    this.carryBytes = 0
    return result
  }

  private decodeLine(tail: Buffer): string {
    if (this.carry.length === 0) return JsonlBufferSplitter.decodeWithoutCr(tail)
    const parts = tail.length > 0 ? [...this.carry, tail] : this.carry
    return JsonlBufferSplitter.decodeWithoutCr(Buffer.concat(parts, this.carryBytes + tail.length))
  }

  private static decodeWithoutCr(buf: Buffer): string {
    const end = buf.length > 0 && buf[buf.length - 1] === 0x0d ? buf.length - 1 : buf.length
    return buf.toString('utf-8', 0, end)
  }
}

/** 同步分块流式扫描 JSONL 文件，避开整文件读入触发 V8 最大字符串长度限制，并提供精确字节偏移。 */
export function forEachJsonlLineSync(
  filePath: string,
  onLine: (line: string, byteOffset: number) => void,
  options: { chunkBytes?: number; maxLineBytes?: number } = {},
): void {
  const chunkBytes = Math.max(1, Math.floor(options.chunkBytes ?? 1024 * 1024))
  const maxLineBytes = Math.max(1, Math.floor(options.maxLineBytes ?? bufferConstants.MAX_STRING_LENGTH))
  const splitter = new JsonlBufferSplitter(maxLineBytes)
  const buf = Buffer.allocUnsafe(chunkBytes)
  const fd = fs.openSync(filePath, 'r')
  try {
    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, chunkBytes, null)
      if (bytesRead === 0) break
      for (const entry of splitter.push(buf.subarray(0, bytesRead))) {
        onLine(entry.line, entry.offset)
      }
    }
    const last = splitter.finish()
    if (last) onLine(last.line, last.offset)
  } finally {
    fs.closeSync(fd)
  }
}

/** 异步分块流式扫描 JSONL 文件（按原始字节找换行并重组多字节 UTF-8），防止单行或整文件超限。 */
export async function forEachJsonlLineAsync(
  filePath: string,
  onLine: (line: string, byteOffset: number) => void | Promise<void>,
  options: { highWaterMark?: number; maxLineBytes?: number } = {},
): Promise<void> {
  const highWaterMark = Math.max(1, Math.floor(options.highWaterMark ?? 1024 * 1024))
  const maxLineBytes = Math.max(1, Math.floor(options.maxLineBytes ?? bufferConstants.MAX_STRING_LENGTH))
  const splitter = new JsonlBufferSplitter(maxLineBytes)
  const stream = fs.createReadStream(filePath, { highWaterMark })
  try {
    for await (const chunk of stream) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf-8') : chunk
      for (const entry of splitter.push(buf)) {
        await onLine(entry.line, entry.offset)
      }
    }
    const last = splitter.finish()
    if (last) await onLine(last.line, last.offset)
  } finally {
    stream.destroy()
  }
}
import type { AgentTrace, AgentSpan, AgentSpanType, AgentSpanDetails, TokenUsage } from '../types.js'
import { aggregateUsage } from './trace-usage.js'
import { TraceLog } from './trace-log.js'
import {
  isValidManagerEpisodeTrace,
  parseTraceRecordLine,
  wrapManagerEpisodeRecord,
  type ManagerEpisodeHumanInput,
  type ManagerEpisodeHumanInputs,
  type ManagerEpisodeSpan,
  type ManagerEpisodeTrace,
  type ManagerEpisodeTrigger,
  type ManagerEpisodeUsage,
} from '../manager/trace-types.js'
import { truncatePreview } from '../manager/inbound-status.js'
import type { ManagerKey } from '../workers/harness/ledger-types.js'
import { isWorkerRuntimeEvent } from '../workers/builtin/runtime-observation.js'

export interface SpanWithMeta {
  span_id: string
  parent_span_id?: string
  trace_id: string
  type: AgentSpanType
  started_at: string
  ended_at?: string
  duration_ms?: number
  status: 'running' | 'completed' | 'failed'
  details: AgentSpanDetails
  children_count: number
}

export interface TraceTree {
  task_id: string
  tree: {
    fronts: TraceIndexEntry[]
    /** 一个 task 可能有多条 worker run（resume / 崩溃恢复续起时另起新 trace）；全部返回，按时间升序。 */
    workers: TraceIndexEntry[]
    subagents: TraceIndexEntry[]
  }
}

export interface TraceIndexEntry {
  trace_id: string
  related_task_id?: string
  parent_trace_id?: string
  trigger_type: string
  trigger_summary: string
  trigger_task_type?: string
  started_at: string
  ended_at?: string
  duration_ms?: number
  status: 'running' | 'completed' | 'failed'
  outcome_summary?: string
  dispatch_actions?: Array<{
    kind?: string
    outcome?: string
    target_task_id?: string
    spawned_trace_id?: string
    target_task_completed_at?: string
  }>
  span_count: number
  /** 全 trace 的 token 用量汇总（持久化时聚合，rebuild 时按 spans 重算） */
  total_usage?: TokenUsage
  file: string
  file_offset: number
}

export class TraceStore {
  private traces: Map<string, AgentTrace> = new Map()
  private order: string[] = []
  private maxSize: number
  private persistDir: string | undefined
  private traceIndex: TraceIndexEntry[] = []
  private taskIndex: Map<string, string[]> = new Map()

  // ── Manager episode traces（protocol-agent-v3 §8.4）────────────────
  // 与 legacy AgentTrace 完全分离：独立 in-memory map + per-manager 索引；
  // 持久化行带 kind discriminator（无 kind 的历史行仍按 legacy 读取）；
  // 不进入 legacy taskIndex/TraceTree，legacy search/getFullTrace 不可见。
  private managerEpisodes: Map<string, ManagerEpisodeTrace> = new Map()
  /** running episode 集合：15s flush 只扫这里，不再全量遍历历史。 */
  private runningManagerEpisodeIds: Set<string> = new Set()
  /** 已收口 episode 的内存驻留顺序（LRU 驱逐依据）。 */
  private finishedManagerEpisodeOrder: string[] = []
  /** 全量 episode 的轻量日期索引（trace_id → started 日期）：cleanup 按日期文件删除时
   *  即使正文已被驱逐出内存也能正确清 index——每条只有几十字节。 */
  private managerEpisodeDates: Map<string, string> = new Map()
  /** 内存中保留的已收口 episode 上限：超出后最老的被驱逐（磁盘归档仍在，
   *  managerIndex/count 不受影响；list 只覆盖驻留窗口——与 legacy 的
   *  索引/正文分离同思路的简化版）。 */
  private static readonly MAX_FINISHED_MANAGER_EPISODES = 1000
  private managerIndex: Map<string, string[]> = new Map()
  private managerBadRecordCount = 0

  /** 旧版 running 文件只读兼容：启动时导入一次，不再由本实例写入。 */
  private readonly runningFlushFile: string
  private readonly archiveFilePrefix: string
  private readonly readableArchiveFilePrefixes: readonly string[]
  private readonly log?: TraceLog

  // ── Worker checkpoint resume 集合 ──────────────────────
  // flushWorkerCheckpoint 把 worker trace（含 resume_checkpoint）原子写到
  // traces-running-<taskId>.jsonl。启动时 loadResumableCheckpoints 把这些文件
  // 读进此 Map，等 admin 裁决（HOLD，不立即标 failed）。
  private resumableCheckpoints = new Map<string, { traceId: string; checkpoint: import('../types.js').ResumeCheckpoint }>()
  private readonly deferredBuiltinTraces = new Set<string>()
  private readonly idleBuiltinTraces = new Set<string>()
  private readonly activeTraceWriters = new Set<string>()

  // ── 历史索引后台构建 ────────────────────────────────────
  // 生产启动时历史归档可达 1 GB，同步解析会推迟 Agent 注册。deferHistoricalIndex
  // 模式下构造阶段只恢复当前进程状态，register() 后再分块构建历史索引；未完成时
  // 历史 reader 通过 whenIndexed() 等待，不返回不完整结果。
  /** 历史索引可用：同步模式恒为 true，后台构建完成（含失败）后也置 true。 */
  private historicalIndexReady: boolean
  private historyIndexPromise?: Promise<void>
  private deferredBuiltinReconciled = false
  /** 本进程启动后创建或接管的 trace/episode ID，后台历史扫描绝不将其误收口。 */
  private readonly sessionCreatedTraceIds = new Set<string>()
  /** 延迟裁决的全局 running 快照项；历史索引完成后按归档状态收口。 */
  private readonly deferredRunningSnapshot = new Map<string, 'legacy' | 'builtin'>()
  /** 索引从归档新载入的 running manager episode：只存在于归档、首次 flush 前崩溃的场景。 */
  private readonly indexedArchivedRunningEpisodeIds = new Set<string>()

  constructor(
    maxSize = 100,
    persistDir?: string,
    runningFlushFile = 'traces-running.jsonl',
    archiveFilePrefix = 'traces-',
    readableArchiveFilePrefixes: readonly string[] = [archiveFilePrefix],
    private readonly deferBuiltinRecovery = false,
    deferHistoricalIndex = false,
  ) {
    this.maxSize = maxSize
    this.persistDir = persistDir
    this.log = persistDir ? new TraceLog(persistDir) : undefined
    this.runningFlushFile = runningFlushFile
    this.archiveFilePrefix = archiveFilePrefix
    this.readableArchiveFilePrefixes = readableArchiveFilePrefixes
    this.historicalIndexReady = !(persistDir && deferHistoricalIndex)
    if (persistDir) {
      fs.mkdirSync(persistDir, { recursive: true })
      this.recoverTraceLog(deferHistoricalIndex)
      if (!deferHistoricalIndex) this.rebuildIndex()
      this.loadResumableCheckpoints()
      this.loadRunningTraces(deferHistoricalIndex)
      this.reconcileInterruptedResumableToolCalls()
    }
  }

  /**
   * 等待历史归档索引完成。deferHistoricalIndex=false 时立即返回。
   * 索引失败也会 resolve：reader 看到的是已成功加载的部分索引，而不是永久挂起。
   */
  whenIndexed(): Promise<void> {
    return this.startHistoricalIndexBuild()
  }

  /** 历史索引是否已可用（同步模式恒为 true）。 */
  isHistoricalIndexReady(): boolean {
    return this.historicalIndexReady
  }

  /** 索引从归档新载入的 running manager episode（不在启动 running 快照内）。 */
  archivedRunningManagerEpisodeIds(): ReadonlySet<string> {
    return this.indexedArchivedRunningEpisodeIds
  }

  /**
   * 启动历史归档索引构建（已就绪时立即返回）。幂等；caller（UnifiedAgent）在
   * register() 后调用，不 await。
   */
  startHistoricalIndexBuild(): Promise<void> {
    if (this.historicalIndexReady) return Promise.resolve()
    if (this.historyIndexPromise) return this.historyIndexPromise
    this.historyIndexPromise = this.buildHistoricalIndex()
      .catch((error) => {
        console.warn(`[TraceStore] history index build failed:`,
          error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        this.historicalIndexReady = true
      })
    return this.historyIndexPromise
  }

  /** 坏行计数 + 限频告警（同步 rebuild 与后台索引共用）。 */
  private warnMalformedArchiveLine(file: string, label: 'trace record' | 'legacy trace' | 'trace log', error?: unknown): void {
    this.managerBadRecordCount += 1
    if (this.managerBadRecordCount > 5 && this.managerBadRecordCount % 100 !== 0) return
    const message = `[TraceStore] skipped malformed ${label} (count=${this.managerBadRecordCount}) in ${file}`
    if (error === undefined) console.warn(message)
    else console.warn(`${message}:`, error instanceof Error ? error.message : String(error))
  }

  /**
   * 流式解析历史归档并分块让出事件循环。索引先写本地集合，完成后一次性合并，
   * 避免构建期间与运行时新写入互相覆盖，也避免逐条 findIndex 的 O(n²) 去重。
   */
  private async buildHistoricalIndex(): Promise<void> {
    if (!this.persistDir) return
    const startedAt = Date.now()
    const entries: TraceIndexEntry[] = []
    const entryPositions = new Map<string, number>()
    const episodes = new Map<string, ManagerEpisodeTrace>()
    let merged = false
    let lines = 0
    try {
      const names = (await fs.promises.readdir(this.persistDir))
        .filter((file) => this.readableArchiveFilePrefixes.some((prefix) => this.archiveDate(file, prefix) !== undefined))
        .sort()
      for (const file of names) {
        await forEachJsonlLineAsync(path.join(this.persistDir, file), async (line, offset) => {
          if (line.trim()) {
            const record = parseTraceRecordLine(line)
            if (record === null) {
              if (line.includes('"kind"')) this.warnMalformedArchiveLine(file, 'trace record')
            } else if (record.kind === 'manager_episode') {
              const existing = episodes.get(record.trace.trace_id)
              // 终态记录优先：不能被同 id 的旧 running 行覆盖。
              if (!existing || existing.status === 'running' || record.trace.status !== 'running') {
                episodes.set(record.trace.trace_id, record.trace)
              }
            } else {
              try {
                const trace = record.trace as AgentTrace
                const entry = this.traceToIndexEntry(trace, file, offset)
                const existingIdx = entryPositions.get(trace.trace_id)
                if (existingIdx !== undefined) entries[existingIdx] = entry
                else {
                  entryPositions.set(trace.trace_id, entries.length)
                  entries.push(entry)
                }
              } catch (lineError) {
                this.warnMalformedArchiveLine(file, 'legacy trace', lineError)
              }
            }
          }
          lines += 1
          if (lines % 50 === 0) await new Promise<void>((resolve) => setImmediate(resolve))
        })
      }
      entries.push(...await this.foldHistoricalTraceLogs(episodes))
      this.mergeHistoricalIndex(entries, episodes)
      merged = true
      console.log(
        `[TraceStore] history index built: files=${names.length} lines=${lines} ` +
        `traces=${entries.length} episodes=${episodes.size} ms=${Date.now() - startedAt}`,
      )
    } catch (error) {
      // 已读到的部分仍可用；read API 不应因后续文件损坏而永远等不到索引。
      if (!merged) this.mergeHistoricalIndex(entries, episodes)
      console.warn(`[TraceStore] history index build aborted:`,
        error instanceof Error ? error.message : String(error))
    } finally {
      try {
        this.finalizeDeferredRunningSnapshot()
      } catch (error) {
        console.warn(`[TraceStore] deferred running snapshot finalize failed:`,
          error instanceof Error ? error.message : String(error))
      }
    }
  }

  private mergeHistoricalIndex(entries: TraceIndexEntry[], episodes: Map<string, ManagerEpisodeTrace>): void {
    const positions = new Map<string, number>()
    for (let index = 0; index < this.traceIndex.length; index++) {
      positions.set(this.traceIndex[index].trace_id, index)
    }
    for (const entry of entries) {
      const existingIdx = positions.get(entry.trace_id)
      if (existingIdx !== undefined) {
        // 构造阶段从 running 快照建立的条目没有归档位置；补上真实 file/offset，
        // 否则该 trace 被 ring buffer 淘汰后永远读不回。
        if (!this.traceIndex[existingIdx].file || entry.file.startsWith(`traces-v4${path.sep}`)) {
          this.traceIndex[existingIdx] = entry
        }
        continue
      }
      positions.set(entry.trace_id, this.traceIndex.length)
      this.traceIndex.push(entry)
    }
    this.rebuildTaskIndex()
    for (const episode of episodes.values()) {
      const resident = this.managerEpisodes.get(episode.trace_id)
      // running 快照通常比归档更新；但归档已有终态说明 episode 在最后一次 flush
      // 之后收尾，必须用终态记录覆盖过期快照。正常启动在索引未就绪时不会先标
      // interrupted；这里仍兼容索引就绪后或外部提前收口的场景。
      const staleInterrupted = resident?.status === 'failed'
        && resident.outcome?.summary === '[interrupted: agent restarted]'
      if (!resident || ((resident.status === 'running' || staleInterrupted) && episode.status !== 'running')) {
        const wasRunning = resident?.status === 'running'
        this.loadManagerEpisode(episode)
        // 只存在于归档的 running episode（首次 15s flush 前崩溃）必须进入二次收口候选。
        if (episode.status === 'running' && !wasRunning) {
          this.indexedArchivedRunningEpisodeIds.add(episode.trace_id)
          this.log?.ensureActive(episode.trace_id, episode.started_at)
        }
      }
    }
  }

  /**
   * 历史索引完成后裁决构造阶段保留的全局 running 快照：
   * 归档已有记录则跳过（与同步路径一致），否则标 interrupted 并落盘。
   */
  private finalizeDeferredRunningSnapshot(): void {
    const now = new Date()
    for (const [traceId, kind] of this.deferredRunningSnapshot) {
      const trace = this.traces.get(traceId)
      if (!trace || trace.status !== 'running') continue
      if (kind === 'builtin') {
        // 索引完成前 first burst 已接管该化身：active writer 或已 idle 的 trace
        // 不再按“重启遗留”收口，保持 running 交给正常生命周期。
        if (this.activeTraceWriters.has(traceId) || this.idleBuiltinTraces.has(traceId)) continue
        const archived = this.readTraceFromIndex(traceId)
        if (!archived || (archived.status === 'running' && trace.spans.length >= archived.spans.length)) {
          this.deferredBuiltinTraces.add(traceId)
        } else {
          this.dropDeferredTrace(traceId)
        }
        continue
      }
      if (this.traceIndex.some((entry) => entry.trace_id === traceId)) {
        this.dropDeferredTrace(traceId)
        continue
      }
      this.finalizeInterruptedTrace(trace, now)
    }
    this.deferredRunningSnapshot.clear()
    // builtin 延迟恢复项在同步路径由 reconcileTraces 的 finish hook 收口；索引
    // 完成晚于该 hook 时在这里补做，避免它们永久停在 running。
    if (this.deferredBuiltinTraces.size > 0) this.reconcileDeferredBuiltinTraces()
  }

  private dropDeferredTrace(traceId: string): void {
    this.traces.delete(traceId)
    const index = this.order.indexOf(traceId)
    if (index !== -1) this.order.splice(index, 1)
    this.deferredBuiltinTraces.delete(traceId)
    this.idleBuiltinTraces.delete(traceId)
  }

  private static runningCheckpointFile(taskId: string): string {
    return `traces-running-${taskId}.jsonl`
  }

  /**
   * 把某 worker trace（含 resume_checkpoint）原子写到 per-task running 文件。
   * per-turn 调用；tmp+rename 保证崩在写一半时留下上一份完整旧快照。
   */
  flushWorkerCheckpoint(taskId: string, traceId: string, checkpoint: import('../types.js').ResumeCheckpoint): void {
    if (!this.persistDir) return
    const trace = this.traces.get(traceId)
    if (!trace) return
    trace.resume_checkpoint = checkpoint
    if (!this.ensureLog(trace)) throw new Error(`trace log unavailable for checkpoint: ${traceId}`)
    this.log!.append(trace.trace_id, trace.started_at, { type: 'checkpoint', checkpoint })
  }

  getResumableCheckpoint(taskId: string): { traceId: string; checkpoint: import('../types.js').ResumeCheckpoint } | undefined {
    return this.resumableCheckpoints.get(taskId)
  }

  /**
   * Recent terminal supplement 用：按 task_id 找最近一条已落盘/内存中的 worker trace checkpoint。
   * 这和 resumableCheckpoints 不同；后者只代表 agent 重启时遗留的 in-flight checkpoint。
   */
  findLatestResumeCheckpointByTaskId(taskId: string): { traceId: string; checkpoint: import('../types.js').ResumeCheckpoint } | undefined {
    let latest: { traceId: string; checkpoint: import('../types.js').ResumeCheckpoint; timeMs: number } | undefined

    const consider = (trace: AgentTrace | undefined) => {
      if (!trace) return
      if (trace.related_task_id !== taskId) return
      if (trace.trigger.type !== 'task') return
      if (!trace.resume_checkpoint) return
      const timeMs = new Date(trace.ended_at ?? trace.started_at).getTime()
      if (!Number.isFinite(timeMs)) return
      if (!latest || timeMs > latest.timeMs) {
        latest = { traceId: trace.trace_id, checkpoint: trace.resume_checkpoint, timeMs }
      }
    }

    for (const trace of this.traces.values()) {
      consider(trace)
    }

    const traceIds = this.taskIndex.get(taskId) ?? []
    for (const traceId of traceIds) {
      if (this.traces.has(traceId)) continue
      consider(this.readTraceFromIndex(traceId))
    }

    return latest ? { traceId: latest.traceId, checkpoint: latest.checkpoint } : undefined
  }

  /** 当前持有的所有可 resume checkpoint 的 taskId（admin 对账孤儿用）。 */
  getResumableTaskIds(): string[] {
    return Array.from(this.resumableCheckpoints.keys())
  }

  /**
   * worker loop 终结（completed/failed）时调用：删 per-task running 文件 + 移除可 resume 集合项。
   * **不** finalize/改任何 trace（trace 由 handleExecuteTask 的 endTrace 正常收尾）。
   *
   * 关键：不在 worker 结束时删这个文件，已完成任务的 checkpoint 就成孤儿——下次重启
   * loadResumableCheckpoints 把它（文件里 status 仍是 running）当 in-flight 载入，orphan
   * 对账再把这条**已完成**的 trace 误标 failed。
   */
  clearCheckpointFile(taskId: string): void {
    this.resumableCheckpoints.delete(taskId)
    if (!this.persistDir) return
    const file = path.join(this.persistDir, TraceStore.runningCheckpointFile(taskId))
    try { if (fs.existsSync(file)) fs.unlinkSync(file) } catch { /* best effort */ }
  }

  /** resume 接管成功后调用：finalize 旧（重启前）trace + 从集合移除 + 删 per-task 文件。 */
  consumeResumableCheckpoint(taskId: string): void {
    // finalize 旧 trace（loadResumableCheckpoints 载入、loadRunningTraces 跳过留下的、status=running）。
    // 不 finalize 它就会成「永远 running」的幽灵 trace，在 UI 上误显示成「当前」。resumed run
    // 用的是另起的新 trace，旧 trace 在此定格为「已被 resume 接管」。
    const entry = this.resumableCheckpoints.get(taskId)
    if (entry) {
      const trace = this.traces.get(entry.traceId)
      if (trace && trace.status === 'running') {
        const now = new Date()
        trace.status = 'completed'
        trace.ended_at = now.toISOString()
        trace.duration_ms = now.getTime() - new Date(trace.started_at).getTime()
        trace.outcome = { summary: '[已被 resume 接管，见新 trace]' }
        this.appendTraceEnd(trace, 'completed')
      }
    }
    this.resumableCheckpoints.delete(taskId)
    if (!this.persistDir) return
    const file = path.join(this.persistDir, TraceStore.runningCheckpointFile(taskId))
    try { if (fs.existsSync(file)) fs.unlinkSync(file) } catch { /* best effort */ }
  }

  /**
   * resume **续写**模式：复用重启/恢复前那条 trace（loadResumableCheckpoints 已把它连 spans
   * 一起载入 this.traces，status 仍 running），让一个 task 跨重启是**一条连续 trace**，而非每个
   * run 一条。从 resumableCheckpoints 摘除（已被续写接管，不再当可 resume 的孤儿）；**不** finalize
   * 旧 trace——resumed run 的 span 直接往它上追加，由 handleExecuteTask 的 endTrace 正常收尾。
   * per-task running 文件不在此删：续写期间每轮 flushWorkerCheckpoint 仍覆盖它，最终由
   * cleanupWorkerLoopResources 的 clearCheckpointFile 清掉。
   *
   * 返回被复用的 trace；若不存在（罕见边界）返回 null，调用方回退到 startTrace 新建。
   */
  reactivateResumableTrace(taskId: string): import('../types.js').AgentTrace | null {
    const entry = this.resumableCheckpoints.get(taskId)
    if (!entry) return null
    const trace = this.traces.get(entry.traceId)
    if (!trace) return null
    this.resumableCheckpoints.delete(taskId)
    this.sessionCreatedTraceIds.add(trace.trace_id)
    return trace
  }

  /**
   * Terminal supplement resume 用：从已完成的历史 worker trace 继续追加 spans。
   * 与 reactivateResumableTrace 不同，这里的 checkpoint 来自已落盘 trace.resume_checkpoint，
   * 不在 resumableCheckpoints 集合里。
   */
  reactivateTraceById(traceId: string): import('../types.js').AgentTrace | null {
    const trace = this.traces.get(traceId) ?? this.readTraceFromIndex(traceId)
    if (!trace) return null
    trace.status = 'running'
    trace.ended_at = undefined
    trace.duration_ms = undefined
    trace.outcome = undefined
    this.sessionCreatedTraceIds.add(trace.trace_id)
    this.traces.set(trace.trace_id, trace)
    if (!this.order.includes(trace.trace_id)) this.order.push(trace.trace_id)
    this.refreshTraceIndexFromMemory(trace)
    return trace
  }

  /** admin 放弃 resume 时调用：finalize 成 failed 落日期文件 + 清 running 文件。 */
  finalizeUnresumedCheckpoint(taskId: string): void {
    const entry = this.resumableCheckpoints.get(taskId)
    if (entry) {
      const trace = this.traces.get(entry.traceId)
      if (trace && trace.status === 'running') {
        const now = new Date()
        trace.status = 'failed'
        trace.ended_at = now.toISOString()
        trace.duration_ms = now.getTime() - new Date(trace.started_at).getTime()
        trace.outcome = { summary: '[interrupted: agent restarted, not resumed]' }
        this.appendTraceEnd(trace, 'failed')
      }
    }
    this.consumeResumableCheckpoint(taskId)
  }

  /**
   * 启动时把 per-task running 文件（traces-running-<taskId>.jsonl）读进
   * resumableCheckpoints 集合。不修改文件、不写日期文件——等 admin 裁决。
   */
  private loadResumableCheckpoints(): void {
    if (!this.persistDir) return
    const files = fs.readdirSync(this.persistDir)
      .filter(f => f !== this.runningFlushFile && f.startsWith('traces-running-') && f.endsWith('.jsonl'))
    for (const file of files) {
      const taskId = file.slice('traces-running-'.length, -'.jsonl'.length)
      try {
        const content = fs.readFileSync(path.join(this.persistDir, file), 'utf-8').trim()
        if (!content) continue
        const trace = JSON.parse(content) as import('../types.js').AgentTrace
        if (!trace.resume_checkpoint) continue
        const existing = this.traces.get(trace.trace_id)
        const resident = !existing || trace.spans.length > existing.spans.length ? trace : existing
        this.resumableCheckpoints.set(taskId, { traceId: trace.trace_id, checkpoint: resident.resume_checkpoint ?? trace.resume_checkpoint })
        this.ensureLog(resident)
        this.traces.set(trace.trace_id, resident)
        if (!this.order.includes(trace.trace_id)) this.order.push(trace.trace_id)
        this.refreshTraceIndexFromMemory(resident)
      } catch { /* skip malformed */ }
    }
  }

  /** 把重启遗留的 running trace 收口为 interrupted 并追加 trace_end 落盘。 */
  private finalizeInterruptedTrace(
    trace: AgentTrace,
    now: Date,
    options: { cacheInMemory?: boolean; refreshIndex?: boolean } = {},
  ): void {
    const { cacheInMemory = true, refreshIndex = true } = options
    const beforeCount = trace.spans.length
    this.appendInterruptedToolResults(trace, now.toISOString())
    for (const span of trace.spans.slice(beforeCount)) {
      this.appendLog(trace, { type: 'span_upsert', span })
    }
    trace.status = 'failed'
    if (!trace.ended_at) {
      trace.ended_at = now.toISOString()
      trace.duration_ms = now.getTime() - new Date(trace.started_at).getTime()
    } else if (trace.duration_ms === undefined) {
      trace.duration_ms = new Date(trace.ended_at).getTime() - new Date(trace.started_at).getTime()
    }
    if (!trace.outcome) trace.outcome = { summary: '[interrupted: agent restarted]' }
    if (cacheInMemory) this.traces.set(trace.trace_id, trace)
    this.appendTraceEnd(trace, 'failed', refreshIndex)
  }

  /**
   * 启动时加载当前实例的 in-flight 文件（默认为 traces-running.jsonl）。
   * 把这些 trace 标记为 failed（interrupted），写入日期文件，然后清空 running 文件。
   */
  private appendInterruptedToolResults(trace: AgentTrace, endedAt: string): void {
    const requests = new Map<string, import('../workers/types.js').WorkerRuntimeEvent>()
    for (const span of trace.spans) {
      const detail = span.details
      if (!isWorkerRuntimeEvent(detail) || !detail.runtime.request) continue
      const id = detail.runtime.request.request_id
      if (detail.event === 'request_started') requests.set(id, detail)
      if (['request_completed', 'request_failed', 'interrupted'].includes(detail.event)) requests.delete(id)
    }
    for (const detail of requests.values()) {
      trace.spans.push({ span_id: crypto.randomUUID(), trace_id: trace.trace_id, type: 'decision',
        started_at: endedAt, ended_at: endedAt, duration_ms: 0, status: 'completed',
        details: { ...detail, event: 'interrupted', runtime: {
          ...detail.runtime, as_of: endedAt, last_observed_at: endedAt, phase: 'ended', phase_started_at: endedAt,
          request: { ...detail.runtime.request!, ended_at: endedAt }, pending_inputs: undefined,
          error: '[interrupted: agent restarted]',
        } },
      })
    }
    const latest = [...trace.spans].reverse().find(span => isWorkerRuntimeEvent(span.details))?.details
    if (isWorkerRuntimeEvent(latest) && !['idle', 'ended'].includes(latest.runtime.phase)) {
      trace.spans.push({ span_id: crypto.randomUUID(), trace_id: trace.trace_id, type: 'decision',
        started_at: endedAt, ended_at: endedAt, duration_ms: 0, status: 'completed',
        details: { ...latest, event: 'ended', runtime: { ...latest.runtime, phase: 'ended', as_of: endedAt,
          last_observed_at: endedAt, phase_started_at: endedAt, retry: undefined, tools: [],
          pending_inputs: undefined, error: '[interrupted: agent restarted]',
        } },
      })
    }
    const resultCallIds = new Set(trace.spans.flatMap((span) => {
      if (span.type !== 'tool_result') return []
      const callId = (span.details as Record<string, unknown>).call_id
      return typeof callId === 'string' ? [callId] : []
    }))
    for (const span of [...trace.spans]) {
      if (span.type !== 'tool_call') continue
      const details = span.details as Record<string, unknown>
      const callId = details.call_id
      if (typeof callId !== 'string' || resultCallIds.has(callId)) continue
      const responseId = typeof details.response_id === 'string' ? details.response_id : undefined
      const toolUseId = typeof details.tool_use_id === 'string' ? details.tool_use_id : undefined
      const toolName = typeof details.tool_name === 'string'
        ? details.tool_name
        : typeof details.name === 'string' ? details.name : undefined
      trace.spans.push({
        span_id: crypto.randomUUID(),
        trace_id: trace.trace_id,
        type: 'tool_result',
        started_at: endedAt,
        ended_at: endedAt,
        duration_ms: 0,
        status: 'failed',
        details: {
          ...(responseId ? { response_id: responseId } : {}),
          call_id: callId,
          ...(toolUseId ? { tool_use_id: toolUseId } : {}),
          ...(toolName ? { tool_name: toolName } : {}),
          output_summary: '[interrupted: agent restarted]',
          is_error: true,
          error: '[interrupted: agent restarted]',
        },
      })
      resultCallIds.add(callId)
    }
  }

  private reconcileInterruptedResumableToolCalls(): void {
    const endedAt = new Date().toISOString()
    for (const [taskId, entry] of this.resumableCheckpoints) {
      const trace = this.traces.get(entry.traceId)
      if (!trace) continue
      const spanCount = trace.spans.length
      this.appendInterruptedToolResults(trace, endedAt)
      if (trace.spans.length === spanCount) continue
      try {
        this.flushWorkerCheckpoint(taskId, trace.trace_id, entry.checkpoint)
      } catch (error) {
        console.warn(`[TraceStore] interrupted tool result checkpoint failed for ${trace.trace_id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  private loadRunningTraces(deferFinalization = false): void {
    if (!this.persistDir) return
    const filePath = path.join(this.persistDir, this.runningFlushFile)
    if (!fs.existsSync(filePath)) return
    try {
      // 已被 loadResumableCheckpoints 持有的 worker trace（per-task checkpoint 文件）——它在
      // 等 admin 的 resume 裁决，绝不能在这里被旧的全量加载路径标 failed：否则 UI 显示
      // FAILED + `[interrupted: agent restarted]`，且 reconciliation 看到 trace=failed 会把
      // 对应 task 也误标 failed，resume 还没开始就被判死。
      const resumableTraceIds = new Set(
        Array.from(this.resumableCheckpoints.values()).map((e) => e.traceId),
      )
      const content = fs.readFileSync(filePath, 'utf-8')
      for (const line of content.split('\n')) {
        if (!line.trim()) continue
        const record = parseTraceRecordLine(line)
        if (record && record.kind === 'manager_episode') {
          // manager episode 以 running 形态载入；收口由 reconcileInterruptedManagerEpisodes
          // 在开放 read model 前统一执行（不在加载路径上直接判 failed）。
          // running flush 是 span 增量的最新载体（归档只在 start/finish 落行）：
          // 归档版仍是 running 且 running 文件版 span 更多时，以后者为准。
          const existing = this.managerEpisodes.get(record.trace.trace_id)
          if (!existing || (existing.status === 'running' && record.trace.spans.length >= existing.spans.length)) {
            this.ensureManagerLog(record.trace)
            this.loadManagerEpisode(record.trace)
          }
          continue
        }
        if (record && record.kind === 'legacy_agent_trace') {
          try {
          const trace = record.trace as AgentTrace
          this.ensureLog(trace)
          const builtinRecovery = this.deferBuiltinRecovery && trace.trigger.type === 'task' && !trace.related_task_id
          // 索引未完成时无法判断它是否已在归档收尾：先保留为 running，等索引完成后
          // finalizeDeferredRunningSnapshot 再决定跳过或标 interrupted。正在等 resume
          // 裁决的 worker 仍按下面的 resumable 分支保持原状。
          if (deferFinalization && (builtinRecovery || !resumableTraceIds.has(trace.trace_id))) {
            this.traces.set(trace.trace_id, trace)
            if (!this.order.includes(trace.trace_id)) this.order.push(trace.trace_id)
            this.deferredRunningSnapshot.set(trace.trace_id, builtinRecovery ? 'builtin' : 'legacy')
            continue
          }
          if (builtinRecovery) {
            const archived = this.readTraceFromIndex(trace.trace_id)
            if (!archived || (archived.status === 'running' && trace.spans.length >= archived.spans.length)) {
              this.traces.set(trace.trace_id, trace)
              if (!this.order.includes(trace.trace_id)) this.order.push(trace.trace_id)
              this.deferredBuiltinTraces.add(trace.trace_id)
            }
            continue
          }
          // 正在等 resume 裁决的 worker 保持 running；全局快照可能比 per-task checkpoint
          // 多出尚未走到 onTurn 的工具生命周期 spans，只在确实更完整时接管 trace 正文。
          if (resumableTraceIds.has(trace.trace_id)) {
            const resumable = this.traces.get(trace.trace_id)
            if (!resumable || trace.spans.length > resumable.spans.length) {
              if (resumable?.resume_checkpoint) trace.resume_checkpoint = resumable.resume_checkpoint
              this.traces.set(trace.trace_id, trace)
              if (!this.order.includes(trace.trace_id)) this.order.push(trace.trace_id)
              this.refreshTraceIndexFromMemory(trace)
            }
            continue
          }
          // 已经 endTrace 过的（rebuildIndex 已读到）跳过
          if (this.traceIndex.some(e => e.trace_id === trace.trace_id)) continue
          // 标记为 interrupted，写入日期文件让 UI 正确显示
          this.finalizeInterruptedTrace(trace, new Date())
          } catch { /* skip malformed */ }
        }
      }
      // 已逐条导入 v4 日志，旧 running 文件不再需要保留现场。
      fs.writeFileSync(filePath, '', 'utf-8')
    } catch (err) {
      console.warn(`[TraceStore] loadRunningTraces failed: ${err instanceof Error ? err.message : err}`)
    }
  }

  /** Startup pass over v4 files: fold unfinished traces so resume/interrupted handling sees them. */
  private recoverTraceLog(deferHistoricalIndex = false): void {
    if (!this.log) return
    const activeEntries = this.log.activeFiles()
    const activeReady = this.log.isActiveIndexReady()
    let files: string[]
    let shouldMarkReady = false
    if (activeReady) {
      files = activeEntries.map((entry) => entry.file)
    } else if (!deferHistoricalIndex) {
      files = Array.from(new Set([...activeEntries.map((entry) => entry.file), ...this.log.files()]))
      shouldMarkReady = true
    } else {
      const recent = this.log.recentFiles(2)
      files = Array.from(new Set([...activeEntries.map((entry) => entry.file), ...recent.files]))
      shouldMarkReady = !recent.hasOlderDates
    }
    const activeRefByFile = new Map(activeEntries.map((entry) => [entry.file, entry.refFile]))
    for (const file of files) {
      try {
        if (this.log.ended(file).ended) {
          const refFile = activeRefByFile.get(file)
          if (refFile) this.log.removeActiveRef(refFile)
          continue
        }
        const folded = this.log.foldFile(file)
        if (!folded) {
          const refFile = activeRefByFile.get(file)
          if (refFile && !this.log.hasHeader(file)) this.log.removeActiveRef(refFile)
          continue
        }
        if (folded.kind === 'manager_episode') {
          const episode = folded.trace as ManagerEpisodeTrace
          if (!this.managerEpisodes.has(episode.trace_id)) {
            this.loadManagerEpisode(episode)
            this.indexedArchivedRunningEpisodeIds.add(episode.trace_id)
          }
          this.log.ensureActive(episode.trace_id, episode.started_at)
          continue
        }
        const trace = folded.trace as AgentTrace
        if (this.traces.has(trace.trace_id)) continue
        if (trace.trigger.type === 'task' && !trace.related_task_id) {
          this.traces.set(trace.trace_id, trace)
          this.order.push(trace.trace_id)
          this.deferredBuiltinTraces.add(trace.trace_id)
          this.log.ensureActive(trace.trace_id, trace.started_at)
        } else if (trace.resume_checkpoint && trace.related_task_id) {
          this.resumableCheckpoints.set(trace.related_task_id, { traceId: trace.trace_id, checkpoint: trace.resume_checkpoint })
          this.traces.set(trace.trace_id, trace)
          this.order.push(trace.trace_id)
          this.log.ensureActive(trace.trace_id, trace.started_at)
        } else {
          this.finalizeInterruptedTrace(trace, new Date())
        }
      } catch (error) {
        console.warn(`[TraceStore] trace log recovery failed for ${path.basename(file)}:`,
          error instanceof Error ? error.message : String(error))
      }
    }
    if (shouldMarkReady) this.log.markActiveIndexReady()
  }

  private indexFoldedTrace(filePath: string, replace: boolean): void {
    const folded = this.log!.foldFile(filePath)
    if (!folded) return
    if (folded.kind === 'manager_episode') {
      const episode = folded.trace as ManagerEpisodeTrace
      if (!this.managerEpisodes.has(episode.trace_id)) this.loadManagerEpisode(episode)
      return
    }
    const trace = folded.trace as AgentTrace
    const entry = this.traceToIndexEntry(trace, path.relative(this.persistDir!, filePath), 0)
    const existingIdx = this.traceIndex.findIndex((item) => item.trace_id === trace.trace_id)
    if (existingIdx === -1) this.traceIndex.push(entry)
    else if (replace) this.traceIndex[existingIdx] = entry
    if (trace.related_task_id) this.addToTaskIndex(trace.related_task_id, trace.trace_id)
  }

  private shouldHealHistoricalTrace(trace: AgentTrace): boolean {
    if (this.sessionCreatedTraceIds.has(trace.trace_id)) return false
    if (this.traces.has(trace.trace_id)) return false
    if (this.activeTraceWriters.has(trace.trace_id) || this.idleBuiltinTraces.has(trace.trace_id)) return false
    for (const entry of this.resumableCheckpoints.values()) {
      if (entry.traceId === trace.trace_id) return false
    }
    if (this.deferBuiltinRecovery && trace.trigger.type === 'task' && !trace.related_task_id && !this.deferredBuiltinReconciled) {
      this.traces.set(trace.trace_id, trace)
      if (!this.order.includes(trace.trace_id)) this.order.push(trace.trace_id)
      this.deferredBuiltinTraces.add(trace.trace_id)
      this.log?.ensureActive(trace.trace_id, trace.started_at)
      return false
    }
    return true
  }

  private async foldHistoricalTraceLogs(episodes: Map<string, ManagerEpisodeTrace>): Promise<TraceIndexEntry[]> {
    const entries: TraceIndexEntry[] = []
    for (const filePath of this.log?.files() ?? []) {
      if (!fs.existsSync(filePath)) continue
      const initiallyEnded = this.log!.ended(filePath).ended
      const folded = await this.log!.foldFileChunked(filePath)
      // 后台索引必须让出事件循环：v4 每 trace 一个文件，连续同步折叠会阻塞
      // 健康检查 RPC；大文件内部另由 foldFileChunked 分片让出。
      await new Promise<void>((resolve) => setImmediate(resolve))
      if (!folded) continue
      if (folded.kind === 'manager_episode') {
        const episode = folded.trace as ManagerEpisodeTrace
        if (!episodes.has(episode.trace_id)) episodes.set(episode.trace_id, episode)
        continue
      }
      const trace = folded.trace as AgentTrace
      if (!initiallyEnded && fs.existsSync(filePath) && !this.log!.ended(filePath).ended && this.shouldHealHistoricalTrace(trace)) {
        this.finalizeInterruptedTrace(trace, new Date(), { cacheInMemory: false, refreshIndex: false })
      }
      entries.push(this.traceToIndexEntry(trace, path.relative(this.persistDir!, filePath), 0))
    }
    this.log?.markActiveIndexReady()
    return entries
  }

  private rebuildIndex(): void {
    if (!this.persistDir) return
    try {
      // 排除当前实例的覆盖式 in-flight 文件；它没有稳定
      // 字节 offset，不能进 traceIndex（getFullTrace 走 offset 读会乱）。
      // in-flight 由 loadRunningTraces 单独加载到内存 Map。
      const files = fs.readdirSync(this.persistDir)
        .filter((file) => this.readableArchiveFilePrefixes.some((prefix) => this.archiveDate(file, prefix) !== undefined))
        .sort()

      for (const file of files) {
        const filePath = path.join(this.persistDir, file)
        forEachJsonlLineSync(filePath, (line, offset) => {
          if (!line.trim()) return
          const record = parseTraceRecordLine(line)
          if (record === null) {
            // 带 kind 但解析失败：新格式 record 坏行隔离并报告，不拖垮 legacy index。
            if (line.includes('"kind"')) this.warnMalformedArchiveLine(file, 'trace record')
            return
          }
          if (record.kind === 'manager_episode') {
            this.loadManagerEpisode(record.trace)
            return
          }
          // legacy 行逐条隔离：schema 漂移（如有 trace_id 但缺 trigger 的历史行）
          // 不得拖垮本文件剩余行与后续归档文件的索引（与 loadRunningTraces 同等级容错）。
          try {
            const trace = record.trace as AgentTrace
            const entry = this.traceToIndexEntry(trace, file, offset)
            // 同一 trace_id 可能多次写入（endTrace + appendTraceOutcome），保留最新 offset
            const existingIdx = this.traceIndex.findIndex(e => e.trace_id === trace.trace_id)
            if (existingIdx !== -1) {
              this.traceIndex[existingIdx] = entry
            } else {
              this.traceIndex.push(entry)
            }
            if (trace.related_task_id) {
              this.addToTaskIndex(trace.related_task_id, trace.trace_id)
            }
          } catch (lineError) {
            this.warnMalformedArchiveLine(file, 'legacy trace', lineError)
          }
        })
      }
      for (const filePath of this.log?.files() ?? []) {
        try {
          this.indexFoldedTrace(filePath, true)
        } catch (lineError) {
          this.warnMalformedArchiveLine(path.relative(this.persistDir, filePath), 'trace log', lineError)
        }
      }
    } catch (outerError) {
      console.warn(`[TraceStore] rebuildIndex aborted:`,
        outerError instanceof Error ? outerError.message : String(outerError))
    }
  }

  searchTraces(params: {
    task_id?: string
    time_range?: { start: string; end: string }
    keyword?: string
    status?: string
    limit?: number
    offset?: number
  }): { traces: TraceIndexEntry[]; total: number } {
    let results = [...this.traceIndex]

    // Merge running traces from ring buffer not yet persisted
    for (const trace of this.traces.values()) {
      if (trace.status === 'running' && !results.some(e => e.trace_id === trace.trace_id)) {
        results.push(this.traceToIndexEntry(trace, '', 0))
      }
    }

    if (params.task_id) {
      const traceIds = new Set(this.taskIndex.get(params.task_id) ?? [])
      for (const trace of this.traces.values()) {
        if (trace.related_task_id === params.task_id) traceIds.add(trace.trace_id)
      }
      results = results.filter(e => traceIds.has(e.trace_id))
    }

    if (params.time_range) {
      const start = new Date(params.time_range.start).getTime()
      const end = new Date(params.time_range.end).getTime()
      results = results.filter(e => {
        const t = new Date(e.started_at).getTime()
        return t >= start && t < end
      })
    }

    if (params.keyword) {
      const kw = params.keyword.toLowerCase()
      results = results.filter(e =>
        e.trigger_summary.toLowerCase().includes(kw) ||
        (e.outcome_summary?.toLowerCase().includes(kw) ?? false)
      )
    }

    if (params.status) {
      results = results.filter(e => e.status === params.status)
    }

    results.sort((a, b) => new Date(b.started_at).getTime() - new Date(a.started_at).getTime())

    const total = results.length
    const limit = Math.min(params.limit ?? 20, 1000)
    const off = params.offset ?? 0
    return { traces: results.slice(off, off + limit), total }
  }

  startTrace(params: {
    module_id: string
    trigger: AgentTrace['trigger']
    parent_trace_id?: string
    parent_span_id?: string
    related_task_id?: string
  }): AgentTrace {
    const trace: AgentTrace = {
      trace_id: crypto.randomUUID(),
      parent_trace_id: params.parent_trace_id,
      parent_span_id: params.parent_span_id,
      related_task_id: params.related_task_id,
      module_id: params.module_id,
      started_at: new Date().toISOString(),
      status: 'running',
      trigger: params.trigger,
      spans: [],
    }

    // Ring Buffer：超出容量时淘汰最旧的
    this.evictHistory()

    this.sessionCreatedTraceIds.add(trace.trace_id)
    this.traces.set(trace.trace_id, trace)
    this.order.push(trace.trace_id)
    if (this.log) {
      try { this.log.start(trace.trace_id, trace.started_at, 'agent', trace) }
      catch (error) { console.warn(`[TraceStore] trace log start failed for ${trace.trace_id}:`, error) }
      this.refreshTraceIndexFromMemory(trace)
    }
    return trace
  }

  private ensureLog(trace: AgentTrace): boolean {
    if (!this.log) return false
    const file = this.log.file(trace.trace_id, trace.started_at)
    if (this.log.has(file)) return true
    if (fs.existsSync(file)) {
      if (this.log.hasHeader(file)) return true
      fs.rmSync(file, { force: true })
    }
    try { this.log.start(trace.trace_id, trace.started_at, 'agent', trace); return true }
    catch (error) { console.warn(`[TraceStore] trace log migration failed for ${trace.trace_id}:`, error); return false }
  }

  private appendLog(trace: AgentTrace, record: Parameters<TraceLog['append']>[2]): void {
    try { if (this.ensureLog(trace)) this.log!.append(trace.trace_id, trace.started_at, record) }
    catch (error) { console.warn(`[TraceStore] trace log append failed for ${trace.trace_id}:`, error) }
  }

  private evictHistory(): void {
    while (this.order.length >= this.maxSize) {
      const index = this.order.findIndex((id) => !this.activeTraceWriters.has(id) &&
        (this.traces.get(id)?.status !== 'running' || this.idleBuiltinTraces.has(id)))
      if (index < 0) break
      const [id] = this.order.splice(index, 1)
      this.traces.delete(id)
      this.idleBuiltinTraces.delete(id)
    }
  }

  async acquireBuiltinTraceWriter(traceId: string): Promise<void> {
    const trace = await this.getFullTrace(traceId)
    if (!trace) throw new Error(`builtin trace writer unavailable: ${traceId}`)
    if (this.activeTraceWriters.has(traceId) && this.traces.has(traceId)) return
    // Only the adapter's validated live/idle incarnation may reopen its own trace.
    const reopen = trace.status !== 'running'
    trace.status = 'running'
    delete trace.ended_at
    delete trace.duration_ms
    delete trace.outcome
    if (reopen) this.persistTrace(trace, true)
    this.sessionCreatedTraceIds.add(traceId)
    this.traces.set(traceId, trace)
    if (!this.order.includes(traceId)) this.order.push(traceId)
    this.activeTraceWriters.add(traceId)
    this.idleBuiltinTraces.delete(traceId)
    this.deferredBuiltinTraces.delete(traceId)
  }

  releaseBuiltinTraceWriter(traceId: string): void {
    const trace = this.traces.get(traceId)
    if (!trace) throw new Error(`builtin trace writer lost: ${traceId}`)
    this.activeTraceWriters.delete(traceId)
    this.idleBuiltinTraces.add(traceId)
    this.evictHistory()
  }

  reconcileDeferredBuiltinTraces(): void {
    this.deferredBuiltinReconciled = true
    for (const id of this.deferredBuiltinTraces) {
      const trace = this.traces.get(id)
      if (!trace) continue
      this.appendInterruptedToolResults(trace, new Date().toISOString())
      this.endTrace(id, 'failed', { summary: '[interrupted: agent restarted]' })
    }
    this.deferredBuiltinTraces.clear()
  }

  startSpan(
    traceId: string,
    params: {
      type: AgentSpanType
      parent_span_id?: string
      details: AgentSpanDetails
      /** Back-date from post-hoc callbacks (e.g. agent-handler onTurn fires
       * after LLM + tools complete). Defaults to Date.now(). */
      started_at_ms?: number
    }
  ): AgentSpan {
    const startedAtMs = params.started_at_ms ?? Date.now()
    const span: AgentSpan = {
      span_id: crypto.randomUUID(),
      parent_span_id: params.parent_span_id,
      trace_id: traceId,
      type: params.type,
      started_at: new Date(startedAtMs).toISOString(),
      status: 'running',
      details: params.details,
    }

    const trace = this.traces.get(traceId)
    if (trace) {
      trace.spans.push(span)
      this.appendLog(trace, { type: 'span_upsert', span })
    }

    return span
  }

  endSpan(
    traceId: string,
    spanId: string,
    status: 'completed' | 'failed',
    detailsUpdate?: Partial<AgentSpanDetails>,
    /** Back-date from post-hoc callbacks. Defaults to Date.now(). */
    endedAtMs?: number,
  ): void {
    const trace = this.traces.get(traceId)
    if (!trace) return

    const span = trace.spans.find((s) => s.span_id === spanId)
    if (!span) return

    const resolvedEndedAtMs = endedAtMs ?? Date.now()
    span.ended_at = new Date(resolvedEndedAtMs).toISOString()
    span.duration_ms = resolvedEndedAtMs - new Date(span.started_at).getTime()
    span.status = status

    if (detailsUpdate) {
      span.details = { ...span.details, ...detailsUpdate } as AgentSpanDetails
    }
    this.appendLog(trace, { type: 'span_patch', span_id: spanId,
      patch: { status, ended_at: span.ended_at, duration_ms: span.duration_ms, details: span.details } })
  }

  private appendTraceEnd(trace: AgentTrace, status: 'completed' | 'failed', refreshIndex = true): void {
    const totalUsage = aggregateUsage(trace.spans)
    if (totalUsage) {
      trace.total_usage = totalUsage
    }
    this.appendLog(trace, { type: 'trace_end', status, ended_at: trace.ended_at!, duration_ms: trace.duration_ms ?? 0,
      ...(trace.outcome ? { outcome: trace.outcome } : {}), ...(trace.total_usage ? { total_usage: trace.total_usage } : {}) })
    this.log?.close(trace.trace_id, trace.started_at)
    if (refreshIndex) this.refreshTraceIndexFromMemory(trace)
  }

  endTrace(
    traceId: string,
    status: 'completed' | 'failed',
    outcome?: AgentTrace['outcome']
  ): void {
    const trace = this.traces.get(traceId) ?? this.readTraceFromIndex(traceId)
    if (!trace) return

    const now = new Date()
    trace.ended_at = now.toISOString()
    trace.duration_ms = now.getTime() - new Date(trace.started_at).getTime()
    trace.status = status
    if (outcome) {
      trace.outcome = outcome
    }
    this.appendTraceEnd(trace, status)
    this.activeTraceWriters.delete(traceId)
    this.idleBuiltinTraces.delete(traceId)
  }

  /**
   * Patch trace 顶层 outcome，不动 status / ended_at / duration_ms。
   *
   * 跟 endTrace 区别：endTrace 是 status-changing 操作（重置时间戳），
   * 适合 trace 终结那一刻调用；appendTraceOutcome 是事后 patch 工具，
   * 适合 trace 已 endTrace 后再补充关键 metadata 的场景（如 runGoalAudit
   * 拿到 audit verdict 后回写 audit trace summary）。
   *
   * Spec: 2026-05-26-goal-audit-loop-completion §2.1.1
   */
  appendTraceOutcome(traceId: string, partial: Partial<NonNullable<AgentTrace['outcome']>>): void {
    const trace = this.traces.get(traceId)
    if (!trace) return
    trace.outcome = { summary: '', ...(trace.outcome ?? {}), ...partial }
    this.appendLog(trace, { type: 'outcome_patch', outcome: trace.outcome })
    this.refreshTraceIndexFromMemory(trace)
  }

  updateTrace(traceId: string, updates: { related_task_id?: string }): void {
    const trace = this.traces.get(traceId)
    if (!trace) return
    if (updates.related_task_id !== undefined) {
      trace.related_task_id = updates.related_task_id
      if (updates.related_task_id) {
        this.addToTaskIndex(updates.related_task_id, traceId)
      }
      this.appendLog(trace, { type: 'snapshot', kind: 'agent', trace })
      this.refreshTraceIndexFromMemory(trace)
    }
  }

  getTraces(
    limit = 20,
    offset = 0,
    status?: string
  ): { traces: AgentTrace[]; total: number } {
    let all = this.order
      .map((id) => this.traces.get(id)!)
      .filter(Boolean)
      .reverse() // 最新的在前

    if (status) {
      all = all.filter((t) => t.status === status)
    }

    const total = all.length
    const traces = all.slice(offset, offset + Math.min(limit, 100))
    return { traces, total }
  }

  getTrace(traceId: string): AgentTrace | undefined {
    return this.traces.get(traceId)
  }

  private readTraceFromIndex(traceId: string): AgentTrace | undefined {
    const indexEntry = this.traceIndex.find(e => e.trace_id === traceId)
    if (!indexEntry || !this.persistDir || !indexEntry.file) return undefined

    try {
      const filePath = path.join(this.persistDir, indexEntry.file)
      if (indexEntry.file.startsWith(`traces-v4${path.sep}`)) {
        const folded = this.log!.foldFile(filePath)
        return folded?.kind === 'agent' ? (folded.trace as AgentTrace) : undefined
      }
      const fd = fs.openSync(filePath, 'r')
      try {
        const CHUNK = 64 * 1024
        const buf = Buffer.allocUnsafe(CHUNK)
        const chunks: string[] = []
        let position = indexEntry.file_offset

        while (true) {
          const bytesRead = fs.readSync(fd, buf, 0, CHUNK, position)
          if (bytesRead === 0) break
          const slice = buf.toString('utf-8', 0, bytesRead)
          const nlIdx = slice.indexOf('\n')
          if (nlIdx >= 0) {
            chunks.push(slice.slice(0, nlIdx))
            break
          }
          chunks.push(slice)
          position += bytesRead
        }

        const line = chunks.join('')
        if (!line) return undefined
        return JSON.parse(line) as AgentTrace
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      return undefined
    }
  }

  /** Seq-based window for append-only readers; spans arrive with their defining seq. */
  readSpansAfterSeq(traceId: string, fromSeq: number): { spans: Array<{ span: AgentSpan; seq: number }>; lastSeq: number } | undefined {
    const startedAt = this.traces.get(traceId)?.started_at
      ?? this.traceIndex.find((entry) => entry.trace_id === traceId)?.started_at
    if (!startedAt || !this.log) return undefined
    return this.log.window(traceId, startedAt, fromSeq) as { spans: Array<{ span: AgentSpan; seq: number }>; lastSeq: number } | undefined
  }

  async getFullTrace(traceId: string): Promise<AgentTrace | undefined> {
    const cached = this.traces.get(traceId)
    if (cached) return cached

    // Append-only traces are found directly; only legacy archives need the history index.
    const logged = this.readTraceFromLog(traceId)
    if (logged) return logged

    await this.whenIndexed()
    return this.readTraceFromIndex(traceId)
  }

  private readTraceFromLog(traceId: string): AgentTrace | undefined {
    const file = this.log?.find(traceId)
    if (!file) return undefined
    const folded = this.log!.foldFile(file)
    return folded?.kind === 'agent' ? (folded.trace as AgentTrace) : undefined
  }

  getSpansAtDepth(
    traceId: string,
    params: { parent_span_id?: string }
  ): { spans: SpanWithMeta[]; span_total: number } {
    const trace = this.traces.get(traceId)
    if (!trace) return { spans: [], span_total: 0 }

    const allSpans = trace.spans

    // Build children count map in O(n) instead of O(n²)
    const childrenCount = new Map<string, number>()
    for (const s of allSpans) {
      if (s.parent_span_id) {
        childrenCount.set(s.parent_span_id, (childrenCount.get(s.parent_span_id) ?? 0) + 1)
      }
    }

    const targetSpans = params.parent_span_id
      ? allSpans.filter(s => s.parent_span_id === params.parent_span_id)
      : allSpans.filter(s => !s.parent_span_id)

    const result: SpanWithMeta[] = targetSpans.map(span => ({
      span_id: span.span_id,
      parent_span_id: span.parent_span_id,
      trace_id: span.trace_id,
      type: span.type,
      started_at: span.started_at,
      ended_at: span.ended_at,
      duration_ms: span.duration_ms,
      status: span.status,
      details: span.details,
      children_count: childrenCount.get(span.span_id) ?? 0,
    }))

    return { spans: result, span_total: result.length }
  }

  clearTraces(before?: string, traceIds?: string[]): number {
    let count = 0

    if (traceIds && traceIds.length > 0) {
      for (const id of traceIds) {
        if (this.traces.has(id)) {
          this.traces.delete(id)
          const idx = this.order.indexOf(id)
          if (idx !== -1) this.order.splice(idx, 1)
          count++
        }
      }
      return count
    }

    if (before) {
      const beforeTime = new Date(before).getTime()
      const toDelete = this.order.filter((id) => {
        const trace = this.traces.get(id)
        return trace && new Date(trace.started_at).getTime() < beforeTime
      })
      for (const id of toDelete) {
        this.traces.delete(id)
        const idx = this.order.indexOf(id)
        if (idx !== -1) this.order.splice(idx, 1)
        count++
      }
      return count
    }

    // 清空全部
    count = this.traces.size
    this.traces.clear()
    this.order = []
    return count
  }

  getTraceTree(taskId: string): TraceTree {
    const traces: TraceIndexEntry[] = []
    let offset = 0
    while (true) {
      const page = this.searchTraces({ task_id: taskId, limit: 1000, offset })
      traces.push(...page.traces)
      offset += page.traces.length
      if (offset >= page.total || page.traces.length === 0) break
    }

    const fronts: TraceIndexEntry[] = []
    const workers: TraceIndexEntry[] = []
    const subagents: TraceIndexEntry[] = []

    for (const t of traces) {
      switch (t.trigger_type) {
        case 'message':
          fronts.push(t)
          break
        case 'task':
          // 一个 task 可能有多条 worker trace（resume / 崩溃恢复续起时，旧 run 的 trace 被接管、
          // 另起新 trace）。**全部收集**——否则触发动作（如重启前调 request_restart 那条 run）在
          // UI 上整个消失，只剩 resume 后的 run，看着像没执行。按 started_at 升序展示完整执行链。
          workers.push(t)
          break
        case 'sub_agent_call':
          subagents.push(t)
          break
        default:
          fronts.push(t)
      }
    }
    workers.sort((a, b) => new Date(a.started_at).getTime() - new Date(b.started_at).getTime())

    return { task_id: taskId, tree: { fronts, workers, subagents } }
  }

  getDiskUsage(): {
    total_bytes: number
    trace_count: number
    oldest_iso?: string
    newest_iso?: string
  } {
    if (!this.persistDir || !fs.existsSync(this.persistDir)) {
      return { total_bytes: 0, trace_count: 0 }
    }
    let totalBytes = 0
    try {
      const files = fs.readdirSync(this.persistDir)
        .filter(f => f.startsWith('traces-') && f.endsWith('.jsonl') && f !== this.runningFlushFile && f !== 'traces-running.jsonl' && !f.startsWith('traces-running-'))
      for (const file of files) {
        const stat = fs.statSync(path.join(this.persistDir, file))
        totalBytes += stat.size
      }
      for (const file of this.log?.files() ?? []) totalBytes += fs.statSync(file).size
    } catch (err) {
      console.warn('[TraceStore] getDiskUsage failed:', err instanceof Error ? err.message : err)
    }
    const traceCount = this.traceIndex.length
    let oldestIso: string | undefined
    let newestIso: string | undefined
    if (traceCount > 0) {
      let oldest = Infinity
      let newest = -Infinity
      for (const e of this.traceIndex) {
        const t = new Date(e.started_at).getTime()
        if (Number.isFinite(t)) {
          if (t < oldest) oldest = t
          if (t > newest) newest = t
        }
      }
      if (Number.isFinite(oldest)) oldestIso = new Date(oldest).toISOString()
      if (Number.isFinite(newest)) newestIso = new Date(newest).toISOString()
    }
    return {
      total_bytes: totalBytes,
      trace_count: traceCount,
      ...(oldestIso ? { oldest_iso: oldestIso } : {}),
      ...(newestIso ? { newest_iso: newestIso } : {}),
    }
  }

  /**
   * 按日级粒度清理当前实例的 archive 文件：找 `<archiveFilePrefix><date>.jsonl` 中
   * date < (today - retentionDays) 的整个文件删除。其他可读前缀只用于兼容查询，不参与清理。
   * dryRun=true 时只返回统计不实删。
   */
  cleanupOldTraces(retentionDays: number, dryRun: boolean): {
    affected_count: number
    affected_bytes: number
    deleted_trace_ids: string[]
  } {
    if (!this.persistDir || !Number.isFinite(retentionDays) || retentionDays < 1 || !fs.existsSync(this.persistDir)) {
      return { affected_count: 0, affected_bytes: 0, deleted_trace_ids: [] }
    }
    const cutoff = new Date()
    cutoff.setDate(cutoff.getDate() - retentionDays)
    const cutoffStr = cutoff.toISOString().slice(0, 10)
    const legacy = this.cleanupTracesBeforeDate(cutoffStr, dryRun)
    const log = this.cleanupTraceLogs(cutoff.getTime(), dryRun)
    const caps = this.enforceTraceLogCaps(dryRun)
    if (!dryRun) this.compactActiveTraceLogs()
    return {
      affected_count: legacy.affected_count + log.affected_count + caps.affected_count,
      affected_bytes: legacy.affected_bytes + log.affected_bytes + caps.affected_bytes,
      deleted_trace_ids: [...legacy.deleted_trace_ids, ...log.deleted_trace_ids, ...caps.deleted_trace_ids],
    }
  }

  private static readonly MAX_ENDED_TRACES = 20_000
  private static readonly MAX_TRACE_LOG_BYTES = 2 * 1024 * 1024 * 1024
  private static readonly COMPACT_THRESHOLD_BYTES = 32 * 1024 * 1024
  private static readonly COMPACT_TAIL_BYTES = 8 * 1024 * 1024

  /** 按 trace 精确删除超过保留期的已结束 v4 日志。 */
  private cleanupTraceLogs(cutoffMs: number, dryRun: boolean): {
    affected_count: number
    affected_bytes: number
    deleted_trace_ids: string[]
  } {
    if (!this.log) return { affected_count: 0, affected_bytes: 0, deleted_trace_ids: [] }
    const candidates = this.log.deletable(cutoffMs)
    return this.removeTraceLogs(candidates, dryRun)
  }

  /** 已结束 trace 的存量兜底：条数与总字节上限，从最老开始删。 */
  private enforceTraceLogCaps(dryRun: boolean): {
    affected_count: number
    affected_bytes: number
    deleted_trace_ids: string[]
  } {
    if (!this.log) return { affected_count: 0, affected_bytes: 0, deleted_trace_ids: [] }
    const ended = this.log.deletable(Number.POSITIVE_INFINITY)
    let totalBytes = 0
    for (const file of this.log.files()) {
      try { totalBytes += fs.statSync(file).size } catch { /* deleted concurrently */ }
    }
    const excessCount = ended.length - TraceStore.MAX_ENDED_TRACES
    let excessBytes = totalBytes - TraceStore.MAX_TRACE_LOG_BYTES
    const selected: typeof ended = []
    for (const item of ended) {
      if (selected.length >= excessCount && excessBytes <= 0) break
      selected.push(item)
      excessBytes -= item.size
    }
    return this.removeTraceLogs(selected, dryRun)
  }

  private removeTraceLogs(candidates: Array<{ file: string; ended_ms: number; size: number }>, dryRun: boolean): {
    affected_count: number
    affected_bytes: number
    deleted_trace_ids: string[]
  } {
    let affectedBytes = 0
    const deletedIds: string[] = []
    for (const item of candidates) {
      const relative = path.relative(this.persistDir!, item.file)
      const traceId = path.basename(item.file, '.jsonl')
      affectedBytes += item.size
      if (dryRun) continue
      try { this.log!.remove(item.file) } catch (error) {
        console.warn(`[TraceStore] trace log delete failed for ${relative}:`, error instanceof Error ? error.message : String(error))
        continue
      }
      deletedIds.push(traceId)
      this.forgetTraceFile(relative, traceId)
    }
    if (deletedIds.length > 0) this.rebuildTaskIndex()
    return { affected_count: candidates.length, affected_bytes: affectedBytes, deleted_trace_ids: deletedIds }
  }

  private forgetTraceFile(relative: string, traceId: string): void {
    this.traceIndex = this.traceIndex.filter((entry) => entry.file !== relative)
    const resident = this.traces.get(traceId)
    if (resident?.status !== 'running') {
      this.traces.delete(traceId)
      const orderIndex = this.order.indexOf(traceId)
      if (orderIndex !== -1) this.order.splice(orderIndex, 1)
    }
    this.managerEpisodes.delete(traceId)
    this.runningManagerEpisodeIds.delete(traceId)
    this.managerEpisodeDates.delete(traceId)
    for (const [key, ids] of this.managerIndex) {
      const filtered = ids.filter((id) => id !== traceId)
      if (filtered.length) this.managerIndex.set(key, filtered)
      else this.managerIndex.delete(key)
    }
  }

  /** 活跃日志超阈值时截断旧记录；checkpoint 与 seq 不变，resume 不受影响。 */
  private compactActiveTraceLogs(): void {
    if (!this.log) return
    const candidates: Array<{ file: string; refFile?: string }> = this.log.isActiveIndexReady()
      ? this.log.activeFiles()
      : this.log.files().map((file) => ({ file }))
    for (const { file, refFile } of candidates) {
      try {
        const state = this.log.ended(file)
        if (state.ended) {
          if (refFile) this.log.removeActiveRef(refFile)
          continue
        }
        if (state.size < TraceStore.COMPACT_THRESHOLD_BYTES) continue
        const date = path.basename(path.dirname(file))
        this.log.compact(path.basename(file, '.jsonl'), date, TraceStore.COMPACT_TAIL_BYTES)
      } catch (error) {
        console.warn(`[TraceStore] active trace compaction failed for ${path.basename(file)}:`, error instanceof Error ? error.message : String(error))
      }
    }
  }

  /**
   * 按条数清理：保留最近 maxCount 条 trace，多余的按文件粒度近似删除。
   *
   * 由于持久化以按天切片的 archive 文件保存，无法精确删除"超出 N 条的尾巴"，
   * 这里按 traceIndex 时间倒序找第 N 条对应的日期，严格更老的整文件删。
   * 同一天文件不切割：实际保留条数 ≥ maxCount。
   */
  cleanupOldTracesByCount(maxCount: number, dryRun: boolean): {
    affected_count: number
    affected_bytes: number
    deleted_trace_ids: string[]
  } {
    if (!this.persistDir || !Number.isFinite(maxCount) || maxCount < 1 || !fs.existsSync(this.persistDir)) {
      return { affected_count: 0, affected_bytes: 0, deleted_trace_ids: [] }
    }
    const ownEntries = this.traceIndex.filter((entry) => this.archiveDate(entry.file) !== undefined)
    if (ownEntries.length <= maxCount) {
      return { affected_count: 0, affected_bytes: 0, deleted_trace_ids: [] }
    }
    // 时间倒序：第 maxCount 条（1-indexed）是要保留的最后一条；它所在日期及更新的整体保留
    const sortedDesc = [...ownEntries].sort(
      (a, b) => new Date(b.started_at).getTime() - new Date(a.started_at).getTime()
    )
    const boundary = sortedDesc[maxCount - 1]
    const keepDateStr = this.extractDateFromFile(boundary.file)
    if (!keepDateStr) {
      return { affected_count: 0, affected_bytes: 0, deleted_trace_ids: [] }
    }
    return this.cleanupTracesBeforeDate(keepDateStr, dryRun)
  }

  private extractDateFromFile(file: string): string | null {
    return this.archiveDate(file) ?? null
  }

  private archiveDate(file: string, prefix = this.archiveFilePrefix): string | undefined {
    if (!file.startsWith(prefix) || !file.endsWith('.jsonl')) return undefined
    const date = file.slice(prefix.length, -'.jsonl'.length)
    return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined
  }

  activeManagerEpisodeIds(): ReadonlySet<string> { return new Set(this.runningManagerEpisodeIds) }

  /**
   * 删除 dateStr 严格小于 cutoffStr 的当前实例 archive 文件。
   * 其他 readable archive 前缀（如只读 legacy traces）不会被删除。
   */
  private cleanupTracesBeforeDate(cutoffStr: string, dryRun: boolean): {
    affected_count: number
    affected_bytes: number
    deleted_trace_ids: string[]
  } {
    if (!this.persistDir) {
      return { affected_count: 0, affected_bytes: 0, deleted_trace_ids: [] }
    }
    let affectedTraces = 0
    let affectedBytes = 0
    const deletedIds: string[] = []
    const toDelete: string[] = []

    try {
      const files = fs.readdirSync(this.persistDir)
        .filter((file) => this.archiveDate(file) !== undefined)
      for (const file of files) {
        const dateStr = this.archiveDate(file)
        if (!dateStr || dateStr >= cutoffStr) continue
        if ([...this.runningManagerEpisodeIds].some(id => this.managerEpisodeDates.get(id) === dateStr)
          || [...this.traces.values()].some(trace => trace.status === 'running' && trace.started_at.slice(0, 10) === dateStr)) continue
        const filePath = path.join(this.persistDir, file)
        try {
          const stat = fs.statSync(filePath)
          const ids: string[] = []
          forEachJsonlLineSync(filePath, (line) => {
            if (!line.trim()) return
            const record = parseTraceRecordLine(line)
            if (record && record.trace.trace_id) ids.push(record.trace.trace_id)
          })
          affectedBytes += stat.size
          affectedTraces += ids.length
          if (!dryRun) {
            deletedIds.push(...ids)
            toDelete.push(file)
          }
        } catch (err) {
          console.warn(`[TraceStore] cleanupTracesBeforeDate failed for ${file}:`, err instanceof Error ? err.message : err)
        }
      }
      if (!dryRun) {
        for (const file of toDelete) {
          try {
            fs.unlinkSync(path.join(this.persistDir, file))
            this.traceIndex = this.traceIndex.filter(e => e.file !== file)
            this.dropManagerEpisodesForDeletedFile(file)
          } catch (err) {
            console.warn(`[TraceStore] cleanupTracesBeforeDate delete failed for ${file}:`, err instanceof Error ? err.message : err)
          }
        }
        if (toDelete.length > 0) {
          this.rebuildTaskIndex()
        }
      }
    } catch (err) {
      console.warn('[TraceStore] cleanupTracesBeforeDate failed:', err instanceof Error ? err.message : err)
    }

    return {
      affected_count: affectedTraces,
      affected_bytes: affectedBytes,
      deleted_trace_ids: deletedIds,
    }
  }

  /**
   * @deprecated 用 cleanupOldTraces 替代；保留是为了不破坏现有调用方。
   * 返回被删文件数（估算：通过会被清理的文件数预计算）。
   */
  cleanupOldFiles(retentionDays: number): number {
    if (!this.persistDir || !Number.isFinite(retentionDays) || retentionDays < 1 || !fs.existsSync(this.persistDir)) return 0
    const cutoff = new Date()
    cutoff.setDate(cutoff.getDate() - retentionDays)
    const cutoffStr = cutoff.toISOString().slice(0, 10)
    let fileCount = 0
    try {
      const files = fs.readdirSync(this.persistDir)
        .filter((file) => this.archiveDate(file) !== undefined)
      fileCount = files.filter((file) => (this.archiveDate(file) ?? '') < cutoffStr).length
    } catch { /* best effort */ }
    this.cleanupOldTraces(retentionDays, false)
    return fileCount
  }

  private addToTaskIndex(taskId: string, traceId: string): void {
    const existing = this.taskIndex.get(taskId) ?? []
    if (!existing.includes(traceId)) {
      this.taskIndex.set(taskId, [...existing, traceId])
    }
  }

  private refreshTraceIndexFromMemory(trace: AgentTrace): void {
    const existingIdx = this.traceIndex.findIndex(e => e.trace_id === trace.trace_id)
    const existing = existingIdx >= 0 ? this.traceIndex[existingIdx] : undefined
    const logFile = this.log && fs.existsSync(this.log.file(trace.trace_id, trace.started_at))
      ? path.relative(this.persistDir!, this.log.file(trace.trace_id, trace.started_at)) : existing?.file
    const nextEntry = this.traceToIndexEntry(trace, logFile ?? '', existing?.file_offset ?? 0)
    if (existingIdx >= 0) this.traceIndex[existingIdx] = nextEntry
    else this.traceIndex.push(nextEntry)
    if (trace.related_task_id) this.addToTaskIndex(trace.related_task_id, trace.trace_id)
  }

  private traceToIndexEntry(trace: AgentTrace, file: string, fileOffset: number): TraceIndexEntry {
    // total_usage 优先取持久化时计算的值（endTrace 已回填）；rebuild 时若缺失则按 spans 重算。
    const totalUsage = trace.total_usage ?? aggregateUsage(trace.spans ?? [])
    const dispatchActions = extractDispatchActions(trace.spans ?? [])
    return {
      trace_id: trace.trace_id,
      related_task_id: trace.related_task_id,
      parent_trace_id: trace.parent_trace_id,
      trigger_type: trace.trigger.type,
      trigger_summary: trace.trigger.summary,
      trigger_task_type: trace.trigger.task_type,
      started_at: trace.started_at,
      ended_at: trace.ended_at,
      duration_ms: trace.duration_ms,
      status: trace.status,
      outcome_summary: trace.outcome?.summary,
      ...(dispatchActions.length > 0 ? { dispatch_actions: dispatchActions } : {}),
      span_count: trace.spans?.length ?? 0,
      ...(totalUsage ? { total_usage: totalUsage } : {}),
      file,
      file_offset: fileOffset,
    }
  }

  private rebuildTaskIndex(): void {
    this.taskIndex.clear()
    for (const entry of this.traceIndex) {
      if (entry.related_task_id) {
        this.addToTaskIndex(entry.related_task_id, entry.trace_id)
      }
    }
  }

  private persistTrace(trace: AgentTrace, required = false): void {
    if (!this.persistDir) return
    try {
      if (this.ensureLog(trace)) this.log!.append(trace.trace_id, trace.started_at, { type: 'snapshot', kind: 'agent', trace })
      this.refreshTraceIndexFromMemory(trace)
    } catch (err) {
      // persist failure must not affect main flow
      const msg = err instanceof Error ? err.message : String(err)
      console.warn(`[TraceStore] persistTrace failed for ${trace.trace_id}: ${msg}`)
      if (required) throw err
    }
  }

  // ==========================================================================
  // Manager episode traces（protocol-agent-v3 §8.4）
  // ==========================================================================

  private addToManagerIndex(managerKey: string, traceId: string): void {
    const existing = this.managerIndex.get(managerKey) ?? []
    if (!existing.includes(traceId)) {
      this.managerIndex.set(managerKey, [...existing, traceId])
    }
  }

  /** 加载/覆盖一条 manager record（rebuildIndex / loadRunningTraces 共用；同 id 后写覆盖先写）。 */
  private loadManagerEpisode(episode: ManagerEpisodeTrace): void {
    if (!isValidManagerEpisodeTrace(episode)) {
      this.managerBadRecordCount += 1
      console.warn(`[TraceStore] invalid manager episode record dropped (trace_id=${String((episode as { trace_id?: unknown }).trace_id)})`)
      return
    }
    const previous = this.managerEpisodes.get(episode.trace_id)
    if (previous && previous.manager_key !== episode.manager_key) {
      // manager_key 不一致：fail loud 隔离，不猜归属（plan §7.1 的 key 不一致语义）。
      console.warn(`[TraceStore] manager episode ${episode.trace_id} manager_key changed (${previous.manager_key} -> ${episode.manager_key}); record dropped`)
      this.managerBadRecordCount += 1
      return
    }
    this.managerEpisodes.set(episode.trace_id, episode)
    this.managerEpisodeDates.set(episode.trace_id, episode.started_at.slice(0, 10))
    if (episode.status === 'running') {
      this.runningManagerEpisodeIds.add(episode.trace_id)
    } else {
      this.runningManagerEpisodeIds.delete(episode.trace_id)
      this.trackFinishedManagerEpisode(episode.trace_id)
    }
    this.addToManagerIndex(episode.manager_key, episode.trace_id)
  }

  /** 已收口 episode 进入驻留顺序；超出上限时驱逐最老的（仅内存，磁盘/索引不动）。 */
  private trackFinishedManagerEpisode(traceId: string): void {
    const existingIdx = this.finishedManagerEpisodeOrder.indexOf(traceId)
    if (existingIdx !== -1) this.finishedManagerEpisodeOrder.splice(existingIdx, 1)
    this.finishedManagerEpisodeOrder.push(traceId)
    while (this.finishedManagerEpisodeOrder.length > TraceStore.MAX_FINISHED_MANAGER_EPISODES) {
      const evictId = this.finishedManagerEpisodeOrder.shift()!
      this.managerEpisodes.delete(evictId)
    }
  }

  private ensureManagerLog(episode: ManagerEpisodeTrace): boolean {
    if (!this.log) return false
    const file = this.log.file(episode.trace_id, episode.started_at)
    if (this.log.has(file)) return true
    if (fs.existsSync(file)) {
      if (this.log.hasHeader(file)) return true
      fs.rmSync(file, { force: true })
    }
    try { this.log.start(episode.trace_id, episode.started_at, 'manager_episode', episode); return true }
    catch (error) { console.warn(`[TraceStore] manager trace log migration failed for ${episode.trace_id}:`, error); return false }
  }

  private appendManagerLog(episode: ManagerEpisodeTrace, record: Parameters<TraceLog['append']>[2], strict = false): void {
    if (!this.persistDir) return
    try {
      if (!this.ensureManagerLog(episode)) throw new Error('trace log unavailable')
      this.log!.append(episode.trace_id, episode.started_at, record)
    }
    catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (strict) throw new Error(`[TraceStore] manager episode persistence failed for ${episode.trace_id}: ${msg}`)
      console.warn(`[TraceStore] manager episode log append failed for ${episode.trace_id}: ${msg}`)
    }
  }

  /**
   * 创建 running manager episode 并同步持久化。这是 episode admission：
   * 持久化失败必须 throw——调用方（ManagerLoop）不得继续调用 LLM/tool，
   * 原 wake 保持未结算走失败重投语义。
   */
  startManagerEpisode(traceId: string, managerKey: ManagerKey, trigger: ManagerEpisodeTrigger, resume = false): void {
    const existing = this.managerEpisodes.get(traceId)
    if (resume && existing?.manager_key === managerKey && existing.status === 'running') return
    if (resume && existing?.manager_key === managerKey && existing.status === 'failed'
      && existing.outcome?.error?.startsWith('上下文压缩失败：')) {
      const resumed: ManagerEpisodeTrace = { ...existing, status: 'running', ended_at: undefined, duration_ms: undefined, outcome: undefined }
      this.appendManagerLog(resumed, { type: 'trace_start', kind: 'manager_episode', trace: resumed }, true)
      this.managerEpisodes.set(traceId, resumed)
      this.runningManagerEpisodeIds.add(traceId)
      return
    }
    if (this.managerEpisodes.has(traceId)) throw new Error(`[TraceStore] duplicate manager episode ${traceId}`)
    const episode: ManagerEpisodeTrace = {
      trace_id: traceId,
      manager_key: managerKey,
      started_at: new Date().toISOString(),
      status: 'running',
      trigger,
      spans: [],
      spawned_worker_ids: [],
    }
    // 先落盘成功才进内存索引（严格路径），保证「disk 可枚举」这一协议不变量。
    this.appendManagerLog(episode, { type: 'trace_start', kind: 'manager_episode', trace: episode }, true)
    this.sessionCreatedTraceIds.add(traceId)
    this.managerEpisodes.set(traceId, episode)
    this.managerEpisodeDates.set(traceId, episode.started_at.slice(0, 10))
    this.runningManagerEpisodeIds.add(traceId)
    this.addToManagerIndex(managerKey, traceId)
  }

  recordManagerHumanInputs(traceId: string, items: readonly ManagerEpisodeHumanInput[], coverage: ManagerEpisodeHumanInputs['coverage']): void {
    const episode = this.managerEpisodes.get(traceId)
    if (!episode) return
    const byId = new Map(episode.human_inputs?.items.map(item => [item.platform_message_id, item]))
    for (const item of items) if (!byId.has(item.platform_message_id)) byId.set(item.platform_message_id, item)
    episode.human_inputs = {
      coverage: episode.human_inputs?.coverage === 'partial' ? 'partial' : coverage,
      items: [...byId.values()].sort((a, b) => a.platform_timestamp.localeCompare(b.platform_timestamp)
        || a.platform_message_id.localeCompare(b.platform_message_id)),
    }
    this.appendManagerLog(episode, { type: 'snapshot', kind: 'manager_episode', trace: episode })
  }

  appendManagerSpan(traceId: string, span: ManagerEpisodeSpan): void {
    const episode = this.managerEpisodes.get(traceId)
    if (!episode) return
    const existing = episode.spans.findIndex((item) => item.span_id === span.span_id)
    if (existing < 0) episode.spans.push(span)
    else episode.spans[existing] = { ...span, started_at: episode.spans[existing].started_at }
    this.appendManagerLog(episode, { type: 'span_upsert', span: episode.spans.find((item) => item.span_id === span.span_id)! })
  }

  finishManagerSpan(traceId: string, spanId: string, patch: { status: 'completed' | 'failed'; ended_at?: string; details?: unknown }): void {
    const episode = this.managerEpisodes.get(traceId)
    if (!episode) return
    const span = episode.spans.find((item) => item.span_id === spanId)
    if (!span || span.status !== 'running') return
    const endedAt = patch.ended_at ?? new Date().toISOString()
    span.status = patch.status
    span.ended_at = endedAt
    span.duration_ms = new Date(endedAt).getTime() - new Date(span.started_at).getTime()
    if (patch.details !== undefined) span.details = patch.details
    this.appendManagerLog(episode, { type: 'span_patch', span_id: spanId,
      patch: { status: patch.status, ended_at: endedAt, duration_ms: span.duration_ms, details: span.details } })
  }

  addSpawnedWorkerToManagerEpisode(traceId: string, workerId: string): void {
    const episode = this.managerEpisodes.get(traceId)
    if (!episode) return
    if (!episode.spawned_worker_ids.includes(workerId)) {
      episode.spawned_worker_ids.push(workerId)
      this.appendManagerLog(episode, { type: 'snapshot', kind: 'manager_episode', trace: episode })
    }
  }

  /**
   * 原子收口 episode：ended_at/duration/status/outcome/usage/spawned 一次写入。
   * 同一 trace 只收口一次（重复调用幂等 no-op）。span/finish 写失败不影响业务，
   * 只记脱敏诊断（persistManagerEpisode strict=false 已 warn）。
   */
  finishManagerEpisode(
    traceId: string,
    patch: { status: 'completed' | 'failed'; outcome?: ManagerEpisodeTrace['outcome']; total_usage?: ManagerEpisodeUsage },
  ): void {
    const episode = this.managerEpisodes.get(traceId)
    if (!episode || episode.status !== 'running') return
    const endedAt = new Date().toISOString()
    episode.status = patch.status
    episode.ended_at = endedAt
    episode.duration_ms = new Date(endedAt).getTime() - new Date(episode.started_at).getTime()
    if (patch.outcome) episode.outcome = patch.outcome
    if (patch.total_usage) episode.total_usage = patch.total_usage
    // 收尾时把遗留 running span 一并收口，避免永久 running 的僵尸 span。
    for (const span of episode.spans) {
      if (span.status === 'running') {
        span.status = patch.status
        span.ended_at = endedAt
        span.duration_ms = new Date(endedAt).getTime() - new Date(span.started_at).getTime()
        this.appendManagerLog(episode, { type: 'span_patch', span_id: span.span_id,
          patch: { status: span.status, ended_at: span.ended_at, duration_ms: span.duration_ms } })
      }
    }
    this.appendManagerLog(episode, { type: 'trace_end', status: patch.status, ended_at: endedAt,
      duration_ms: episode.duration_ms, ...(episode.outcome ? { outcome: episode.outcome } : {}),
      ...(episode.total_usage ? { total_usage: episode.total_usage } : {}) })
    this.log?.close(traceId, episode.started_at)
    this.runningManagerEpisodeIds.delete(traceId)
    this.trackFinishedManagerEpisode(traceId)
  }

  getManagerEpisode(traceId: string): ManagerEpisodeTrace | undefined {
    return this.managerEpisodes.get(traceId)
  }

  /** Host evidence reads include disk archives without expanding the resident/UI window. */
  private async readManagerArchive(date: string): Promise<Map<string, ManagerEpisodeTrace>> {
    const episodes = new Map<string, ManagerEpisodeTrace>()
    if (!this.persistDir) return episodes
    const files = this.readableArchiveFilePrefixes.map(prefix => `${prefix}${date}.jsonl`).sort()
    for (const file of files) {
      try {
        await forEachJsonlLineAsync(path.join(this.persistDir, file), (line) => {
          if (!line.trim()) return
          const record = parseTraceRecordLine(line)
          if (record?.kind === 'manager_episode') episodes.set(record.trace.trace_id, record.trace)
        })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
    }
    return episodes
  }

  private readManagerLog(traceId: string, date: string): ManagerEpisodeTrace | undefined {
    if (!this.log) return undefined
    const file = this.log.file(traceId, date)
    if (!fs.existsSync(file)) return undefined
    const folded = this.log.foldFile(file)
    return folded?.kind === 'manager_episode' ? (folded.trace as ManagerEpisodeTrace) : undefined
  }

  async readManagerEpisode(traceId: string): Promise<ManagerEpisodeTrace | undefined> {
    const resident = this.managerEpisodes.get(traceId)
    if (resident) return resident
    const date = this.managerEpisodeDates.get(traceId)
    if (!date) return undefined
    const logged = this.readManagerLog(traceId, date)
    return logged ?? (await this.readManagerArchive(date)).get(traceId)
  }

  async *readManagerEpisodes(): AsyncGenerator<ManagerEpisodeTrace> {
    const dates = new Map<string, string[]>()
    for (const [id, date] of this.managerEpisodeDates) {
      const ids = dates.get(date) ?? []
      ids.push(id)
      dates.set(date, ids)
    }
    for (const [date, ids] of dates) {
      const needsArchive = ids.some(id => !this.managerEpisodes.has(id) && !this.readManagerLog(id, date))
      const archived = needsArchive ? await this.readManagerArchive(date) : new Map<string, ManagerEpisodeTrace>()
      for (const id of ids) {
        const episode = this.managerEpisodes.get(id) ?? this.readManagerLog(id, date) ?? archived.get(id)
        if (!episode) throw new Error(`manager_trace_unavailable:${id}`)
        yield episode
      }
    }
  }

  listManagerEpisodes(managerKey: ManagerKey, pagination?: { page?: number; page_size?: number }): {
    items: ManagerEpisodeTrace[]
    pagination: { page: number; page_size: number; total_items: number; total_pages: number }
  } {
    const ids = this.managerIndex.get(managerKey) ?? []
    const matched = ids
      .map((id) => this.managerEpisodes.get(id))
      .filter((episode): episode is ManagerEpisodeTrace => episode !== undefined)
      .sort((left, right) => {
        const byStartedDesc = right.started_at.localeCompare(left.started_at)
        if (byStartedDesc !== 0) return byStartedDesc
        return left.trace_id.localeCompare(right.trace_id)
      })
    const normalizePositive = (value: number | undefined, fallback: number): number => {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return fallback
      return Math.floor(value)
    }
    const page = normalizePositive(pagination?.page, 1)
    const pageSize = Math.min(normalizePositive(pagination?.page_size, 20), 100)
    const totalItems = matched.length
    const offset = (page - 1) * pageSize
    return {
      items: matched.slice(offset, offset + pageSize),
      pagination: {
        page,
        page_size: pageSize,
        total_items: totalItems,
        total_pages: Math.ceil(totalItems / pageSize),
      },
    }
  }

  countManagerEpisodes(managerKey: ManagerKey): number {
    return this.managerIndex.get(managerKey)?.length ?? 0
  }

  /** TraceStore 中已验证的 manager keys（与 disk session keys 的 union 由 read model 侧完成）。 */
  listTraceManagerKeys(): ManagerKey[] {
    return Array.from(this.managerIndex.keys()) as ManagerKey[]
  }

  /**
   * 启动收口：可续跑 episode 保持 running；无检查点的遗留 episode 标 failed/interrupted。
   * candidateIds 限定本次收口范围；后台索引完成时只传构造阶段载入的快照，避免
   * 把注册后新开的 episode 误判为重启遗留。
   */
  reconcileInterruptedManagerEpisodes(
    resumableIds: ReadonlySet<string> = new Set(),
    candidateIds: ReadonlySet<string> = this.runningManagerEpisodeIds,
  ): void {
    for (const id of [...candidateIds]) {
      const episode = this.managerEpisodes.get(id)
      if (!episode || episode.status !== 'running') {
        this.runningManagerEpisodeIds.delete(id)
        continue
      }
      const endedAt = new Date().toISOString()
      const resumable = resumableIds.has(id)
      if (!resumable) {
        episode.status = 'failed'
        episode.ended_at = endedAt
        episode.duration_ms = new Date(endedAt).getTime() - new Date(episode.started_at).getTime()
        episode.outcome = { summary: '[interrupted: agent restarted]' }
      }
      for (const span of episode.spans) {
        if (span.status === 'running') {
          span.status = 'failed'
          span.ended_at = endedAt
          span.duration_ms = new Date(endedAt).getTime() - new Date(span.started_at).getTime()
          if (span.type === 'tool_call' && span.details && typeof span.details === 'object' && !Array.isArray(span.details)) {
            span.details = {
              ...(span.details as Record<string, unknown>),
              output_summary: '[interrupted: agent restarted]',
              is_error: true,
            }
          }
          this.appendManagerLog(episode, { type: 'span_patch', span_id: span.span_id,
            patch: { status: span.status, ended_at: span.ended_at, duration_ms: span.duration_ms, details: span.details } })
        } else if (resumable) {
          this.appendManagerLog(episode, { type: 'span_patch', span_id: span.span_id,
            patch: { status: span.status, ended_at: span.ended_at, duration_ms: span.duration_ms, details: span.details } })
        }
      }
      if (!resumable) {
        this.appendManagerLog(episode, { type: 'trace_end', status: 'failed', ended_at: endedAt,
          duration_ms: episode.duration_ms, outcome: episode.outcome })
        this.log?.close(episode.trace_id, episode.started_at)
        this.runningManagerEpisodeIds.delete(id)
        this.trackFinishedManagerEpisode(id)
      }
    }
  }

  getManagerBadRecordCount(): number {
    return this.managerBadRecordCount
  }

  /**
   * P6-A：窄 trace writer 适配器（ManagerTraceWriter）。所有写盘前的脱敏都在这里收口：
   * redact 由调用方按 knownSecrets 注入（`redactSecrets(text, [...knownSecrets])`）。
   */
  managerTraceWriter(redact: (text: string) => string): import('../manager/trace-types.js').ManagerTraceWriter {
    const redactDetails = (details: unknown): unknown => {
      if (details === undefined) return undefined
      try { return JSON.parse(redact(JSON.stringify(details))) } catch { return '[unserializable details removed]' }
    }
    const redactTrigger = (trigger: ManagerEpisodeTrigger): ManagerEpisodeTrigger => ({
      ...trigger,
      summary: redact(trigger.summary),
      ...(trigger.source ? { source: redact(trigger.source) } : {}),
    })
    return {
      startEpisode: (traceId, managerKey, trigger, resume) => this.startManagerEpisode(traceId, managerKey, redactTrigger(trigger), resume),
      recordHumanInputs: (traceId, items, coverage) => this.recordManagerHumanInputs(traceId, items.map(item => ({
        platform_message_id: item.platform_message_id,
        platform_timestamp: item.platform_timestamp,
        preview: truncatePreview(redact(item.preview).replace(/\s+/g, ' ').trim()),
        ...(item.sender_display_name ? { sender_display_name: truncatePreview(redact(item.sender_display_name)) } : {}),
        ...(item.requires_reply !== undefined ? { requires_reply: item.requires_reply } : {}),
      })), coverage),
      appendSpan: (traceId, span) => this.appendManagerSpan(traceId, { ...span, details: redactDetails(span.details) }),
      finishSpan: (traceId, spanId, patch) => this.finishManagerSpan(traceId, spanId, {
        ...patch,
        details: patch.details !== undefined ? redactDetails(patch.details) : undefined,
      }),
      finishEpisode: (traceId, patch) => this.finishManagerEpisode(traceId, {
        ...patch,
        ...(patch.outcome ? {
          outcome: {
            summary: redact(patch.outcome.summary),
            ...(patch.outcome.error ? { error: redact(patch.outcome.error) } : {}),
            ...(patch.outcome.daily_reflection ? { daily_reflection: {
              ...patch.outcome.daily_reflection,
              summary: redact(patch.outcome.daily_reflection.summary),
              pending_items: patch.outcome.daily_reflection.pending_items.map(redact),
              evidence_refs: patch.outcome.daily_reflection.evidence_refs.map(redact),
              validation_errors: patch.outcome.daily_reflection.validation_errors.map(redact),
            } } : {}),
          },
        } : {}),
      }),
      addSpawnedWorker: (traceId, workerId) => this.addSpawnedWorkerToManagerEpisode(traceId, workerId),
    }
  }

  /** cleanupTracesBeforeDate 删除文件后同步剔除 manager 内存条目。 */
  private dropManagerEpisodesForDeletedFile(file: string): void {
    const dateMatch = /(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(file)
    if (!dateMatch) return
    const date = dateMatch[1]
    // 走轻量日期索引而不是内存正文：被驱逐的 episode 也要从 managerIndex 清掉。
    const dropIds: string[] = []
    for (const [id, episodeDate] of this.managerEpisodeDates) {
      if (episodeDate === date) dropIds.push(id)
    }
    for (const id of dropIds) {
      const episode = this.managerEpisodes.get(id)
      this.managerEpisodeDates.delete(id)
      this.runningManagerEpisodeIds.delete(id)
      const finishedIdx = this.finishedManagerEpisodeOrder.indexOf(id)
      if (finishedIdx !== -1) this.finishedManagerEpisodeOrder.splice(finishedIdx, 1)
      this.managerEpisodes.delete(id)
      if (!episode) {
        // 正文已驱逐：manager_key 只能从 index 反查——遍历清 id。
        for (const [key, list] of Array.from(this.managerIndex.entries())) {
          const filtered = list.filter((item) => item !== id)
          if (filtered.length !== list.length) {
            if (filtered.length > 0) this.managerIndex.set(key, filtered)
            else this.managerIndex.delete(key)
          }
        }
        continue
      }
      const list = this.managerIndex.get(episode.manager_key)
      if (list) {
        const filtered = list.filter((item) => item !== id)
        if (filtered.length > 0) this.managerIndex.set(episode.manager_key, filtered)
        else this.managerIndex.delete(episode.manager_key)
      }
    }
  }
}

function extractDispatchActions(spans: AgentSpan[]): NonNullable<TraceIndexEntry['dispatch_actions']> {
  return spans
    .filter((span) => span.type === 'dispatch_action')
    .map((span) => {
      const details = span.details as Record<string, unknown>
      return {
        ...(typeof details.kind === 'string' ? { kind: details.kind } : {}),
        ...(typeof details.outcome === 'string' ? { outcome: details.outcome } : {}),
        ...(typeof details.target_task_id === 'string' ? { target_task_id: details.target_task_id } : {}),
        ...(typeof details.spawned_trace_id === 'string' ? { spawned_trace_id: details.spawned_trace_id } : {}),
        ...(typeof details.target_task_completed_at === 'string' ? { target_task_completed_at: details.target_task_completed_at } : {}),
      }
    })
    .filter((action) => Object.keys(action).length > 0)
}
