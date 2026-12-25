import { describe, expect, it, vi } from 'vitest'

import { AttentionScheduler } from '../../src/orchestration/attention-scheduler.js'
import type { ChannelMessage, Friend } from '../../src/types.js'

function message(id: string, text: string): ChannelMessage {
  return {
    platform_message_id: id,
    session: { session_id: 'group-1', channel_id: 'feishu-fengyan', type: 'group' },
    sender: { platform_user_id: 'u-1', platform_display_name: '风言' },
    content: { type: 'text', text },
    features: { is_mention_crab: false },
    platform_timestamp: '2026-09-05T06:28:20.000Z',
  }
}

describe('AttentionScheduler snapshot', () => {
  it('返回 buffer 浅拷贝，读取和修改返回数组都不消费原队列', () => {
    const flush = vi.fn(async () => undefined)
    const scheduler = new AttentionScheduler(
      { group_attention_min_ms: 60_000, group_attention_max_ms: 60_000 },
      flush,
    )
    const first = message('pm-1', '第一条')
    const second = message('pm-2', '第二条')
    scheduler.enqueue('group-1', first, {} as Friend)
    scheduler.enqueue('group-1', second, {} as Friend)

    const snapshot = scheduler.snapshotBuffer('group-1')
    expect(snapshot.map(({ message: item }) => item.platform_message_id)).toEqual(['pm-1', 'pm-2'])
    snapshot.reverse()

    expect(scheduler.snapshotBuffer('group-1').map(({ message: item }) => item.platform_message_id))
      .toEqual(['pm-1', 'pm-2'])
    expect(scheduler.getBufferSize('group-1')).toBe(2)
    expect(flush).not.toHaveBeenCalled()
    scheduler.stopAll()
  })

  it('未知 session 返回空数组且不创建状态', () => {
    const scheduler = new AttentionScheduler(
      { group_attention_min_ms: 60_000, group_attention_max_ms: 60_000 },
      async () => undefined,
    )
    expect(scheduler.snapshotBuffer('missing')).toEqual([])
    expect(scheduler.getBufferSize('missing')).toBe(0)
  })

  it('immediate=true 时即使 is_mention_crab=false 也立即触发巡检（直接回复 Crabot）', () => {
    const flush = vi.fn(async () => undefined)
    const scheduler = new AttentionScheduler(
      { group_attention_min_ms: 120_000, group_attention_max_ms: 1_800_000 },
      flush,
    )
    const msg = message('pm-reply-to-bot', '看看话题里能不能收到')
    scheduler.enqueue('group-1', msg, {} as Friend, { immediate: true })

    expect(flush).toHaveBeenCalledTimes(1)
    expect(flush).toHaveBeenCalledWith('group-1', [expect.objectContaining({ message: msg })])
    expect(scheduler.getBufferSize('group-1')).toBe(0)
    scheduler.stopAll()
  })

  it('coalesces 300+ overdue burst messages into one batch after 300ms on reconnect replay', () => {
    vi.useFakeTimers()
    try {
      const flush = vi.fn(async () => undefined)
      const scheduler = new AttentionScheduler(
        { group_attention_min_ms: 120_000, group_attention_max_ms: 1_800_000 },
        flush,
      )

      scheduler.enqueue('group-1', message('pm-init', 'init'), {} as Friend)
      vi.advanceTimersByTime(125_000)
      expect(flush).toHaveBeenCalledTimes(1)
      scheduler.reportResult('group-1', false)

      // Advance past backed-off interval (600s) so session is overdue when channel reconnects
      vi.advanceTimersByTime(650_000)

      for (let i = 0; i < 314; i++) {
        scheduler.enqueue('group-1', message(`pm-replay-${i}`, `msg-${i}`), {} as Friend)
      }

      // Synchronously during burst replay: 0 flushes yet, all 314 buffered
      expect(flush).toHaveBeenCalledTimes(1)
      expect(scheduler.getBufferSize('group-1')).toBe(314)

      // Before 300ms coalesce window completes -> still buffered
      vi.advanceTimersByTime(299)
      expect(flush).toHaveBeenCalledTimes(1)

      // At 300ms -> flushed together as a single batch
      vi.advanceTimersByTime(1)
      expect(flush).toHaveBeenCalledTimes(2)
      expect(flush.mock.calls[1][1]).toHaveLength(314)
      expect(scheduler.getBufferSize('group-1')).toBe(0)
      scheduler.stopAll()
    } finally {
      vi.useRealTimers()
    }
  })

  it('blocks non-directed messages while flush is in-flight, and lets @mention / immediate bypass', () => {
    vi.useFakeTimers()
    try {
      const flush = vi.fn(async () => undefined)
      const scheduler = new AttentionScheduler(
        { group_attention_min_ms: 1_000, group_attention_max_ms: 10_000 },
        flush,
      )

      // Trigger first flush synchronously via @mention
      const mention: ChannelMessage = {
        ...message('pm-mention-1', '@crabot hello'),
        features: { is_mention_crab: true },
      }
      scheduler.enqueue('group-1', mention, {} as Friend)
      expect(flush).toHaveBeenCalledTimes(1)

      // Non-directed messages arrive while first flush is still inFlight -> stay buffered even past min_ms
      scheduler.enqueue('group-1', message('pm-bg-1', 'chat 1'), {} as Friend)
      scheduler.enqueue('group-1', message('pm-bg-2', 'chat 2'), {} as Friend)
      vi.advanceTimersByTime(5_000)
      expect(flush).toHaveBeenCalledTimes(1)
      expect(scheduler.getBufferSize('group-1')).toBe(2)

      // Directed @mention arrives while first flush is inFlight -> bypasses immediately with buffered items
      scheduler.enqueue('group-1', { ...mention, platform_message_id: 'pm-mention-2' }, {} as Friend)
      expect(flush).toHaveBeenCalledTimes(2)
      expect(flush.mock.calls[1][1]).toHaveLength(3)

      // Only 1 reportResult (2 total inFlight) -> non-directed message STILL held until 2nd flush settles
      scheduler.reportResult('group-1', false, 1)
      scheduler.enqueue('group-1', message('pm-bg-3', 'chat 3'), {} as Friend)
      vi.advanceTimersByTime(60_000)
      expect(flush).toHaveBeenCalledTimes(2)

      // Settle remaining flush -> timer schedules normally
      scheduler.reportResult('group-1', false, 1)
      vi.advanceTimersByTime(10_000)
      expect(flush).toHaveBeenCalledTimes(3)
      expect(flush.mock.calls[2][1]).toHaveLength(1)
      scheduler.stopAll()
    } finally {
      vi.useRealTimers()
    }
  })
})
