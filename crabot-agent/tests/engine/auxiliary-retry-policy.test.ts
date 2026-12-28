import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LLMAdapter } from '../../src/engine/llm-adapter-types.js'
import { createUserMessage, type EngineMessagesRef } from '../../src/engine/types.js'
import { ProgressDigest } from '../../src/engine/progress-digest.js'
import { reflectStructuredOutcome } from '../../src/orchestration/structured-outcome-reflector.js'
import { createCostEffectiveBgShellJudge } from '../../src/engine/bg-entities/bg-shell-governance.js'
import { createProjectDocSummarizer } from '../../src/manager/project-doc-summarizer.js'
import { runPromptHook } from '../../src/hooks/prompt-hook.js'
import { reviewCliContent } from '../../src/agent/cli-content-reviewer.js'
import { createGetTaskProgressTool, type GetTaskProgressToolDeps } from '../../src/agent/get-task-details-tool.js'
import type { ResolvedPermissions } from '../../src/types.js'

function makeFailingResetAdapter() {
  let attempts = 0
  const adapter: LLMAdapter = {
    async *stream() {
      attempts++
      yield* []
      throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
    },
    updateConfig() {},
  }
  return { adapter, getAttempts: () => attempts }
}

const dummyPerms: ResolvedPermissions = {
  tool_access: {
    memory: false, messaging: true, task: true,
    mcp_skill: false, file_io: false, browser: false,
    shell: false, remote_exec: false, desktop: false,
  },
  cli_access: {
    provider: 'none', agent: 'none', mcp: 'none', skill: 'none',
    schedule: 'none', channel: 'none', friend: 'none',
    permission: 'none', config: 'none', undo: 'none',
  },
  storage: null,
  memory_scopes: [],
}

describe('Auxiliary single-shot callers disable connection_recovery and cap retries at 1', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('caps all 7 auxiliary callNonStreaming callers at 2 total attempts on ECONNRESET', async () => {
    vi.useFakeTimers()

    // 1. ProgressDigest
    {
      const { adapter, getAttempts } = makeFailingResetAdapter()
      const onTraceEnd = vi.fn()
      const messagesRef: EngineMessagesRef = {
        current: [createUserMessage('working')],
        systemPrompt: 'sys',
        tools: [],
      }
      const digest = new ProgressDigest(
        { isMasterPrivate: true, onTraceStart: () => 'span-1', onTraceEnd },
        { sendToUser: vi.fn(), adapter, modelId: 'm1', messagesRef },
      )
      digest.flushNow('overdue')
      await vi.runAllTimersAsync()
      expect(getAttempts()).toBe(2)
      expect(onTraceEnd).toHaveBeenCalledWith('span-1', 'failed', expect.objectContaining({ error: expect.stringContaining('ECONNRESET') }))
      digest.dispose()
    }

    // 2. reflectStructuredOutcome
    {
      const { adapter, getAttempts } = makeFailingResetAdapter()
      const p = reflectStructuredOutcome({
        messages: [createUserMessage('task')],
        adapter,
        model: 'm1',
        lastAssistantText: 'done',
        maxRetries: 0,
      }).catch((err) => err)
      await vi.runAllTimersAsync()
      const caught = await p
      expect(getAttempts()).toBe(2)
      expect((caught as Error).message).toContain('ECONNRESET')
    }

    // 3. createCostEffectiveBgShellJudge
    {
      const { adapter, getAttempts } = makeFailingResetAdapter()
      const judge = createCostEffectiveBgShellJudge(() => ({ adapter, model: 'm1' }))
      const p = judge({
        command: 'pnpm test',
        logTail: 'running',
        elapsedSeconds: 180,
      }).catch((err) => err)
      await vi.runAllTimersAsync()
      const caught = await p
      expect(getAttempts()).toBe(2)
      expect((caught as Error).message).toContain('ECONNRESET')
    }

    // 4. createProjectDocSummarizer
    {
      const { adapter, getAttempts } = makeFailingResetAdapter()
      const summarizer = createProjectDocSummarizer({ adapter: () => adapter, model: 'm1' })
      const p = summarizer.summarize({ path: 'README.md', digest: 'd1', text: 'hello' }).catch((err) => err)
      await vi.runAllTimersAsync()
      const caught = await p
      expect(getAttempts()).toBe(2)
      expect((caught as Error).message).toContain('ECONNRESET')
    }

    // 5. runPromptHook
    {
      const { adapter, getAttempts } = makeFailingResetAdapter()
      const p = runPromptHook({
        prompt: 'Check: $INPUT',
        input: { event: 'Stop', workingDirectory: '/tmp' },
        adapter,
        model: 'm1',
      }).catch((err) => err)
      await vi.runAllTimersAsync()
      const caught = await p
      expect(getAttempts()).toBe(2)
      expect((caught as Error).message).toContain('ECONNRESET')
    }

    // 6. reviewCliContent (fail-closed deny after 2 attempts)
    {
      const { adapter, getAttempts } = makeFailingResetAdapter()
      const p = reviewCliContent({
        effectivePermissions: dummyPerms,
        commandText: 'crabot schedule add --title t',
        adapter,
        modelId: 'm1',
      })
      await vi.runAllTimersAsync()
      const res = await p
      expect(getAttempts()).toBe(2)
      expect(res.verdict).toBe('deny')
    }

    // 7. get_task_progress digest compression (falls back to truncated output after 2 attempts)
    {
      const { adapter, getAttempts } = makeFailingResetAdapter()
      const tool = createGetTaskProgressTool({
        getAdminPort: async () => 19001,
        moduleId: 'agent-test',
        rpcClient: {
          call: async () => ({
            task: {
              id: 'task-1',
              title: 'big task',
              status: 'completed',
              created_at: '2026-12-28T00:00:00Z',
              updated_at: '2026-12-28T00:10:00Z',
              messages: Array.from({ length: 80 }, (_, idx) => ({
                role: 'human',
                timestamp: '2026-12-28T00:01:00Z',
                content: `message ${idx} ` + 'x'.repeat(250),
              })),
            },
          }),
        } as unknown as GetTaskProgressToolDeps['rpcClient'],
        traceStore: {
          whenIndexed: async () => undefined,
          getTraceTree: () => ({ tree: { fronts: [], workers: [], subagents: [] } }),
          getFullTrace: async () => null,
        } as unknown as GetTaskProgressToolDeps['traceStore'],
        digestAdapter: adapter,
        digestModelId: 'm1',
      })
      const p = tool.call({ task_id: 'task-1' }, {})
      await vi.runAllTimersAsync()
      const res = await p
      expect(getAttempts()).toBe(2)
      expect(res.isError).toBe(false)
      expect(res.output).toContain('[压缩失败：')
    }
  })
})
