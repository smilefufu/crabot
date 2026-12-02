export interface ReflectionWindow {
  window_start: string
  window_end: string
  expected_watermark?: string
}

export interface ListReflectionRecordsInput { restart?: boolean }
export interface ReadReflectionRecordInput { record_ref: string; restart?: boolean }

export interface FinishDailyReflectionInput {
  outcome: 'completed' | 'partial'
  summary: string
  pending_items: string[]
  evidence_refs: string[]
  summary_delivered?: boolean
}

export interface ReflectionRecordSummary {
  record_ref: string
  kind: 'manager_episode' | 'worker' | 'human_input'
  source_id: string
  activity_at: string
  summary: string
  gaps: string[]
  skipped?: 'source_unavailable'
}

export interface ReflectionProgress {
  directory_total: number
  directory_read: number
  directory_complete: boolean
  pending_record_count: number
  pending_records: Array<{ record_ref: string }>
  evidence_gap_count: number
  evidence_gap_records: Array<{ record_ref: string }>
  skipped_record_count: number
  filtered_record_count?: number
  truncated_record_count?: number
}

export interface ListReflectionRecordsOutput extends ReflectionWindow {
  run_id: string
  records: ReflectionRecordSummary[]
  has_more: boolean
  gaps: string[]
  coverage: 'available_persisted_evidence'
  progress: ReflectionProgress
  previous_result?: DailyReflectionResult
}

export interface ReadReflectionRecordOutput {
  record_ref: string
  content: string
  has_more: boolean
  gaps: string[]
  skipped?: 'source_unavailable'
  truncated?: boolean
}

/** Internal positions and receipts never enter the model's tool payload. */
export interface ReflectionReadPosition {
  offset: number
  complete: boolean
  pending?: { receipt: string; start: number; end: number; has_more: boolean }
}

export interface ReflectionWorkerTrace {
  seq: number
  incarnation_fingerprint: string
  upper_bound: { harness: number; native: number; legacy: number }
}

/** Host-owned source references. Never accepted from model input. */
export type ReflectionSource =
  | { kind: 'manager_episode'; manager_key: string; episode_id: string; log_bytes: number; span_ids: string[] }
  | { kind: 'human_input'; manager_key: string; message_ids: string[] }
  | { kind: 'worker'; worker_id: string; traces: ReflectionWorkerTrace[]; turn_ids: string[]; event_count: number; gaps: string[] }

export type ReflectionSignalBucket = 'error' | 'human' | 'other'

export interface ReflectionRecord extends ReflectionRecordSummary {
  source: ReflectionSource
  digest: string
  /** Host-only bucketing tag used for bounded truncation; stripped before returning summaries. */
  signal_bucket?: ReflectionSignalBucket
}

export interface ReflectionEvidence {
  content: string
  gaps: string[]
}

export interface ReflectionManifest {
  records: ReflectionRecord[]
  gaps: string[]
  filtered_count?: number
  truncated_count?: number
}

export interface DailyReflectionResult extends FinishDailyReflectionInput, ReflectionWindow {
  run_id: string
  completed_at: string
  validation_errors: string[]
}

/** One workflow may span several Manager episodes; no raw trace payload is copied here. */
export interface DailyReflectionState extends ReflectionWindow {
  run_id: string
  schedule_id: string
  trigger_id: string
  target_session: { channel_id: string; session_id: string; type: 'private' | 'group' }
  episode_ids: string[]
  analysis_worker_ids: string[]
  manifest?: ReflectionManifest
  directory_complete: boolean
  directory_page?: { start: number; end: number }
  read_records: Record<string, boolean>
  cursors: Record<string, { record_ref?: string; offset: number }>
  reading?: { version: 1; directory: ReflectionReadPosition; records: Record<string, ReflectionReadPosition> }
  summary_delivered: boolean
  result?: DailyReflectionResult
  confirmation_pending?: boolean
  confirmation_error?: string
}

export interface DailyReflectionAdmission extends ReflectionWindow {
  target_session: { channel_id: string; session_id: string; type: 'private' | 'group' }
  schedule_id: string
  trigger_id: string
}

export interface CompleteDailyReflectionParams extends ReflectionWindow {
  schedule_id: string
  trigger_id: string
}

export interface CompleteDailyReflectionResult {
  status: 'applied' | 'already_applied'
  watermark: string
}
