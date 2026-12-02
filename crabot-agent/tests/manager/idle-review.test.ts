import { describe, expect, it } from 'vitest'
import {
  IdleReviewRead,
  boardReviewFingerprint,
  buildIdleReviewSummary,
  formatWorkboardStaleDuration,
} from '../../src/manager/idle-review.js'
import type { ManagerWorkboard } from '../../src/manager/workboard-store.js'
import type { EngineToolLifecycleEvent } from '../../src/engine/types.js'

const board: ManagerWorkboard = { manager_key: 'bot::session', archive: [], objectives: ['b', 'a'].map(id => ({
  objective_id: id, title: id, completion_criteria: ['交付'], updated_at: '2026-10-01T00:00:00Z', work_items: [],
})) }
function event(objectives = board.objectives, input = {}, isError = false, name = 'inspect_workboard'):
  Extract<EngineToolLifecycleEvent, { type: 'tool_finished' }> {
  return { type: 'tool_finished', name, input, isError, responseId: 'response', callId: 'call', toolUseId: 'tool',
    turnNumber: 1, startedAtMs: 0, endedAtMs: 1, durationMs: 1,
    output: `[08:00:00]\n${JSON.stringify({ view: 'active', objectives })}` }
}

describe('自省复用资格', () => {
  it('必须完整成功查板，可跨页，排序与更新时间不制造变化', () => {
    const read = new IdleReviewRead(board)
    expect(read.complete).toBe(false)
    read.record(event([board.objectives[0]], { page: 1 }), true)
    expect(read.complete).toBe(false)
    read.record(event([board.objectives[1]], { page: 2 }), true)
    expect(read.complete).toBe(true)
    const reordered = { ...board, objectives: [...board.objectives].reverse().map(item => ({ ...item, updated_at: 'later' })) }
    expect(boardReviewFingerprint(reordered)).toBe(boardReviewFingerprint(board))
    expect(boardReviewFingerprint({ ...board, objectives: [] })).not.toBe(boardReviewFingerprint(board))
  })
  it.each(['error', 'write', 'filtered', 'archive', 'partial', 'wrong-content'] as const)('%s不能建立基线', mode => {
    const read = new IdleReviewRead(board)
    read.record(event(mode === 'partial' ? [board.objectives[0]]
      : mode === 'wrong-content' ? board.objectives.map(item => ({ ...item, title: '旧内容' })) : board.objectives,
    mode === 'filtered' ? { query: 'a' } : mode === 'archive' ? { view: 'archive' } : {}, mode === 'error'), mode !== 'write')
    expect(read.complete).toBe(false)
  })
  it('查板之后的失败或业务动作仍禁止复用', () => {
    for (const isError of [true, false]) {
      const read = new IdleReviewRead(board)
      read.record(event(), true)
      read.record(event([], {}, isError, 'send_message'), false)
      expect(read.complete).toBe(false)
    }
  })

  it('detail="summary" 与 work_item_ids 精准读不建立自省基线；oldest_updated 全量读可建立', () => {
    const summaryRead = new IdleReviewRead(board)
    summaryRead.record(event(board.objectives, { detail: 'summary', sort: 'oldest_updated' }), true)
    expect(summaryRead.complete).toBe(false)

    const targetedRead = new IdleReviewRead(board)
    targetedRead.record(event(board.objectives, { work_item_ids: ['00000000-0000-4000-8000-000000000001'] }), true)
    expect(targetedRead.complete).toBe(false)

    const oldestFullRead = new IdleReviewRead(board)
    oldestFullRead.record(event(board.objectives, { detail: 'full', sort: 'oldest_updated' }), true)
    expect(oldestFullRead.complete).toBe(true)
  })
})

describe('自省超期索引构造', () => {
  it('formatWorkboardStaleDuration 按分钟/小时/天展示可读时长', () => {
    expect(formatWorkboardStaleDuration(30 * 1000)).toBe('不足1分钟')
    expect(formatWorkboardStaleDuration(45 * 60 * 1000)).toBe('45分钟')
    expect(formatWorkboardStaleDuration(5 * 60 * 60 * 1000)).toBe('5小时')
    expect(formatWorkboardStaleDuration(2 * 24 * 60 * 60 * 1000)).toBe('2天')
    expect(formatWorkboardStaleDuration((3 * 24 + 7) * 60 * 60 * 1000)).toBe('3天7小时')
  })

  it('buildIdleReviewSummary 忽略未超 1 小时项、包含空目标、按最老截断 Top-10 且规范化多行标题', () => {
    const nowMs = Date.parse('2026-10-10T12:00:00.000Z')
    const freshBoard: ManagerWorkboard = {
      manager_key: 'bot::fresh',
      archive: [],
      objectives: [{
        objective_id: 'obj-fresh',
        title: '刚更新的目标',
        completion_criteria: ['交付'],
        updated_at: '2026-10-10T11:30:00.000Z',
        work_items: [{
          work_item_id: 'item-fresh',
          title: '刚更新的事项',
          status: 'in_progress',
          next_action: '继续',
          updated_at: '2026-10-10T11:45:00.000Z',
        }],
      }],
    }
    expect(buildIdleReviewSummary(freshBoard, nowMs)).toBeUndefined()

    const richBoard: ManagerWorkboard = {
      manager_key: 'bot::rich',
      archive: [],
      objectives: [
        {
          objective_id: 'obj-with-items',
          title: '有事项的目标',
          completion_criteria: ['完成'],
          updated_at: '2026-09-01T00:00:00.000Z',
          work_items: [
            ...Array.from({ length: 11 }, (_, idx) => ({
              work_item_id: `item-${String(idx + 1).padStart(2, '0')}`,
              title: idx === 0 ? '第一行\n\t第二行   第三列' : `陈旧事项-${idx + 1}`,
              status: idx === 0 ? ('blocked' as const) : ('in_progress' as const),
              next_action: '待查',
              updated_at: new Date(nowMs - (30 - idx) * 60 * 60 * 1000).toISOString(),
            })),
            {
              work_item_id: 'item-fresh-child',
              title: '半小时前热事项',
              status: 'ready',
              next_action: '推进',
              updated_at: new Date(nowMs - 30 * 60 * 1000).toISOString(),
            },
          ],
        },
        {
          objective_id: 'obj-empty-stale',
          title: '空且超期的\n目标',
          completion_criteria: ['核实'],
          updated_at: new Date(nowMs - 48 * 60 * 60 * 1000).toISOString(),
          work_items: [],
        },
        {
          objective_id: 'obj-empty-fresh',
          title: '刚建空目标',
          completion_criteria: ['核实'],
          updated_at: new Date(nowMs - 10 * 60 * 1000).toISOString(),
          work_items: [],
        },
      ],
    }

    const summary = buildIdleReviewSummary(richBoard, nowMs)
    expect(summary).toBeDefined()
    expect(summary).toMatchObject({
      totalObjectives: 3,
      totalWorkItems: 12,
      overdueCount: 12,
    })
    expect(summary!.oldest).toHaveLength(10)
    expect(summary!.oldest[0]).toEqual({
      kind: 'objective',
      id: 'obj-empty-stale',
      title: '空且超期的 目标',
      staleDuration: '2天',
    })
    expect(summary!.oldest[1]).toEqual({
      kind: 'work_item',
      id: 'item-01',
      title: '第一行 第二行 第三列',
      status: 'blocked',
      staleDuration: '1天6小时',
    })
    expect(summary!.oldest.map((entry) => entry.id)).not.toContain('item-11')
    expect(summary!.oldest.map((entry) => entry.id)).not.toContain('item-fresh-child')
    expect(summary!.oldest.map((entry) => entry.id)).not.toContain('obj-with-items')
  })
})
