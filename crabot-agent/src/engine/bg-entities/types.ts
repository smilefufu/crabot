import type { ToolResourceScope, ToolResourceResult } from '../tool-resource-scope.js'
import type { AgentBuiltinShellDomain } from 'crabot-shared'
/**
 * Background entity 抽象：bg shell 和 bg sub-agent 共用同一组类型。
 * Spec: crabot-docs/superpowers/specs/2026-05-01-long-running-agent-design.md §6.1
 */

export type BgEntityType = 'shell' | 'agent'
export type BgEntityStatus = 'running' | 'completed' | 'failed' | 'killed' | 'stalled'
export type BgExitNotificationStatus = 'pending' | 'delivered' | 'dead_letter'
export const BG_EXIT_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 10_000] as const

export interface BgExitNotificationState {
  readonly status: BgExitNotificationStatus
  readonly updated_at: string
  readonly attempts: number
  readonly last_error?: string
  readonly dead_letter_reason?: string
}

export interface BgEntityOwner {
  /** Shell created by this exact builtin direct child. */
  readonly subagent_id?: string
  /** 执行分支的 exact 归属；缺省保留主线 Worker 续办语义。 */
  readonly incarnation_id?: string
  readonly friend_id: string
  readonly session_id?: string
  readonly channel_id?: string
  /** Builtin worker owner; optional so persisted legacy entities remain readable. */
  readonly worker_id?: string
}

interface BgEntityBase {
  readonly entity_id: string
  status: BgEntityStatus
  readonly owner: BgEntityOwner
  readonly spawned_by_task_id: string
  readonly spawned_at: string
  exit_code: number | null
  ended_at: string | null
  /** max(spawned_at, last Output call, ended_at) — 仅用于 dead entity GC */
  last_activity_at: string
}

interface BgShellBase extends BgEntityBase {
  readonly type: 'shell'
  readonly resource_scope?: ToolResourceScope
  resource_result?: ToolResourceResult
  stop_requested_at?: string
  readonly command: string
  readonly log_file: string
  /** 后台治理解除/终止原因（3 分钟旁路判定或 30 分钟硬 TTL），写入日志与退出通知。 */
  terminated_reason?: string
  /** 3 分钟旁路判定已完成时间戳，防重启认领重复评估。 */
  governance_judged_at?: string
  /** Worker-owned shell exit delivery receipt; absent on legacy/friend-owned records. */
  exit_notification?: BgExitNotificationState
}

export type BgShellRegistryRecord = BgShellBase & (
  | {
    readonly pid: number
    readonly pgid: number
    readonly process_started_at: string
    readonly msys_pgid?: number
    readonly msys_root_winpid?: number
    readonly managed_domain?: never
    managed_cleanup_unknown?: never
  }
  | {
    readonly managed_domain: AgentBuiltinShellDomain
    managed_cleanup_unknown?: true
    readonly pid?: never
    readonly pgid?: never
    readonly process_started_at?: never
    readonly msys_pgid?: never
    readonly msys_root_winpid?: never
  }
)

export interface BgAgentRegistryRecord extends BgEntityBase {
  readonly type: 'agent'
  /** Append-only redacted assistant text, with stable UTF-8 byte offsets. */
  readonly output_file?: string
  exit_notification?: BgExitNotificationState
  stop_requested_at?: string
  /** Present when this persistent agent was started through delegate_task. */
  readonly subagent_type?: string
  /** Its independent TraceStore trace, when the caller enabled tracing. */
  readonly trace_id?: string
  readonly task_description: string
  readonly messages_log_file: string
  result_file: string | null
  /** 每次 LLM 流 attempt 的有界原始 SSE 诊断文件。 */
  diagnostics_file?: string
  /** 失败原因（status='failed' 时填）。供 Output 与完成通知把失败原因回传给父 agent。 */
  error?: string | null
}

export type BgEntityRecord = BgShellRegistryRecord | BgAgentRegistryRecord

export interface RegistryFile {
  readonly entities: Record<string, BgEntityRecord>
}

export const BG_ENTITY_LIMIT_PER_OWNER = 20
export const BG_ENTITY_GC_AFTER_DAYS = 7
// Output 工具单次读取上限。必须低于编排层兜底（tool-orchestration MAX_TOOL_OUTPUT_BYTES=100KB）
// 并留出 status header + from_offset 提示的包装余量——否则 chunk 尾部会被兜底切掉，
// 而游标已推进，被切字节静默丢失。
export const BG_OUTPUT_MAX_BYTES = 95_000
export const BG_TRANSIENT_RING_BUFFER_BYTES = 200_000
