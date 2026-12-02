import { describe, expect, it } from 'vitest'
import { extractStringField, managerActivitySummary, projectManagerEpisode, withCausalParent, type EpisodeWorkerFact } from '../../src/manager/episode-projection.js'
import type { ManagerEpisodeTrace, ManagerEpisodeSpan } from '../../src/manager/trace-types.js'

const tool = (name: string, input: string, output = '{}'): ManagerEpisodeSpan => ({
  span_id: `span-${name}-${Math.random()}`,
  type: 'tool_call',
  started_at: '2026-08-17T00:00:00.000Z',
  status: 'completed',
  details: { name, input_summary: input, output_summary: output },
})

function trace(over: Partial<ManagerEpisodeTrace> = {}): ManagerEpisodeTrace {
  return {
    trace_id: 'ep-1',
    manager_key: 'test::session',
    started_at: '2026-08-17T00:00:00.000Z',
    status: 'completed',
    trigger: { type: 'human_message', summary: '人类消息 x1' },
    spans: [],
    spawned_worker_ids: [],
    ...over,
  }
}

const facts = new Map<string, EpisodeWorkerFact>([
  ['w-1', { worker_id: 'w-1', title: '部署 Minecraft', status: 'halted' }],
])

describe('projectManagerEpisode', () => {
  it('selects the latest confirmed delivery, excluding failed, buffered and unknown sends', () => {
    const sent = (content: string, at: string) => ({ ...tool('send_message', JSON.stringify({ content }), JSON.stringify({ sent_at: at })), ended_at: at })
    const result = projectManagerEpisode(trace({ spans: [
      sent('first reply', '2026-09-20T13:12:46.000Z'),
      sent('latest delivered', '2026-09-20T14:10:13.000Z'),
      { ...sent('failed', '2026-09-20T14:11:13.000Z'), status: 'failed' },
      tool('send_message', JSON.stringify({ content: 'buffered' }), '{"buffered":true}'),
      tool('send_message', JSON.stringify({ content: 'unknown' })),
    ] }), facts)
    expect(result.reply_excerpt).toBe('first reply')
    expect(result.latest_reply_excerpt).toBe('latest delivered')
    expect(result.latest_reply_at).toBe('2026-09-20T14:10:13.000Z')
    expect(result.replies).toEqual([
      { excerpt: 'first reply', sent_at: '2026-09-20T13:12:46.000Z', tool_name: 'send_message' },
      { excerpt: 'latest delivered', sent_at: '2026-09-20T14:10:13.000Z', tool_name: 'send_message' },
    ])
    const parent = { ...result, human_inputs: { coverage: 'complete' as const, items: [{ platform_message_id: 'm1', platform_timestamp: '2026-09-20T14:05:00.000Z', preview: 'latest input' }] } }
    const child = withCausalParent({ ...trace(), trigger: { type: 'worker_event', summary: 'worker' } }, parent)
    expect(child.causal_parent?.human_inputs).toEqual(parent.human_inputs)
    expect(child.causal_parent?.latest_reply_excerpt).toBe('latest delivered')
    expect(child.causal_parent?.replies).toEqual(result.replies)
  })

  it('replies[] 按 sent_at 升序收集多种已核实回复工具并忽略未确认回执', () => {
    const priv = {
      ...tool('send_private_message', JSON.stringify({ content: '私聊回复在后' }), JSON.stringify({ platform_message_id: 'pm-priv-1' })),
      ended_at: '2026-09-20T14:12:00.000Z',
    }
    const text = {
      ...tool('send_message', JSON.stringify({ content: '文本回复在先' }), JSON.stringify({ sent_at: '2026-09-20T14:10:00.000Z' })),
      ended_at: '2026-09-20T14:10:00.000Z',
    }
    const summary = {
      ...tool('send_daily_reflection_summary', JSON.stringify({ content: '总结' }), JSON.stringify({ sent_at: '2026-09-20T14:15:00.000Z' })),
      ended_at: '2026-09-20T14:15:00.000Z',
    }
    const result = projectManagerEpisode(trace({ spans: [priv, text, summary] }), facts)
    expect(result.replies).toEqual([
      { excerpt: '文本回复在先', sent_at: '2026-09-20T14:10:00.000Z', tool_name: 'send_message' },
      { excerpt: '私聊回复在后', sent_at: '2026-09-20T14:12:00.000Z', tool_name: 'send_private_message' },
      { excerpt: '总结', sent_at: '2026-09-20T14:15:00.000Z', tool_name: 'send_daily_reflection_summary' },
    ])
  })

  it('提取回复、派活/跟进/取消/请求中断，并 join worker 标题', () => {
    const result = projectManagerEpisode(trace({ spans: [
      tool('send_message', JSON.stringify({ content: '已经开始部署，会在完成后汇报。' })),
      tool('spawn_worker', JSON.stringify({ title: '部署 Minecraft', prompt: '很长任务' }), JSON.stringify({ worker_id: 'w-1' })),
      tool('send_to_worker', JSON.stringify({ worker_id: 'w-1', text: '继续' })),
      tool('kill_worker', JSON.stringify({ worker_id: 'w-1' })),
      tool('request_worker_interrupt', JSON.stringify({ worker_id: 'w-1' })),
    ] }), facts)
    expect(result.reply_excerpt).toBe('已经开始部署，会在完成后汇报。')
    expect(result.actions).toEqual([
      { occurred_at: '2026-08-17T00:00:00.000Z', kind: 'spawn_worker', label: '派活：部署 Minecraft', worker_id: 'w-1' },
      { occurred_at: '2026-08-17T00:00:00.000Z', kind: 'send_to_worker', label: '跟进：部署 Minecraft', worker_id: 'w-1' },
      { occurred_at: '2026-08-17T00:00:00.000Z', kind: 'cancel_worker', label: '取消：部署 Minecraft', worker_id: 'w-1' },
      { occurred_at: '2026-08-17T00:00:00.000Z', kind: 'other', label: '请求中断：部署 Minecraft', worker_id: 'w-1' },
    ])
  })

  it('忽略 review_pending/dispatched=false/失败的未实际派发 span，只投影实际成功派工', () => {
    const result = projectManagerEpisode(trace({ spans: [
      tool('spawn_worker', JSON.stringify({ title: '延迟任务', prompt: 'p' }), JSON.stringify({ status: 'review_pending', review_id: 'rev-1', dispatched: false })),
      tool('send_to_worker', JSON.stringify({ worker_id: 'w-1', text: '被关闸' }), JSON.stringify({ status: 'gate_closed', dispatched: false })),
      { ...tool('spawn_worker', JSON.stringify({ title: '失败任务', prompt: 'p' }), JSON.stringify({ error: 'boom' })), status: 'failed' },
      tool('spawn_worker', JSON.stringify({ title: '部署 Minecraft', prompt: '实际派发' }), JSON.stringify({ worker_id: 'w-1' })),
    ] }), facts)
    expect(result.actions).toEqual([
      { occurred_at: '2026-08-17T00:00:00.000Z', kind: 'spawn_worker', label: '派活：部署 Minecraft', worker_id: 'w-1' },
    ])
  })

  it('每日反思固定摘要也投影为人类回复', () => {
    const result = projectManagerEpisode(trace({ spans: [
      tool('send_daily_reflection_summary', JSON.stringify({ content: '今日已完成记忆整理。' })),
    ] }), facts)
    expect(result.reply_excerpt).toBe('今日已完成记忆整理。')
  })

  it('worker_event 从 source join 标题和当前状态；缺台账安全降级 id', () => {
    const joined = projectManagerEpisode(trace({
      trigger: { type: 'worker_event', summary: 'worker 事件:state_changed (w-1)', source: 'worker:w-1' },
    }), facts)
    expect(joined.worker_ref).toEqual({ worker_id: 'w-1', title: '部署 Minecraft', state_to: 'halted' })

    const missing = projectManagerEpisode(trace({
      trigger: { type: 'worker_event', summary: 'worker 事件:state_changed (w-missing)' },
    }), facts)
    expect(missing.worker_ref).toEqual({ worker_id: 'w-missing' })
  })

  it('畸形/truncated JSON 不抛；可从前缀提取 string token', () => {
    const truncated = '{"content":"这是一段仍可提取的回复","other":"unterminated…'
    expect(extractStringField(truncated, 'content')).toBe('这是一段仍可提取的回复')
    expect(() => projectManagerEpisode(trace({ spans: [
      tool('send_message', truncated),
      { ...tool('spawn_worker', 'not-json', 'not-json'), details: null },
    ] }), facts)).not.toThrow()
  })

  it('跨页 worker_event 可携带最小 spawn 父 episode', () => {
    const parent = projectManagerEpisode(trace({
      trace_id: 'ep-parent',
      trigger: { type: 'human_message', summary: '人类消息 x1：开始部署' },
      spans: [tool('spawn_worker', JSON.stringify({ title: '部署 Minecraft' }), JSON.stringify({ worker_id: 'w-1' }))],
    }), facts)
    const child = projectManagerEpisode(trace({
      trace_id: 'ep-child',
      trigger: { type: 'worker_event', summary: 'state', source: 'worker:w-1' },
    }), facts)
    expect(withCausalParent(child, parent).causal_parent).toMatchObject({
      trace_id: 'ep-parent',
      trigger: { summary: '人类消息 x1：开始部署' },
      actions: [{ worker_id: 'w-1' }],
    })
  })

  it('Manager 列表最近活动摘要是人话', () => {
    expect(managerActivitySummary(projectManagerEpisode(trace({
      trigger: { type: 'human_message', summary: '人类消息 x1：V6 部署好了吗' },
    }), facts))).toBe('你：V6 部署好了吗')
    expect(managerActivitySummary(projectManagerEpisode(trace({
      trigger: { type: 'worker_event', summary: 'worker 事件:state_changed (w-1)', source: 'worker:w-1' },
    }), facts))).toBe('部署 Minecraft：已停止待处置')
  })

  it('目标 string 自身被 300 字截断时仍返回可读前缀', () => {
    const full = JSON.stringify({ channel_id: 'admin-web', session_id: 'admin-chat', content: '长回复'.repeat(200) })
    const truncated = `${full.slice(0, 300)}…`
    const extracted = extractStringField(truncated, 'content')
    expect(extracted).toBeDefined()
    expect(extracted).toMatch(/^长回复长回复/)
    expect(extracted?.endsWith('…')).toBe(true)
    const projected = projectManagerEpisode(trace({ spans: [tool('send_message', truncated)] }), facts)
    expect(projected.reply_excerpt).toMatch(/^长回复/)
  })

  it('非 string 目标不误取后一个字段', () => {
    expect(extractStringField('{"content":123,"other":"xyz', 'content')).toBeUndefined()
  })

  // 存量数据形态：input_summary 被 300 字符硬截，worker_id 前缀残缺以…结尾；
  // 同一 span 的 output 回执携带完整真 ID（生产 trace feece070 实测）。
  const truncatedWorkerInput = `{"text":"${'继续截图分析任务，请直接只读打开截图完成分析并汇报。'.repeat(8)}","worker_id":"w-d876c9fe-c44a-4…`
  const receiptWithFullId = `[18:30:54]\n${JSON.stringify({ status: 'delivered', delivery_id: 'd-1', worker_id: 'w-full' })}`
  const factsWithFull = new Map<string, EpisodeWorkerFact>([
    ...facts,
    ['w-full', { worker_id: 'w-full', title: '截图分析', status: 'running' }],
  ])

  it('存量截断 input 的前缀 ID 不可信：优先从 output 回执恢复完整 worker_id', () => {
    const result = projectManagerEpisode(trace({ spans: [
      tool('send_to_worker', truncatedWorkerInput, receiptWithFullId),
    ] }), factsWithFull)
    expect(result.actions).toEqual([
      { occurred_at: '2026-08-17T00:00:00.000Z', kind: 'send_to_worker', label: '跟进：截图分析', worker_id: 'w-full' },
    ])
  })

  it('input 与 output 都取不到有效 ID 时不设置 worker_id 字段（不产生死链）', () => {
    const result = projectManagerEpisode(trace({ spans: [
      tool('send_to_worker', truncatedWorkerInput, '[18:30:54]\n{"status":"failed","error":"boom"}'),
    ] }), factsWithFull)
    expect(result.actions).toEqual([{ occurred_at: '2026-08-17T00:00:00.000Z', kind: 'send_to_worker', label: '跟进：worker' }])
  })

  it('spawn_worker 回执被截断时不产出假 worker_id', () => {
    const result = projectManagerEpisode(trace({ spans: [
      tool('spawn_worker', '{"title":"部署 Minecraft","prompt":"很长任务"}', '[17:52:49]\n{"status":"spawned","worker_id":"w-trunc…'),
    ] }), facts)
    expect(result.actions).toEqual([{ occurred_at: '2026-08-17T00:00:00.000Z', kind: 'spawn_worker', label: '派活：部署 Minecraft' }])
  })

  it('kill_worker / request_worker_interrupt 的截断 ID 同样丢弃并从 output 兜底', () => {
    const result = projectManagerEpisode(trace({ spans: [
      tool('kill_worker', '{"worker_id":"w-d876c9fe-c44a-4…', '[17:31:00]\n{"status":"accepted","worker_id":"w-full"}'),
      tool('request_worker_interrupt', '{"worker_id":"w-d876c9fe-c44a-4…', '[17:32:03]\n{"operation":{"worker_id":"w-full","kind":"interrupt"}}'),
    ] }), factsWithFull)
    expect(result.actions).toEqual([
      { occurred_at: '2026-08-17T00:00:00.000Z', kind: 'cancel_worker', label: '取消：截图分析', worker_id: 'w-full' },
      { occurred_at: '2026-08-17T00:00:00.000Z', kind: 'other', label: '请求中断：截图分析', worker_id: 'w-full' },
    ])
  })

  it('无投影数据时不添加空字段，保留原 trace', () => {
    const original = trace()
    const result = projectManagerEpisode(original, facts)
    expect(result).toEqual(original)
    expect(result).not.toHaveProperty('reply_excerpt')
  })
})
