import { HttpResponseError } from '../../src/engine/retry-utils.js'
import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createDelegationReview, attachManagerHumanSources, parseDelegationReview } from '../../src/manager/delegation-review.js'
import { DELEGATION_REVIEW_PROMPT } from '../../src/manager/delegation-review-prompt.js'
import { createUserMessage, createAssistantMessage, createToolResultMessage, defineTool, runEngine } from '../../src/engine/index.js'
import type { ToolBatchContext, EngineMessage } from '../../src/engine/types.js'
import type { LLMAdapter, LLMStreamParams } from '../../src/engine/llm-adapter.js'
import type { ChannelMessage } from '../../src/types.js'
import { chunksFromContent } from '../engine/helpers/mock-stream.js'

const allow = JSON.stringify({ verdict: 'allow', issues: [] })
const issue = { call_ids: ['a'], source_quote: '先调查', handoff_quote: '直接改写', impact: '跳过调查' }
function fixture(replies: Array<string | Error> = [allow], inputRevision: () => string = () => 'stable') {
  const requests: LLMStreamParams[] = []
  const adapter: LLMAdapter = { updateConfig() {}, async *stream(params) {
    requests.push(params)
    const reply = replies.shift() ?? allow
    if (reply instanceof Error) throw reply
    yield* chunksFromContent([{ type: 'text', text: reply }], 'end_turn')
  } }
  const dispatch = vi.fn(async () => ({ output: 'dispatched' }))
  const read = defineTool({ name: 'Read', description: 'read', inputSchema: {}, isReadOnly: true, call: async () => ({ output: 'evidence' }) })
  const tools = [
    defineTool({ name: 'spawn_worker', description: 'spawn', inputSchema: {}, call: dispatch }),
    read,
    defineTool({ name: 'send_to_worker', description: 'send', inputSchema: {}, call: dispatch }),
  ]
  const calls = ['a', 'b'].map(id => ({ type: 'tool_use' as const, id, name: 'spawn_worker', input: { prompt: '先调查' } }))
  const context: ToolBatchContext = { systemPrompt: 'manager policy', messages: [createUserMessage('human')], tools, calls,
    callIds: new Map([['a', 'internal-a'], ['b', 'internal-b']]), adapter, model: 'configured-model', thinking: { level: 'high' } }
  const observe = vi.fn()
  const gate = createDelegationReview({ sources: () => [], inputRevision, observe })
  return { requests, context, gate, dispatch, observe, adapter }
}

function dispatchContext(
  f: ReturnType<typeof fixture>,
  items: ReadonlyArray<{ readonly id: string; readonly name?: 'spawn_worker' | 'send_to_worker'; readonly workerId?: string; readonly text?: string }>,
): ToolBatchContext {
  const calls = items.map(item => item.name === 'spawn_worker'
    ? { type: 'tool_use' as const, id: item.id, name: 'spawn_worker', input: { prompt: item.text ?? '先调查' } }
    : { type: 'tool_use' as const, id: item.id, name: 'send_to_worker', input: { ...(item.workerId !== undefined ? { worker_id: item.workerId } : {}), text: item.text ?? '执行' } })
  const callIds = new Map(items.map(item => [item.id, `internal-${item.id}`]))
  return { ...f.context, calls, callIds }
}

async function callIntercepted(tools: ToolBatchContext['tools'], call: ToolBatchContext['calls'][number], callId: string) {
  const tool = tools.find(item => item.name === call.name)!
  return JSON.parse((await tool.call(call.input, { toolCallId: callId })).output)
}

function reviseFor(callId: string, impact = '遗漏验收步骤', sourceQuote = '必须核对'): string {
  return JSON.stringify({ verdict: 'revise', issues: [{ call_ids: [callId], source_quote: sourceQuote, handoff_quote: '跳过', impact }] })
}

describe('production delegation review', () => {
  it('keeps the 2026-12-01 prompt byte-for-byte with cache-friendly snapshot key order and without touching 2026-11-10', async () => {
    const f = fixture()
    const frozenPrompt = readFileSync(resolve(__dirname, '../../eval/workbuddy/baselines/2026-11-10/reviewer.txt'), 'utf8')
    const currentPrompt = readFileSync(resolve(__dirname, '../../eval/workbuddy/baselines/2026-12-01/reviewer.txt'), 'utf8')
    expect(DELEGATION_REVIEW_PROMPT).toBe('DELEGATION_FIDELITY_REVIEW\n' + currentPrompt)
    expect(currentPrompt).not.toBe(frozenPrompt)
    expect(await f.gate(f.context)).toBe(f.context.tools)
    expect(f.requests[0]).toMatchObject({ tools: [], model: 'configured-model', thinking: { level: 'high' } })
    expect(f.requests[0]).not.toHaveProperty('temperature')
    const snapshot = JSON.parse(String(f.requests[0].messages[0].content))
    expect(Object.keys(snapshot)).toEqual(['managerSystem', 'managerMessages', 'tools', 'originalSource', 'proposedCalls'])
    expect(snapshot.proposedCalls.map((c: { id: string }) => c.id)).toEqual(['a', 'b'])
    expect(snapshot.managerMessages[0].content).toBe('human')
    expect(snapshot.managerSystem).toBe('manager policy')
    expect(f.dispatch).not.toHaveBeenCalled()
  })

  it('includes visible assistant and tool evidence without native reasoning metadata', async () => {
    const f = fixture()
    const assistant = { ...createAssistantMessage([{ type: 'text', text: 'visible decision' }, { type: 'tool_use', id: 'prior-read', name: 'Read', input: {} }, { type: 'raw_reasoning', data: { text: 'REASONING_FIXTURE' } }], 'tool_use'),
      providerState: { format: 'gemini' as const, content: { role: 'model' as const, parts: [{ thought: true, text: 'NATIVE_THOUGHT_FIXTURE' }] }, toolCalls: [] },
    }
    await f.gate({ ...f.context, messages: [...f.context.messages, assistant, createToolResultMessage('prior-read', 'visible tool evidence')] })
    const payload = String(f.requests[0].messages[0].content)
    expect(payload).toContain('visible decision'); expect(payload).toContain('visible tool evidence')
    expect(payload).not.toContain('REASONING_FIXTURE'); expect(payload).not.toContain('NATIVE_THOUGHT_FIXTURE')
  })

  it('rejects a verdict if the proposed input changed during the request', async () => {
    const f = fixture(); const stream = f.adapter.stream.bind(f.adapter)
    f.adapter.stream = async function* (params) { f.context.calls[0].input.prompt = 'changed'; yield* stream(params) }
    expect(await f.gate(f.context)).not.toBe(f.context.tools)
    expect(f.observe.mock.calls[0][0].technical_error).toContain('changed')
  })

  it('rejects the dispatch batch with exact attribution even for identical inputs, then reviews the revision', async () => {
    const f = fixture([JSON.stringify({ verdict: 'revise', issues: [issue] }), allow])
    const tools = await f.gate(f.context)
    const a = JSON.parse((await tools[0].call(f.context.calls[0].input, { toolCallId: 'internal-a' })).output)
    const b = JSON.parse((await tools[0].call(f.context.calls[1].input, { toolCallId: 'internal-b' })).output)
    expect(a.affected_call_ids).toEqual(['a']); expect(a.issues).toEqual([issue])
    expect(b.affected_call_ids).toEqual(['b']); expect(b.issues).toEqual([]); expect(b.other_call_issues).toEqual([issue])
    expect(tools[1]).toBe(f.context.tools[1]); expect(f.dispatch).not.toHaveBeenCalled()
    expect(await f.gate(f.context)).toBe(f.context.tools)
    expect(f.requests).toHaveLength(2)
  })

  it('retains genuine human sources with visible history but never promotes assistant/tool text into original input', () => {
    const source = { platform_message_id: 'original-id', content: { type: 'text', text: 'human' } } as ChannelMessage
    const messages: EngineMessage[] = [createUserMessage('rendered source'), createAssistantMessage([{ type: 'text', text: 'rendered source' }], 'end_turn')]
    const attached = attachManagerHumanSources(messages, [{ text: 'rendered source', messages: [source] }])
    expect(attached[0]).toMatchObject({ managerHumanSource: [source] })
    expect(attached[1]).toBe(messages[1]); expect(messages[0]).not.toHaveProperty('managerHumanSource')
    expect(attachManagerHumanSources(JSON.parse(JSON.stringify(attached)), [])[0]).toMatchObject({ managerHumanSource: [source] })
    source.content.text = 'changed outside snapshot'
    expect(attached[0]).toMatchObject({ managerHumanSource: [{ content: { text: 'human' } }] })
  })

  it('records invalid or incomplete verdicts as technical failure and dispatches nothing', async () => {
    for (const reply of ['not JSON', '{"verdict":"allow","issues":[{}]}', JSON.stringify({ verdict: 'revise', issues: [{ ...issue, call_ids: ['invented'] }] })]) {
      const f = fixture([reply]); const tools = await f.gate(f.context)
      expect(JSON.parse((await tools[0].call({}, { toolCallId: 'internal-a' })).output)).toMatchObject({ status: 'review_unavailable', dispatched: false })
      expect(f.observe.mock.calls[0][0].technical_error).toBeTruthy(); expect(f.dispatch).not.toHaveBeenCalled()
    }
    expect(() => parseDelegationReview('null', new Set())).toThrow()
  })

  it('keeps native transport failures and truncated verdicts separate from semantic rejection', async () => {
    const f = fixture([new HttpResponseError(401, 'unauthorized', 'fixture')])
    const rejected = await f.gate(f.context)
    expect(JSON.parse((await rejected[0].call({}, { toolCallId: 'internal-a' })).output).status).toBe('review_unavailable')
    expect(f.requests).toHaveLength(1)
    const truncated = fixture()
    truncated.adapter.stream = async function* () { yield* chunksFromContent([{ type: 'text', text: allow }], 'max_tokens') }
    await truncated.gate(truncated.context)
    expect(truncated.observe.mock.calls[0][0].technical_error).toContain('incomplete')
  })

  it('uses the existing native retry config refresh rather than staying on a failed old connection', async () => {
    const f = fixture(); const refreshed = fixture(); let generation = 0
    f.adapter.stream = async function* () { generation++; throw new HttpResponseError(503, 'overloaded', 'fixture') }
    const tools = await f.gate({ ...f.context, configGeneration: () => generation,
      onConfigChanged: async () => ({ adapter: refreshed.adapter, model: 'replacement-model', thinking: { level: 'low' } }),
    })
    expect(tools).toBe(f.context.tools)
    expect(refreshed.requests[0]).toMatchObject({ model: 'replacement-model', thinking: { level: 'low' }, tools: [] })
  })

  it('invalidates approval after a real new input or cancellation; gates in other sessions remain independent', async () => {
    const f = fixture(); let revision = 'first'
    const stream = f.adapter.stream.bind(f.adapter)
    f.adapter.stream = async function* (params) { revision = 'new-human-input'; yield* stream(params) }
    const gate = createDelegationReview({ sources: () => [], inputRevision: () => revision, observe: f.observe })
    expect(await gate(f.context)).not.toBe(f.context.tools)
    expect(f.observe.mock.calls[0][0].technical_error).toContain('changed')
    const other = fixture(); expect(await other.gate(other.context)).toBe(other.context.tools)
    const cancelled = fixture(); const controller = new AbortController(); controller.abort()
    expect(await cancelled.gate({ ...cancelled.context, signal: controller.signal })).not.toBe(cancelled.context.tools)
  })

  it('locks a repeatedly rejected batch with repeat_batch and rebound issues, keeps technical errors out, and re-reviews revisions', async () => {
    const revise = JSON.stringify({ verdict: 'revise', issues: [issue] })
    const f = fixture([revise, new HttpResponseError(401, 'unauthorized', 'auth-err'), revise, allow])
    await f.gate(f.context)
    // 技术失败不计入 repeat_batch
    const errTools = await f.gate(f.context)
    expect((await callIntercepted(errTools, f.context.calls[0], 'internal-a')).status).toBe('review_unavailable')
    await f.gate(f.context)
    const locked = await f.gate(f.context)
    expect(f.requests).toHaveLength(3)
    const out = await callIntercepted(locked, f.context.calls[0], 'internal-a')
    expect(out).toMatchObject({ status: 'gate_closed', closed_reason: 'repeat_batch', dispatched: false })
    expect(out.issues).toEqual([issue])
    expect(out.instruction).toMatch(/停止重试/)
    expect(out.instruction).toMatch(/报告/)
    expect(out.instruction).not.toMatch(/额度|配额/)
    expect(f.observe.mock.calls[3][0].closed_reason).toBe('repeat_batch')
    f.context.calls[0].input.prompt = '先调查再改写'
    expect(await f.gate(f.context)).toBe(f.context.tools)
    expect(f.requests).toHaveLength(4)
  })

  it('allows more than five approved dispatches in one episode without closing the gate', async () => {
    const f = fixture(Array.from({ length: 7 }, () => allow))
    for (let i = 0; i < 7; i++) {
      const ctx = dispatchContext(f, [{ id: `s-${i}`, workerId: `w-${i}`, text: `task ${i}` }])
      expect(await f.gate(ctx)).toBe(ctx.tools)
    }
    expect(f.requests).toHaveLength(7)
  })

  it('closes only the stalled worker target after three consecutive semantic rejections and rebinds issues on zero-LLM short-circuit', async () => {
    const f = fixture([
      reviseFor('c1', '第1次缺口'),
      reviseFor('c2', '第2次缺口'),
      reviseFor('c3', '第3次缺口'),
      allow,
      allow,
    ])
    const t1 = await f.gate(dispatchContext(f, [{ id: 'c1', workerId: 'w-1', text: 'v1' }]))
    const out1 = await callIntercepted(t1, { type: 'tool_use', id: 'c1', name: 'send_to_worker', input: {} }, 'internal-c1')
    expect(out1.status).toBe('revise')
    expect(out1.instruction).toMatch(/先停手或收窄旧执行器/)

    await f.gate(dispatchContext(f, [{ id: 'c2', workerId: 'w-1', text: 'v2' }]))
    const c3Ctx = dispatchContext(f, [{ id: 'c3', workerId: 'w-1', text: 'v3' }])
    const t3 = await f.gate(c3Ctx)
    const out3 = await callIntercepted(t3, c3Ctx.calls[0], 'internal-c3')
    expect(out3).toMatchObject({ status: 'gate_closed', closed_reason: 'target_stalled', dispatched: false })
    expect(out3.issues[0].impact).toBe('第3次缺口')
    expect(out3.instruction).not.toMatch(/额度|配额/)
    expect(f.observe.mock.calls[2][0]).toMatchObject({ closed_reason: 'target_stalled', verdict: { verdict: 'revise' } })

    // 第 4 次发往同一 worker：零 LLM 短路，绑定第 3 次 issues 到当前 call_id
    const c4Ctx = dispatchContext(f, [{ id: 'c4', workerId: 'w-1', text: 'v4' }])
    const t4 = await f.gate(c4Ctx)
    expect(f.requests).toHaveLength(3)
    const out4 = await callIntercepted(t4, c4Ctx.calls[0], 'internal-c4')
    expect(out4).toMatchObject({ status: 'gate_closed', closed_reason: 'target_stalled', dispatched: false })
    expect(out4.issues).toHaveLength(1)
    expect(out4.issues[0].call_ids).toEqual(['c4'])
    expect(out4.issues[0].impact).toBe('第3次缺口')
    expect(out4.instruction).not.toMatch(/额度|配额/)
    expect(f.observe.mock.calls[3][0].closed_reason).toBe('target_stalled')

    // 其它目标及 spawn_worker 仍照常放行
    const otherCtx = dispatchContext(f, [{ id: 'c5', workerId: 'w-2', text: 'other' }])
    expect(await f.gate(otherCtx)).toBe(otherCtx.tools)
    const spawnCtx = dispatchContext(f, [{ id: 'c6', name: 'spawn_worker', text: 'new task' }])
    expect(await f.gate(spawnCtx)).toBe(spawnCtx.tools)
    expect(f.requests).toHaveLength(5)
  })

  it('attributes target rejection counts only to issue call_ids, clears streak on allow, and guides independent targets in mixed batches', async () => {
    const f = fixture([
      reviseFor('m1-a', 'w-1 缺口1'),
      reviseFor('m2-a', 'w-1 缺口2'),
      allow,
      reviseFor('r1', 'w-1 新轮1'),
      reviseFor('r2', 'w-1 新轮2'),
      reviseFor('r3', 'w-1 新轮3'),
      allow,
    ])
    // 混合批次只命中 w-1，不连坐 w-2
    await f.gate(dispatchContext(f, [{ id: 'm1-a', workerId: 'w-1', text: 'a1' }, { id: 'm1-b', workerId: 'w-2', text: 'b1' }]))
    await f.gate(dispatchContext(f, [{ id: 'm2-a', workerId: 'w-1', text: 'a2' }, { id: 'm2-b', workerId: 'w-2', text: 'b2' }]))
    // w-1 一次 allow 后清零计数，再遇 2 次拒绝不应关闸，第 3 次才关
    const allowCtx = dispatchContext(f, [{ id: 'ok-1', workerId: 'w-1', text: 'fixed' }])
    expect(await f.gate(allowCtx)).toBe(allowCtx.tools)

    await f.gate(dispatchContext(f, [{ id: 'r1', workerId: 'w-1', text: 'n1' }]))
    const r2Tools = await f.gate(dispatchContext(f, [{ id: 'r2', workerId: 'w-1', text: 'n2' }]))
    expect((await callIntercepted(r2Tools, { type: 'tool_use', id: 'r2', name: 'send_to_worker', input: {} }, 'internal-r2')).status).toBe('revise')

    await f.gate(dispatchContext(f, [{ id: 'r3', workerId: 'w-1', text: 'n3' }]))

    // w-1 已关闸，混合批次 [w-1, w-2] 前置短路并提示 w-2 可独立派发
    const mixedCtx = dispatchContext(f, [{ id: 'x1', workerId: 'w-1', text: 'n4' }, { id: 'x2', workerId: 'w-2', text: 'b3' }])
    const mixedTools = await f.gate(mixedCtx)
    expect(f.requests).toHaveLength(6)
    const outW1 = await callIntercepted(mixedTools, mixedCtx.calls[0], 'internal-x1')
    const outW2 = await callIntercepted(mixedTools, mixedCtx.calls[1], 'internal-x2')
    expect(outW1).toMatchObject({ status: 'gate_closed', closed_reason: 'target_stalled' })
    expect(outW1.issues.map((i: { call_ids: string[] }) => i.call_ids)).toEqual([['x1']])
    expect(outW2).toMatchObject({ status: 'gate_closed', closed_reason: 'target_stalled', issues: [] })
    expect(outW2.other_call_issues.map((i: { call_ids: string[] }) => i.call_ids)).toEqual([['x1']])
    expect(outW2.instruction).toMatch(/独立派发/)

    // 单独发给 w-2 依然正常放行
    const soloW2 = dispatchContext(f, [{ id: 'x3', workerId: 'w-2', text: 'b3' }])
    expect(await f.gate(soloW2)).toBe(soloW2.tools)
  })

  it('closes only the spawn channel after three consecutive semantic rejections without blocking send_to_worker', async () => {
    const f = fixture([reviseFor('s1', 'spawn 1'), reviseFor('s2', 'spawn 2'), reviseFor('s3', 'spawn 3'), allow])
    await f.gate(dispatchContext(f, [{ id: 's1', name: 'spawn_worker', text: 'p1' }]))
    await f.gate(dispatchContext(f, [{ id: 's2', name: 'spawn_worker', text: 'p2' }]))
    const s3Ctx = dispatchContext(f, [{ id: 's3', name: 'spawn_worker', text: 'p3' }])
    const s3Out = await callIntercepted(await f.gate(s3Ctx), s3Ctx.calls[0], 'internal-s3')
    expect(s3Out).toMatchObject({ status: 'gate_closed', closed_reason: 'target_stalled' })

    const s4Ctx = dispatchContext(f, [{ id: 's4', name: 'spawn_worker', text: 'p4' }])
    const s4Out = await callIntercepted(await f.gate(s4Ctx), s4Ctx.calls[0], 'internal-s4')
    expect(s4Out).toMatchObject({ status: 'gate_closed', closed_reason: 'target_stalled' })
    expect(f.requests).toHaveLength(3)

    const sendCtx = dispatchContext(f, [{ id: 'w1', workerId: 'w-existing', text: 'continue' }])
    expect(await f.gate(sendCtx)).toBe(sendCtx.tools)
    expect(f.requests).toHaveLength(4)
  })

  it('counts technical failures independently, excludes input invalidation/abort, resets on valid review, and trips interface_unavailable at 3', async () => {
    let rev = 'v1'
    // 2 次失败后 1 次成功复核清零，再累计 2 次失败 + inputRevision 变更/取消均不推进关闸，第 3 次真失败才关闸
    const f = fixture([
      new HttpResponseError(401, 'unauthorized', 'err1'),
      'not valid json',
      reviseFor('ok-rev', '清零技术计数'),
      new HttpResponseError(401, 'unauthorized', 'err2'),
      'still broken',
      allow,
      new HttpResponseError(401, 'unauthorized', 'err3'),
    ], () => rev)
    const callCtx = (id: string, prompt: string) => dispatchContext(f, [{ id, name: 'spawn_worker', text: prompt }])
    expect((await callIntercepted(await f.gate(callCtx('e1', 'p1')), callCtx('e1', 'p1').calls[0], 'internal-e1')).status).toBe('review_unavailable')
    expect((await callIntercepted(await f.gate(callCtx('e2', 'p2')), callCtx('e2', 'p2').calls[0], 'internal-e2')).status).toBe('review_unavailable')
    expect((await callIntercepted(await f.gate(callCtx('ok-rev', 'p3')), callCtx('ok-rev', 'p3').calls[0], 'internal-ok-rev')).status).toBe('revise')

    expect((await callIntercepted(await f.gate(callCtx('f1', 'p4')), callCtx('f1', 'p4').calls[0], 'internal-f1')).status).toBe('review_unavailable')
    expect((await callIntercepted(await f.gate(callCtx('f2', 'p5')), callCtx('f2', 'p5').calls[0], 'internal-f2')).status).toBe('review_unavailable')

    // 已有 2 次技术失败：同一 gate 上插入 inputRevision 变更与 signal.aborted，均返回 review_unavailable 且不触发 interface_unavailable
    const aborted = new AbortController(); aborted.abort()
    const stream = f.adapter.stream.bind(f.adapter)
    f.adapter.stream = async function* (params) { rev = 'v2'; yield* stream(params) }
    const invCtx = callCtx('inv', 'p-inv')
    expect((await callIntercepted(await f.gate(invCtx), invCtx.calls[0], 'internal-inv')).status).toBe('review_unavailable')
    f.adapter.stream = stream
    const abrCtx = callCtx('abr', 'p-abr')
    expect((await callIntercepted(await f.gate({ ...abrCtx, signal: aborted.signal }), abrCtx.calls[0], 'internal-abr')).status).toBe('review_unavailable')

    const f3Ctx = callCtx('f3', 'p6')
    const out3 = await callIntercepted(await f.gate(f3Ctx), f3Ctx.calls[0], 'internal-f3')
    expect(out3).toMatchObject({ status: 'gate_closed', closed_reason: 'interface_unavailable', dispatched: false })
    expect(out3.issues[0].impact).toBe('复核接口连续技术失败，复核门已关闭。')
    expect(out3.instruction).not.toMatch(/额度|配额/)

    // 第 4 次零 LLM 短路
    const f4Ctx = callCtx('f4', 'p7')
    const out4 = await callIntercepted(await f.gate(f4Ctx), f4Ctx.calls[0], 'internal-f4')
    expect(out4).toMatchObject({ status: 'gate_closed', closed_reason: 'interface_unavailable', dispatched: false })
    expect(out4.issues[0].call_ids).toEqual(['f4'])
    expect(f.requests).toHaveLength(7)
  })

  it('trips episode_reject_limit on the 8th semantic rejection excluding allows and technical failures', async () => {
    const replies: Array<string | Error> = [
      allow,
      reviseFor('r1', '缺口1'),
      new HttpResponseError(401, 'unauthorized', 'e1'),
      reviseFor('r2', '缺口2'),
      allow,
      reviseFor('r3', '缺口3'),
      new HttpResponseError(401, 'unauthorized', 'e2'),
      reviseFor('r4', '缺口4'),
      reviseFor('r5', '缺口5'),
      reviseFor('r6', '缺口6'),
      reviseFor('r7', '缺口7'),
      reviseFor('r8', '缺口8'),
    ]
    const f = fixture(replies)
    const callIds = ['a1', 'r1', 't1', 'r2', 'a2', 'r3', 't2', 'r4', 'r5', 'r6', 'r7', 'r8']
    let lastTools: ToolBatchContext['tools'] = f.context.tools
    let lastCtx = f.context
    for (let i = 0; i < callIds.length; i++) {
      lastCtx = dispatchContext(f, [{ id: callIds[i], workerId: `w-${i}`, text: `msg-${i}` }])
      lastTools = await f.gate(lastCtx)
    }
    expect(f.requests).toHaveLength(12)
    const out8 = await callIntercepted(lastTools, lastCtx.calls[0], 'internal-r8')
    expect(out8).toMatchObject({ status: 'gate_closed', closed_reason: 'episode_reject_limit', dispatched: false })
    expect(out8.issues[0].impact).toBe('缺口8')
    expect(out8.instruction).not.toMatch(/额度|配额/)

    // 第 9 次（任何新目标）零 LLM 短路
    const afterCtx = dispatchContext(f, [{ id: 'r9', workerId: 'w-fresh', text: 'fresh' }])
    const afterOut = await callIntercepted(await f.gate(afterCtx), afterCtx.calls[0], 'internal-r9')
    expect(f.requests).toHaveLength(12)
    expect(afterOut).toMatchObject({ status: 'gate_closed', closed_reason: 'episode_reject_limit' })
    expect(afterOut.issues[0].call_ids).toEqual(['r9'])
    expect(afterOut.issues[0].impact).toBe('缺口8')
  })

  it('gives uncertain verdicts a confirmation instruction without closing unrelated dispatches', async () => {
    const unc = JSON.stringify({ verdict: 'uncertain', issues: [{ call_ids: ['u1'], source_quote: '含糊口径', handoff_quote: '按A做', impact: '需确认选A或B' }] })
    const f = fixture([unc, allow])
    const uCtx = dispatchContext(f, [{ id: 'u1', workerId: 'w-u', text: '按A做' }])
    const out = await callIntercepted(await f.gate(uCtx), uCtx.calls[0], 'internal-u1')
    expect(out).toMatchObject({ status: 'uncertain', dispatched: false })
    expect(out).not.toHaveProperty('closed_reason')
    expect(out.instruction).toMatch(/不要自行猜测重派/)
    expect(out.instruction).toMatch(/向用户确认/)

    const nextCtx = dispatchContext(f, [{ id: 'u2', workerId: 'w-other', text: '明确任务' }])
    expect(await f.gate(nextCtx)).toBe(nextCtx.tools)
  })

  it('enforces pre-check priority interface_unavailable > episode_reject_limit > repeat_batch > target_stalled', async () => {
    // 1) repeat_batch > target_stalled: 同一批次拒 2 次后换文拒第 3 次使 target_stalled 成立，再发原批次应命中 repeat_batch
    const f1 = fixture([reviseFor('c1', '旧问题'), reviseFor('c2', '旧问题'), reviseFor('c3', '新问题')])
    const dup = (id: string) => dispatchContext(f1, [{ id, workerId: 'w-1', text: 'same' }])
    await f1.gate(dup('c1'))
    await f1.gate(dup('c2'))
    await f1.gate(dispatchContext(f1, [{ id: 'c3', workerId: 'w-1', text: 'different' }]))
    const rOut = await callIntercepted(await f1.gate(dup('c4')), dup('c4').calls[0], 'internal-c4')
    expect(rOut).toMatchObject({ status: 'gate_closed', closed_reason: 'repeat_batch' })

    // 2) episode_reject_limit > repeat_batch > target_stalled
    const f2 = fixture([
      reviseFor('b1', 'b1'), reviseFor('b2', 'b2'), reviseFor('b3', 'b3'),
      reviseFor('b4', 'b4'), reviseFor('b5', 'b5'), reviseFor('b6', 'b6'),
      reviseFor('b7', 'b7'), reviseFor('b8', 'b8'),
    ])
    await f2.gate(dispatchContext(f2, [{ id: 'b1', workerId: 'w-1', text: 'same' }]))
    await f2.gate(dispatchContext(f2, [{ id: 'b2', workerId: 'w-1', text: 'same' }]))
    await f2.gate(dispatchContext(f2, [{ id: 'b3', workerId: 'w-1', text: 'diff' }]))
    for (const [idx, id] of ['b4', 'b5', 'b6', 'b7', 'b8'].entries()) {
      await f2.gate(dispatchContext(f2, [{ id, workerId: `w-${idx + 2}`, text: 'x' }]))
    }
    const eOut = await callIntercepted(await f2.gate(dispatchContext(f2, [{ id: 'b9', workerId: 'w-1', text: 'same' }])), { type: 'tool_use', id: 'b9', name: 'send_to_worker', input: {} }, 'internal-b9')
    expect(eOut).toMatchObject({ status: 'gate_closed', closed_reason: 'episode_reject_limit' })

    // 3) interface_unavailable > repeat_batch > target_stalled
    const f3 = fixture([
      reviseFor('t1', 't1'),
      reviseFor('t2', 't2'),
      new HttpResponseError(401, 'unauthorized', 'e1'),
      new HttpResponseError(401, 'unauthorized', 'e2'),
      new HttpResponseError(401, 'unauthorized', 'e3'),
    ])
    await f3.gate(dispatchContext(f3, [{ id: 't1', workerId: 'w-1', text: 'same' }]))
    await f3.gate(dispatchContext(f3, [{ id: 't2', workerId: 'w-1', text: 'same' }]))
    await f3.gate(dispatchContext(f3, [{ id: 't3', workerId: 'w-2', text: 'e1' }]))
    await f3.gate(dispatchContext(f3, [{ id: 't4', workerId: 'w-2', text: 'e2' }]))
    await f3.gate(dispatchContext(f3, [{ id: 't5', workerId: 'w-2', text: 'e3' }]))
    const iOut = await callIntercepted(await f3.gate(dispatchContext(f3, [{ id: 't6', workerId: 'w-1', text: 'same' }])), { type: 'tool_use', id: 't6', name: 'send_to_worker', input: {} }, 'internal-t6')
    expect(iOut).toMatchObject({ status: 'gate_closed', closed_reason: 'interface_unavailable' })
  })

  it('ignores non-dispatch batches', async () => {
    const other = fixture()
    expect(await other.gate({ ...other.context, calls: [{ type: 'tool_use', id: 'read', name: 'Read', input: {} }] })).toBe(other.context.tools)
    expect(other.requests).toHaveLength(0)
  })

  it('passes approved dispatch through the real engine permission pipeline', async () => {
    const f = fixture()
    let n = 0
    const adapter: LLMAdapter = { updateConfig() {}, async *stream(params) {
      if (params.systemPrompt === DELEGATION_REVIEW_PROMPT) { yield* f.adapter.stream(params); return }
      if (n++ === 0) yield* chunksFromContent(f.context.calls.slice(0, 1), 'tool_use')
      else yield* chunksFromContent([{ type: 'text', text: 'complete' }], 'end_turn')
    } }
    const result = await runEngine({ prompt: 'human', adapter, options: { model: 'configured-model', systemPrompt: 'manager policy',
      tools: f.context.tools, prepareToolBatch: f.gate, maxTurns: 2, suppressForcedSummary: () => true,
      permissionConfig: { mode: 'denyList', toolNames: ['spawn_worker'] },
    } })
    expect(result.finalMessages.flatMap(message => 'toolResults' in message ? message.toolResults : []).some(r => r.content.includes('Permission denied'))).toBe(true)
    expect(f.dispatch).not.toHaveBeenCalled(); expect(f.requests).toHaveLength(1)
  })
})
