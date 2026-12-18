import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'

import { ManagerRegistry, type ManagerRegistryDeps } from '../../src/manager/registry.js'
import { ManagerSessionStore } from '../../src/manager/session-store.js'
import type { ManagerKey } from '../../src/manager/types.js'
import type { ChannelMessage } from '../../src/types.js'
import type { LedgerStore } from '../../src/workers/harness/ledger-store.js'
import type { WorkerHarness } from '../../src/workers/harness/harness.js'
import { defineTool, type LLMAdapter, type LLMStreamParams, type EngineMessage } from '../../src/engine/index.js'
import { mergeConsecutiveUserMessages } from '../../src/engine/llm-adapter-types.js'
import { assertToolMessageIntegrity } from '../../src/engine/tool-message-integrity.js'
import { chunksFromContent } from '../engine/helpers/mock-stream.js'

const ADMIN_CHAT_KEY = 'admin-web::admin-chat' as ManagerKey

function makeAdminWebMessage(text: string, id = `pm-${Math.random().toString(36).slice(2)}`): ChannelMessage {
  return {
    platform_message_id: id,
    session: { channel_id: 'admin-web', session_id: 'admin-chat', type: 'private' },
    sender: { platform_user_id: 'master-1', platform_display_name: 'Owner' },
    content: { type: 'text', text },
    features: { is_mention_crab: false },
    platform_timestamp: '2026-12-18T00:05:00.000Z',
  }
}

describe('system-tasks -> admin-chat context sync', () => {
  let dataDir: string
  let store: ManagerSessionStore

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(tmpdir(), 'sys-chat-sync-'))
    store = new ManagerSessionStore(path.join(dataDir, 'manager-sessions'))
  })

  afterEach(async () => {
    await fs.rm(dataDir, { recursive: true, force: true })
  })

  function createRegistry(deps: {
    readonly adapter: LLMAdapter
    readonly tools?: ReadonlyArray<ReturnType<typeof defineTool>>
  }): ManagerRegistry {
    const baseDeps: ManagerRegistryDeps = {
      store,
      policy: { keepRecent: 100, hardCapTokens: 1_000_000 },
      harness: { listWorkers: async () => [] } as unknown as WorkerHarness,
      ledger: { findWorker: async () => undefined } as unknown as LedgerStore,
      now: () => new Date(Date.parse('2026-12-18T00:00:00.000Z')),
      readCurrentWorkboard: async (key) => ({ manager_key: key, objectives: [], archive: [] }),
      managerKeyFor: (key) => key,
      toolFace: () => [...(deps.tools ?? [])],
      promptInputs: () => ({}),
      adapter: () => deps.adapter,
      model: () => 'test-model',
    }
    return new ManagerRegistry(baseDeps)
  }

  it('idempotently records system-tasks deliveries into admin-web::admin-chat without waking the LLM, and preserves role continuity for subsequent human replies', async () => {
    const calls: LLMStreamParams[] = []
    const scriptQueue: Array<{ text: string }> = [
      { text: '好的，我稍后查一下。' },
      { text: '明白，已确认前文关于 worktree 清理的询问。' },
    ]
    const adapter: LLMAdapter = {
      async *stream(params: LLMStreamParams) {
        const last = params.messages[params.messages.length - 1]
        if (typeof last?.content === 'string' && last.content.startsWith('[系统提醒] 你刚才直接输出了一段文字')) {
          yield* chunksFromContent([], 'end_turn', { inputTokens: 5, outputTokens: 1 })
          return
        }
        calls.push({ ...params, messages: [...params.messages] })
        const reply = scriptQueue.shift() ?? { text: '收到' }
        yield* chunksFromContent([{ type: 'text', text: reply.text }], 'end_turn', { inputTokens: 10, outputTokens: 5 })
      },
      updateConfig: () => {},
    }

    const registry = createRegistry({ adapter })
    try {
      // 1. Seed an existing admin-chat turn ending on an assistant message
      await registry.routeHumanMessages('admin-web', 'admin-chat', [makeAdminWebMessage('先打个招呼', 'pm-hi')])
      expect(calls).toHaveLength(1)

      // 2. System-tasks delivers a daily reflection / dirty-worktree inquiry without invoking LLM
      const reflectionQuestion = '每日反思汇总：发现 .worktree/old-branch 已闲置 52 小时且有 2 个未提交文件，是否要删除？'
      const firstInsert = await registry.recordAdminSystemTasksDelivery({
        messageId: 'sys-msg-1',
        sentAt: '2026-12-18T04:00:00.000Z',
        text: reflectionQuestion,
      })
      const duplicateInsert = await registry.recordAdminSystemTasksDelivery({
        messageId: 'sys-msg-1',
        sentAt: '2026-12-18T04:00:00.000Z',
        text: reflectionQuestion,
      })
      expect(firstInsert).toBe(true)
      expect(duplicateInsert).toBe(false)
      expect(calls).toHaveLength(1) // Must NOT wake LLM

      const stateAfterSync = await store.load(ADMIN_CHAT_KEY)
      const syncedFrames = stateAfterSync.recent.filter((msg) => msg.id === 'system-delivery:sys-msg-1')
      expect(syncedFrames).toHaveLength(1)
      expect(syncedFrames[0]!.role).toBe('user')
      expect(typeof syncedFrames[0]!.content).toBe('string')
      expect(syncedFrames[0]!.content).toContain('message_id=sys-msg-1')
      expect(syncedFrames[0]!.content).toContain(reflectionQuestion)

      // 3. Human replies "删掉吧" -> LLM sees system question + human reply merged cleanly with valid alternation
      await registry.routeHumanMessages('admin-web', 'admin-chat', [makeAdminWebMessage('删掉吧', 'pm-delete')])
      expect(calls).toHaveLength(2)

      const secondCallMessages = calls[1]!.messages
      expect(() => assertToolMessageIntegrity(secondCallMessages)).not.toThrow()
      const merged = mergeConsecutiveUserMessages(
        secondCallMessages.map((m) => ({
          role: m.role,
          content: 'toolResults' in m ? m.toolResults : m.content,
        })),
        (c) => (Array.isArray(c) ? c : [{ type: 'text', text: String(c) }]),
      )
      // Must have NO consecutive user messages anywhere, and the final user turn merges system inquiry + human reply
      for (let i = 1; i < merged.length; i += 1) {
        expect(merged[i - 1]!.role === 'user' && merged[i]!.role === 'user').toBe(false)
      }
      expect(merged.at(-1)?.role).toBe('user')
      expect(JSON.stringify(merged.at(-1)?.content)).toContain(reflectionQuestion)
      expect(JSON.stringify(merged.at(-1)?.content)).toContain('删掉吧')
    } finally {
      await registry.dispose()
    }
  })

  it('serializes on admin-chat mutex when an episode with tool_use/tool_result is in flight', async () => {
    let toolStartedResolve!: () => void
    const toolStarted = new Promise<void>((r) => { toolStartedResolve = r })
    let releaseToolResolve!: () => void
    const releaseTool = new Promise<void>((r) => { releaseToolResolve = r })

    const slowTool = defineTool({
      name: 'slow_probe',
      description: 'Slow tool for serialization test',
      inputSchema: { type: 'object', properties: {} },
      isReadOnly: true,
      call: async () => {
        toolStartedResolve()
        await releaseTool
        return { output: 'probe-done', isError: false }
      },
    })

    let turn = 0
    const adapter: LLMAdapter = {
      async *stream(params: LLMStreamParams) {
        const last = params.messages[params.messages.length - 1]
        if (typeof last?.content === 'string' && last.content.startsWith('[系统提醒] 你刚才直接输出了一段文字')) {
          yield* chunksFromContent([], 'end_turn', { inputTokens: 5, outputTokens: 1 })
          return
        }
        turn += 1
        if (turn === 1) {
          yield* chunksFromContent(
            [{ type: 'tool_use', id: 'tc-1', name: 'slow_probe', input: {} }],
            'tool_use',
            { inputTokens: 10, outputTokens: 5 },
          )
        } else {
          yield* chunksFromContent([{ type: 'text', text: '处理完毕' }], 'end_turn', { inputTokens: 10, outputTokens: 5 })
        }
      },
      updateConfig: () => {},
    }

    const registry = createRegistry({ adapter, tools: [slowTool] })
    try {
      const episodePromise = registry.routeHumanMessages('admin-web', 'admin-chat', [makeAdminWebMessage('查一下状态', 'pm-inflight')])
      await toolStarted

      // Concurrently deliver a system-tasks notification while episode is inside slow_probe
      let mirrorSettled = false
      const mirrorPromise = registry.recordAdminSystemTasksDelivery({
        messageId: 'sys-concurrent-1',
        sentAt: '2026-12-18T04:01:00.000Z',
        text: '后台反思完成：有一项记忆规则待确认。',
      }).then((res) => {
        mirrorSettled = true
        return res
      })

      // Give microtasks a tick — mirrorPromise must still wait for the active episode mutex!
      await new Promise((r) => setTimeout(r, 30))
      expect(mirrorSettled).toBe(false)

      releaseToolResolve()
      await episodePromise
      expect(await mirrorPromise).toBe(true)

      const finalState = await store.load(ADMIN_CHAT_KEY)
      expect(() => assertToolMessageIntegrity(finalState.recent as EngineMessage[])).not.toThrow()

      // Verify tool_use -> tool_result pairing stays intact and system-delivery appends cleanly at the tail after episode finishes
      const roles = finalState.recent.map((m) => ('toolResults' in m ? 'tool_result' : m.role))
      const toolIdx = roles.indexOf('tool_result')
      expect(toolIdx).toBeGreaterThan(0)
      expect(roles[toolIdx - 1]).toBe('assistant')
      expect(roles[toolIdx + 1]).toBe('assistant')
      expect(roles.at(-1)).toBe('user')
      expect(finalState.recent.at(-1)?.id).toBe('system-delivery:sys-concurrent-1')
    } finally {
      await registry.dispose()
    }
  })
})
