/**
 * P4 Manager loop 类型 —— 逐字对齐 protocol-agent-v3.md §4(Manager loop)。
 *
 * ManagerKey 复用 P3 台账已定义的同名类型(harness/ledger-types.ts),不重复声明——
 * manager loop 实例与 worker 台账共享同一套 `channel_id::session_id` 键空间语义。
 *
 * @see crabot-docs/protocols/protocol-agent-v3.md §4
 */

import type { EngineMessage, KeyDirectiveExcerpt } from '../engine/index.js'
import type { ManagerImageRef } from './image-vision'
import type { ManagerKey } from '../workers/harness/ledger-types'

export type { ManagerKey }

/** Manager 会话状态(对话历史/摘要 loop 上下文),按 ManagerKey 持久化 */
export interface ManagerSessionState {
  readonly key: ManagerKey
  /** Host-owned daily workflow; history/compaction saves preserve the latest durable value. */
  readonly dailyReflection?: import('./daily-reflection-types.js').DailyReflectionState
  /** 滚动摘要块(增量压缩产物);无历史时为 undefined */
  readonly rollingSummary?: string
  /** 最近 K 条原始消息(正序) */
  readonly recent: ReadonlyArray<EngineMessage>
  /** Deterministic FIFO recent human directive excerpts folded into rollingSummary (not re-summarized by LLM). */
  readonly recentHumanExcerpts?: ReadonlyArray<KeyDirectiveExcerpt>
  /** Max timestamp (Unix ms) among messages folded into rollingSummary. */
  readonly foldedThroughTimestamp?: number
  /** 已原子写入会话的人类来源消息 ID（历史 state 缺失时按空集处理）。 */
  readonly committedHumanMessageIds?: ReadonlyArray<string>
  readonly committedSystemChannelReceipts?: ReadonlyArray<string>
  /** 上次活动时间(ISO) */
  readonly lastActiveAt?: string
  /** 已折叠进摘要的消息条数(诊断用) */
  readonly foldedCount: number
  /**
   * 人类消息携带的入站图片(本地路径引用,按 recent 里消息 id 关联)。base64 不进 state——
   * 构造 episode 输入时读盘转 ImageBlock(见 manager/image-vision.ts);文件被 media TTL
   * GC 清理后注入时跳过并改写文本标记。旧 state 无此字段按无图处理。
   */
  readonly imageRefs?: ReadonlyArray<ManagerImageRef>
}

/**
 * fail-loud 兜底:manager episode 失败的两种形态。
 *
 * `ManagerLoop` 的 LLM 失败通常正常 resolve 为 `outcome:'failed'`；本地异常也可能
 * failed 或直接抛错。发送出口必须核验请求边界的 LLM 来源，不能仅凭 outcome/catch
 * 发 LLM 兜底；主动取消不发送。模型未配置的既有专门引导独立保留。
 *
 * 住在这里而不是 `unified-agent.ts`:除了三条人类消息入口,`bootstrap.ts` 的 worker 事件
 * 出口也要按同一套判据上报(`BootstrapDeps.reportEpisodeFailure`),两边必须是同一个类型。
 *
 * @see crabot-docs/superpowers/plans/2026-08-01-mw-p7-j-cutover.md §三
 */
export type ManagerEpisodeFailure =
  | { readonly kind: 'threw'; readonly error: unknown }
  | { readonly kind: 'outcome'; readonly outcome: 'failed' | 'aborted'; readonly error?: string; readonly llmFailure?: true }
