import { HttpResponseError } from '../../src/engine/retry-utils.js'
import { afterEach, describe, it, expect, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  DelegationReviewCoordinator,
  createDelegationReview,
  attachManagerHumanSources,
  parseDelegationReview,
  sanitizeReviewError,
  type DelegationReviewWakePayload,
} from '../../src/manager/delegation-review.js'
import { DELEGATION_REVIEW_PROMPT } from '../../src/manager/delegation-review-prompt.js'
import { ManagerSessionStore } from '../../src/manager/session-store.js'
import { TraceStore } from '../../src/core/trace-store.js'
import { createUserMessage, createAssistantMessage, createToolResultMessage, defineTool, runEngine } from '../../src/engine/index.js'
import type { ToolBatchContext, EngineMessage, ToolCallResult } from '../../src/engine/types.js'
import type { LLMAdapter, LLMStreamParams } from '../../src/engine/llm-adapter.js'
import type { ManagerKey } from '../../src/manager/types.js'
import type { ChannelMessage } from '../../src/types.js'
import { chunksFromContent } from '../engine/helpers/mock-stream.js'

const allow = JSON.stringify({ verdict: 'allow', issues: [] })
const sampleIssue = { call_ids: ['a'], source_quote: '先调查', handoff_quote: '直接改写', impact: '跳过调查' }
const tempDirs: string[] = []

function makeTempDir(prefix = 'delegation-review-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function fixture(replies: Array<string | Error | ((params: LLMStreamParams) => Promise<string>)> = [allow]) {
  const requests: LLMStreamParams[] = []
  const wakes: DelegationReviewWakePayload[] = []
  const observe = vi.fn()
  const adapter: LLMAdapter = {
    updateConfig() {},
    async *stream(params) {
      requests.push(params)
      const next = replies.shift() ?? allow
      if (next instanceof Error) throw next
      const reply = typeof next === 'function' ? await next(params) : next
      yield* chunksFromContent([{ type: 'text', text: reply }], 'end_turn', { inputTokens: 15, outputTokens: 8 })
    },
  }
  const dispatch = vi.fn(async (_input: Record<string, unknown>, ctx: { toolCallId?: string }): Promise<ToolCallResult> => ({
    output: JSON.stringify({ worker_id: `w-${ctx.toolCallId ?? '1'}`, status: 'spawned' }),
  }))
  const read = defineTool({ name: 'Read', description: 'read', inputSchema: {}, isReadOnly: true, call: async () => ({ output: 'evidence' }) })
  const tools = [
    defineTool({ name: 'spawn_worker', description: 'spawn', inputSchema: {}, call: dispatch }),
    read,
    defineTool({ name: 'send_to_worker', description: 'send', inputSchema: {}, call: dispatch }),
  ]
  const calls = ['a', 'b'].map(id => ({ type: 'tool_use' as const, id, name: 'spawn_worker', input: { title: `task-${id}`, prompt: '先调查' } }))
  const context: ToolBatchContext = {
    systemPrompt: 'manager policy',
    messages: [createUserMessage('human')],
    tools,
    calls,
    callIds: new Map([['a', 'internal-a'], ['b', 'internal-b']]),
    adapter,
    model: 'configured-model',
    thinking: { level: 'high' },
  }
  const gate = createDelegationReview({
    sources: () => [],
    observe,
    onWakeResult: (payload) => { wakes.push(payload) },
  })
  return { requests, context, gate, dispatch, observe, wakes, adapter }
}

function dispatchContext(
  f: ReturnType<typeof fixture>,
  items: ReadonlyArray<{ readonly id: string; readonly name?: 'spawn_worker' | 'send_to_worker'; readonly workerId?: string; readonly text?: string }>,
): ToolBatchContext {
  const calls = items.map(item => item.name === 'spawn_worker'
    ? { type: 'tool_use' as const, id: item.id, name: 'spawn_worker', input: { title: item.text ?? 't', prompt: item.text ?? '先调查' } }
    : { type: 'tool_use' as const, id: item.id, name: 'send_to_worker', input: { ...(item.workerId !== undefined ? { worker_id: item.workerId } : {}), text: item.text ?? '执行' } })
  const callIds = new Map(items.map(item => [item.id, `internal-${item.id}`]))
  return { ...f.context, calls, callIds }
}

async function submitBatch(
  gate: ReturnType<typeof fixture>['gate'],
  ctx: ToolBatchContext,
): Promise<{ readonly tools: ToolBatchContext['tools']; readonly outputs: Array<Record<string, unknown>> }> {
  const tools = await gate(ctx)
  const outputs: Array<Record<string, unknown>> = []
  for (const call of ctx.calls) {
    const tool = tools.find(item => item.name === call.name)!
    const internalId = ctx.callIds.get(call.id) ?? call.id
    outputs.push(JSON.parse((await tool.call(call.input, { toolCallId: internalId })).output))
  }
  return { tools, outputs }
}

async function submitAndWait(
  f: ReturnType<typeof fixture>,
  ctx: ToolBatchContext,
): Promise<Array<Record<string, unknown>>> {
  const { outputs } = await submitBatch(f.gate, ctx)
  await f.gate.waitForPending()
  return outputs
}

function reviseFor(callId: string, impact = '遗漏验收步骤', sourceQuote = '必须核对'): string {
  return JSON.stringify({ verdict: 'revise', issues: [{ call_ids: [callId], source_quote: sourceQuote, handoff_quote: '跳过', impact }] })
}

describe('async background delegation review & fail-open coordinator', () => {
  it('rechecks protection at deferred dispatch after the model has allowed it', async () => {
    let ready = true
    const f = fixture([async () => {
      ready = false
      return allow
    }])
    await submitAndWait(f, {
      ...f.context,
      assertExecutionProtectionReady: async () => {
        if (!ready) throw new Error('protection expired during review')
      },
    })
    expect(f.requests).toHaveLength(1)
    expect(f.dispatch).not.toHaveBeenCalled()
    expect(f.wakes).toEqual([expect.objectContaining({
      outcome: 'dispatch_failed',
      calls: [
        expect.objectContaining({ dispatched: false, is_error: true }),
        expect.objectContaining({ dispatched: false, is_error: true }),
      ],
    })])
  })

  it('keeps the 2026-12-01 prompt byte-for-byte, returns review_pending without blocking, and runs host deferred dispatch silently on allow', async () => {
    const f = fixture()
    const frozenPrompt = readFileSync(resolve(__dirname, '../../eval/workbuddy/baselines/2026-11-10/reviewer.txt'), 'utf8')
    const currentPrompt = readFileSync(resolve(__dirname, '../../eval/workbuddy/baselines/2026-12-01/reviewer.txt'), 'utf8')
    expect(DELEGATION_REVIEW_PROMPT).toBe('DELEGATION_FIDELITY_REVIEW\n' + currentPrompt)
    expect(currentPrompt).not.toBe(frozenPrompt)

    const { tools, outputs } = await submitBatch(f.gate, f.context)
    expect(tools[1]).toBe(f.context.tools[1]) // 非派工工具不被改写
    expect(outputs).toHaveLength(2)
    expect(outputs[0]).toMatchObject({
      status: 'review_pending',
      dispatched: false,
      async_background: true,
      affected_call_ids: ['a'],
    })
    expect(outputs[1]).toMatchObject({
      status: 'review_pending',
      review_id: outputs[0].review_id,
      dispatched: false,
      affected_call_ids: ['b'],
    })
    expect(String(outputs[0].instruction)).toContain('不要向人类提及后台异步复核')

    await f.gate.waitForPending()
    expect(f.dispatch).toHaveBeenCalledTimes(2)
    expect(f.requests[0]).toMatchObject({
      tools: [],
      model: 'configured-model',
      thinking: { level: 'high' },
      retryPolicy: { maxRetries: 1, disableConnectionRecovery: true },
    })
    expect(f.requests[0]).not.toHaveProperty('temperature')
    const snapshot = JSON.parse(String(f.requests[0].messages[0].content))
    expect(Object.keys(snapshot)).toEqual(['managerSystem', 'managerMessages', 'tools', 'originalSource', 'proposedCalls'])
    expect(f.wakes).toHaveLength(0) // allow + 全部派发成功静默结算

    const receipts = f.gate.coordinator.takeSilentReceipts('default::session' as ManagerKey)
    expect(receipts).toHaveLength(1)
    expect(receipts[0].review_id).toBe(outputs[0].review_id)
    expect(receipts[0].calls.map(c => c.worker_id)).toEqual(['w-internal-a', 'w-internal-b'])
    expect(f.gate.coordinator.takeSilentReceipts('default::session' as ManagerKey)).toEqual([])
  })

  it('strips volatile message id/timestamp and native reasoning metadata from managerMessages for prefix cache stability', async () => {
    const dir = makeTempDir()
    const traces = new TraceStore(50, join(dir, 'traces'))
    const reqs: LLMStreamParams[] = []
    const adapter: LLMAdapter = {
      updateConfig() {},
      async *stream(params) {
        reqs.push(params)
        yield* chunksFromContent([{ type: 'text', text: allow }], 'end_turn')
      },
    }
    const coord = new DelegationReviewCoordinator({ traceWriter: traces.managerTraceWriter(t => t) })
    const dispatch = vi.fn(async () => ({ output: JSON.stringify({ worker_id: 'w-cache' }) }))
    const tools = [defineTool({ name: 'spawn_worker', description: 'spawn', inputSchema: {}, call: dispatch })]

    for (const suffix of ['ep-1', 'ep-2']) {
      const assistant = {
        ...createAssistantMessage([
          { type: 'text', text: 'visible decision' },
          { type: 'tool_use', id: 'prior-read', name: 'Read', input: {} },
          { type: 'raw_reasoning', data: { text: 'REASONING_FIXTURE' } },
        ], 'tool_use'),
        providerState: { format: 'gemini' as const, content: { role: 'model' as const, parts: [{ thought: true, text: 'NATIVE_THOUGHT_FIXTURE' }] }, toolCalls: [] },
      }
      const messages = [
        createUserMessage('stable human'),
        assistant,
        createToolResultMessage('prior-read', 'visible tool evidence'),
      ]
      const gate = coord.gateForSession({ key: 'k::1' as ManagerKey, episodeId: suffix, sources: () => [] })
      const ctx: ToolBatchContext = {
        systemPrompt: 'manager policy',
        messages,
        tools,
        calls: [{ type: 'tool_use', id: 'c1', name: 'spawn_worker', input: { prompt: 'do work' } }],
        callIds: new Map([['c1', 'int-c1']]),
        adapter,
        model: 'm',
      }
      const wrapped = await gate(ctx)
      await wrapped[0].call(ctx.calls[0].input, { toolCallId: 'int-c1' })
      await coord.waitForPending('k::1' as ManagerKey)
    }

    const s1 = JSON.parse(String(reqs[0].messages[0].content))
    const s2 = JSON.parse(String(reqs[1].messages[0].content))
    expect(JSON.stringify(s1.managerMessages)).toBe(JSON.stringify(s2.managerMessages))
    expect(JSON.stringify(s1)).not.toContain('REASONING_FIXTURE')
    expect(JSON.stringify(s1)).not.toContain('NATIVE_THOUGHT_FIXTURE')
    expect(JSON.stringify(s1.managerMessages)).not.toContain('"timestamp"')
    expect(s1.managerMessages[0]).not.toHaveProperty('id')
    expect(s1.managerMessages[1]).not.toHaveProperty('id')
    expect(s1.managerMessages[2]).not.toHaveProperty('id')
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

  it('fails open on transport, invalid verdict, or max_tokens truncation, scrubs errors, writes standalone trace, and wakes manager', async () => {
    const dir = makeTempDir()
    const traces = new TraceStore(100, join(dir, 'traces'))
    const wakes: Array<{ key: ManagerKey; payload: DelegationReviewWakePayload }> = []
    const coordinator = new DelegationReviewCoordinator({
      traceWriter: traces.managerTraceWriter(t => t),
      onWakeResult: (key, payload) => { wakes.push({ key, payload }) },
    })

    // HttpResponseError(502) 会按 maxRetries=1 重试一次（共 2 次流调用）后 fail-open
    const err502 = new HttpResponseError(502, 'upstream failed https://secret.example.com?token=abc Bearer super-secret xoxb-12345', 'err')
    const f = fixture([
      err502,
      err502,
      'not JSON',
      JSON.stringify({ verdict: 'revise', issues: [{ ...sampleIssue, call_ids: ['invented'] }] }),
    ])
    const truncatedAdapter: LLMAdapter = {
      updateConfig() {},
      async *stream(params) {
        f.requests.push(params)
        yield* chunksFromContent([{ type: 'text', text: allow }], 'max_tokens')
      },
    }

    const key = 'wechat::fail-open' as ManagerKey
    const gate = coordinator.gateForSession({ key, episodeId: 'origin-ep-1', sources: () => [] })
    const errors = [
      { adapter: f.adapter, id: 'e1' },
      { adapter: f.adapter, id: 'e2' },
      { adapter: f.adapter, id: 'e3' },
      { adapter: truncatedAdapter, id: 'e4' },
    ]
    for (const item of errors) {
      const ctx = { ...dispatchContext(f, [{ id: item.id, name: 'spawn_worker', text: `work-${item.id}` }]), adapter: item.adapter }
      const { outputs } = await submitBatch(gate, ctx)
      expect(outputs[0]).toMatchObject({ status: 'review_pending', dispatched: false })
      await coordinator.waitForPending(key)
    }

    // 所有 4 次技术故障均触发 failed_open 直接放行，绝不关闸 (no interface_unavailable)
    expect(f.dispatch).toHaveBeenCalledTimes(4)
    expect(wakes).toHaveLength(4)
    expect(wakes[0].payload).toMatchObject({
      outcome: 'failed_open',
      reviewStatus: 'failed_open',
    })
    expect(wakes[0].payload.instruction).toContain('不要向人类提及复核故障或未经复核')
    expect(wakes[0].payload.instruction).toContain('尝试派发')
    expect(wakes[0].payload.instruction).toContain('执行保护不可用时，请先处理保护故障')
    expect(wakes[0].payload.reviewError).toContain('[URL_REDACTED]')
    expect(wakes[0].payload.reviewError).toContain('[REDACTED]')
    expect(wakes[0].payload.reviewError).not.toContain('super-secret')
    expect(wakes[0].payload.reviewError).not.toContain('xoxb-12345')
    expect(wakes[3].payload.reviewError).toContain('incomplete')

    const reviewTraceId = `delegation-review-${wakes[0].payload.reviewId}`
    const standalone = traces.getManagerEpisode(reviewTraceId)
    expect(standalone?.status).toBe('completed')
    expect(standalone?.trigger).toMatchObject({ type: 'system', source: `delegation_review:${wakes[0].payload.reviewId}` })
    expect(standalone?.spans.some(s => s.type === 'decision' && (s.details as Record<string, unknown>).outcome === 'failed_open')).toBe(true)
    expect(standalone?.spawned_worker_ids).toEqual(['w-internal-e1'])
    expect(() => parseDelegationReview('null', new Set())).toThrow()
    expect(sanitizeReviewError('Bearer abc sk-123456789012345 https://host/a')).toBe('[REDACTED] [REDACTED] [URL_REDACTED]')
  })

  it('wakes manager with dispatch_failed when review allows but deferred dispatch tool fails', async () => {
    const f = fixture([allow])
    f.dispatch.mockResolvedValueOnce({ isError: true, output: JSON.stringify({ status: 'failed', error: 'worker offline' }) })
    await submitAndWait(f, dispatchContext(f, [{ id: 'd1', workerId: 'w-1', text: 'do work' }]))
    expect(f.wakes).toHaveLength(1)
    expect(f.wakes[0]).toMatchObject({
      outcome: 'dispatch_failed',
      reviewStatus: 'passed',
    })
    expect(f.wakes[0].instruction).toContain('不要提及派工复核已通过')
    expect(f.wakes[0].calls[0]).toMatchObject({ call_id: 'd1', dispatched: false, is_error: true })
  })

  it('wakes manager on revise/uncertain without dispatching and isolates circuit breaker per target & batch with reset rules', async () => {
    const f = fixture([
      reviseFor('c1', '第1次缺口'),
      reviseFor('c2', '第2次缺口'),
      reviseFor('c3', '第3次缺口'),
      reviseFor('c4', '第4次缺口'),
      reviseFor('c5', '第5次缺口'),
      allow,
    ])
    const c1 = dispatchContext(f, [{ id: 'c1', workerId: 'w-1', text: 'v1' }])
    expect((await submitAndWait(f, c1))[0].status).toBe('review_pending')
    expect(f.dispatch).not.toHaveBeenCalled()
    expect(f.wakes[0]).toMatchObject({ outcome: 'revise', reviewStatus: 'rejected' })
    expect(f.wakes[0].instruction).toMatch(/先停手或收窄旧执行器/)
    expect(f.wakes[0].instruction).toContain('不要向用户提及派工复核')

    await submitAndWait(f, dispatchContext(f, [{ id: 'c2', workerId: 'w-1', text: 'v2' }]))
    await submitAndWait(f, dispatchContext(f, [{ id: 'c3', workerId: 'w-1', text: 'v3' }]))
    await submitAndWait(f, dispatchContext(f, [{ id: 'c4', workerId: 'w-1', text: 'v4' }]))
    expect(f.wakes.filter(w => w.outcome === 'gate_closed')).toHaveLength(0)

    // 第 5 次连续同目标拒绝触发 target_stalled 关闸，并附带结构化 unlock 与禁 spawn_worker 绕过指引
    await submitAndWait(f, dispatchContext(f, [{ id: 'c5', workerId: 'w-1', text: 'v5' }]))
    expect(f.wakes[4]).toMatchObject({
      outcome: 'gate_closed',
      closedReason: 'target_stalled',
      reviewStatus: 'gate_closed',
      unlock: { requires_human_input: true },
    })
    expect(f.wakes[4].instruction).toContain('spawn_worker')
    expect(f.wakes[4].instruction).toContain('其它无关任务仍可照常推进')
    expect(f.wakes[4].instruction).toContain('严禁提及派工复核')
    expect(f.wakes[4].instruction).toContain('不暗示“通道恢复”')
    expect(f.wakes[4].instruction).not.toContain('需求分歧')

    // 第 6 次同目标同步前置短路，零 LLM 调用，不含 batch_deferred 且带 unlock
    const c6Ctx = dispatchContext(f, [{ id: 'c6', workerId: 'w-1', text: 'v6' }])
    const { outputs: shortCircuit } = await submitBatch(f.gate, c6Ctx)
    expect(f.requests).toHaveLength(5)
    expect(shortCircuit[0]).toMatchObject({
      status: 'gate_closed',
      closed_reason: 'target_stalled',
      dispatched: false,
      unlock: { requires_human_input: true },
      affected_call_ids: ['c6'],
    })
    expect('batch_deferred' in shortCircuit[0]).toBe(false)
    expect(String(shortCircuit[0].instruction)).toContain('spawn_worker')
    expect(String(shortCircuit[0].instruction)).toContain('严禁提及派工复核')
    expect(String(shortCircuit[0].instruction)).toContain('不暗示“通道恢复”')
    expect((shortCircuit[0].issues as Array<{ impact: string }>)[0].impact).toBe('第5次缺口')

    // 混合批次 [w-1, w-other] 提示未暂停目标可独立派发，单独发往 w-other 仍放行
    const mixedCtx = dispatchContext(f, [{ id: 'm1', workerId: 'w-1', text: 'x' }, { id: 'm2', workerId: 'w-other', text: 'ok' }])
    const { outputs: mixedOut } = await submitBatch(f.gate, mixedCtx)
    expect(mixedOut[0]).toMatchObject({ status: 'gate_closed', closed_reason: 'target_stalled', affected_call_ids: ['m1'] })
    expect(mixedOut[1]).toMatchObject({ status: 'gate_closed', closed_reason: 'target_stalled', issues: [] })
    expect(mixedOut[1].instruction).toMatch(/独立派发/)

    await submitAndWait(f, dispatchContext(f, [{ id: 'ok-other', workerId: 'w-other', text: 'ok' }]))
    expect(f.dispatch).toHaveBeenCalledTimes(1)

    // 新直接人类输入重置熔断计数，w-1 恢复可派发
    f.gate.resetForDirectHumanInput()
    await submitAndWait(f, dispatchContext(f, [{ id: 'c7', workerId: 'w-1', text: 'v7' }]))
    expect(f.dispatch).toHaveBeenCalledTimes(2)
  })

  it('enforces repeat_batch=2 without session-wide semantic_reject_limit and preserves priority repeat_batch > target_stalled', async () => {
    const f = fixture([
      reviseFor('r1', '问题1'),
      reviseFor('r2', '问题2'),
      reviseFor('r3', '问题3'),
      reviseFor('r4', '问题4'),
      reviseFor('r5', '问题5'),
      reviseFor('r6', '问题6'),
      reviseFor('r7', '问题7'),
      reviseFor('r8', '问题8'),
      reviseFor('r9', '问题9'),
      reviseFor('r10', '问题10'),
      allow,
    ])

    // 同一批发往 w-1 被拒 2 次 → 第 3 次同步命中 repeat_batch（无 batch_deferred、含 unlock）
    const dup = (id: string) => dispatchContext(f, [{ id, workerId: 'w-1', text: 'same' }])
    await submitAndWait(f, dup('r1'))
    await submitAndWait(f, dup('r2'))
    const repeatOut = (await submitBatch(f.gate, dup('r_dup'))).outputs[0]
    expect(repeatOut).toMatchObject({
      status: 'gate_closed',
      closed_reason: 'repeat_batch',
      dispatched: false,
      unlock: { requires_human_input: true },
    })
    expect('batch_deferred' in repeatOut).toBe(false)
    expect(String(repeatOut.instruction)).toContain('严禁提及派工复核')
    expect(String(repeatOut.instruction)).toContain('不暗示“通道恢复”')
    expect(String(repeatOut.instruction)).not.toContain('需求分歧')
    expect(f.requests).toHaveLength(2)

    // 跨多个不同目标再累计 8 次（全会话总计 10 次语义拒绝）也不再触发全会话关闸
    for (const [idx, id] of ['r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'r10'].entries()) {
      await submitAndWait(f, dispatchContext(f, [{ id, workerId: `w-${idx + 2}`, text: `diff-${idx}` }]))
    }
    expect(f.wakes.filter(w => w.outcome === 'gate_closed')).toHaveLength(0)

    // 无关健康目标仍照常 allow 并派发
    await submitAndWait(f, dispatchContext(f, [{ id: 'healthy', workerId: 'w-healthy', text: 'ok' }]))
    expect(f.dispatch).toHaveBeenCalledTimes(1)

    // 即使 w-1 达到 target_stalled，相同重复批次仍优先命中 repeat_batch（repeat_batch > target_stalled）
    const w1StallReplies = [reviseFor('s3', 's3'), reviseFor('s4', 's4'), reviseFor('s5', 's5')]
    const f2 = fixture([reviseFor('b1', 'b1'), reviseFor('b2', 'b2'), ...w1StallReplies])
    const dup2 = (id: string) => dispatchContext(f2, [{ id, workerId: 'w-1', text: 'same' }])
    await submitAndWait(f2, dup2('b1'))
    await submitAndWait(f2, dup2('b2'))
    await submitAndWait(f2, dispatchContext(f2, [{ id: 's3', workerId: 'w-1', text: 'd3' }]))
    await submitAndWait(f2, dispatchContext(f2, [{ id: 's4', workerId: 'w-1', text: 'd4' }]))
    await submitAndWait(f2, dispatchContext(f2, [{ id: 's5', workerId: 'w-1', text: 'd5' }]))
    expect(f2.wakes.at(-1)).toMatchObject({ outcome: 'gate_closed', closedReason: 'target_stalled' })

    const priOut = (await submitBatch(f2.gate, dup2('b_dup'))).outputs[0]
    expect(priOut).toMatchObject({
      status: 'gate_closed',
      closed_reason: 'repeat_batch',
      dispatched: false,
      unlock: { requires_human_input: true },
    })
    expect(f2.requests).toHaveLength(5)
  })

  it('deduplicates concurrent in-flight rejections per target epoch and keeps late arrivals aligned when already stalled', async () => {
    const releaseQueue: Array<{ readonly resolve: (text: string) => void }> = []
    const f = fixture([
      () => new Promise<string>(resolve => { releaseQueue.push({ resolve }) }),
      () => new Promise<string>(resolve => { releaseQueue.push({ resolve }) }),
      reviseFor('s2', '波次2'),
      reviseFor('s3', '波次3'),
      reviseFor('s4', '波次4'),
      () => new Promise<string>(resolve => { releaseQueue.push({ resolve }) }),
      reviseFor('s5', '波次5'),
    ])

    // 1) 同目标 w-conc 并发发出两批，结算前提交代次相同 → 仅计 1 次连续拒绝
    await submitBatch(f.gate, dispatchContext(f, [{ id: 'c-a', workerId: 'w-conc', text: 'wave1-a' }]))
    await submitBatch(f.gate, dispatchContext(f, [{ id: 'c-b', workerId: 'w-conc', text: 'wave1-b' }]))
    expect(releaseQueue).toHaveLength(2)

    releaseQueue[0].resolve(reviseFor('c-a', '波次1A'))
    await vi.waitFor(() => expect(f.wakes).toHaveLength(1))
    releaseQueue[1].resolve(reviseFor('c-b', '波次1B'))
    await f.gate.waitForPending()

    expect(f.wakes).toHaveLength(2)
    expect(f.wakes[0]).toMatchObject({ outcome: 'revise' })
    expect(f.wakes[1]).toMatchObject({ outcome: 'revise' })

    // 2) 后续串行波次 2、3、4 正常递增，但仍未达 5 次上限
    await submitAndWait(f, dispatchContext(f, [{ id: 's2', workerId: 'w-conc', text: 'wave2' }]))
    await submitAndWait(f, dispatchContext(f, [{ id: 's3', workerId: 'w-conc', text: 'wave3' }]))
    await submitAndWait(f, dispatchContext(f, [{ id: 's4', workerId: 'w-conc', text: 'wave4' }]))
    expect(f.wakes.filter(w => w.outcome === 'gate_closed')).toHaveLength(0)

    // 3) 再提交两批并发（均在第 5 波提交），s5 先结算触发关闸，迟到的 late 随后结算仍回报 gate_closed/target_stalled
    await submitBatch(f.gate, dispatchContext(f, [{ id: 'late', workerId: 'w-conc', text: 'late-in-flight' }]))
    await submitBatch(f.gate, dispatchContext(f, [{ id: 's5', workerId: 'w-conc', text: 'wave5' }]))

    await vi.waitFor(() => expect(f.wakes.some(w => w.outcome === 'gate_closed')).toBe(true))
    expect(f.wakes.at(-1)).toMatchObject({
      outcome: 'gate_closed',
      closedReason: 'target_stalled',
      unlock: { requires_human_input: true },
    })
    releaseQueue[2].resolve(reviseFor('late', '迟到旧批次'))
    await f.gate.waitForPending()

    const lateWake = f.wakes.at(-1)!
    expect(lateWake).toMatchObject({
      outcome: 'gate_closed',
      closedReason: 'target_stalled',
      reviewStatus: 'gate_closed',
      unlock: { requires_human_input: true },
    })
    expect(lateWake.instruction).toContain('spawn_worker')
    const shortOut = (await submitBatch(f.gate, dispatchContext(f, [{ id: 'after', workerId: 'w-conc', text: 'after' }]))).outputs[0]
    expect((shortOut.issues as Array<{ impact: string }>)[0].impact).toBe('波次5')
  })

  it('clears target consecutive streak on single target allow', async () => {
    const f = fixture([
      reviseFor('a1', 'gap-1'),
      reviseFor('a2', 'gap-2'),
      allow,
      reviseFor('a3', 'gap-3'),
      reviseFor('a4', 'gap-4'),
    ])
    await submitAndWait(f, dispatchContext(f, [{ id: 'a1', name: 'spawn_worker', text: 's1' }]))
    await submitAndWait(f, dispatchContext(f, [{ id: 'a2', name: 'spawn_worker', text: 's2' }]))
    await submitAndWait(f, dispatchContext(f, [{ id: 'ok', name: 'spawn_worker', text: 's-ok' }]))
    expect(f.dispatch).toHaveBeenCalledTimes(1)

    await submitAndWait(f, dispatchContext(f, [{ id: 'a3', name: 'spawn_worker', text: 's3' }]))
    await submitAndWait(f, dispatchContext(f, [{ id: 'a4', name: 'spawn_worker', text: 's4' }]))
    expect(f.wakes.filter(w => w.outcome === 'gate_closed')).toHaveLength(0)
  })

  it('gives uncertain verdicts confirmation instruction and wakes manager without closing unrelated targets', async () => {
    const unc = JSON.stringify({ verdict: 'uncertain', issues: [{ call_ids: ['u1'], source_quote: '含糊', handoff_quote: 'A', impact: '选A或B' }] })
    const f = fixture([unc, allow])
    await submitAndWait(f, dispatchContext(f, [{ id: 'u1', workerId: 'w-u', text: '按A' }]))
    expect(f.wakes[0]).toMatchObject({ outcome: 'uncertain', reviewStatus: 'rejected' })
    expect(f.wakes[0].instruction).toMatch(/向用户确认/)
    expect(f.wakes[0].instruction).toContain('不提及派工复核')
    await submitAndWait(f, dispatchContext(f, [{ id: 'u2', workerId: 'w-other', text: '明确' }]))
    expect(f.dispatch).toHaveBeenCalledTimes(1)
  })

  it('supports cancel_pending_delegation states: cancelled during reviewing, already_dispatching, already_settled, and not_found', async () => {
    let releaseReview!: () => void
    const reviewGate = new Promise<void>(resolve => { releaseReview = resolve })
    let releaseDispatch!: () => void
    const dispatchGate = new Promise<void>(resolve => { releaseDispatch = resolve })

    const dir = makeTempDir()
    const store = new ManagerSessionStore(join(dir, 'sessions'))
    const key = 'wechat::cancel' as ManagerKey
    const wakes: DelegationReviewWakePayload[] = []
    const coordinator = new DelegationReviewCoordinator({
      store,
      onWakeResult: (_k, payload) => { wakes.push(payload) },
    })

    // 1) reviewing 阶段取消 → abort 后台请求，不派工，清理盘文件
    let aborted = false
    const reviewAdapter: LLMAdapter = {
      updateConfig() {},
      async *stream(params) {
        params.signal?.addEventListener('abort', () => { aborted = true }, { once: true })
        await reviewGate
        yield* chunksFromContent([{ type: 'text', text: allow }], 'end_turn')
      },
    }
    const dispatchSpy = vi.fn(async () => {
      await dispatchGate
      return { output: JSON.stringify({ worker_id: 'w-should-not-spawn' }) }
    })
    const tools = [defineTool({ name: 'spawn_worker', description: 'spawn', inputSchema: {}, call: dispatchSpy })]
    const gate = coordinator.gateForSession({ key, episodeId: 'ep-cancel', sources: () => [] })
    const wrapped = await gate({
      systemPrompt: 'sys',
      messages: [createUserMessage('hi')],
      tools,
      calls: [{ type: 'tool_use', id: 'c1', name: 'spawn_worker', input: { prompt: 'work' } }],
      callIds: new Map([['c1', 'int-c1']]),
      adapter: reviewAdapter,
      model: 'm',
    })
    const out1 = JSON.parse((await wrapped[0].call({ prompt: 'work' }, { toolCallId: 'int-c1' })).output)
    const reviewId = out1.review_id as string
    expect(await store.loadPendingDelegations(key)).toHaveLength(1)

    const cancelRes = await coordinator.cancel(key, reviewId, '人类改主意了')
    expect(cancelRes).toMatchObject({ status: 'cancelled', phase: 'reviewing', review_id: reviewId })
    releaseReview()
    await coordinator.waitForPending(key)
    expect(aborted).toBe(true)
    expect(dispatchSpy).not.toHaveBeenCalled()
    expect(wakes).toHaveLength(0)
    expect(await store.loadPendingDelegations(key)).toHaveLength(0)
    expect(await coordinator.cancel(key, reviewId)).toMatchObject({ status: 'already_settled' })
    expect(await coordinator.cancel(key, 'unknown-id')).toMatchObject({ status: 'not_found' })

    // 2) dispatching 阶段取消 → already_dispatching，允许派工收尾后变为 already_settled
    const fastAllowAdapter: LLMAdapter = {
      updateConfig() {},
      async *stream() { yield* chunksFromContent([{ type: 'text', text: allow }], 'end_turn') },
    }
    const gate2 = coordinator.gateForSession({ key, episodeId: 'ep-dispatching', sources: () => [] })
    const wrapped2 = await gate2({
      systemPrompt: 'sys',
      messages: [createUserMessage('hi')],
      tools,
      calls: [{ type: 'tool_use', id: 'c2', name: 'spawn_worker', input: { prompt: 'work2' } }],
      callIds: new Map([['c2', 'int-c2']]),
      adapter: fastAllowAdapter,
      model: 'm',
    })
    const out2 = JSON.parse((await wrapped2[0].call({ prompt: 'work2' }, { toolCallId: 'int-c2' })).output)
    const reviewId2 = out2.review_id as string
    // 等待进入 dispatching 回调
    await vi.waitFor(() => expect(dispatchSpy).toHaveBeenCalledTimes(1))
    expect(await store.loadPendingDelegations(key)).toMatchObject([{ review_id: reviewId2, phase: 'dispatching' }])
    expect(await coordinator.cancel(key, reviewId2)).toMatchObject({ status: 'already_dispatching', phase: 'dispatching' })
    releaseDispatch()
    await coordinator.waitForPending(key)
    expect(await coordinator.cancel(key, reviewId2)).toMatchObject({ status: 'already_settled' })
  })

  it('preserves pending-delegations.json on dispose() and wakes manager with interrupted_by_restart on recovery', async () => {
    const dir = makeTempDir()
    const store = new ManagerSessionStore(join(dir, 'sessions'))
    const key = 'wechat::restart' as ManagerKey
    const coord1 = new DelegationReviewCoordinator({ store })
    let releaseReview!: () => void
    const reviewWait = new Promise<void>(resolve => { releaseReview = resolve })
    const slowAdapter: LLMAdapter = {
      updateConfig() {},
      async *stream() {
        await reviewWait
        yield* chunksFromContent([{ type: 'text', text: allow }], 'end_turn')
      },
    }
    const dispatchSpy = vi.fn(async () => ({ output: JSON.stringify({ worker_id: 'w-1' }) }))
    const gate = coord1.gateForSession({ key, episodeId: 'ep-1', sources: () => [] })
    const wrapped = await gate({
      systemPrompt: 'sys',
      messages: [createUserMessage('go')],
      tools: [defineTool({ name: 'spawn_worker', description: 'spawn', inputSchema: {}, call: dispatchSpy })],
      calls: [{ type: 'tool_use', id: 'r1', name: 'spawn_worker', input: { title: '清理日志', prompt: 'run' } }],
      callIds: new Map([['r1', 'int-r1']]),
      adapter: slowAdapter,
      model: 'm',
    })
    const submitted = JSON.parse((await wrapped[0].call({ title: '清理日志', prompt: 'run' }, { toolCallId: 'int-r1' })).output)
    expect(await store.loadPendingDelegations(key)).toMatchObject([{ review_id: submitted.review_id, phase: 'reviewing' }])

    // 优雅关闭保留盘上记录
    coord1.dispose()
    releaseReview()
    await coord1.waitForPending(key)
    expect(dispatchSpy).not.toHaveBeenCalled()
    expect(await store.loadPendingDelegations(key)).toHaveLength(1)

    // 额外写入一条 dispatching 阶段遗留记录以覆盖两阶段恢复提示
    await store.upsertPendingDelegation(key, {
      review_id: 'rev-dispatch-phase',
      episode_id: 'ep-2',
      phase: 'dispatching',
      created_at: new Date().toISOString(),
      calls: [{ call_id: 'r2', name: 'spawn_worker', target: 'spawn', summary: '部署' }],
    })

    const recovered: Array<{ key: ManagerKey; payload: DelegationReviewWakePayload }> = []
    const coord2 = new DelegationReviewCoordinator({
      store,
      onWakeResult: (k, payload) => { recovered.push({ key: k, payload }) },
    })
    await coord2.recoverInterruptedDelegations()
    expect(await store.loadPendingDelegations(key)).toEqual([])
    expect(recovered).toHaveLength(2)
    const reviewingWake = recovered.find(item => item.payload.reviewId === submitted.review_id)?.payload
    expect(reviewingWake).toMatchObject({
      outcome: 'interrupted_by_restart',
      reviewStatus: 'interrupted',
      interruptedPhase: 'reviewing',
    })
    expect(reviewingWake?.instruction).toContain('刚才服务重启中断了这项任务的推进')
    expect(reviewingWake?.instruction).toContain('不要提及后台派工复核阶段或执行器')
    const dispatchingWake = recovered.find(item => item.payload.reviewId === 'rev-dispatch-phase')?.payload
    expect(dispatchingWake).toMatchObject({
      outcome: 'interrupted_by_restart',
      reviewStatus: 'interrupted',
      interruptedPhase: 'dispatching',
    })
    expect(dispatchingWake?.instruction).toContain('刚才服务重启中断了这项任务的推进')
    expect(dispatchingWake?.instruction).toContain('不要提及后台派工或执行器')
  })

  it('skips in-flight current-process jobs during startup recoverInterruptedDelegations()', async () => {
    const dir = makeTempDir()
    const store = new ManagerSessionStore(join(dir, 'sessions'))
    const key = 'wechat::live-recovery' as ManagerKey
    await store.upsertPendingDelegation(key, {
      review_id: 'rev-stale-before-restart',
      episode_id: 'ep-old',
      phase: 'reviewing',
      created_at: new Date().toISOString(),
      calls: [{ call_id: 'old-c1', name: 'spawn_worker', target: 'spawn', summary: '旧任务' }],
    })

    let releaseReview!: () => void
    const reviewWait = new Promise<void>(resolve => { releaseReview = resolve })
    const slowAdapter: LLMAdapter = {
      updateConfig() {},
      async *stream() {
        await reviewWait
        yield* chunksFromContent([{ type: 'text', text: allow }], 'end_turn')
      },
    }
    const dispatchSpy = vi.fn(async () => ({ output: JSON.stringify({ worker_id: 'w-live' }) }))
    const recovered: Array<{ key: ManagerKey; payload: DelegationReviewWakePayload }> = []
    const coord = new DelegationReviewCoordinator({
      store,
      onWakeResult: (k, payload) => { recovered.push({ key: k, payload }) },
    })

    const gate = coord.gateForSession({ key, episodeId: 'ep-live', sources: () => [] })
    const wrapped = await gate({
      systemPrompt: 'sys',
      messages: [createUserMessage('go')],
      tools: [defineTool({ name: 'spawn_worker', description: 'spawn', inputSchema: {}, call: dispatchSpy })],
      calls: [{ type: 'tool_use', id: 'live-1', name: 'spawn_worker', input: { title: '新任务', prompt: 'run' } }],
      callIds: new Map([['live-1', 'int-live-1']]),
      adapter: slowAdapter,
      model: 'm',
    })
    const submitted = JSON.parse((await wrapped[0].call({ title: '新任务', prompt: 'run' }, { toolCallId: 'int-live-1' })).output)
    const liveReviewId = submitted.review_id as string

    expect(coord.hasInFlight(key)).toBe(true)
    expect((await store.loadPendingDelegations(key)).map(r => r.review_id)).toEqual(['rev-stale-before-restart', liveReviewId])

    await coord.recoverInterruptedDelegations()

    expect(recovered).toHaveLength(1)
    expect(recovered[0]?.payload).toMatchObject({
      reviewId: 'rev-stale-before-restart',
      outcome: 'interrupted_by_restart',
      reviewStatus: 'interrupted',
      interruptedPhase: 'reviewing',
    })
    expect(dispatchSpy).not.toHaveBeenCalled()
    expect(await store.loadPendingDelegations(key)).toMatchObject([{ review_id: liveReviewId, phase: 'reviewing' }])

    releaseReview()
    await coord.waitForPending(key)

    expect(dispatchSpy).toHaveBeenCalledTimes(1)
    expect(recovered).toHaveLength(1)
    expect(coord.takeSilentReceipts(key)).toMatchObject([{ review_id: liveReviewId }])
    expect(await store.loadPendingDelegations(key)).toEqual([])
  })

  it('skips a current-process job that settles mid-recovery before recoverInterruptedDelegations() reaches its record', async () => {
    const dir = makeTempDir()
    const store = new ManagerSessionStore(join(dir, 'sessions'))
    const key = 'wechat::mid-recovery-race' as ManagerKey
    await store.upsertPendingDelegation(key, {
      review_id: 'rev-stale-before-restart',
      episode_id: 'ep-old',
      phase: 'reviewing',
      created_at: new Date().toISOString(),
      calls: [{ call_id: 'old-c1', name: 'spawn_worker', target: 'spawn', summary: '旧任务' }],
    })

    let onStaleRemoved: (() => Promise<void>) | undefined
    const spyStore: Pick<ManagerSessionStore, 'loadPendingDelegations' | 'upsertPendingDelegation' | 'removePendingDelegation' | 'listKeysWithPendingDelegations'> = {
      listKeysWithPendingDelegations: () => store.listKeysWithPendingDelegations(),
      loadPendingDelegations: k => store.loadPendingDelegations(k),
      upsertPendingDelegation: (k, record) => store.upsertPendingDelegation(k, record),
      removePendingDelegation: async (k, reviewId) => {
        const removed = await store.removePendingDelegation(k, reviewId)
        if (reviewId === 'rev-stale-before-restart' && onStaleRemoved) {
          const hook = onStaleRemoved
          onStaleRemoved = undefined
          await hook()
        }
        return removed
      },
    }

    let releaseReview!: () => void
    const reviewWait = new Promise<void>(resolve => { releaseReview = resolve })
    const slowAdapter: LLMAdapter = {
      updateConfig() {},
      async *stream() {
        await reviewWait
        yield* chunksFromContent([{ type: 'text', text: allow }], 'end_turn')
      },
    }
    const dispatchSpy = vi.fn(async () => ({ output: JSON.stringify({ worker_id: 'w-race' }) }))
    const recovered: Array<{ key: ManagerKey; payload: DelegationReviewWakePayload }> = []
    const coord = new DelegationReviewCoordinator({
      store: spyStore,
      onWakeResult: (k, payload) => { recovered.push({ key: k, payload }) },
    })

    const gate = coord.gateForSession({ key, episodeId: 'ep-race', sources: () => [] })
    const wrapped = await gate({
      systemPrompt: 'sys',
      messages: [createUserMessage('go')],
      tools: [defineTool({ name: 'spawn_worker', description: 'spawn', inputSchema: {}, call: dispatchSpy })],
      calls: [{ type: 'tool_use', id: 'race-1', name: 'spawn_worker', input: { title: '并发任务', prompt: 'run' } }],
      callIds: new Map([['race-1', 'int-race-1']]),
      adapter: slowAdapter,
      model: 'm',
    })
    const submitted = JSON.parse((await wrapped[0].call({ title: '并发任务', prompt: 'run' }, { toolCallId: 'int-race-1' })).output)
    const liveReviewId = submitted.review_id as string

    onStaleRemoved = async () => {
      releaseReview()
      await coord.waitForPending(key)
    }

    await coord.recoverInterruptedDelegations()

    expect(dispatchSpy).toHaveBeenCalledTimes(1)
    expect(coord.hasInFlight(key)).toBe(false)
    expect(recovered).toHaveLength(1)
    expect(recovered[0]?.payload).toMatchObject({
      reviewId: 'rev-stale-before-restart',
      outcome: 'interrupted_by_restart',
    })
    expect(coord.takeSilentReceipts(key)).toMatchObject([{ review_id: liveReviewId }])
    expect(await store.loadPendingDelegations(key)).toEqual([])
  })

  it('ignores non-dispatch batches', async () => {
    const f = fixture()
    expect(await f.gate({ ...f.context, calls: [{ type: 'tool_use', id: 'read', name: 'Read', input: {} }] })).toBe(f.context.tools)
    expect(f.requests).toHaveLength(0)
  })

  it('does not trigger background review or dispatch when engine permissionConfig denies the call', async () => {
    const f = fixture()
    let n = 0
    const adapter: LLMAdapter = {
      updateConfig() {},
      async *stream(params) {
        if (params.systemPrompt === DELEGATION_REVIEW_PROMPT) { yield* f.adapter.stream(params); return }
        if (n++ === 0) yield* chunksFromContent(f.context.calls.slice(0, 1), 'tool_use')
        else yield* chunksFromContent([{ type: 'text', text: 'complete' }], 'end_turn')
      },
    }
    const result = await runEngine({
      prompt: 'human',
      adapter,
      options: {
        model: 'configured-model',
        systemPrompt: 'manager policy',
        tools: f.context.tools,
        prepareToolBatch: f.gate,
        maxTurns: 2,
        suppressForcedSummary: () => true,
        permissionConfig: { mode: 'denyList', toolNames: ['spawn_worker'] },
      },
    })
    await f.gate.waitForPending()
    expect(result.finalMessages.flatMap(message => 'toolResults' in message ? message.toolResults : []).some(r => r.content.includes('Permission denied'))).toBe(true)
    expect(f.dispatch).not.toHaveBeenCalled()
    expect(f.requests).toHaveLength(0)
  })

  it('requests json_object responseFormat and parses weak-model fenced/think JSON with unescaped quotes and trailing commas', async () => {
    const dirtyReply = [
      '<think>检查 {call_ids} 草稿</think>',
      '```json',
      '{"verdict":"revise","issues":[{"call_ids":["a"],"source_quote":"用户要求"先做检查"","handoff_quote":"","impact":"直接实施了",}],}',
      '```',
    ].join('\n')
    const f = fixture([dirtyReply])
    await submitAndWait(f, f.context)

    expect(f.requests).toHaveLength(1)
    expect(f.requests[0].responseFormat).toEqual({ type: 'json_object' })
    expect(f.dispatch).not.toHaveBeenCalled()
    expect(f.wakes).toHaveLength(1)
    expect(f.wakes[0].outcome).toBe('revise')
    expect(f.wakes[0].issues).toEqual([
      {
        call_ids: ['a'],
        source_quote: '用户要求"先做检查"',
        handoff_quote: '',
        impact: '直接实施了',
      },
    ])
  })
})
