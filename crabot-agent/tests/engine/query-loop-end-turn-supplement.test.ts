import { describe, it, expect, vi } from 'vitest'
import { runEngine } from '../../src/engine/query-loop.js'
import { HumanMessageQueue } from '../../src/engine/human-message-queue.js'
import type { LLMAdapter } from '../../src/engine/llm-adapter-types.js'
import { chunksFromContent } from './helpers/mock-stream.js'

function makeAdapter(responses: Array<{ text: string; stopReason: 'end_turn' | 'tool_use' }>): LLMAdapter {
  let i = 0
  return {
    stream: vi.fn(async function* () {
      const r = responses[i++] ?? responses[responses.length - 1]
      yield* chunksFromContent(
        [{ type: 'text' as const, text: r.text }],
        r.stopReason,
        { inputTokens: 100, outputTokens: 50 },
      )
    }),
    updateConfig: () => {},
  } as unknown as LLMAdapter
}

describe('query-loop: end_turn 收口前再 check humanMessageQueue', () => {
  it('end_turn 前 humanMessageQueue 有 pending → 不结束，注入为 user message 续 loop', async () => {
    const queue = new HumanMessageQueue()
    queue.push('用户突然纠偏：先做 X')

    const adapter = makeAdapter([
      { text: '我准备结束了', stopReason: 'end_turn' },
      { text: '收到，改做 X', stopReason: 'end_turn' },
    ])

    const result = await runEngine({
      prompt: 'test',
      adapter,
      options: {
        humanMessageQueue: queue,
        tools: [],
        systemPrompt: '',
        model: 'test',
      },
    })

    // 两次 LLM 调用：第一次 end_turn 但被 supplement 截胡，第二次才真正结束
    expect((adapter.stream as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(2)
    expect(result.outcome).toBe('completed')
    expect(result.finalText).toBe('收到，改做 X')
    expect(queue.hasPending).toBe(false)
  })

  it('end_turn 时 humanMessageQueue 无 pending → 正常结束', async () => {
    const queue = new HumanMessageQueue()
    const adapter = makeAdapter([
      { text: '结束', stopReason: 'end_turn' },
    ])
    const result = await runEngine({
      prompt: 'test',
      adapter,
      options: {
        humanMessageQueue: queue,
        tools: [],
        systemPrompt: '',
        model: 'test',
      },
    })
    expect((adapter.stream as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1)
    expect(result.finalText).toBe('结束')
  })

  it('end_turn 非空纯文本遇 humanMessageQueue 抢占时触发 onAssistantTextPreempted，且抢占后静默 end_turn 仍调用 assistantTextEndTurnHandler', async () => {
    const queue = new HumanMessageQueue()
    let turnIndex = 0
    const adapter: LLMAdapter = {
      stream: vi.fn(async function* () {
        turnIndex += 1
        if (turnIndex === 1) {
          queue.push('后台执行器状态事件')
          yield* chunksFromContent([{ type: 'text' as const, text: 'Turn1 纯文本回复草稿' }], 'end_turn', { inputTokens: 100, outputTokens: 50 })
          return
        }
        if (turnIndex === 2) {
          yield* chunksFromContent([], 'end_turn', { inputTokens: 100, outputTokens: 5 })
          return
        }
        yield* chunksFromContent([{ type: 'text' as const, text: '已处理提醒并结束' }], 'end_turn', { inputTokens: 100, outputTokens: 20 })
      }),
      updateConfig: () => {},
    } as unknown as LLMAdapter

    const onAssistantTextPreempted = vi.fn()
    const assistantTextEndTurnHandler = vi.fn()
      .mockResolvedValueOnce({ kind: 'inject' as const, text: '请确认草稿是否发送' })
      .mockResolvedValue({ kind: 'complete' as const })
    const injections: string[] = []

    const result = await runEngine({
      prompt: 'test',
      adapter,
      options: {
        humanMessageQueue: queue,
        suppressForcedSummary: () => true,
        onAssistantTextPreempted,
        assistantTextEndTurnHandler,
        onSystemInjection: (event) => injections.push(event.type),
        tools: [],
        systemPrompt: '',
        model: 'test',
      },
    })

    expect(onAssistantTextPreempted).toHaveBeenCalledTimes(1)
    expect(onAssistantTextPreempted).toHaveBeenCalledWith({ assistantText: 'Turn1 纯文本回复草稿', turnNumber: 1 })
    expect(assistantTextEndTurnHandler).toHaveBeenCalledTimes(2)
    expect(assistantTextEndTurnHandler).toHaveBeenNthCalledWith(1, { assistantText: '', turnNumber: 2 })
    expect(assistantTextEndTurnHandler).toHaveBeenNthCalledWith(2, { assistantText: '已处理提醒并结束', turnNumber: 3 })
    expect(injections).toEqual(['supplement', 'assistant_text_end_turn'])
    expect(result.outcome).toBe('completed')
    expect(result.totalTurns).toBe(3)
  })

  it('未触发抢占的普通静默 end_turn（suppressForcedSummary=true）不调用 assistantTextEndTurnHandler', async () => {
    const queue = new HumanMessageQueue()
    const adapter = makeAdapter([{ text: '', stopReason: 'end_turn' }])
    const assistantTextEndTurnHandler = vi.fn(async () => ({ kind: 'inject' as const, text: '不应注入' }))

    const result = await runEngine({
      prompt: 'test',
      adapter,
      options: {
        humanMessageQueue: queue,
        suppressForcedSummary: () => true,
        assistantTextEndTurnHandler,
        tools: [],
        systemPrompt: '',
        model: 'test',
      },
    })

    expect(assistantTextEndTurnHandler).not.toHaveBeenCalled()
    expect(result.totalTurns).toBe(1)
  })
})
