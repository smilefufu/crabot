import { describe, expect, it, vi } from 'vitest'
import { callNonStreaming, type LLMAdapter } from '../../src/engine/llm-adapter.js'
import { HttpResponseError } from '../../src/engine/retry-utils.js'
import { runEngine } from '../../src/engine/query-loop.js'
import { ContextManager, createBuiltinCompactionProfile } from '../../src/engine/context-manager.js'
import { executeToolBatches, type ToolResultEntry } from '../../src/engine/tool-orchestration.js'
import { ExecutionProtectionError } from '../../src/engine/execution-protection.js'
import { defineTool } from '../../src/engine/tool-framework.js'
import { createUserMessage, type EngineOptions, type ToolUseBlock } from '../../src/engine/types.js'
import { HookRegistry } from '../../src/hooks/hook-registry.js'
import { executeHooks } from '../../src/hooks/hook-executor.js'
import { registerInternalHandler } from '../../src/hooks/internal-handlers.js'
import { createDelegationReview } from '../../src/manager/delegation-review.js'
import { chunksFromContent } from './helpers/mock-stream.js'

function protection() {
  let ready = true
  return {
    fail() { ready = false },
    recover() { ready = true },
    verify: vi.fn(async () => { if (!ready) throw new Error('backend unavailable') }),
  }
}
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}
function block(id: string): ToolUseBlock { return { type: 'tool_use', id, name: id, input: { original: id } } }
const base: EngineOptions = { model: 'fixture', systemPrompt: '', tools: [], disableCompaction: true }
const success: LLMAdapter = { updateConfig() {}, async *stream() {
  yield* chunksFromContent([{ type: 'text', text: 'ok' }], 'end_turn')
} }

describe('execution-time protection', () => {
  it('retains unknown side effects if protection fails after entering the tool implementation', async () => {
    const receipts: ToolResultEntry[] = []
    const call = vi.fn(async () => { throw new ExecutionProtectionError(new Error('nested operation refused')) })
    const tool = defineTool({ name: 'write', description: '', inputSchema: {}, call })
    await expect(executeToolBatches([{ parallel: false, blocks: [block('write')] }], [tool], undefined, undefined, undefined,
      { responseId: 'response', turnNumber: 1, callIds: new Map(), onToolResult: entry => receipts.push(entry) },
    )).rejects.toThrow('执行保护不可用')
    expect(call).toHaveBeenCalledOnce()
    expect(receipts[0].content).toContain('interrupted/unknown')
    expect(receipts[0].content).not.toContain('tool was not executed')
    expect(receipts[0].content).toContain('Do not automatically replay')
  })
  it('rechecks after request preparation swaps the Provider configuration', async () => {
    const policy = protection(), stream = vi.fn(success.stream)
    const replacement = vi.fn(success.stream)
    await expect(callNonStreaming({ ...success, stream }, {
      messages: [createUserMessage('original input')], systemPrompt: '', model: 'fixture', tools: [],
      assertExecutionProtectionReady: policy.verify,
      beforeAttempt: async () => {
        policy.fail()
        return { adapter: { ...success, stream: replacement }, model: 'new fixture', appliedGeneration: 2 }
      },
    })).rejects.toThrow('执行保护不可用')
    expect(stream).not.toHaveBeenCalled()
    expect(replacement).not.toHaveBeenCalled()
  })

  it('does not prepare or dispatch a request cancelled during the protection check', async () => {
    const controller = new AbortController(), prepare = vi.fn(), stream = vi.fn(success.stream)
    await expect(callNonStreaming({ ...success, stream }, {
      messages: [], systemPrompt: '', tools: [], model: 'fixture', signal: controller.signal,
      assertExecutionProtectionReady: async () => controller.abort(), beforeAttempt: prepare,
    })).rejects.toMatchObject({ name: 'AbortError' })
    expect(prepare).not.toHaveBeenCalled(); expect(stream).not.toHaveBeenCalled()
  })

  it('checks internal retries and does not inherit the preceding Provider failure', async () => {
    const policy = protection(); let generation = 0, calls = 0
    const adapter: LLMAdapter = { updateConfig() {}, async *stream() {
      if (++calls === 1) {
        generation++; policy.fail()
        throw new HttpResponseError(429, 'rate limited', 'fixture', 600_000)
      }
      yield* chunksFromContent([{ type: 'text', text: 'unguarded retry' }], 'end_turn')
    } }
    const result = await runEngine({ prompt: 'original input', adapter, options: { ...base,
      assertExecutionProtectionReady: policy.verify,
      configGeneration: () => generation, onConfigChanged: async () => ({ adapter, model: 'fixture' }),
    } })
    expect(calls).toBe(1)
    expect(result.outcome).toBe('failed')
    expect(result.error).toContain('执行保护不可用')
    expect(result).not.toHaveProperty('llmFailure')
    expect(result).not.toHaveProperty('contextRecoveryRequired')
  })

  it('rechecks after tool preparation before the first actual model call', async () => {
    const policy = protection(), stream = vi.fn(success.stream)
    const result = await runEngine({ prompt: 'original input', adapter: { ...success, stream }, options: {
      ...base, assertExecutionProtectionReady: policy.verify, prepareTools: async () => policy.fail(),
    } })
    expect(result.outcome).toBe('failed'); expect(stream).not.toHaveBeenCalled()
    expect(result).not.toHaveProperty('contextRecoveryRequired')
  })

  it('does not convert a protection refusal into lossy compaction or a Provider error', async () => {
    const policy = protection(); policy.fail()
    const stream = vi.fn(success.stream)
    const manager = new ContextManager({ maxContextTokens: 4000, assertExecutionProtectionReady: policy.verify })
    const messages = [createUserMessage('original '.repeat(1500)), createUserMessage('keep latest')]
    const apply = vi.fn()
    await expect(manager.compactBuiltinMessages({ messages, adapter: { ...success, stream }, model: 'fixture',
      target: { kind: 'fit_hard_cap', hardCapTokens: 4000, force: true }, onBatchApplied: apply,
    })).rejects.toThrow('执行保护不可用')
    expect(stream).not.toHaveBeenCalled(); expect(apply).not.toHaveBeenCalled()
    expect(messages[0].content).toBe('original '.repeat(1500))
  })

  it('rechecks protection before an unknown-error shrink probe inside oversized-text compaction', async () => {
    const policy = protection(); let calls = 0
    const original = createUserMessage('begin:' + 'huge payload '.repeat(12_000) + ':end')
    const content = original.content, apply = vi.fn()
    const adapter: LLMAdapter = { updateConfig() {}, async *stream() {
      if (++calls === 1) {
        policy.fail()
        throw new HttpResponseError(400, JSON.stringify({ error: { type: 'invalid_request_error', message: 'opaque upstream failure' } }), 'fixture')
      }
      yield* chunksFromContent([{ type: 'text', text: 'unguarded probe' }], 'end_turn')
    } }
    const manager = new ContextManager({ maxContextTokens: 20_000, assertExecutionProtectionReady: policy.verify })
    await expect(manager.compactIncrementally({
      state: { protectedHead: [], history: [original], protectedTail: [] },
      profile: createBuiltinCompactionProfile({ preferredKeepRecent: 0, mainRequestFixedTokens: 100, onBatchApplied: apply }),
      target: { kind: 'fit_hard_cap', hardCapTokens: 9000 }, adapter, model: 'fixture',
    }).then(() => 'resolved')).rejects.toBeInstanceOf(ExecutionProtectionError)
    expect(calls).toBe(1)
    expect(apply).not.toHaveBeenCalled()
    expect(original.content).toEqual(content)
  })

  it('retains already applied compaction batches when the next request is refused', async () => {
    const policy = protection(); let calls = 0
    const adapter: LLMAdapter = { updateConfig() {}, async *stream() {
      calls++; yield* chunksFromContent([{ type: 'text', text: 'saved summary' }], 'end_turn')
    } }
    const applied: string[] = []
    const manager = new ContextManager({ maxContextTokens: 3000, assertExecutionProtectionReady: policy.verify })
    await expect(manager.compactIncrementally({
      state: { protectedHead: [], protectedTail: [], history: Array.from({ length: 16 }, () => createUserMessage('history '.repeat(500))) },
      profile: createBuiltinCompactionProfile({ preferredKeepRecent: 0, onBatchApplied: batch => {
        applied.push(JSON.stringify(batch.messages)); policy.fail()
      } }),
      target: { kind: 'preserve_recent' }, adapter, model: 'fixture',
    })).rejects.toThrow('执行保护不可用')
    expect(calls).toBe(1); expect(applied).toHaveLength(1)
    expect(applied[0]).toContain('saved summary')
  })

  it('refuses the tool after permission waiting, before repair or pre-hooks', async () => {
    const policy = protection(), call = vi.fn(async () => ({ output: 'must not run', isError: false }))
    const repair = vi.fn(async (input: Record<string, unknown>) => input)
    const tool = defineTool({ name: 'write', description: '', inputSchema: {}, call, repairInput: repair })
    const receipts: ToolResultEntry[] = []
    await expect(executeToolBatches([{ parallel: false, blocks: [block('write')] }], [tool],
      { assertExecutionProtectionReady: policy.verify },
      { mode: 'bypass', checkPermission: async () => { policy.fail(); return { allowed: true } } }, undefined,
      { responseId: 'response', turnNumber: 1, callIds: new Map(), onToolResult: entry => receipts.push(entry) },
    )).rejects.toThrow('执行保护不可用')
    expect(call).not.toHaveBeenCalled(); expect(repair).not.toHaveBeenCalled()
    expect(receipts).toHaveLength(1); expect(receipts[0].content).toContain('not executed')
  })

  it('does not swallow refusal after asynchronous input repair', async () => {
    const policy = protection(), call = vi.fn(async () => ({ output: 'must not run', isError: false }))
    const tool = defineTool({ name: 'write', description: '', inputSchema: {}, call,
      repairInput: async input => { policy.fail(); return { ...input, repaired: true } },
    })
    await expect(executeToolBatches([{ parallel: false, blocks: [block('write')] }], [tool],
      { assertExecutionProtectionReady: policy.verify },
    )).rejects.toThrow('执行保护不可用')
    expect(call).not.toHaveBeenCalled()
  })

  it('rechecks after a pre-hook and does not invoke the tool with the earlier proof', async () => {
    const policy = protection(), call = vi.fn(async () => ({ output: 'must not run', isError: false }))
    const registry = new HookRegistry()
    registry.register({ event: 'PreToolUse', type: 'prompt', prompt: 'check $INPUT' })
    const adapter: LLMAdapter = { updateConfig() {}, async *stream() {
      policy.fail(); yield* chunksFromContent([{ type: 'text', text: '{"action":"continue"}' }], 'end_turn')
    } }
    await expect(executeToolBatches([{ parallel: false, blocks: [block('write')] }],
      [defineTool({ name: 'write', description: '', inputSchema: {}, call })],
      { assertExecutionProtectionReady: policy.verify }, undefined,
      { registry, context: { workingDirectory: '.', adapter, model: 'fixture' } },
    )).rejects.toThrow('执行保护不可用')
    expect(call).not.toHaveBeenCalled()
  })

  it('closes Engine tool messages with the actual result when a post-hook is refused', async () => {
    const policy = protection(), registry = new HookRegistry(); let requests = 0
    registry.register({ event: 'PostToolUse', type: 'prompt', prompt: 'check $INPUT' })
    const adapter: LLMAdapter = { updateConfig() {}, async *stream() {
      requests++; yield* chunksFromContent([block('write')], 'tool_use')
    } }
    const tool = defineTool({ name: 'write', description: '', inputSchema: {}, call: async () => {
      policy.fail(); return { output: 'actual result, already committed', isError: false }
    } })
    const result = await runEngine({ prompt: 'original input', adapter, options: {
      ...base, tools: [tool], hookRegistry: registry, assertExecutionProtectionReady: policy.verify,
    } })
    expect(result.outcome).toBe('failed'); expect(requests).toBe(1)
    const persisted = JSON.stringify(result.finalMessages)
    expect(persisted).toContain('actual result, already committed')
    expect(persisted).toContain('Do not automatically replay')
    expect(persisted).not.toContain('no result is available')
    expect(result).not.toHaveProperty('llmFailure')
    expect(result).not.toHaveProperty('contextRecoveryRequired')
  })

  it('preserves an actual tool result when post-hook protection fails and stops later serial work', async () => {
    const policy = protection(), second = vi.fn(async () => ({ output: 'later', isError: false }))
    const first = defineTool({ name: 'first', description: '', inputSchema: {}, call: async () => {
      policy.fail(); return { output: 'authoritative output', isError: false, traceMetadata: { original: true } }
    } })
    const registry = new HookRegistry()
    registry.register({ event: 'PostToolUse', type: 'prompt', prompt: 'check $INPUT' })
    const stream = vi.fn(success.stream), receipts: ToolResultEntry[] = []
    await expect(executeToolBatches([{ parallel: false, blocks: [block('first'), block('second')] }],
      [first, defineTool({ name: 'second', description: '', inputSchema: {}, call: second })],
      { assertExecutionProtectionReady: policy.verify }, undefined,
      { registry, context: { workingDirectory: '.', adapter: { ...success, stream }, model: 'fixture' } },
      { responseId: 'response', turnNumber: 1, callIds: new Map(), onToolResult: entry => receipts.push(entry) },
    )).rejects.toThrow('执行保护不可用')
    expect(stream).not.toHaveBeenCalled(); expect(second).not.toHaveBeenCalled()
    expect(receipts).toHaveLength(1); expect(receipts[0].content).toContain('authoritative output')
    expect(receipts[0].content).toContain('Do not automatically replay')
    expect(receipts[0].traceMetadata).toEqual({ original: true })
  })

  it('waits for an already running parallel peer and retains its result before rejecting', async () => {
    const policy = protection(), started = deferred(), release = deferred()
    const receipts: ToolResultEntry[] = []
    const peer = defineTool({ name: 'peer', description: '', inputSchema: {}, isReadOnly: true,
      call: async () => { started.resolve(); await release.promise; return { output: 'peer finished', isError: false } },
    })
    const denied = defineTool({ name: 'denied', description: '', inputSchema: {}, isReadOnly: true,
      repairInput: async input => { await started.promise; policy.fail(); return input },
      call: vi.fn(async () => ({ output: 'must not run', isError: false })),
    })
    let settled = false
    const running = executeToolBatches([{ parallel: true, blocks: [block('peer'), block('denied')] }], [peer, denied],
      { assertExecutionProtectionReady: policy.verify }, undefined, undefined,
      { responseId: 'response', turnNumber: 1, callIds: new Map(), onToolResult: entry => receipts.push(entry) },
    ).finally(() => { settled = true })
    const rejected = expect(running).rejects.toThrow('执行保护不可用')
    await started.promise
    await vi.waitFor(() => expect(receipts.some(entry => entry.tool_use_id === 'denied')).toBe(true))
    expect(settled).toBe(false); release.resolve(); await rejected
    expect(denied.call).not.toHaveBeenCalled()
    expect(receipts.find(entry => entry.tool_use_id === 'peer')?.content).toContain('peer finished')
  })

  it('propagates prompt-hook protection refusal instead of degrading it to a continue message', async () => {
    const policy = protection(); policy.fail(); const stream = vi.fn(success.stream)
    await expect(executeHooks([{ event: 'PreToolUse', type: 'prompt', prompt: 'check $INPUT' }],
      { event: 'PreToolUse', toolName: 'write', workingDirectory: '.' },
      { workingDirectory: '.', adapter: { ...success, stream }, model: 'fixture', assertExecutionProtectionReady: policy.verify },
    )).rejects.toThrow('执行保护不可用')
    expect(stream).not.toHaveBeenCalled()
  })

  it('does not resume delayed parallel dispatch after the same batch has already been refused', async () => {
    const policy = protection(), prepared = deferred(), refused = deferred(); let preparations = 0
    const call = vi.fn(async () => ({ output: 'must not run', isError: false }))
    const tools = ['denied', 'late'].map(name => defineTool({ name, description: '', inputSchema: {}, isReadOnly: true, call,
      repairInput: async input => {
        if (++preparations === 2) prepared.resolve()
        if (name === 'denied') { await prepared.promise; policy.fail() }
        else { await refused.promise; policy.recover() }
        return input
      },
    }))
    await expect(executeToolBatches([{ parallel: true, blocks: [block('denied'), block('late')] }], tools,
      { assertExecutionProtectionReady: policy.verify }, undefined, undefined,
      { responseId: 'response', turnNumber: 1, callIds: new Map(), onToolResult: entry => {
        if (entry.tool_use_id === 'denied') refused.resolve()
      } },
    )).rejects.toThrow('执行保护不可用')
    expect(call).not.toHaveBeenCalled()
  })

  it('checks each internal hook and waits for an already running peer before refusing', async () => {
    const started = deferred(), release = deferred(), policy = protection()
    const denied = vi.fn(async () => ({ action: 'continue' as const }))
    let finished = false, checks = 0, settled = false
    registerInternalHandler('execution-protection-peer', async () => {
      started.resolve(); await release.promise; finished = true; return { action: 'continue' }
    })
    registerInternalHandler('execution-protection-denied', denied)
    const running = executeHooks([
      { event: 'Stop', type: 'command', command: '__internal:execution-protection-peer' },
      { event: 'Stop', type: 'command', command: '__internal:execution-protection-denied' },
    ], { event: 'Stop', workingDirectory: '.' }, { workingDirectory: '.', assertExecutionProtectionReady: async () => {
      if (++checks === 2) { await started.promise; policy.fail() }
      await policy.verify()
    } }).finally(() => { settled = true })
    const rejected = expect(running).rejects.toThrow('执行保护不可用')
    await started.promise
    await vi.waitFor(() => expect(checks).toBe(2))
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(settled).toBe(false); expect(denied).not.toHaveBeenCalled()
    release.resolve(); await rejected; expect(finished).toBe(true)
  })

  it('does not turn a delegation-review protection refusal into a business rejection or retry', async () => {
    const policy = protection(); policy.fail()
    const stream = vi.fn(success.stream), observe = vi.fn(), onWakeResult = vi.fn()
    const dispatch = vi.fn(async () => ({ output: 'spawned' }))
    const tool = defineTool({ name: 'spawn_worker', description: '', inputSchema: {}, call: dispatch })
    const gate = createDelegationReview({ sources: () => [], observe, onWakeResult })
    const [deferredTool] = await gate({
      systemPrompt: '', messages: [createUserMessage('original')], tools: [tool],
      calls: [{ type: 'tool_use', id: 'dispatch', name: tool.name, input: { prompt: 'original' } }],
      callIds: new Map([['dispatch', 'original-call']]), adapter: { ...success, stream }, model: 'fixture',
      assertExecutionProtectionReady: policy.verify,
    })
    await deferredTool.call({ prompt: 'original' }, { toolCallId: 'original-call' })
    await gate.waitForPending()
    expect(stream).not.toHaveBeenCalled()
    expect(dispatch).not.toHaveBeenCalled()
    expect(onWakeResult).not.toHaveBeenCalled()
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({
      outcome: 'cancelled', technical_error: expect.stringContaining('执行保护不可用'),
    }))
  })
})
