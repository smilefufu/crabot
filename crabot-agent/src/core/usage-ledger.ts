/**
 * HarnessUsageLedger — Durable, desensitized, retention-immune model usage & persona store.
 *
 * Design invariants:
 * 1. Stores ONLY aggregate numeric token/timing counts and safe identifiers (model_id,
 *    provider_id, actor_kind, channel platform prefix). Zero prompt/reply text, zero
 *    workspace paths, zero friend names, zero credentials.
 * 2. Lives under `$DATA_DIR/agent/usage-ledger/`:
 *    - `events-YYYY-MM.jsonl`: written by `crabot-agent` (Manager, Builtin Worker, Subagent,
 *      external CLI workers, helpers).
 *    - `memory-YYYY-MM.jsonl`: written by independent Python `crabot-memory` process and
 *      incrementally merged into read queries without cross-process write contention.
 *    Outside `ObservabilityRetention` sweep roots so long-term / annual statistics survive
 *    trace and worker garbage collection.
 * 3. Startup `initialize()` ONLY loads persisted ledger JSONL asynchronously (never scans
 *    `traces/`). Historical trace backfill is an explicit, cooperative async operation
 *    (`recalculateFromHistory`) triggered on demand from WebUI / Admin API.
 */

import * as fs from 'node:fs'
import { promises as fsp } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as readline from 'node:readline'
import {
  type HarnessActorKind,
  type HarnessCallPurpose,
  type ObservedLlmUsageEvent,
} from '../engine/llm-adapter-types.js'
import { estimateTextTokens } from '../engine/token-estimator.js'
import type { LedgerWorker } from '../workers/harness/ledger-types.js'

export type { HarnessActorKind, HarnessCallPurpose, ObservedLlmUsageEvent }

export type UsagePeriodPreset = 'today' | '7d' | '30d' | 'year' | 'all' | 'custom'

export interface UsageLedgerRecord {
  readonly v: 1
  readonly id: string
  readonly ts: string
  readonly duration_ms?: number
  readonly actor_kind: HarnessActorKind
  readonly purpose: HarnessCallPurpose
  readonly provider_id?: string
  readonly format?: string
  readonly model_id: string
  readonly channel_platform?: string
  readonly worker_id?: string
  readonly input_tokens: number
  readonly output_tokens: number
  readonly cache_read_tokens: number
  readonly cache_creation_tokens: number
  readonly total_tokens: number
  readonly usage_source: 'provider' | 'estimated'
  readonly tool_calls: number
}

export interface HarnessUsageQueryParams {
  readonly period?: UsagePeriodPreset
  readonly start?: string
  readonly end?: string
  readonly timezone?: string
  readonly now?: Date
}

export interface HarnessUsageRecalculateResult {
  readonly added_from_traces: number
  readonly added_from_external_workers: number
  readonly memory_records_loaded: number
  readonly total_records: number
  readonly duration_ms: number
}

export type PersonaArchetypeId =
  | 'commander'
  | 'architect'
  | 'night_owl'
  | 'sprinter'
  | 'deep_thinker'
  | 'explorer'

export type RhythmSlotId = 'late_night' | 'morning' | 'afternoon' | 'evening'

export interface HarnessModelUsageRow {
  readonly model_id: string
  readonly provider_id?: string
  readonly provider_name?: string
  readonly format?: string
  readonly total_tokens: number
  readonly input_tokens: number
  readonly output_tokens: number
  readonly cache_read_tokens: number
  readonly cache_creation_tokens: number
  readonly call_count: number
  readonly exact_calls: number
  readonly estimated_calls: number
  readonly tool_call_count: number
  readonly share_ratio: number
}

export interface HarnessActorUsageRow {
  readonly actor_kind: HarnessActorKind
  readonly total_tokens: number
  readonly input_tokens: number
  readonly output_tokens: number
  readonly cache_read_tokens: number
  readonly cache_creation_tokens: number
  readonly call_count: number
  readonly tool_call_count: number
  readonly share_ratio: number
}

export interface HarnessChannelUsageRow {
  readonly channel_platform: string
  readonly total_tokens: number
  readonly call_count: number
  readonly share_ratio: number
}

export interface HarnessDailyUsagePoint {
  readonly date: string
  readonly total_tokens: number
  readonly exact_tokens: number
  readonly estimated_tokens: number
  readonly input_tokens: number
  readonly output_tokens: number
  readonly cache_read_tokens: number
  readonly call_count: number
  readonly tool_call_count: number
}

export interface HarnessHourlyRhythmPoint {
  readonly hour: number
  readonly total_tokens: number
  readonly call_count: number
}

export interface HarnessCollaborationPersona {
  readonly archetype: PersonaArchetypeId
  readonly rhythm_slot: RhythmSlotId
  readonly peak_hour: number | null
  readonly peak_window: string | null
  readonly delegation_ratio: number
  readonly cache_reuse_ratio: number
  readonly tool_density: number
  readonly avg_tokens_per_call: number
  readonly primary_model: string | null
  readonly primary_actor: HarnessActorKind | null
  readonly active_model_count: number
}

export interface HarnessUsageSummary {
  readonly window: {
    readonly period: UsagePeriodPreset
    readonly start_date: string | null
    readonly end_date: string | null
    readonly timezone: string
    readonly generated_at: string
  }
  readonly totals: {
    readonly total_tokens: number
    readonly input_tokens: number
    readonly output_tokens: number
    readonly cache_read_tokens: number
    readonly cache_creation_tokens: number
    readonly cache_hit_rate: number
    readonly call_count: number
    readonly tool_call_count: number
    readonly active_days: number
    readonly longest_streak_days: number
    readonly current_streak_days: number
    readonly total_duration_ms: number
    readonly precision: {
      readonly exact_tokens: number
      readonly estimated_tokens: number
      readonly exact_calls: number
      readonly estimated_calls: number
      readonly exact_token_ratio: number
      readonly exact_call_ratio: number
      readonly has_estimated: boolean
    }
  }
  readonly by_model: HarnessModelUsageRow[]
  readonly by_actor: HarnessActorUsageRow[]
  readonly by_channel: HarnessChannelUsageRow[]
  readonly daily_series: HarnessDailyUsagePoint[]
  readonly hourly_rhythm: HarnessHourlyRhythmPoint[]
  readonly persona: HarnessCollaborationPersona
}

interface FileWatermark {
  readonly mtimeMs: number
  readonly size: number
}

export interface ExternalWorkerHarvestOptions {
  readonly claudeProjectsDir?: string
  readonly codexHomeDir?: string
  readonly forceRescan?: boolean
}

const KNOWN_PLATFORMS = ['admin-web', 'wechat', 'feishu', 'telegram', 'slack', 'dingtalk', 'matrix', 'voice'] as const
const MAX_DTF_CACHE = 64
const YIELD_EVERY_LINES = 256
const dtfCache = new Map<string, Intl.DateTimeFormat | null>()

function yieldEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve)
  })
}

async function forEachJsonlLineAsync(
  filePath: string,
  onLine: (line: string) => void,
): Promise<void> {
  const stream = fs.createReadStream(filePath, { encoding: 'utf8' })
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
  let count = 0
  try {
    for await (const line of rl) {
      onLine(line)
      count++
      if (count % YIELD_EVERY_LINES === 0) {
        await yieldEventLoop()
      }
    }
  } finally {
    rl.close()
    stream.destroy()
  }
}

export function sanitizeChannelPlatform(managerKey?: string): string | undefined {
  if (!managerKey) return undefined
  const idx = managerKey.indexOf('::')
  const raw = (idx >= 0 ? managerKey.slice(0, idx) : managerKey).trim().toLowerCase()
  if (!raw) return undefined
  for (const platform of KNOWN_PLATFORMS) {
    if (raw === platform || raw.startsWith(`${platform}-`) || raw.startsWith(`${platform}_`)) {
      return platform
    }
  }
  const cleaned = raw.replace(/[^a-z0-9_-]/g, '').slice(0, 32)
  return cleaned || undefined
}

function projectSlug(workspaceRoot: string): string {
  return workspaceRoot.replace(/[^a-zA-Z0-9-]/g, '-')
}

function safeNonNegInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0
  return Math.round(value)
}

function getCachedDateTimeFormat(timezone: string): Intl.DateTimeFormat | null {
  if (dtfCache.has(timezone)) {
    return dtfCache.get(timezone) ?? null
  }
  let dtf: Intl.DateTimeFormat | null
  try {
    dtf = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hour12: false,
    })
  } catch {
    dtf = null
  }
  if (dtfCache.size >= MAX_DTF_CACHE) {
    const oldest = dtfCache.keys().next().value
    if (oldest !== undefined) dtfCache.delete(oldest)
  }
  dtfCache.set(timezone, dtf)
  return dtf
}

function formatLocalDateAndHour(
  isoTs: string,
  dtf: Intl.DateTimeFormat | null,
): { date: string; hour: number } | null {
  const ms = Date.parse(isoTs)
  if (!Number.isFinite(ms)) return null
  if (dtf) {
    try {
      const parts = dtf.formatToParts(new Date(ms))
      let y = ''
      let m = ''
      let d = ''
      let h = '0'
      for (const p of parts) {
        if (p.type === 'year') y = p.value
        else if (p.type === 'month') m = p.value
        else if (p.type === 'day') d = p.value
        else if (p.type === 'hour') h = p.value
      }
      if (!y || !m || !d) return null
      const hourNum = Number.parseInt(h, 10)
      return {
        date: `${y}-${m}-${d}`,
        hour: Number.isFinite(hourNum) ? hourNum % 24 : 0,
      }
    } catch {
      /* fall through to UTC */
    }
  }
  const dt = new Date(ms)
  const y = dt.getUTCFullYear()
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0')
  const d = String(dt.getUTCDate()).padStart(2, '0')
  return { date: `${y}-${m}-${d}`, hour: dt.getUTCHours() }
}

function addDaysIsoDate(dateStr: string, deltaDays: number): string {
  const [y, m, d] = dateStr.split('-').map((n) => Number.parseInt(n, 10))
  const utc = new Date(Date.UTC(y, m - 1, d + deltaDays))
  return `${utc.getUTCFullYear()}-${String(utc.getUTCMonth() + 1).padStart(2, '0')}-${String(utc.getUTCDate()).padStart(2, '0')}`
}

function computeStreaks(sortedDates: ReadonlyArray<string>, anchorEndDate: string | null): {
  longest: number
  current: number
} {
  if (sortedDates.length === 0) return { longest: 0, current: 0 }
  let longest = 1
  let run = 1
  for (let i = 1; i < sortedDates.length; i++) {
    if (addDaysIsoDate(sortedDates[i - 1], 1) === sortedDates[i]) {
      run++
      if (run > longest) longest = run
    } else {
      run = 1
    }
  }
  const lastActive = sortedDates[sortedDates.length - 1]
  let current = 0
  if (
    !anchorEndDate ||
    lastActive === anchorEndDate ||
    addDaysIsoDate(lastActive, 1) === anchorEndDate
  ) {
    current = 1
    for (let i = sortedDates.length - 1; i > 0; i--) {
      if (addDaysIsoDate(sortedDates[i - 1], 1) === sortedDates[i]) current++
      else break
    }
  }
  return { longest, current }
}

function monthKeyFromIso(ts: string): string {
  const ms = Date.parse(ts)
  const d = Number.isFinite(ms) ? new Date(ms) : new Date()
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
}

function isDateString(value: string | undefined): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())
}

interface CodexRootIndex {
  /** filePath -> { watermark, sessionIds } */
  readonly files: Map<string, { watermark: FileWatermark; sessionIds: string[] }>
  /** sessionRef -> Set<filePath> */
  readonly bySession: Map<string, Set<string>>
}

export class HarnessUsageLedger {
  private readonly recordsById = new Map<string, UsageLedgerRecord>()
  private readonly externalWatermarks = new Map<string, FileWatermark>()
  private readonly memoryWatermarks = new Map<string, FileWatermark>()
  private readonly finalizedExternalWorkers = new Set<string>()
  private readonly terminalCodexFiles = new Map<string, string[]>()
  private readonly codexIndices = new Map<string, CodexRootIndex>()
  private readonly codexSources = new Map<string, { rank: number; ids: Set<string> }>()
  private initialized = false
  private initPromise?: Promise<void>
  private recalculatePromise?: Promise<HarnessUsageRecalculateResult>
  private writeTail: Promise<void> = Promise.resolve()

  constructor(private readonly ledgerDir: string) {}

  /**
   * Loads persisted monthly ledger files (`events-*.jsonl` and `memory-*.jsonl`) asynchronously.
   * Never scans historical `traces/` at startup to avoid blocking module registration or heartbeats.
   */
  async initialize(): Promise<void> {
    if (this.initialized) return
    this.initPromise ??= this.initializeInner().finally(() => {
      this.initialized = true
    })
    await this.initPromise
  }

  private async initializeInner(): Promise<void> {
    await fsp.mkdir(this.ledgerDir, { recursive: true, mode: 0o700 })
    const entries = await fsp.readdir(this.ledgerDir, { withFileTypes: true }).catch(() => [])
    const eventFiles = entries
      .filter((e) => e.isFile() && /^events-\d{4}-\d{2}\.jsonl$/.test(e.name))
      .map((e) => path.join(this.ledgerDir, e.name))
      .sort()

    for (const file of eventFiles) {
      try {
        await forEachJsonlLineAsync(file, (line) => {
          this.ingestPersistedLine(line)
        })
      } catch {
        /* ignore unreadable file */
      }
      await yieldEventLoop()
    }

    await this.syncMemoryLedgerFiles()
  }

  private ingestPersistedLine(line: string): boolean {
    const trimmed = line.trim()
    if (!trimmed) return false
    try {
      const parsed = JSON.parse(trimmed) as UsageLedgerRecord
      if (parsed && parsed.v === 1 && typeof parsed.id === 'string' && typeof parsed.ts === 'string') {
        return this.mergeRecord(parsed)
      }
    } catch {
      /* skip malformed line */
    }
    return false
  }

  /**
   * Incrementally loads `memory-YYYY-MM.jsonl` written by the independent `crabot-memory`
   * Python process into memory without rewriting into `events-*.jsonl`.
   */
  async syncMemoryLedgerFiles(forceRescan = false): Promise<number> {
    const entries = await fsp.readdir(this.ledgerDir, { withFileTypes: true }).catch(() => [])
    const memoryFiles = entries
      .filter((e) => e.isFile() && /^memory-\d{4}-\d{2}\.jsonl$/.test(e.name))
      .map((e) => path.join(this.ledgerDir, e.name))
      .sort()

    let loaded = 0
    for (const file of memoryFiles) {
      const stat = await fsp.stat(file).catch(() => null)
      if (!stat || !stat.isFile()) continue
      const prev = this.memoryWatermarks.get(file)
      if (!forceRescan && prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) continue

      try {
        await forEachJsonlLineAsync(file, (line) => {
          if (this.ingestPersistedLine(line)) loaded++
        })
        this.memoryWatermarks.set(file, { mtimeMs: stat.mtimeMs, size: stat.size })
      } catch {
        /* ignore unreadable memory ledger file */
      }
      await yieldEventLoop()
    }
    return loaded
  }

  // Older monthly files may already contain all three ID families for one rollout.
  // Match harvestCodexWorkerFile's preference: structured usage > token_count > estimate.
  private acceptCodexSource(rec: UsageLedgerRecord): boolean {
    const prefix = `ext:codex:${rec.worker_id}:`
    const split = rec.id.indexOf(':', prefix.length)
    if (split === -1 || !rec.id.startsWith(prefix)) return true
    const rollout = rec.id.slice(0, split)
    const isCount = /^(?:cum-\d+-\d+|tc-\d+)$/.test(rec.id.slice(split + 1))
    const rank = rec.usage_source === 'estimated' ? 0 : isCount ? 1 : 2
    const source = this.codexSources.get(rollout)
    if (source && source.rank > rank) return false
    if (source?.rank === rank) {
      source.ids.add(rec.id)
    } else {
      for (const id of source?.ids ?? []) this.recordsById.delete(id)
      this.codexSources.set(rollout, { rank, ids: new Set([rec.id]) })
    }
    return true
  }

  private mergeRecord(rec: UsageLedgerRecord): boolean {
    if (rec.actor_kind === 'codex_worker' && !this.acceptCodexSource(rec)) return false
    const existing = this.recordsById.get(rec.id)
    if (existing) {
      const exact = rec.usage_source === 'provider' && rec.total_tokens > 0
      const wasExact = existing.usage_source === 'provider' && existing.total_tokens > 0
      if (exact === wasExact ? existing.total_tokens >= rec.total_tokens : wasExact) return false
    }
    this.recordsById.set(rec.id, rec)
    return true
  }

  /** Synchronously accepts an observed usage event and queues durable append. */
  record(event: ObservedLlmUsageEvent): boolean {
    const input = safeNonNegInt(event.input_tokens)
    const output = safeNonNegInt(event.output_tokens)
    const cacheRead = safeNonNegInt(event.cache_read_tokens)
    const cacheCreation = safeNonNegInt(event.cache_creation_tokens)
    const total = input + output + cacheRead + cacheCreation

    const channelPlatform = sanitizeChannelPlatform(event.manager_key)
    const rec: UsageLedgerRecord = {
      v: 1,
      id: event.id,
      ts: Number.isFinite(Date.parse(event.ts)) ? new Date(Date.parse(event.ts)).toISOString() : new Date().toISOString(),
      ...(typeof event.duration_ms === 'number' && Number.isFinite(event.duration_ms) && event.duration_ms >= 0
        ? { duration_ms: Math.round(event.duration_ms) }
        : {}),
      actor_kind: event.actor_kind,
      purpose: event.purpose,
      ...(event.provider_id ? { provider_id: event.provider_id } : {}),
      ...(event.format ? { format: event.format } : {}),
      model_id: event.model_id || 'unknown',
      ...(channelPlatform ? { channel_platform: channelPlatform } : {}),
      ...(event.worker_id ? { worker_id: event.worker_id } : {}),
      input_tokens: input,
      output_tokens: output,
      cache_read_tokens: cacheRead,
      cache_creation_tokens: cacheCreation,
      total_tokens: total,
      usage_source: event.usage_source,
      tool_calls: safeNonNegInt(event.tool_calls),
    }

    if (!this.mergeRecord(rec)) return false
    this.enqueuePersist([rec])
    return true
  }

  private enqueuePersist(records: ReadonlyArray<UsageLedgerRecord>): void {
    if (records.length === 0) return
    const byMonth = new Map<string, string[]>()
    for (const rec of records) {
      const month = monthKeyFromIso(rec.ts)
      const list = byMonth.get(month) ?? []
      list.push(JSON.stringify(rec))
      byMonth.set(month, list)
    }

    this.writeTail = this.writeTail
      .then(async () => {
        await fsp.mkdir(this.ledgerDir, { recursive: true, mode: 0o700 })
        for (const [month, lines] of byMonth) {
          const target = path.join(this.ledgerDir, `events-${month}.jsonl`)
          await fsp.appendFile(target, lines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 })
        }
      })
      .catch((err) => {
        console.warn('[HarnessUsageLedger] persist failed:', err instanceof Error ? err.message : String(err))
      })
  }

  async flush(): Promise<void> {
    await this.writeTail
  }

  size(): number {
    return this.recordsById.size
  }

  /**
   * Explicit on-demand historical recalculation (triggered via WebUI / Admin API).
   * Cooperatively scans historical traces, memory ledger files, and external CLI workers
   * with `setImmediate` yields so the Agent event loop remains responsive.
   */
  async recalculateFromHistory(options: {
    readonly tracesDir?: string
    readonly workers?: ReadonlyArray<LedgerWorker>
    readonly externalOptions?: ExternalWorkerHarvestOptions
  }): Promise<HarnessUsageRecalculateResult> {
    if (this.recalculatePromise) {
      return this.recalculatePromise
    }
    const run = async (): Promise<HarnessUsageRecalculateResult> => {
      const startedAt = Date.now()
      await this.initialize()
      this.finalizedExternalWorkers.clear()
      this.terminalCodexFiles.clear()
      const memoryLoaded = await this.syncMemoryLedgerFiles(true)
      const addedFromTraces = options.tracesDir
        ? await this.backfillFromTracesDir(options.tracesDir)
        : 0
      const addedFromExternal = options.workers
        ? await this.syncExternalHarnessWorkers(options.workers, {
            ...options.externalOptions,
            forceRescan: true,
          })
        : 0
      await this.flush()
      return {
        added_from_traces: addedFromTraces,
        added_from_external_workers: addedFromExternal,
        memory_records_loaded: memoryLoaded,
        total_records: this.recordsById.size,
        duration_ms: Math.max(0, Date.now() - startedAt),
      }
    }
    this.recalculatePromise = run().finally(() => {
      this.recalculatePromise = undefined
    })
    return this.recalculatePromise
  }

  /**
   * Cooperatively and idempotently backfills completed LLM calls from `$DATA_DIR/agent/traces`
   * (`traces-v4` date directories & multi-trace historical archive JSONL files).
   */
  async backfillFromTracesDir(tracesDir: string): Promise<number> {
    const traceFiles = await collectJsonlFiles(tracesDir)
    let added = 0
    for (const filePath of traceFiles) {
      added += await this.backfillSingleTraceFile(filePath)
      await yieldEventLoop()
    }
    return added
  }

  private async backfillSingleTraceFile(filePath: string): Promise<number> {
    const stat = await fsp.stat(filePath).catch(() => null)
    if (!stat || !stat.isFile()) return 0

    const fallbackTraceId = path.basename(filePath, '.jsonl')

    interface ExtractedSpan {
      readonly id: string
      readonly ts: string
      readonly duration_ms?: number
      readonly purpose: HarnessCallPurpose
      readonly provider_id?: string
      readonly format?: string
      readonly model_id: string
      readonly input_tokens: number
      readonly output_tokens: number
      readonly cache_read_tokens: number
      readonly cache_creation_tokens: number
      readonly usage_source: 'provider' | 'estimated'
      readonly response_id?: string
      tool_calls: number
    }

    interface TraceBucket {
      readonly traceId: string
      kind?: string
      moduleId?: string
      managerKey?: string
      relatedTaskId?: string
      triggerType?: string
      readonly spansByKey: Map<string, ExtractedSpan>
      readonly pending: Map<string, Record<string, unknown>>
      readonly toolSpansByResponseId: Map<string, Set<string>>
    }

    const buckets = new Map<string, TraceBucket>()
    const getBucket = (traceId: string): TraceBucket => {
      let bucket = buckets.get(traceId)
      if (!bucket) {
        bucket = {
          traceId,
          spansByKey: new Map(),
          pending: new Map(),
          toolSpansByResponseId: new Map(),
        }
        buckets.set(traceId, bucket)
      }
      return bucket
    }

    const observeSpan = (bucket: TraceBucket, span: Record<string, unknown>): void => {
      const spanType = span.type
      const status = span.status
      const details = (span.details && typeof span.details === 'object' ? span.details : {}) as Record<string, unknown>

      if (spanType === 'tool_call') {
        const respId = typeof details.response_id === 'string' ? details.response_id : undefined
        const spanId = typeof span.span_id === 'string' ? span.span_id : undefined
        if (respId && spanId) {
          const set = bucket.toolSpansByResponseId.get(respId) ?? new Set<string>()
          set.add(spanId)
          bucket.toolSpansByResponseId.set(respId, set)
        }
        return
      }

      // TraceStore writes a running upsert followed by a patch, often without a final snapshot.
      if ((spanType === 'llm_call' || spanType === 'rpc_call') && typeof span.span_id === 'string') {
        if (status === 'running') bucket.pending.set(span.span_id, span)
        else bucket.pending.delete(span.span_id)
      }
      const isLlmCall = spanType === 'llm_call' && status === 'completed'
      const isCompletedLlmRpc = spanType === 'rpc_call' && details.kind === 'llm_request' && status === 'completed'
      if (!isLlmCall && !isCompletedLlmRpc) return

      const requestId = typeof details.request_id === 'string' && details.request_id ? details.request_id : undefined
      const responseId = typeof details.response_id === 'string' && details.response_id ? details.response_id : undefined
      const spanId = typeof span.span_id === 'string' ? span.span_id : undefined
      const dedupKey = requestId
        ? `req:${requestId}`
        : responseId
          ? `resp:${bucket.traceId}:${responseId}`
          : spanId
            ? `span:${bucket.traceId}:${spanId}`
            : undefined
      if (!dedupKey) return

      const rawUsage = (details.usage && typeof details.usage === 'object' ? details.usage : undefined) as Record<string, unknown> | undefined
      let input = 0
      let output = 0
      let cacheRead = 0
      let cacheCreate = 0
      let usageSource: 'provider' | 'estimated' = 'provider'

      if (rawUsage) {
        input = safeNonNegInt(rawUsage.inputTokens ?? rawUsage.input_tokens)
        output = safeNonNegInt(rawUsage.outputTokens ?? rawUsage.output_tokens)
        cacheRead = safeNonNegInt(rawUsage.cacheReadTokens ?? rawUsage.cache_read_tokens)
        cacheCreate = safeNonNegInt(rawUsage.cacheCreationTokens ?? rawUsage.cache_creation_tokens)
      }
      if (input + output + cacheRead + cacheCreate === 0) {
        if (!isLlmCall) return
        const assistantText = typeof details.assistant_text === 'string' ? details.assistant_text : ''
        const schemaBytes = safeNonNegInt(details.schema_bytes)
        if (!rawUsage || assistantText.trim() || details.tool_calls_count || schemaBytes || details.input_summary) {
          output = assistantText ? estimateTextTokens(assistantText) : 1
          input = schemaBytes > 0 ? Math.max(1, Math.round(schemaBytes / 4)) : 32
          usageSource = 'estimated'
        }
      }

      const rawPurpose = typeof details.purpose === 'string' ? details.purpose : undefined
      const purpose: HarnessCallPurpose =
        rawPurpose === 'compaction' || rawPurpose === 'delegation_review' || rawPurpose === 'daily_reflection'
          ? rawPurpose
          : bucket.triggerType === 'daily_reflection'
            ? 'daily_reflection'
            : 'inference'

      const prev = bucket.spansByKey.get(dedupKey)
      // A matching RPC and LLM span can disagree. Never mix estimated and provider counts.
      if (prev && (prev.usage_source === usageSource || prev.usage_source === 'provider')) {
        const keepExact = prev.usage_source !== usageSource
        input = keepExact ? prev.input_tokens : Math.max(input, prev.input_tokens)
        output = keepExact ? prev.output_tokens : Math.max(output, prev.output_tokens)
        cacheRead = Math.max(cacheRead, prev.cache_read_tokens)
        cacheCreate = Math.max(cacheCreate, prev.cache_creation_tokens)
        usageSource = prev.usage_source
      }
      const modelId =
        (typeof details.model_id === 'string' && details.model_id) ||
        (typeof details.model === 'string' && details.model) ||
        prev?.model_id ||
        'unknown'

      const directTools = safeNonNegInt(details.tool_calls_count)
      const ts =
        (typeof span.ended_at === 'string' && span.ended_at) ||
        (typeof span.started_at === 'string' && span.started_at) ||
        new Date().toISOString()

      bucket.spansByKey.set(dedupKey, {
        id: dedupKey,
        ts,
        ...(typeof span.duration_ms === 'number' ? { duration_ms: span.duration_ms } : prev?.duration_ms !== undefined ? { duration_ms: prev.duration_ms } : {}),
        purpose: prev?.purpose && prev.purpose !== 'inference' ? prev.purpose : purpose,
        provider_id: (typeof details.provider_id === 'string' ? details.provider_id : undefined) ?? prev?.provider_id,
        format: (typeof details.format === 'string' ? details.format : undefined) ?? prev?.format,
        model_id: modelId,
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: cacheRead,
        cache_creation_tokens: cacheCreate,
        usage_source: usageSource,
        response_id: responseId ?? prev?.response_id,
        tool_calls: Math.max(directTools, prev?.tool_calls ?? 0),
      })
    }

    try {
      await forEachJsonlLineAsync(filePath, (line) => {
        const trimmed = line.trim()
        if (!trimmed) return
        let rec: Record<string, unknown>
        try {
          rec = JSON.parse(trimmed) as Record<string, unknown>
        } catch {
          return
        }
        const traceObj = (rec.trace && typeof rec.trace === 'object' ? rec.trace : undefined) as Record<string, unknown> | undefined
        const lineTraceId =
          (typeof rec.trace_id === 'string' && rec.trace_id) ||
          (traceObj && typeof traceObj.trace_id === 'string' && traceObj.trace_id) ||
          fallbackTraceId
        const bucket = getBucket(lineTraceId)

        if (rec.type === 'span_patch' && typeof rec.span_id === 'string' && rec.patch && typeof rec.patch === 'object') {
          const pending = bucket.pending.get(rec.span_id)
          if (pending) observeSpan(bucket, { ...pending, ...rec.patch })
          return
        }

        if (typeof rec.kind === 'string') bucket.kind = rec.kind
        if (typeof rec.module_id === 'string') bucket.moduleId = rec.module_id
        if (typeof rec.manager_key === 'string') bucket.managerKey = rec.manager_key
        if (typeof rec.related_task_id === 'string') bucket.relatedTaskId = rec.related_task_id
        if (typeof rec.trigger_task_type === 'string') bucket.triggerType = rec.trigger_task_type
        const topTrig = rec.trigger as Record<string, unknown> | undefined
        if (topTrig && typeof topTrig.type === 'string' && !bucket.triggerType) bucket.triggerType = topTrig.type

        if (traceObj) {
          if (typeof traceObj.module_id === 'string') bucket.moduleId = traceObj.module_id
          if (typeof traceObj.manager_key === 'string') bucket.managerKey = traceObj.manager_key
          if (typeof traceObj.related_task_id === 'string') bucket.relatedTaskId = traceObj.related_task_id
          if (typeof traceObj.trigger_task_type === 'string') bucket.triggerType = traceObj.trigger_task_type
          const trig = traceObj.trigger as Record<string, unknown> | undefined
          if (trig && typeof trig.type === 'string' && !bucket.triggerType) bucket.triggerType = trig.type
          if (Array.isArray(traceObj.spans)) {
            for (const s of traceObj.spans) {
              if (s && typeof s === 'object') observeSpan(bucket, s as Record<string, unknown>)
            }
          }
        }
        if (Array.isArray(rec.spans)) {
          for (const s of rec.spans) {
            if (s && typeof s === 'object') observeSpan(bucket, s as Record<string, unknown>)
          }
        }
        if (rec.span && typeof rec.span === 'object') {
          observeSpan(bucket, rec.span as Record<string, unknown>)
        }
      })
    } catch {
      return 0
    }

    let added = 0
    for (const bucket of buckets.values()) {
      const actorKind: HarnessActorKind =
        bucket.kind === 'manager_episode' || bucket.managerKey
          ? 'manager'
          : bucket.moduleId === 'sub-agent' ||
              bucket.triggerType === 'sub_agent_call' ||
              bucket.traceId.includes('subagent')
            ? 'subagent'
            : 'builtin_worker'

      for (const item of bucket.spansByKey.values()) {
        const childTools = item.response_id ? (bucket.toolSpansByResponseId.get(item.response_id)?.size ?? 0) : 0
        const ok = this.record({
          id: item.id,
          ts: item.ts,
          ...(item.duration_ms !== undefined ? { duration_ms: item.duration_ms } : {}),
          actor_kind: actorKind,
          purpose: item.purpose,
          ...(item.provider_id ? { provider_id: item.provider_id } : {}),
          ...(item.format ? { format: item.format } : {}),
          model_id: item.model_id,
          ...(bucket.managerKey ? { manager_key: bucket.managerKey } : {}),
          ...(actorKind !== 'manager' && bucket.relatedTaskId ? { worker_id: bucket.relatedTaskId } : {}),
          input_tokens: item.input_tokens,
          output_tokens: item.output_tokens,
          cache_read_tokens: item.cache_read_tokens,
          cache_creation_tokens: item.cache_creation_tokens,
          usage_source: item.usage_source,
          tool_calls: Math.max(item.tool_calls, childTools),
        })
        if (ok) added++
      }
    }
    return added
  }

  /**
   * Incrementally harvests token usage from external CLI workers (`claude-code` and `codex`)
   * explicitly spawned and tracked by Crabot's `WorkerHarness` in `LedgerStore`.
   *
   * For terminal Codex workers cache resolved files, not a permanent "done" bit:
   * the CLI can flush its final usage after the worker exits.
   */
  async syncExternalHarnessWorkers(
    workers: ReadonlyArray<LedgerWorker>,
    options: ExternalWorkerHarvestOptions = {},
  ): Promise<number> {
    const home = os.homedir()
    const claudeProjectsDir =
      options.claudeProjectsDir ??
      (process.env.CLAUDE_CONFIG_DIR
        ? path.join(process.env.CLAUDE_CONFIG_DIR, 'projects')
        : path.join(home, '.claude', 'projects'))
    const codexHomeDir =
      options.codexHomeDir ??
      (process.env.CODEX_HOME ? process.env.CODEX_HOME : path.join(home, '.codex'))
    const forceRescan = options.forceRescan === true

    const codexRootsToRefresh = new Set<string>()
    let added = 0
    for (const worker of workers) {
      const workerClosed = worker.task.status === 'closed'
      for (const inc of worker.incarnations) {
        if (inc.impl !== 'claude-code' && inc.impl !== 'codex') continue
        if (!inc.session_ref) continue

        const isTerminal = workerClosed || Boolean(inc.ended_at)
        const incKey = `${worker.worker_id}:${inc.seq}:${inc.session_ref}:${inc.ended_at ?? ''}`
        if (!forceRescan && isTerminal && this.finalizedExternalWorkers.has(incKey)) {
          continue
        }

        if (inc.impl === 'claude-code' && inc.workspace) {
          const slugDir = path.join(claudeProjectsDir, projectSlug(inc.workspace))
          const mainFile = path.join(slugDir, `${inc.session_ref}.jsonl`)
          added += await this.harvestClaudeWorkerFile(mainFile, worker.worker_id, worker.manager_key, 'claude_code_worker')
          const subDir = path.join(slugDir, inc.session_ref, 'subagents')
          const subEntries = await fsp.readdir(subDir, { withFileTypes: true }).catch(() => [])
          for (const sub of subEntries) {
            if (sub.isFile() && /^agent-[a-zA-Z0-9_-]+\.jsonl$/.test(sub.name)) {
              added += await this.harvestClaudeWorkerFile(
                path.join(subDir, sub.name),
                worker.worker_id,
                worker.manager_key,
                'claude_code_worker',
              )
            }
          }
          if (isTerminal) this.finalizedExternalWorkers.add(incKey)
        } else if (inc.impl === 'codex') {
          let files = !forceRescan && isTerminal ? this.terminalCodexFiles.get(incKey) : undefined
          if (!files) {
            const homes = await this.codexHomes(worker.worker_id, inc.seq, inc.workspace, codexHomeDir)
            for (const home of homes) {
              const sessionsRoot = path.join(home, 'sessions')
              if (!codexRootsToRefresh.has(sessionsRoot)) {
                await this.refreshCodexRootIndex(sessionsRoot, forceRescan)
                codexRootsToRefresh.add(sessionsRoot)
              }
              files = this.lookupCodexRollouts(sessionsRoot, inc.session_ref)
              if (files.length) break
            }
          }
          if (!files?.length) continue
          let readable = true
          for (const rollout of files) {
            const result = await this.harvestCodexWorkerFile(rollout, worker.worker_id, worker.manager_key)
            if (result === undefined) readable = false
            else added += result
          }
          if (isTerminal && readable) this.terminalCodexFiles.set(incKey, files)
          else this.terminalCodexFiles.delete(incKey)
        }
      }
      await yieldEventLoop()
    }
    return added
  }

  private async codexHomes(workerId: string, seq: number, workspace: string | undefined, fallback: string): Promise<Set<string>> {
    const agentDir = path.dirname(this.ledgerDir)
    const homes = new Set<string>()
    // Mirror CodexWorkerAdapter's per-incarnation home, including admin-provider overrides.
    const metaPath = path.join(agentDir, 'worker-adapters', 'codex', workerId, `meta-${seq}.json`)
    try {
      const meta = JSON.parse(await fsp.readFile(metaPath, 'utf8'))
      if (typeof meta?.codex_home === 'string' && meta.codex_home) homes.add(meta.codex_home)
      if (typeof meta?.runtime_root === 'string' && meta.runtime_root) homes.add(path.join(meta.runtime_root, '.codex'))
    } catch {
      // Metadata may have been collected before the rollout.
    }
    homes.add(path.join(agentDir, 'worker-runtime', workerId, '.codex'))
    if (workspace) homes.add(path.join(workspace, '.codex'))
    homes.add(fallback)
    return homes
  }

  private async refreshCodexRootIndex(sessionsRoot: string, forceRescan: boolean): Promise<void> {
    let index = this.codexIndices.get(sessionsRoot)
    if (!index) {
      index = { files: new Map(), bySession: new Map() }
      this.codexIndices.set(sessionsRoot, index)
    }

    const files = await collectJsonlFiles(sessionsRoot)
    const liveFiles = new Set(files)

    // Evict removed files from index
    for (const [trackedPath, meta] of index.files) {
      if (!liveFiles.has(trackedPath)) {
        for (const sid of meta.sessionIds) {
          index.bySession.get(sid)?.delete(trackedPath)
        }
        index.files.delete(trackedPath)
      }
    }

    for (const file of files) {
      const stat = await fsp.stat(file).catch(() => null)
      if (!stat || !stat.isFile()) continue
      const existing = index.files.get(file)
      if (!forceRescan && existing && existing.watermark.mtimeMs === stat.mtimeMs && existing.watermark.size === stat.size) {
        continue
      }

      if (existing) {
        for (const sid of existing.sessionIds) {
          index.bySession.get(sid)?.delete(file)
        }
      }

      const sessionIds = await extractCodexSessionIdsAsync(file)
      index.files.set(file, {
        watermark: { mtimeMs: stat.mtimeMs, size: stat.size },
        sessionIds,
      })
      for (const sid of sessionIds) {
        let set = index.bySession.get(sid)
        if (!set) {
          set = new Set<string>()
          index.bySession.set(sid, set)
        }
        set.add(file)
      }
      await yieldEventLoop()
    }
  }

  private lookupCodexRollouts(sessionsRoot: string, sessionRef: string): string[] {
    const index = this.codexIndices.get(sessionsRoot)
    if (!index) return []
    const matched = new Set<string>()
    const exact = index.bySession.get(sessionRef)
    if (exact) {
      for (const f of exact) matched.add(f)
    }
    for (const f of index.files.keys()) {
      if (path.basename(f).includes(sessionRef)) {
        matched.add(f)
      }
    }
    return Array.from(matched)
  }

  private async harvestClaudeWorkerFile(
    filePath: string,
    workerId: string,
    managerKey: string,
    actorKind: 'claude_code_worker',
  ): Promise<number> {
    const stat = await fsp.stat(filePath).catch(() => null)
    if (!stat || !stat.isFile()) return 0
    const prev = this.externalWatermarks.get(filePath)
    if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) return 0

    const byMsgId = new Map<string, ObservedLlmUsageEvent>()
    let lineSeq = 0

    try {
      await forEachJsonlLineAsync(filePath, (line) => {
        const trimmed = line.trim()
        if (!trimmed) return
        lineSeq++
        let parsed: Record<string, unknown>
        try {
          parsed = JSON.parse(trimmed) as Record<string, unknown>
        } catch {
          return
        }
        if (parsed.type !== 'assistant') return
        const msg = parsed.message as Record<string, unknown> | undefined
        if (!msg || typeof msg !== 'object') return
        const model = typeof msg.model === 'string' && msg.model !== '<synthetic>' ? msg.model : 'claude-code'
        const rawMsgId =
          (typeof msg.id === 'string' && msg.id) ||
          (typeof parsed.uuid === 'string' && parsed.uuid) ||
          `line-${lineSeq}`
        const eventId = `ext:cc:${workerId}:${path.basename(filePath, '.jsonl')}:${rawMsgId}`
        const ts = typeof parsed.timestamp === 'string' && parsed.timestamp ? parsed.timestamp : new Date(stat.mtimeMs).toISOString()

        let toolCalls = 0
        let contentText = ''
        if (Array.isArray(msg.content)) {
          for (const block of msg.content) {
            if (!block || typeof block !== 'object') continue
            const b = block as Record<string, unknown>
            if (b.type === 'tool_use') {
              toolCalls++
              contentText += ` ${String(b.name ?? '')} ${JSON.stringify(b.input ?? {})}`
            } else if (b.type === 'text' && typeof b.text === 'string') {
              contentText += ` ${b.text}`
            }
          }
        } else if (typeof msg.content === 'string') {
          contentText = msg.content
        }

        const usage = msg.usage as Record<string, unknown> | undefined
        if (usage && typeof usage === 'object') {
          const input = safeNonNegInt(usage.input_tokens)
          const output = safeNonNegInt(usage.output_tokens)
          const cacheRead = safeNonNegInt(usage.cache_read_input_tokens)
          const cacheCreate = safeNonNegInt(usage.cache_creation_input_tokens)
          if (input + output + cacheRead + cacheCreate > 0) {
            const existing = byMsgId.get(eventId)
            byMsgId.set(eventId, {
              id: eventId,
              ts,
              actor_kind: actorKind,
              purpose: 'inference',
              format: 'anthropic',
              model_id: model,
              manager_key: managerKey,
              worker_id: workerId,
              input_tokens: Math.max(input, existing?.input_tokens ?? 0),
              output_tokens: Math.max(output, existing?.output_tokens ?? 0),
              cache_read_tokens: Math.max(cacheRead, existing?.cache_read_tokens ?? 0),
              cache_creation_tokens: Math.max(cacheCreate, existing?.cache_creation_tokens ?? 0),
              usage_source: 'provider',
              tool_calls: Math.max(toolCalls, existing?.tool_calls ?? 0),
            })
            return
          }
        }

        if (contentText.trim() && !byMsgId.has(eventId)) {
          byMsgId.set(eventId, {
            id: eventId,
            ts,
            actor_kind: actorKind,
            purpose: 'inference',
            format: 'anthropic',
            model_id: model,
            manager_key: managerKey,
            worker_id: workerId,
            input_tokens: 64,
            output_tokens: estimateTextTokens(contentText),
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            usage_source: 'estimated',
            tool_calls: toolCalls,
          })
        }
      })
    } catch {
      return 0
    }

    this.externalWatermarks.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size })
    let added = 0
    for (const ev of byMsgId.values()) {
      if (this.record(ev)) added++
    }
    return added
  }

  private async harvestCodexWorkerFile(
    filePath: string,
    workerId: string,
    managerKey: string,
  ): Promise<number | undefined> {
    const stat = await fsp.stat(filePath).catch(() => null)
    if (!stat || !stat.isFile()) return undefined
    const prev = this.externalWatermarks.get(filePath)
    if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) return 0

    let currentModel = 'codex'
    let lineSeq = 0
    let prevCumulativeGrossInput = 0
    let prevCumulativeCached = 0
    let prevCumulativeOutput = 0
    const tokenUsageRecordEvents: ObservedLlmUsageEvent[] = []
    const tokenCountEvents: ObservedLlmUsageEvent[] = []
    const fallbackAssistantTexts: Array<{ seq: number; ts: string; text: string; tools: number }> = []
    let pendingToolsForTur = 0
    let pendingToolsForTc = 0
    let pendingToolsForFallback = 0
    const fileTag = path.basename(filePath, '.jsonl')

    try {
      await forEachJsonlLineAsync(filePath, (line) => {
        const trimmed = line.trim()
        if (!trimmed) return
        lineSeq++
        let parsed: Record<string, unknown>
        try {
          parsed = JSON.parse(trimmed) as Record<string, unknown>
        } catch {
          return
        }
        const recType = parsed.type
        const payload = (parsed.payload && typeof parsed.payload === 'object' ? parsed.payload : undefined) as Record<string, unknown> | undefined
        if (!payload) return
        const ts = typeof parsed.timestamp === 'string' && parsed.timestamp ? parsed.timestamp : new Date(stat.mtimeMs).toISOString()

        if ((recType === 'session_meta' || recType === 'turn_context' || recType === 'token_usage_record') && typeof payload.model === 'string' && payload.model) {
          currentModel = payload.model
        }

        if (recType === 'response_item') {
          const ptype = payload.type
          if (ptype === 'function_call' || ptype === 'custom_tool_call') {
            pendingToolsForTur++
            pendingToolsForTc++
            pendingToolsForFallback++
          } else if (ptype === 'agent_message' || (ptype === 'message' && payload.role === 'assistant')) {
            const text = typeof payload.content === 'string' ? payload.content : JSON.stringify(payload.content ?? '')
            fallbackAssistantTexts.push({ seq: lineSeq, ts, text, tools: pendingToolsForFallback })
            pendingToolsForFallback = 0
          }
          return
        }

        if (recType === 'token_usage_record' && payload.usage && typeof payload.usage === 'object') {
          const u = payload.usage as Record<string, unknown>
          const grossIn = safeNonNegInt(u.input_tokens)
          const cached = safeNonNegInt(u.cached_input_tokens)
          const uncachedIn = Math.max(0, grossIn - cached)
          const cacheCreate = safeNonNegInt(u.cache_write_input_tokens ?? u.cache_creation_input_tokens)
          const out = safeNonNegInt(u.output_tokens)
          const uid = typeof payload.response_id === 'string' ? payload.response_id : `tur-${lineSeq}`
          if (uncachedIn + cached + cacheCreate + out > 0) {
            tokenUsageRecordEvents.push({
              id: `ext:codex:${workerId}:${fileTag}:${uid}`,
              ts,
              actor_kind: 'codex_worker',
              purpose: 'inference',
              format: 'openai-responses',
              model_id: currentModel,
              manager_key: managerKey,
              worker_id: workerId,
              input_tokens: uncachedIn,
              output_tokens: out,
              cache_read_tokens: cached,
              cache_creation_tokens: cacheCreate,
              usage_source: 'provider',
              tool_calls: pendingToolsForTur,
            })
            pendingToolsForTur = 0
          }
          return
        }

        if (recType === 'event_msg' && payload.type === 'token_count' && payload.info && typeof payload.info === 'object') {
          const info = payload.info as Record<string, unknown>
          const totalU = info.total_token_usage as Record<string, unknown> | undefined
          const lastU = info.last_token_usage as Record<string, unknown> | undefined
          if (totalU && typeof totalU === 'object') {
            const cumGrossIn = safeNonNegInt(totalU.input_tokens)
            const cumCached = safeNonNegInt(totalU.cached_input_tokens)
            const cumOut = safeNonNegInt(totalU.output_tokens)
            const deltaGrossIn = Math.max(0, cumGrossIn - prevCumulativeGrossInput)
            const deltaCached = Math.max(0, cumCached - prevCumulativeCached)
            const deltaOut = Math.max(0, cumOut - prevCumulativeOutput)
            prevCumulativeGrossInput = Math.max(prevCumulativeGrossInput, cumGrossIn)
            prevCumulativeCached = Math.max(prevCumulativeCached, cumCached)
            prevCumulativeOutput = Math.max(prevCumulativeOutput, cumOut)
            const uncachedIn = Math.max(0, deltaGrossIn - deltaCached)
            if (uncachedIn + deltaCached + deltaOut > 0) {
              tokenCountEvents.push({
                id: `ext:codex:${workerId}:${fileTag}:cum-${cumGrossIn}-${cumOut}`,
                ts,
                actor_kind: 'codex_worker',
                purpose: 'inference',
                format: 'openai-responses',
                model_id: currentModel,
                manager_key: managerKey,
                worker_id: workerId,
                input_tokens: uncachedIn,
                output_tokens: deltaOut,
                cache_read_tokens: deltaCached,
                cache_creation_tokens: 0,
                usage_source: 'provider',
                tool_calls: pendingToolsForTc,
              })
              pendingToolsForTc = 0
            }
          } else if (lastU && typeof lastU === 'object') {
            const grossIn = safeNonNegInt(lastU.input_tokens)
            const cached = safeNonNegInt(lastU.cached_input_tokens)
            const uncachedIn = Math.max(0, grossIn - cached)
            const out = safeNonNegInt(lastU.output_tokens)
            if (uncachedIn + cached + out > 0) {
              tokenCountEvents.push({
                id: `ext:codex:${workerId}:${fileTag}:tc-${lineSeq}`,
                ts,
                actor_kind: 'codex_worker',
                purpose: 'inference',
                format: 'openai-responses',
                model_id: currentModel,
                manager_key: managerKey,
                worker_id: workerId,
                input_tokens: uncachedIn,
                output_tokens: out,
                cache_read_tokens: cached,
                cache_creation_tokens: 0,
                usage_source: 'provider',
                tool_calls: pendingToolsForTc,
              })
              pendingToolsForTc = 0
            }
          }
        }
      })
    } catch {
      return undefined
    }

    // Mutually exclusive: prefer structured `token_usage_record` when present to prevent
    // double-counting when a rollout file emits both `token_usage_record` and `event_msg(token_count)`.
    const events: ObservedLlmUsageEvent[] =
      tokenUsageRecordEvents.length > 0
        ? tokenUsageRecordEvents
        : tokenCountEvents.length > 0
          ? tokenCountEvents
          : fallbackAssistantTexts.map((fb) => ({
              id: `ext:codex:${workerId}:${fileTag}:est-${fb.seq}`,
              ts: fb.ts,
              actor_kind: 'codex_worker' as const,
              purpose: 'inference' as const,
              format: 'openai-responses',
              model_id: currentModel,
              manager_key: managerKey,
              worker_id: workerId,
              input_tokens: 64,
              output_tokens: estimateTextTokens(fb.text),
              cache_read_tokens: 0,
              cache_creation_tokens: 0,
              usage_source: 'estimated' as const,
              tool_calls: fb.tools,
            }))

    this.externalWatermarks.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size })
    let added = 0
    for (const ev of events) {
      if (this.record(ev)) added++
    }
    return added
  }

  /**
   * Queries aggregated Harness token usage, precision coverage, rhythm, and collaboration persona
   * over an arbitrary preset or custom `[start, end]` date range.
   */
  querySummary(params: HarnessUsageQueryParams = {}): HarnessUsageSummary {
    const now = params.now ?? new Date()
    const timezone = params.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
    const dtf = getCachedDateTimeFormat(timezone)
    const todayLocal = formatLocalDateAndHour(now.toISOString(), dtf)?.date ?? now.toISOString().slice(0, 10)

    const hasCustomStart = isDateString(params.start)
    const hasCustomEnd = isDateString(params.end)
    const period: UsagePeriodPreset =
      params.period ?? (hasCustomStart || hasCustomEnd ? 'custom' : '30d')

    let startDate: string | null = null
    let endDate: string | null = todayLocal

    if (period === 'today') {
      startDate = todayLocal
      endDate = todayLocal
    } else if (period === '7d') {
      startDate = addDaysIsoDate(todayLocal, -6)
      endDate = todayLocal
    } else if (period === '30d') {
      startDate = addDaysIsoDate(todayLocal, -29)
      endDate = todayLocal
    } else if (period === 'year') {
      startDate = `${todayLocal.slice(0, 4)}-01-01`
      endDate = todayLocal
    } else if (period === 'all') {
      startDate = null
      endDate = null
    }

    if (hasCustomStart) startDate = params.start!.trim()
    if (hasCustomEnd) endDate = params.end!.trim()
    if (startDate && endDate && startDate > endDate) {
      const tmp = startDate
      startDate = endDate
      endDate = tmp
    }

    let totalTokens = 0
    let inputTokens = 0
    let outputTokens = 0
    let cacheReadTokens = 0
    let cacheCreationTokens = 0
    let exactTokens = 0
    let estimatedTokens = 0
    let callCount = 0
    let exactCalls = 0
    let estimatedCalls = 0
    let toolCallCount = 0
    let totalDurationMs = 0

    const modelAgg = new Map<
      string,
      {
        model_id: string
        provider_id?: string
        format?: string
        total_tokens: number
        input_tokens: number
        output_tokens: number
        cache_read_tokens: number
        cache_creation_tokens: number
        call_count: number
        exact_calls: number
        estimated_calls: number
        tool_call_count: number
      }
    >()

    const actorAgg = new Map<
      HarnessActorKind,
      {
        actor_kind: HarnessActorKind
        total_tokens: number
        input_tokens: number
        output_tokens: number
        cache_read_tokens: number
        cache_creation_tokens: number
        call_count: number
        tool_call_count: number
      }
    >()

    const channelAgg = new Map<string, { channel_platform: string; total_tokens: number; call_count: number }>()
    const dailyAgg = new Map<string, HarnessDailyUsagePoint>()
    const hourlyAgg: Array<{ hour: number; total_tokens: number; call_count: number }> = Array.from(
      { length: 24 },
      (_, hour) => ({ hour, total_tokens: 0, call_count: 0 }),
    )

    for (const rec of this.recordsById.values()) {
      const local = formatLocalDateAndHour(rec.ts, dtf)
      if (!local) continue
      if (startDate && local.date < startDate) continue
      if (endDate && local.date > endDate) continue

      const recTotal = rec.total_tokens
      const isEstimated = rec.usage_source === 'estimated'

      totalTokens += recTotal
      inputTokens += rec.input_tokens
      outputTokens += rec.output_tokens
      cacheReadTokens += rec.cache_read_tokens
      cacheCreationTokens += rec.cache_creation_tokens
      callCount++
      toolCallCount += rec.tool_calls
      totalDurationMs += rec.duration_ms ?? 0

      if (isEstimated) {
        estimatedTokens += recTotal
        estimatedCalls++
      } else {
        exactTokens += recTotal
        exactCalls++
      }

      // Model aggregation
      const modelKey = `${rec.provider_id ?? ''}::${rec.model_id}`
      const mRow = modelAgg.get(modelKey) ?? {
        model_id: rec.model_id,
        ...(rec.provider_id ? { provider_id: rec.provider_id } : {}),
        ...(rec.format ? { format: rec.format } : {}),
        total_tokens: 0,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        call_count: 0,
        exact_calls: 0,
        estimated_calls: 0,
        tool_call_count: 0,
      }
      mRow.total_tokens += recTotal
      mRow.input_tokens += rec.input_tokens
      mRow.output_tokens += rec.output_tokens
      mRow.cache_read_tokens += rec.cache_read_tokens
      mRow.cache_creation_tokens += rec.cache_creation_tokens
      mRow.call_count++
      mRow.tool_call_count += rec.tool_calls
      if (isEstimated) mRow.estimated_calls++
      else mRow.exact_calls++
      modelAgg.set(modelKey, mRow)

      // Actor aggregation
      const aRow = actorAgg.get(rec.actor_kind) ?? {
        actor_kind: rec.actor_kind,
        total_tokens: 0,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        call_count: 0,
        tool_call_count: 0,
      }
      aRow.total_tokens += recTotal
      aRow.input_tokens += rec.input_tokens
      aRow.output_tokens += rec.output_tokens
      aRow.cache_read_tokens += rec.cache_read_tokens
      aRow.cache_creation_tokens += rec.cache_creation_tokens
      aRow.call_count++
      aRow.tool_call_count += rec.tool_calls
      actorAgg.set(rec.actor_kind, aRow)

      // Channel aggregation
      const ch = rec.channel_platform || 'system'
      const cRow = channelAgg.get(ch) ?? { channel_platform: ch, total_tokens: 0, call_count: 0 }
      cRow.total_tokens += recTotal
      cRow.call_count++
      channelAgg.set(ch, cRow)

      // Daily aggregation
      const prevDay = dailyAgg.get(local.date)
      dailyAgg.set(local.date, {
        date: local.date,
        total_tokens: (prevDay?.total_tokens ?? 0) + recTotal,
        exact_tokens: (prevDay?.exact_tokens ?? 0) + (isEstimated ? 0 : recTotal),
        estimated_tokens: (prevDay?.estimated_tokens ?? 0) + (isEstimated ? recTotal : 0),
        input_tokens: (prevDay?.input_tokens ?? 0) + rec.input_tokens,
        output_tokens: (prevDay?.output_tokens ?? 0) + rec.output_tokens,
        cache_read_tokens: (prevDay?.cache_read_tokens ?? 0) + rec.cache_read_tokens,
        call_count: (prevDay?.call_count ?? 0) + 1,
        tool_call_count: (prevDay?.tool_call_count ?? 0) + rec.tool_calls,
      })

      // Hourly aggregation
      hourlyAgg[local.hour].total_tokens += recTotal
      hourlyAgg[local.hour].call_count++
    }

    const activeDatesSorted = Array.from(dailyAgg.keys()).sort()
    const effectiveStart = startDate ?? (activeDatesSorted[0] ?? null)
    const effectiveEnd = endDate ?? (activeDatesSorted[activeDatesSorted.length - 1] ?? null)

    const dailySeries: HarnessDailyUsagePoint[] = []
    if (effectiveStart && effectiveEnd && effectiveStart <= effectiveEnd) {
      const spanDays =
        Math.round((Date.parse(`${effectiveEnd}T00:00:00Z`) - Date.parse(`${effectiveStart}T00:00:00Z`)) / 86_400_000) + 1
      if (spanDays >= 1 && spanDays <= 370) {
        for (let i = 0; i < spanDays; i++) {
          const d = addDaysIsoDate(effectiveStart, i)
          dailySeries.push(
            dailyAgg.get(d) ?? {
              date: d,
              total_tokens: 0,
              exact_tokens: 0,
              estimated_tokens: 0,
              input_tokens: 0,
              output_tokens: 0,
              cache_read_tokens: 0,
              call_count: 0,
              tool_call_count: 0,
            },
          )
        }
      } else {
        for (const d of activeDatesSorted) dailySeries.push(dailyAgg.get(d)!)
      }
    }

    const streaks = computeStreaks(activeDatesSorted, effectiveEnd ?? todayLocal)
    const grossPromptTokens = inputTokens + cacheReadTokens + cacheCreationTokens
    const cacheHitRate = grossPromptTokens > 0 ? Number((cacheReadTokens / grossPromptTokens).toFixed(4)) : 0

    const byModel: HarnessModelUsageRow[] = Array.from(modelAgg.values())
      .sort((a, b) => b.total_tokens - a.total_tokens || b.call_count - a.call_count)
      .map((row) => ({
        ...row,
        share_ratio: totalTokens > 0 ? Number((row.total_tokens / totalTokens).toFixed(4)) : 0,
      }))

    const byActor: HarnessActorUsageRow[] = Array.from(actorAgg.values())
      .sort((a, b) => b.total_tokens - a.total_tokens || b.call_count - a.call_count)
      .map((row) => ({
        ...row,
        share_ratio: totalTokens > 0 ? Number((row.total_tokens / totalTokens).toFixed(4)) : 0,
      }))

    const byChannel: HarnessChannelUsageRow[] = Array.from(channelAgg.values())
      .sort((a, b) => b.total_tokens - a.total_tokens || b.call_count - a.call_count)
      .map((row) => ({
        ...row,
        share_ratio: totalTokens > 0 ? Number((row.total_tokens / totalTokens).toFixed(4)) : 0,
      }))

    const persona = deriveCollaborationPersona({
      totalTokens,
      callCount,
      toolCallCount,
      activeDays: activeDatesSorted.length,
      cacheHitRate,
      byModel,
      byActor,
      hourlyRhythm: hourlyAgg,
    })

    return {
      window: {
        period,
        start_date: effectiveStart,
        end_date: effectiveEnd,
        timezone,
        generated_at: now.toISOString(),
      },
      totals: {
        total_tokens: totalTokens,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        cache_read_tokens: cacheReadTokens,
        cache_creation_tokens: cacheCreationTokens,
        cache_hit_rate: cacheHitRate,
        call_count: callCount,
        tool_call_count: toolCallCount,
        active_days: activeDatesSorted.length,
        longest_streak_days: streaks.longest,
        current_streak_days: streaks.current,
        total_duration_ms: totalDurationMs,
        precision: {
          exact_tokens: exactTokens,
          estimated_tokens: estimatedTokens,
          exact_calls: exactCalls,
          estimated_calls: estimatedCalls,
          exact_token_ratio: totalTokens > 0 ? Number((exactTokens / totalTokens).toFixed(4)) : 1,
          exact_call_ratio: callCount > 0 ? Number((exactCalls / callCount).toFixed(4)) : 1,
          has_estimated: estimatedCalls > 0,
        },
      },
      by_model: byModel,
      by_actor: byActor,
      by_channel: byChannel,
      daily_series: dailySeries,
      hourly_rhythm: hourlyAgg,
      persona,
    }
  }
}

function deriveCollaborationPersona(input: {
  totalTokens: number
  callCount: number
  toolCallCount: number
  activeDays: number
  cacheHitRate: number
  byModel: ReadonlyArray<HarnessModelUsageRow>
  byActor: ReadonlyArray<HarnessActorUsageRow>
  hourlyRhythm: ReadonlyArray<HarnessHourlyRhythmPoint>
}): HarnessCollaborationPersona {
  const { totalTokens, callCount, toolCallCount, activeDays, cacheHitRate, byModel, byActor, hourlyRhythm } = input
  if (callCount === 0) {
    return {
      archetype: 'explorer',
      rhythm_slot: 'afternoon',
      peak_hour: null,
      peak_window: null,
      delegation_ratio: 0,
      cache_reuse_ratio: 0,
      tool_density: 0,
      avg_tokens_per_call: 0,
      primary_model: null,
      primary_actor: null,
      active_model_count: 0,
    }
  }

  let peakHour = 0
  for (let h = 1; h < 24; h++) {
    if (
      hourlyRhythm[h].total_tokens > hourlyRhythm[peakHour].total_tokens ||
      (hourlyRhythm[h].total_tokens === hourlyRhythm[peakHour].total_tokens &&
        hourlyRhythm[h].call_count > hourlyRhythm[peakHour].call_count)
    ) {
      peakHour = h
    }
  }

  const endHour = (peakHour + 2) % 24
  const peakWindow = `${String(peakHour).padStart(2, '0')}:00-${String(endHour).padStart(2, '0')}:00`

  const slotTokens = { late_night: 0, morning: 0, afternoon: 0, evening: 0 }
  for (const pt of hourlyRhythm) {
    if (pt.hour >= 22 || pt.hour < 5) slotTokens.late_night += pt.total_tokens
    else if (pt.hour >= 5 && pt.hour < 12) slotTokens.morning += pt.total_tokens
    else if (pt.hour >= 12 && pt.hour < 18) slotTokens.afternoon += pt.total_tokens
    else slotTokens.evening += pt.total_tokens
  }

  const rhythmSlot = (Object.keys(slotTokens) as RhythmSlotId[]).reduce((best, cur) =>
    slotTokens[cur] > slotTokens[best] ? cur : best,
  )

  const workerTokens = byActor
    .filter((a) => a.actor_kind !== 'manager' && a.actor_kind !== 'system' && a.actor_kind !== 'memory')
    .reduce((sum, a) => sum + a.total_tokens, 0)
  const delegationRatio = totalTokens > 0 ? Number((workerTokens / totalTokens).toFixed(4)) : 0
  const toolDensity = Number((toolCallCount / callCount).toFixed(2))
  const avgTokensPerCall = Math.round(totalTokens / callCount)
  const lateNightShare = totalTokens > 0 ? slotTokens.late_night / totalTokens : 0
  const callsPerActiveDay = activeDays > 0 ? callCount / activeDays : callCount

  let archetype: PersonaArchetypeId = 'explorer'
  if (delegationRatio >= 0.45 && callCount >= 3) {
    archetype = 'commander'
  } else if (cacheHitRate >= 0.45 && (byModel.length >= 2 || toolDensity >= 0.4)) {
    archetype = 'architect'
  } else if (lateNightShare >= 0.35) {
    archetype = 'night_owl'
  } else if (callsPerActiveDay >= 25 || toolDensity >= 1.5) {
    archetype = 'sprinter'
  } else if (avgTokensPerCall >= 6000) {
    archetype = 'deep_thinker'
  }

  return {
    archetype,
    rhythm_slot: rhythmSlot,
    peak_hour: peakHour,
    peak_window: peakWindow,
    delegation_ratio: delegationRatio,
    cache_reuse_ratio: cacheHitRate,
    tool_density: toolDensity,
    avg_tokens_per_call: avgTokensPerCall,
    primary_model: byModel[0]?.model_id ?? null,
    primary_actor: byActor[0]?.actor_kind ?? null,
    active_model_count: byModel.length,
  }
}

async function collectJsonlFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === '_active') continue
      out.push(...(await collectJsonlFiles(full)))
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      out.push(full)
    }
  }
  return out
}

async function extractCodexSessionIdsAsync(filePath: string): Promise<string[]> {
  const ids = new Set<string>()
  let handle: fsp.FileHandle | undefined
  try {
    handle = await fsp.open(filePath, 'r')
    const buf = Buffer.alloc(2048)
    const { bytesRead } = await handle.read(buf, 0, 2048, 0)
    const firstLine = buf.toString('utf8', 0, bytesRead).split('\n', 1)[0]?.trim() ?? ''
    if (firstLine) {
      try {
        const parsed = JSON.parse(firstLine) as Record<string, unknown>
        const payload = (parsed.payload && typeof parsed.payload === 'object'
          ? parsed.payload
          : undefined) as Record<string, unknown> | undefined
        for (const candidate of [parsed.id, parsed.session_id, payload?.id, payload?.session_id]) {
          if (typeof candidate === 'string' && candidate.trim()) {
            ids.add(candidate.trim())
          }
        }
      } catch {
        /* ignore malformed header */
      }
    }
  } catch {
    /* ignore unreadable file */
  } finally {
    await handle?.close().catch(() => {})
  }
  return Array.from(ids)
}
