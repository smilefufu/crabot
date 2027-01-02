/**
 * Agent 可观测性服务（P6-A）—— v3 Manager/Worker 读模型的 REST 封装。
 * 类型逐字段复制 protocol-agent-v3 §8.3/§8.4 read model 与 §10.2 时间线；
 * 不以 legacy AgentTrace/TraceTree/SpanTree 命名 v3 对象。
 */

import { api } from './api'

export interface Pagination {
  page: number
  page_size: number
  total_items: number
  total_pages: number
}

export interface PaginatedResult<T> {
  items: T[]
  pagination: Pagination
}

// ── Manager（§8.4）──────────────────────────────────────────────

export type ManagerExecutionStatus = 'running' | 'idle' | 'unknown'

export interface ManagerAdminSummary {
  manager_key: string
  execution_status: ManagerExecutionStatus
  display_name: string
  last_activity_at?: string
  recent_activity_summary?: string
  active_worker_count: number
  continuation_candidate_count: number
  worker_attention_count: number
  running_worker_count: number
  queued_worker_count: number
  workboard: {
    status: 'ready'
    current_objective_count: number
    current_work_item_count: number
    blocked_work_item_count: number
  } | { status: 'unknown' }
}

export interface ManagerEpisodeTrigger {
  type: 'human_message' | 'worker_event' | 'schedule' | 'attention_flush' | 'sub_agent_call' | 'system'
  summary: string
  source?: string
}

export interface ManagerEpisodeSpan {
  span_id: string
  parent_span_id?: string
  type: 'agent_loop' | 'llm_call' | 'tool_call' | 'sub_agent_call' | 'decision' | 'context_assembly' | 'memory_write' | 'rpc_call'
  started_at: string
  ended_at?: string
  duration_ms?: number
  status: 'running' | 'completed' | 'failed'
  details: unknown
}

export interface ManagerEpisodeUsage {
  input_tokens: number
  output_tokens: number
  cache_creation_tokens?: number
  cache_read_tokens?: number
}

export interface ManagerEpisodeHumanInput {
  platform_message_id: string
  platform_timestamp: string
  preview: string
  sender_display_name?: string
  requires_reply?: boolean
}

export interface ManagerEpisodeReply {
  excerpt: string
  sent_at: string
  tool_name?: string
}

export interface ManagerEpisodeHumanInputs {
  coverage: 'complete' | 'partial'
  items: ManagerEpisodeHumanInput[]
}

export interface ManagerEpisodeTrace {
  trace_id: string
  manager_key: string
  started_at: string
  ended_at?: string
  duration_ms?: number
  status: 'running' | 'completed' | 'failed'
  trigger: ManagerEpisodeTrigger
  spans: ManagerEpisodeSpan[]
  spawned_worker_ids: string[]
  outcome?: { summary: string; error?: string }
  total_usage?: ManagerEpisodeUsage
  latest_reply_excerpt?: string
  latest_reply_at?: string
  replies?: ManagerEpisodeReply[]
  human_inputs?: ManagerEpisodeHumanInputs
  reply_excerpt?: string
  actions?: Array<{
    kind: 'spawn_worker' | 'send_to_worker' | 'cancel_worker' | 'other'
    label: string
    worker_id?: string
    occurred_at?: string
  }>
  worker_ref?: { worker_id: string; title?: string; state_to?: string }
  causal_parent?: {
    trace_id: string
    started_at: string
    status: ManagerEpisodeTrace['status']
    trigger: ManagerEpisodeTrigger
    outcome?: ManagerEpisodeTrace['outcome']
    latest_reply_excerpt?: string
    latest_reply_at?: string
    replies?: ManagerEpisodeReply[]
    human_inputs?: ManagerEpisodeHumanInputs
    reply_excerpt?: string
    actions?: ManagerEpisodeTrace['actions']
  }
}

export interface ManagerInboundMessageSnapshot {
  platform_message_id: string
  status: 'queued' | 'processing'
  preview: string
  sender_display_name?: string
  platform_timestamp: string
  episode_id?: string
}

export interface ManagerInboundStatusResult {
  manager_key: string
  snapshot_at: string
  items: ManagerInboundMessageSnapshot[]
}

// ── Worker（§8.3 台账 read model）──────────────────────────────

// 2026-08-31 状态机修正:4 态。旧值(waiting_input/completed/failed/cancelled)仅存在于
// 历史 trace 数据,徽章映射保留旧键做兼容显示。
export type WorkerTaskStatus =
  | 'queued' | 'running' | 'halted' | 'closed'

export interface WorkerIncarnation {
  incarnation_id?: string
  seq: number
  impl: 'builtin' | 'claude-code' | 'codex' | 'legacy'
  state: string
  workspace: string
  started_at: string
  ended_at?: string
  ended_reason?: string
  session_ref?: string
  forked_from?: number | string
}

export interface WorkerRequestAuthorityView {
  status: 'verified' | 'unavailable'
  request_id: string
  execution_scope: 'group' | 'request'
  initiator?: { channel_id: string; platform_user_id: string; display_name: string; friend_id: string | null }
  permission_sources?: {
    group: { kind: 'group' | 'friend'; subject_id: string; is_master: boolean; resolved: Pick<import('../types').PermissionTemplate, 'tool_access' | 'cli_access' | 'storage' | 'memory_scopes'> }
    friend: { kind: 'group' | 'friend'; subject_id: string; is_master: boolean; resolved: Pick<import('../types').PermissionTemplate, 'tool_access' | 'cli_access' | 'storage' | 'memory_scopes'> } | null
  }
  delivery?: 'origin' | 'requester_private'
}

export interface LedgerWorker {
  workspace_id?: string
  worker_id: string
  manager_key: string
  task: {
    id: string
    type?: string
    title: string
    status: WorkerTaskStatus
    priority?: string
    tags?: string[]
    goal?: string
    created_at: string
    /** 载体停止的事实记录(status='halted'),spec 2026-08-31-worker-stop-oversight-design §5.1 */
    halt?: {
      halted_at: string
      halt_reason: string
      worker_self_report?: { outcome: 'completed' | 'failed'; summary: string }
      stop_unverified?: boolean
      detail?: string
    }
    /** 关闭信息(status='closed'),含迁移来源旧值备注 */
    closed?: { at: string; by: string; note?: string }
    error?: string
  }
  origin: {
    spawned_by_episode?: string
    creator_friend_id?: string
    trigger_type: 'message' | 'scheduled' | 'system'
    request?: { schema_version: 1; request_id: string; source_sha256: string; execution_scope: 'group' | 'request' }
  }
  report_to: { channel_id: string; session_id: string }
  incarnations: WorkerIncarnation[]
  legacy_source?: { kind: string; admin_task_id?: string; trace_ids?: string[]; imported_at?: string }
  updated_at: string
}

export interface WorkerListResult extends PaginatedResult<LedgerWorker> {
  total_active: number
  total_terminal: number
  total_legacy: number
  total_candidates: number
  total_attention: number
  total_running: number
  total_queued: number
  worker_views: Record<string, 'executing' | 'candidate' | 'attention' | 'history' | 'retiring'>
}

export interface WorkerTraceEvent {
  ts: string
  kind: 'message' | 'llm_call' | 'tool_call' | 'tool_result' | 'thinking' | 'lifecycle' | 'error'
  role?: 'assistant' | 'user' | 'system'
  summary: string
  subagent_id?: string
  detail?: unknown
  source?: 'harness' | 'native' | 'legacy'
}

export interface WorkerTraceResult {
  runtime?: WorkerRuntimeSnapshot
  events: WorkerTraceEvent[]
  next_cursor?: string
  unavailable_reason?: string
}

export interface WorkerRuntimeRequest {
  request_id: string
  call_id: string
  attempt: number
  purpose: 'inference' | 'compaction'
  model_id: string
  provider_id?: string
  started_at: string
  first_response_at?: string
  ended_at?: string
}
export interface WorkerRuntimeRetry {
  request_id: string
  call_id: string
  retry_mode: 'bounded_retry' | 'connection_recovery'
  started_at: string
  delay_ms: number
  max_attempts?: number
  error: string
}
export interface WorkerRuntimeSnapshot {
  incarnation_id: string
  as_of: string
  last_observed_at?: string
  phase: 'preparing' | 'llm_request' | 'retry_wait' | 'tools' | 'compacting' | 'idle' | 'ended' | 'unknown'
  phase_started_at?: string
  request?: WorkerRuntimeRequest
  retry?: WorkerRuntimeRetry
  tools?: Array<{ call_id: string; name: string; started_at: string }>
  pending_inputs?: { normal: number; priority: number }
  error?: string
  unavailable_reason?: string
}

export type WorkerSubagentStatus = 'running' | 'completed' | 'failed' | 'stopped' | 'interrupted' | 'unknown'

export interface WorkerSubagentSummary {
  readonly execution_observation?: import('crabot-shared/dist/execution-observation.js').ExecutionObservation
  subagent_id: string
  worker_id: string
  executor_impl: 'builtin' | 'claude-code' | 'codex'
  type?: string
  name: string
  task?: string
  status: WorkerSubagentStatus
  started_at?: string
  ended_at?: string
  unavailable_reason?: string
}

export interface WorkerSubagentTraceResult {
  events: WorkerTraceEvent[]
  next_cursor: string
  unavailable_reason?: string
}

export type WorkerTerminalView =
  | { kind: 'live_terminal'; text: string; captured_at: string }
  | { kind: 'final_terminal'; text: string; captured_at: string }
  | { kind: 'headless_text'; text: string; captured_at?: string }
  | { kind: 'unavailable'; unavailable_reason: string }

// ── 维护面（保留的专用 API）─────────────────────────────────────

export interface TraceDiskUsage {
  total_bytes: number
  trace_count: number
  oldest_iso?: string
  newest_iso?: string
}

export interface TraceCleanupResult {
  affected_count: number
  affected_bytes: number
  deleted_trace_ids: string[]
}

// ── Harness 用量与协作画像 ─────────────────────────────────────

export type UsagePeriodPreset = 'today' | '7d' | '30d' | 'year' | 'all' | 'custom'

export type HarnessActorKind =
  | 'manager'
  | 'builtin_worker'
  | 'subagent'
  | 'claude_code_worker'
  | 'codex_worker'
  | 'memory'
  | 'system'

export interface HarnessUsageRecalculateResult {
  added_from_traces: number
  added_from_external_workers: number
  memory_records_loaded: number
  total_records: number
  duration_ms: number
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
  model_id: string
  provider_id?: string
  provider_name?: string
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
  share_ratio: number
}

export interface HarnessActorUsageRow {
  actor_kind: HarnessActorKind
  total_tokens: number
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_creation_tokens: number
  call_count: number
  tool_call_count: number
  share_ratio: number
}

export interface HarnessChannelUsageRow {
  channel_platform: string
  total_tokens: number
  call_count: number
  share_ratio: number
}

export interface HarnessDailyUsagePoint {
  date: string
  total_tokens: number
  exact_tokens: number
  estimated_tokens: number
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  call_count: number
  tool_call_count: number
}

export interface HarnessHourlyRhythmPoint {
  hour: number
  total_tokens: number
  call_count: number
}

export interface HarnessCollaborationPersona {
  archetype: PersonaArchetypeId
  rhythm_slot: RhythmSlotId
  peak_hour: number | null
  peak_window: string | null
  delegation_ratio: number
  cache_reuse_ratio: number
  tool_density: number
  avg_tokens_per_call: number
  primary_model: string | null
  primary_actor: HarnessActorKind | null
  active_model_count: number
}

export interface HarnessUsageSummary {
  window: {
    period: UsagePeriodPreset
    start_date: string | null
    end_date: string | null
    timezone: string
    generated_at: string
  }
  totals: {
    total_tokens: number
    input_tokens: number
    output_tokens: number
    cache_read_tokens: number
    cache_creation_tokens: number
    cache_hit_rate: number
    call_count: number
    tool_call_count: number
    active_days: number
    longest_streak_days: number
    current_streak_days: number
    total_duration_ms: number
    precision: {
      exact_tokens: number
      estimated_tokens: number
      exact_calls: number
      estimated_calls: number
      exact_token_ratio: number
      exact_call_ratio: number
      has_estimated: boolean
    }
  }
  by_model: HarnessModelUsageRow[]
  by_actor: HarnessActorUsageRow[]
  by_channel: HarnessChannelUsageRow[]
  daily_series: HarnessDailyUsagePoint[]
  hourly_rhythm: HarnessHourlyRhythmPoint[]
  persona: HarnessCollaborationPersona
}

// ── 任务板（§8.4）──────────────────────────────────────────────

export type WorkboardItemStatus = 'ready' | 'in_progress' | 'blocked'
export type WorkboardArchiveOutcome = 'completed' | 'abandoned'

export interface WorkboardObjectiveDraft {
  title: string
  completion_criteria: string[]
}

export interface WorkboardItemDraft {
  title: string
  status: WorkboardItemStatus
  project_root?: string
  current_judgement?: string
  next_action: string
  blocker?: string
}

export interface WorkboardItem extends WorkboardItemDraft {
  work_item_id: string
  updated_at: string
}

export interface ArchivedWorkboardItem extends WorkboardItem {
  objective: WorkboardObjectiveDraft
  archived_as: WorkboardArchiveOutcome
  archived_at: string
}

export interface WorkboardObjective extends WorkboardObjectiveDraft {
  objective_id: string
  work_items: WorkboardItem[]
  updated_at: string
}

export interface ArchivedWorkboardObjective extends WorkboardObjectiveDraft {
  objective_id: string
  archived_as: WorkboardArchiveOutcome
  archived_at: string
}

export interface WorkboardCounts {
  current_objectives: number
  current_work_items: number
  blocked_work_items: number
  archive_entries: number
}

interface ManagerWorkboardResultBase {
  manager_key: string
  revision: number
  counts: WorkboardCounts
  pagination: Pagination
}

export type ManagerWorkboardResult =
  | ManagerWorkboardResultBase & { view: 'active'; objectives: WorkboardObjective[] }
  | ManagerWorkboardResultBase & { view: 'archive'; entries: Array<ArchivedWorkboardItem | ArchivedWorkboardObjective> }

export type ChangeWorkboardMutation =
  | { action: 'create_objective'; objective: WorkboardObjectiveDraft }
  | { action: 'revise_objective'; objective_id: string; objective: WorkboardObjectiveDraft }
  | { action: 'archive_objective'; objective_id: string; archived_as: WorkboardArchiveOutcome }
  | { action: 'create_work_item'; objective_id: string; work_item: WorkboardItemDraft }
  | {
      action: 'revise_work_item'
      work_item_id: string
      target_objective_id?: string
      work_item: WorkboardItemDraft
    }
  | {
      action: 'archive_work_item'
      work_item_id: string
      archived_as: WorkboardArchiveOutcome
    }

interface ChangeWorkboardResultBase {
  manager_key: string
  revision: number
  counts: WorkboardCounts
  manager_notification: 'pending'
}

export type ChangeWorkboardResult = ChangeWorkboardResultBase & (
  | { action: 'objective_created' | 'objective_revised'; objective: Omit<WorkboardObjective, 'work_items'> }
  | { action: 'objective_archived'; objective: ArchivedWorkboardObjective }
  | {
      action: 'work_item_created' | 'work_item_revised'
      objective: Pick<WorkboardObjective, 'objective_id' | 'title'>
      work_item: WorkboardItem
    }
  | { action: 'work_item_archived'; work_item: ArchivedWorkboardItem }
)

// ── API ────────────────────────────────────────────────────────

function qs(page: number, pageSize: number): string {
  return `page=${page}&page_size=${pageSize}`
}

export const agentObservabilityService = {
  listManagers(page = 1, pageSize = 20): Promise<PaginatedResult<ManagerAdminSummary>> {
    return api.get(`/agent/managers?${qs(page, pageSize)}`)
  },

  listManagerEpisodes(managerKey: string, page = 1, pageSize = 20): Promise<PaginatedResult<ManagerEpisodeTrace>> {
    return api.get(`/agent/managers/${encodeURIComponent(managerKey)}/episodes?${qs(page, pageSize)}`)
  },

  getManagerWorkboard(managerKey: string, view: 'active' | 'archive'): Promise<ManagerWorkboardResult> {
    return api.get(`/agent/managers/${encodeURIComponent(managerKey)}/workboard?view=${view}&page=1&page_size=100`)
  },

  changeManagerWorkboard(
    managerKey: string,
    expectedRevision: number,
    mutation: ChangeWorkboardMutation,
  ): Promise<ChangeWorkboardResult> {
    return api.patch(`/agent/managers/${encodeURIComponent(managerKey)}/workboard`, {
      ...mutation,
      expected_revision: expectedRevision,
    })
  },

  getManagerInboundStatus(managerKey: string): Promise<ManagerInboundStatusResult> {
    return api.get(`/agent/managers/${encodeURIComponent(managerKey)}/inbound-status`)
  },

  listWorkers(params: {
    status?: string | string[]
    manager_key?: string
    workspace_id?: string
    impl?: string
    q?: string
    include_terminal?: boolean
    include_legacy?: boolean
    start?: string
    end?: string
    page?: number
    page_size?: number
  }): Promise<WorkerListResult> {
    const search = new URLSearchParams()
    const statuses = Array.isArray(params.status) ? params.status : params.status ? [params.status] : []
    for (const status of statuses) search.append('status', status)
    if (params.manager_key) search.set('manager_key', params.manager_key)
    if (params.workspace_id) search.set('workspace_id', params.workspace_id)
    if (params.impl) search.set('impl', params.impl)
    if (params.q) search.set('q', params.q)
    if (params.include_terminal) search.set('include_terminal', 'true')
    if (params.include_legacy) search.set('include_legacy', 'true')
    if (params.start) search.set('start', params.start)
    if (params.end) search.set('end', params.end)
    search.set('page', String(params.page ?? 1))
    search.set('page_size', String(params.page_size ?? 20))
    return api.get(`/agent/workers?${search.toString()}`)
  },

  getWorkerDetail(workerId: string): Promise<{ worker: LedgerWorker; request_authority?: WorkerRequestAuthorityView; execution_observations?: import('crabot-shared/dist/execution-observation.js').ExecutionObservation[] }> {
    return api.get(`/agent/workers/${encodeURIComponent(workerId)}`)
  },

  getWorkerTrace(workerId: string, opts: { seq?: number; cursor?: string } = {}): Promise<WorkerTraceResult> {
    const search = new URLSearchParams()
    if (opts.seq !== undefined) search.set('seq', String(opts.seq))
    // cursor 原样透传，不解析/生成/默认化（P6-A §9.2）
    if (opts.cursor !== undefined) search.set('cursor', opts.cursor)
    const suffix = search.toString()
    return api.get(`/agent/workers/${encodeURIComponent(workerId)}/trace${suffix ? `?${suffix}` : ''}`)
  },

  getWorkerTerminal(workerId: string, opts: { seq?: number } = {}): Promise<WorkerTerminalView> {
    const search = new URLSearchParams()
    if (opts.seq !== undefined) search.set('seq', String(opts.seq))
    const suffix = search.toString()
    return api.get(`/agent/workers/${encodeURIComponent(workerId)}/terminal${suffix ? `?${suffix}` : ''}`)
  },

  listWorkerSubagents(workerId: string, incarnationId?: string): Promise<{ subagents: WorkerSubagentSummary[] }> {
    const search = new URLSearchParams()
    if (incarnationId) search.set('incarnation_id', incarnationId)
    const suffix = search.toString()
    return api.get(`/agent/workers/${encodeURIComponent(workerId)}/subagents${suffix ? `?${suffix}` : ''}`)
  },

  getWorkerSubagentDetail(workerId: string, subagentId: string): Promise<{ subagent: WorkerSubagentSummary }> {
    return api.get(`/agent/workers/${encodeURIComponent(workerId)}/subagents/${encodeURIComponent(subagentId)}`)
  },

  getWorkerSubagentTrace(workerId: string, subagentId: string, cursor?: string): Promise<WorkerSubagentTraceResult> {
    const search = new URLSearchParams()
    if (cursor) search.set('cursor', cursor)
    const suffix = search.toString()
    return api.get(`/agent/workers/${encodeURIComponent(workerId)}/subagents/${encodeURIComponent(subagentId)}/trace${suffix ? `?${suffix}` : ''}`)
  },

  // ── 维护面 ──
  getTraceDiskUsage(): Promise<TraceDiskUsage> {
    return api.get('/agent/traces/disk-usage')
  },

  cleanupOldTraces(days: number, dryRun: boolean): Promise<TraceCleanupResult> {
    return api.delete(`/agent/traces/old?days=${days}&dry_run=${dryRun}`)
  },

  getHarnessUsage(params: { period?: UsagePeriodPreset; start?: string; end?: string } = {}): Promise<HarnessUsageSummary> {
    const search = new URLSearchParams()
    if (params.period) search.set('period', params.period)
    if (params.start) search.set('start', params.start)
    if (params.end) search.set('end', params.end)
    const suffix = search.toString()
    return api.get(`/agent/usage${suffix ? `?${suffix}` : ''}`)
  },

  recalculateHarnessUsage(): Promise<HarnessUsageRecalculateResult> {
    return api.post('/agent/usage/recalculate', {})
  },
}
