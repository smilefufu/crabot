/**
 * Attention Scheduler - 群聊注意力调度
 *
 * 模拟人类查看 IM 消息的注意力模式：
 * - 刚在群里发过言 → 注意力仍在群内，高频巡检后续消息
 * - 持续判断无关 → 注意力渐远，巡检间隔拉长
 * - 收到 @消息 → 立即触发巡检
 *
 * 巡检间隔起点 = 上一次 Agent 发言或上一次巡检的时刻。
 * 新消息只入队缓冲，不影响已有的巡检定时器。
 *
 * @see protocol-agent-v2.md §5.2
 */

import type { SessionId } from 'crabot-shared'
import type { ChannelMessage, Friend } from '../types.js'

export interface AttentionConfig {
  /** 最小巡检间隔（ms），默认 5000 */
  group_attention_min_ms: number
  /** 最大巡检间隔（ms），默认 300000 */
  group_attention_max_ms: number
}

export interface BufferedMessage {
  message: ChannelMessage
  friend: Friend
}

export const OVERDUE_COALESCE_MS = 300

interface SessionAttentionState {
  /** 当前巡检间隔（ms） */
  currentIntervalMs: number
  /** 缓冲队列 */
  buffer: BufferedMessage[]
  /** 当前定时器 */
  timer: ReturnType<typeof setTimeout> | undefined
  /** 上次 Agent 发言或巡检的时间戳（ms） */
  lastActionTime: number
  /** 尚未通过 reportResult 结算的在飞 flush 次数 */
  inFlightFlushes: number
}

export type FlushCallback = (sessionId: SessionId, messages: BufferedMessage[]) => Promise<void>

export class AttentionScheduler {
  private states: Map<SessionId, SessionAttentionState> = new Map()
  private config: AttentionConfig
  private flushCallback: FlushCallback

  constructor(config: AttentionConfig, flushCallback: FlushCallback) {
    this.config = config
    this.flushCallback = flushCallback
  }

  /**
   * 接收一条群聊消息，加入缓冲队列。
   * 不重置定时器——只在没有 pending timer 且无在飞 flush 时按需调度。
   */
  enqueue(
    sessionId: SessionId,
    message: ChannelMessage,
    friend: Friend,
    options?: { immediate?: boolean },
  ): void {
    const state = this.getOrCreateState(sessionId)
    state.buffer.push({ message, friend })

    // @mention 或直接回复/引用 Crabot 自身发言 → 立即触发巡检（不受 inFlightFlushes 阻塞）
    if (message.features.is_mention_crab || options?.immediate) {
      this.flushNow(sessionId, state)
      return
    }

    // 已有在飞巡检 → 保留在 buffer，等待 reportResult 结算后再调度下一轮
    if (state.inFlightFlushes > 0) {
      return
    }

    // 已有定时器在跑 → 消息已入队，等定时器触发即可
    if (state.timer) {
      return
    }

    // 没有 pending timer → 计算距上次 action 的时间差，决定何时巡检
    this.scheduleCheck(sessionId, state)
  }

  /**
   * 报告本批处理结果，调整下次巡检间隔
   *
   * @param replied - Agent 是否产生了回复（direct_reply 或 create_task）
   * @param settledFlushes - 本批结算对应的 flush 次数（默认为 1；SessionLane 合批时传入 batch.length）
   */
  reportResult(sessionId: SessionId, replied: boolean, settledFlushes = 1): void {
    const state = this.states.get(sessionId)
    if (!state) return

    const decrement = Math.max(1, Math.trunc(settledFlushes))
    state.inFlightFlushes = Math.max(0, state.inFlightFlushes - decrement)

    if (replied) {
      // Agent 回复了 → 注意力拉回，间隔重置到最小值
      state.currentIntervalMs = this.config.group_attention_min_ms
    } else {
      // Agent 判断无关（silent discard）→ 注意力渐远，间隔 ×5，上限 max
      state.currentIntervalMs = Math.min(
        state.currentIntervalMs * 5,
        this.config.group_attention_max_ms
      )
    }

    // 更新 lastActionTime（巡检完成时刻）
    state.lastActionTime = Date.now()

    // 所有在飞巡检结算完且 buffer 中仍有消息时，调度下一次巡检
    if (state.buffer.length > 0 && state.inFlightFlushes === 0) {
      this.scheduleCheck(sessionId, state)
    }
  }

  /**
   * 停止所有定时器（模块关闭时调用）
   */
  stopAll(): void {
    for (const state of this.states.values()) {
      if (state.timer) {
        clearTimeout(state.timer)
        state.timer = undefined
      }
    }
    this.states.clear()
  }

  /**
   * 获取指定 session 的当前巡检间隔（测试用）
   */
  getCurrentIntervalMs(sessionId: SessionId): number | undefined {
    return this.states.get(sessionId)?.currentIntervalMs
  }

  /**
   * 获取指定 session 的缓冲消息数（测试用）
   */
  getBufferSize(sessionId: SessionId): number {
    return this.states.get(sessionId)?.buffer.length ?? 0
  }

  /** Admin 可观测性只读快照：复制数组，不创建状态、不消费消息。 */
  snapshotBuffer(sessionId: SessionId): BufferedMessage[] {
    return [...(this.states.get(sessionId)?.buffer ?? [])]
  }

  private getOrCreateState(sessionId: SessionId): SessionAttentionState {
    let state = this.states.get(sessionId)
    if (!state) {
      state = {
        currentIntervalMs: this.config.group_attention_min_ms,
        buffer: [],
        timer: undefined,
        lastActionTime: Date.now(),
        inFlightFlushes: 0,
      }
      this.states.set(sessionId, state)
    }
    return state
  }

  /**
   * 根据距上次 action 的时间差，决定微批聚拢或延迟巡检
   */
  private scheduleCheck(sessionId: SessionId, state: SessionAttentionState): void {
    if (state.timer !== undefined || state.buffer.length === 0 || state.inFlightFlushes > 0) {
      return
    }
    const elapsed = Date.now() - state.lastActionTime
    const remaining = state.currentIntervalMs - elapsed

    if (remaining <= 0) {
      const coalesceMs = Math.min(OVERDUE_COALESCE_MS, Math.max(0, this.config.group_attention_min_ms))
      if (coalesceMs <= 0) {
        this.flushNow(sessionId, state)
      } else {
        // 已超过巡检间隔（如断线重连瞬间回放）：用微批聚拢定时器接住突发同步消息
        state.timer = setTimeout(() => {
          this.flush(sessionId)
        }, coalesceMs)
      }
    } else {
      // 未到巡检时间 → 设定定时器等待剩余时间
      state.timer = setTimeout(() => {
        this.flush(sessionId)
      }, remaining)
    }
  }

  /**
   * 立即触发巡检（@mention 或定时器到期）
   */
  private flushNow(sessionId: SessionId, state: SessionAttentionState): void {
    if (state.timer) {
      clearTimeout(state.timer)
      state.timer = undefined
    }
    this.flush(sessionId)
  }

  private flush(sessionId: SessionId): void {
    const state = this.states.get(sessionId)
    if (!state || state.buffer.length === 0) {
      if (state) {
        state.timer = undefined
      }
      return
    }

    // 取出缓冲消息并清空
    const messages = [...state.buffer]
    state.buffer = []
    state.timer = undefined
    state.inFlightFlushes += 1

    // 异步调用回调，不阻塞
    this.flushCallback(sessionId, messages).catch((error) => {
      const msg = error instanceof Error ? error.message : String(error)
      console.error(`[AttentionScheduler] Flush error for session ${sessionId}: ${msg}`)
      this.reportResult(sessionId, false, 1)
    })
  }
}
