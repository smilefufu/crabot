import { isContextWindowError } from './retry-utils.js'
import { assertExecutionProtection, createExecutionProtectionCheck, ExecutionProtectionError } from './execution-protection.js'
import type { LLMAdapter } from './llm-adapter'
import { callNonStreaming } from './llm-adapter'
import type {
  ContentBlock,
  EngineMessage,
  EngineLlmResponseEvent,
  EngineOptions,
  EngineResult,
  EngineTurnEvent,
  RawReasoningBlock,
  ToolDefinition,
  ToolUseBlock,
} from './types'
import {
  createUserMessage,
  createAssistantMessage,
  createBatchToolResultMessage,
} from './types'
import { CompactionFailedError, ContextManager, type CompactionRetryOptions } from './context-manager'
import { partitionToolCalls } from './tool-framework'
import { checkToolPermission } from './permission-checker'
import { executeToolBatches, SendMessageGuard, type HookConfig, type ToolResultEntry } from './tool-orchestration'
import { compressToolResultImages, pruneOldImages } from './image-utils'
import { formatError } from './error-utils'
import type { HookInput } from '../hooks/types'
import { executeHooks } from '../hooks/hook-executor'
import * as fs from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { isLlmRequestFailure } from './llm-adapter-types.js'
import { randomUUID } from 'crypto'
import { getWorkspaceDir } from '../core/data-paths.js'
import { assertToolMessageIntegrity, completeToolUseMessages } from './tool-message-integrity.js'

// --- Public Interface ---

export interface RunEngineParams {
  readonly prompt: string | import('./types').ContentBlock[]
  readonly adapter: LLMAdapter
  readonly options: EngineOptions
  /** 从已有消息历史恢复，跳过初始 createUserMessage(prompt)。用于 waiting→executing 续跑。 */
  readonly initialMessages?: EngineMessage[]
}

const DEFAULT_MAX_TURNS = 200
export const DEFAULT_MAX_CONTEXT_TOKENS = 200_000

// 推理类模型偶尔以 end_turn 结束但只发 reasoning 不发 text。注入追问让其重说，
// 超过上限仍空就老实返回空 finalText——绝不让另一个 LLM 替它编。
const MAX_SILENT_END_TURN_RETRIES = 3

// stop_reason='max_tokens' + text='' 走独立计数器：单纯加 prompt 会让 input 更大、
// reasoning 烧得更多，必须先压缩再重跑。
const MAX_MAX_TOKENS_COMPACT_RETRIES = 2

// 规则细节由 agent 自己的 system prompt 维护（assembleAgentPrompt 的 end_turn
// self-check + 收尾责任段），这里只做 engine 层的机制兜底钩子——告诉模型违反了
// 哪条规则、要求重新汇报。把规则写两份会产生维护漂移。
// 注：caller 可传 suppressForcedSummary 跳过此机制（已发 info 消息 / 有 goal / scheduled 任务时）。
const FORCED_SUMMARY_PROMPT =
  '你刚才以 end_turn 结束但还没有向人类发送任何内容。\n' +
  '如果本次任务有需要告知的结果或进度，请调用 send_message 工具发出后再 end_turn。'

// --- Core Loop ---

export async function runEngine(params: RunEngineParams): Promise<EngineResult> {
  const { prompt, initialMessages } = params
  let { adapter, options } = params
  options = { ...options, assertExecutionProtectionReady: createExecutionProtectionCheck(options.assertExecutionProtectionReady) }
  let appliedConfigGeneration = options.initialConfigGeneration ?? options.configGeneration?.()
  const reloadConfig = options.onConfigChanged
  const onConfigChanged = reloadConfig ? async () => {
    const nextGeneration = options.configGeneration?.()
    const update = await reloadConfig()
    if (nextGeneration !== undefined) appliedConfigGeneration = nextGeneration
    if (update) {
      if ((update.adapter && update.adapter !== adapter)
        || (update.model !== undefined && update.model !== options.model)) {
        contextManager.resetTokenEstimate()
        lastObservedContextTokens = undefined
      }
      // 重试接纳的模型配置属于本次执行，后续工具轮次不能回到起点的旧快照。
      if (update.adapter) adapter = update.adapter
      options = {
        ...options,
        ...(update.model !== undefined ? { model: update.model } : {}),
        ...('maxTokens' in update ? { maxTokens: update.maxTokens } : {}),
        ...('thinking' in update ? { thinking: update.thinking } : {}),
      }
    }
    return update
  } : undefined
  const sendMessageGuard = new SendMessageGuard()
  const maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS
  const abortSignal = options.abortSignal

  const messages: EngineMessage[] = initialMessages ? [...initialMessages] : [createUserMessage(prompt)]
  assertToolMessageIntegrity(messages)
  const completedTools = new Map<string, ToolResultEntry>()
  const startedTools = new Set<string>()
  const closeToolCalls = (): void => {
    const completed = completeToolUseMessages(messages, block => completedTools.get(block.id) ?? {
      tool_use_id: block.id, is_error: true,
      content: startedTools.has(block.id)
        ? '[interrupted/unknown: tool execution started but no result is available; side effects are unknown. Do not automatically replay this call.]'
        : '[cancelled: tool was not executed.]',
    })
    messages.splice(0, messages.length, ...completed)
    completedTools.clear()
    startedTools.clear()
  }
  const contextManager = new ContextManager({
    assertExecutionProtectionReady: options.assertExecutionProtectionReady,
    maxContextTokens: options.contextWindowTokens ?? DEFAULT_MAX_CONTEXT_TOKENS,
  })

  // compaction 真实 usage 触发（spec 2026-07-21 改动 3）：
  // 每轮 LLM 响应后用 response.usage 算出全量 prompt 大小并记录当时的消息数；
  // usage 缺失 / compaction 后观测失效时回退估算路径（含 system prompt + tools）。
  let lastObservedContextTokens: number | undefined = undefined
  let messageCountAtObservation = 0

  // 外部 observer（progress digest 等）通过 messagesRef 只读访问当前 messages。
  // 每轮 onTurn 之前以及主循环开头各刷新一次 —— 足以让定时 flush（≥秒级间隔）
  // 看到最近一轮的对话快照，主 loop 自身零开销（仅 slice）。
  const messagesRef = options.messagesRef
  const refreshMessagesRef = (): void => {
    if (messagesRef) {
      messagesRef.current = messages.slice()
    }
  }
  const fireOnTurn = (event: EngineTurnEvent): void => {
    closeToolCalls()
    refreshMessagesRef()
    options.onTurn?.(event)
  }
  const fireOnLlmResponse = (event: EngineLlmResponseEvent): void => {
    try {
      options.onLlmResponse?.(event)
    } catch {
      console.warn('[engine] LLM response observer failed')
    }
  }

  let totalTurns = 0
  let finalText = ''
  let silentEndTurnCount = 0
  let maxTokensCompactRetryCount = 0
  let preemptedAssistantText = false
  // 由上一轮追问设置、下一轮 onTurn 消费一次后清零。
  let pendingForcedSummaryAttempt: number | undefined = undefined

  // skipReflection 判定信号（spec 2026-06-03 §7.2.1）：
  // - tool_call_count: 每 turn 处理后累加 toolUseBlocks.length
  // - wrote_memory_or_scene: worker 调用过 store_memory 或 set_scene_profile 任一即置 true
  let toolCallCount = 0
  let wroteMemoryOrScene = false
  const REFLECTION_TRIGGER_TOOLS = new Set(['store_memory', 'set_scene_profile'])

  // 早退工具：调用后 engine 立刻退出 loop
  let exitToolCall: { name: string; input: Record<string, unknown> } | undefined = undefined

  const emitRetryProgress = options.onLiveProgress
    ? (event: import('./llm-adapter-types').LLMRetryEvent): void => {
        options.onLiveProgress!({
          type: 'llm_retry',
          retryMode: event.retryMode,
          elapsedMs: event.elapsedMs,
          delayMs: event.delayMs,
          turn: totalTurns + 1,
          attempt: event.attempt,
          maxAttempts: event.maxAttempts,
          source: event.source,
          error: formatError(event.error),
        })
      }
    : undefined
  const compactionRetry = (): CompactionRetryOptions => ({
    ...(options.configChangedSignal ? { configChangedSignal: options.configChangedSignal } : {}),
    ...(options.subscribeConfigChanged ? { subscribeConfigChanged: options.subscribeConfigChanged } : {}),
    ...(options.configGeneration ? { configGeneration: options.configGeneration } : {}),
    ...(appliedConfigGeneration !== undefined ? { initialConfigGeneration: appliedConfigGeneration } : {}),
    ...(onConfigChanged ? { onConfigChanged } : {}),
    ...(emitRetryProgress ? { onRetry: emitRetryProgress } : {}),
  })

  const finishResult = (outcome: EngineResult['outcome'], error?: string): EngineResult => {
    closeToolCalls()
    refreshMessagesRef()
    return buildResult(outcome, finalText, totalTurns, contextManager, messages, exitToolCall, toolCallCount, wroteMemoryOrScene, error)
  }
  const finishTask = (): EngineResult => finishResult('completed')

  const workingDirectory = getWorkspaceDir()
  const hooks: HookConfig | undefined = options.hookRegistry ? {
    registry: options.hookRegistry,
    context: {
      assertExecutionProtectionReady: options.assertExecutionProtectionReady,
      workingDirectory,
      adapter,
      model: options.model,
      lspManager: options.lspManager,
      senderIsMaster: options.senderIsMaster,
      resolvedPermissions: options.resolvedPermissions,
      requestCliAuthorization: options.requestCliAuthorization,
      ...(options.getResolvedPermissions ? { getResolvedPermissions: options.getResolvedPermissions } : {}),
      contentReviewer: options.contentReviewer,
      sessionType: options.sessionType,
    },
  } : undefined

  try {
    for (let turn = 0; turn < maxTurns; turn++) {
      assertToolMessageIntegrity(messages)
      // Check abort before starting a turn
      if (abortSignal?.aborted) {
        return finishResult('aborted')
      }

      // Check if context compaction is needed
      // disableCompaction=true 时整体 bypass（subagent 路径）；详见 EngineOptions 注释。
      // systemPrompt/tools 在 shouldCompact 之前解析——usage 缺失的估算路径要计入两者。
      try {
        if (options.assertExecutionProtectionReady) await assertExecutionProtection(options.assertExecutionProtectionReady)
        if (options.prepareTools) await options.prepareTools()
      }
      catch (error) {
        if (error instanceof ExecutionProtectionError) throw error
        return { ...finishResult('failed', error instanceof Error ? error.message : String(error)), contextRecoveryRequired: true }
      }
      const currentSystemPrompt = typeof options.systemPrompt === 'function'
        ? (options.systemPrompt as () => string)()
        : options.systemPrompt
      const currentTools = typeof options.tools === 'function'
        ? (options.tools as () => ReadonlyArray<import('./types').ToolDefinition>)()
        : options.tools
      if (!options.disableCompaction && contextManager.shouldCompact(messages, {
        lastObservedContextTokens,
        messageCountAtObservation,
        systemPrompt: currentSystemPrompt,
        tools: currentTools,
      })) {
        const compaction = await compactInPlace(
          messages,
          contextManager,
          adapter,
          options,
          // 至少应用一批；后续 hardCap 判断沿用真实 usage 校准，不能退回偏低的裸估算。
          { systemPrompt: currentSystemPrompt, tools: currentTools, force: true },
          abortSignal,
          compactionRetry(),
        )
        if (compaction.batchesApplied > 0) {
          lastObservedContextTokens = undefined
          refreshMessagesRef()
        }
        if (!compaction.ok) {
          // 压缩是唯一的下压手段（engine 无 provider 溢出恢复路径）。压不下去还继续跑，
          // 只会每轮再烧一次注定失败的摘要调用、最终撞窗口——直接以可诊断的原因收尾。
          if (compaction.aborted) {
            return finishResult('aborted')
          }
          return { ...finishResult('failed', `上下文压缩失败：${compaction.failedReason}`), contextRecoveryRequired: true }
        }
      }

      // Call LLM (non-streaming by default; streaming infra preserved for rollback
      // via adapters that opt out of `complete()`).
      let response: import('./llm-adapter').LLMCallResponse
      // 快照本轮实际使用的 systemPrompt/tools 给 fork observer（见 EngineMessagesRef 注释）
      if (messagesRef) {
        messagesRef.systemPrompt = currentSystemPrompt
        messagesRef.tools = currentTools
      }
      refreshMessagesRef()
      const beforeLlmCall = options.onBeforeLlmCall?.(currentTools)
      if (beforeLlmCall) await beforeLlmCall
      // 与返回 usage 配对，不能把随后追加的 assistant/tool 消息算进本次请求。
      let requestEstimatedTokens = contextManager.estimateStaticPromptTokens(currentSystemPrompt, currentTools)
        + contextManager.estimateTotalTokens(messages)
      const llmStartedAtMs = Date.now()
      let llmCallMs = 0
      try {
        assertToolMessageIntegrity(messages)
        response = await callNonStreaming(adapter, {
          assertExecutionProtectionReady: options.assertExecutionProtectionReady,
          messages,
          createTextConsumer: options.createTextConsumer,
          systemPrompt: currentSystemPrompt,
          tools: [...currentTools],
          model: options.model,
          maxTokens: options.maxTokens,
          thinking: options.thinking,
          priority: options.llmPriority ?? 'high',
          signal: abortSignal,
          configChangedSignal: options.configChangedSignal,
          subscribeConfigChanged: options.subscribeConfigChanged,
          configGeneration: options.configGeneration,
          initialConfigGeneration: appliedConfigGeneration,
          onConfigChanged,
          onRequestLifecycle: options.onRequestLifecycle ? (event) => options.onRequestLifecycle!(event, 'inference') : undefined,
          beforeAttempt: async (requestAdapter, requestModel) => {
            assertToolMessageIntegrity(messages)
            if (!options.drainExternalInputs) return
            const beforeAdapter = adapter
            const beforeOptions = options
            const beforeGeneration = appliedConfigGeneration
            const protectedIds = new Set<string>()
            for (;;) {
              const drained = options.drainExternalInputs!()
              const inputs = Array.isArray(drained) ? drained : await drained
              if (inputs.length > 0) sendMessageGuard.reset()
              for (const text of inputs) {
                const message = createUserMessage(text)
                messages.push(message)
                protectedIds.add(message.id)
                try { options.onSystemInjection?.({ type: 'external_input', text, turnNumber: totalTurns, injectedAtMs: Date.now() }) }
                catch { console.warn('[engine] external input observer failed') }
              }
              refreshMessagesRef()
              if (options.disableCompaction || !contextManager.shouldCompact(messages, {
                lastObservedContextTokens, messageCountAtObservation, systemPrompt: currentSystemPrompt, tools: currentTools,
              })) break
              const activeAdapter = adapter !== beforeAdapter ? adapter : requestAdapter
              const activeModel = options !== beforeOptions ? options.model : requestModel
              const compacted = await compactInPlace(messages, contextManager, activeAdapter, { ...options, model: activeModel },
                { systemPrompt: currentSystemPrompt, tools: currentTools, force: true, protectedMessageIds: protectedIds }, abortSignal, compactionRetry())
              if (compacted.batchesApplied > 0) lastObservedContextTokens = undefined
              refreshMessagesRef()
              if (!compacted.ok) {
                if (compacted.aborted) throw new DOMException('Aborted', 'AbortError')
                throw new CompactionFailedError(`上下文压缩失败：${compacted.failedReason}`)
              }
            }
            requestEstimatedTokens = contextManager.estimateStaticPromptTokens(currentSystemPrompt, currentTools)
              + contextManager.estimateTotalTokens(messages)
            assertToolMessageIntegrity(messages)
            if (adapter !== beforeAdapter || options !== beforeOptions || appliedConfigGeneration !== beforeGeneration) {
              return {
                adapter,
                model: options.model,
                maxTokens: options.maxTokens,
                thinking: options.thinking,
                ...(appliedConfigGeneration !== undefined ? { appliedGeneration: appliedConfigGeneration } : {}),
              }
            }
          },
          onRetry: emitRetryProgress,
          onStreamDiagnostic: options.onStreamDiagnostic,
        })
        llmCallMs = Date.now() - llmStartedAtMs
      } catch (error) {
        if (error instanceof ExecutionProtectionError) throw error
        if (abortSignal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
          return finishResult('aborted')
        }
        if (error instanceof CompactionFailedError) {
          return { ...finishResult('failed', error.message), contextRecoveryRequired: true }
        }
        const nonEmptyInput = currentSystemPrompt.trim().length > 0 || messages.some((message) =>
          'content' in message && (typeof message.content === 'string' ? message.content.trim().length > 0 : message.content.length > 0))
        if (!options.disableCompaction && isContextWindowError(error, nonEmptyInput)) {
          const compacted = await compactInPlace(messages, contextManager, adapter, options,
            { systemPrompt: currentSystemPrompt, tools: currentTools, force: true }, abortSignal, compactionRetry())
          if (compacted.batchesApplied > 0) {
            lastObservedContextTokens = undefined
            refreshMessagesRef()
          }
          if (compacted.ok && compacted.batchesApplied > 0) {
            turn-- // 重试尚未成功的模型请求，不重跑此前工具、不消耗新 turn。
            continue
          }
          if (!compacted.ok && compacted.aborted) return finishResult('aborted')
          return { ...finishResult('failed',
            `上下文压缩失败：${compacted.ok ? '未取得压缩进展' : compacted.failedReason}`), contextRecoveryRequired: true }
        }
        console.error('[query-loop] request failed:', error)
        return { ...finishResult('failed', formatError(error)), ...(isLlmRequestFailure(error) ? { llmFailure: true } : {}) }
      }

      const processed = partitionResponseContent(response.content)
      totalTurns++
      const hasRemainingTurn = turn + 1 < maxTurns

      // Update usage tracking
      if (response.usage) {
        contextManager.updateFromUsage(response.usage)
        // 记录全量 prompt 大小供下一轮 shouldCompact 判定（spec 2026-07-21 改动 3）。
        // 此刻 messages 尚未 push 本轮 assistant 消息，长度正好是本次请求的 prompt 消息数。
        const observedTokens =
          response.usage.inputTokens +
          (response.usage.cacheReadTokens ?? 0) +
          (response.usage.cacheCreationTokens ?? 0)
        if (Number.isFinite(observedTokens) && observedTokens > 0) {
          contextManager.observeContextTokens(observedTokens, requestEstimatedTokens)
          lastObservedContextTokens = observedTokens
          messageCountAtObservation = messages.length
        }
      }

      // Build assistant message content blocks (preserves reasoning ordering: reasoning → text → tool_use)
      const contentBlocks = buildAssistantContent(processed.reasoningBlocks, processed.text, processed.toolUseBlocks)
      const stopReason = normalizeStopReason(response.stopReason)

      const assistantMessage = { ...createAssistantMessage(contentBlocks, stopReason, response.usage),
        ...(response.providerState ? { providerState: response.providerState } : {}),
      }
      messages.push(assistantMessage)

      // skipReflection 信号累加（spec 2026-06-03 §7.2.1）
      toolCallCount += processed.toolUseBlocks.length
      if (!wroteMemoryOrScene) {
        for (const block of processed.toolUseBlocks) {
          if (REFLECTION_TRIGGER_TOOLS.has(block.name)) {
            wroteMemoryOrScene = true
            break
          }
        }
      }

      const forcedSummaryAttempt = pendingForcedSummaryAttempt
      pendingForcedSummaryAttempt = undefined

      finalText = processed.text

      const llmResponseEvent: EngineLlmResponseEvent = {
        responseId: randomUUID(),
        turnNumber: totalTurns,
        assistantText: processed.text,
        stopReason,
        toolCallsCount: processed.toolUseBlocks.length,
        llmCallMs,
        llmStartedAtMs,
        ...(forcedSummaryAttempt !== undefined ? { forcedSummaryAttempt } : {}),
        modelId: response.diagnostics?.modelId ?? options.model,
        ...(response.usage ? { usage: response.usage } : {}),
        ...(response.diagnostics ? { diagnostics: response.diagnostics } : {}),
      }
      fireOnLlmResponse(llmResponseEvent)
      // Validate IDs and existing order before executing any newly emitted call.
      completeToolUseMessages(messages)

      // Live progress: assistant text arrived (fires before tool execution).
      // 注意：emit 在 totalTurns++ 之后，turn 数与 onTurn.turnNumber 对齐。
      if (options.onLiveProgress && processed.text.length > 0) {
        options.onLiveProgress({
          type: 'turn_assistant',
          turn: totalTurns,
          text: processed.text,
        })
      }

      const toolCallIds = new Map(processed.toolUseBlocks.map(block => [block.id, randomUUID()]))
      const fireUnexecutedTurn = (): void => fireOnTurn(buildTurnEvent(llmResponseEvent, processed.toolUseBlocks.map(block => ({
        callId: toolCallIds.get(block.id)!, id: block.id, name: block.name, input: block.input,
        output: '[cancelled: tool was not executed.]', isError: true,
      }))))
      if (processed.toolUseBlocks.length > 0 && stopReason !== 'tool_use') {
        fireUnexecutedTurn()
        return finishResult('failed', `LLM returned tool calls with incompatible stopReason: ${stopReason}`)
      }

      if (stopReason === null) {
        fireOnTurn(buildTurnEvent(llmResponseEvent, []))
        return finishResult('failed',
          'LLM stream missing terminal stopReason; task was not completed.')
      }

      if (stopReason !== 'tool_use') {
        // end_turn 收口前最后一次 supplement check：防止 LLM end_turn 与 finalize 落盘之间
        // 的微秒级窗口漏掉人类补充。补充消息自然取代 forced summary，继续下一轮响应。
        if (hasRemainingTurn && options.humanMessageQueue?.hasPending) {
          if (stopReason === 'end_turn' && processed.text.trim().length > 0) {
            preemptedAssistantText = true
            options.onAssistantTextPreempted?.({
              assistantText: processed.text,
              turnNumber: totalTurns,
            })
          }
          const supplements = options.humanMessageQueue.drainPending()
          if (supplements.length > 0) sendMessageGuard.reset()
          for (const content of supplements) {
            messages.push(createUserMessage(content))
            options.onSystemInjection?.({
              type: 'supplement',
              text: typeof content === 'string' ? content : '[ContentBlock[] supplement]',
              turnNumber: totalTurns,
              injectedAtMs: Date.now(),
            })
          }
          continue
        }

        // --- Stop hook ---
        if (hooks) {
          const stopInput: HookInput = { event: 'Stop', workingDirectory }
          const matching = hooks.registry.getMatching('Stop', stopInput)
          if (matching.length > 0) {
            const stopResult = await executeHooks(matching, stopInput, hooks.context)
            if (stopResult.action === 'block' && stopResult.message) {
              messages.push(createUserMessage(stopResult.message))
              options.onSystemInjection?.({
                type: 'stop_hook',
                text: stopResult.message,
                turnNumber: totalTurns,
                injectedAtMs: Date.now(),
              })
              continue
            }
          }
        }

        const isSilentText = processed.text.trim().length === 0

        // max_tokens + text='' 单独走 compact-retry 路径。单纯加 FORCED_SUMMARY_PROMPT
        // 反而让 input 更大；正确做法是丢掉空回复 + 压缩 + 重跑。
        // 压缩无视 shouldCompact 阈值——max_tokens 已是 context 打满的硬信号，
        // 保留这条无视阈值的兜底路径（spec 2026-07-21 改动 3 语义不变量）。
        if (isSilentText && stopReason === 'max_tokens') {
          // disableCompaction（subagent）路径：没有 compact 这条退路，直接以空 finalText 收尾。
          // 父 agent 通过 outcome + totalTurns + 空 output 判断要不要拆任务 / 上调 budget。
          if (!options.disableCompaction && maxTokensCompactRetryCount < MAX_MAX_TOKENS_COMPACT_RETRIES) {
            maxTokensCompactRetryCount++
            fireOnTurn(buildTurnEvent(llmResponseEvent, []))
            messages.pop()
            const compaction = await compactInPlace(
              messages,
              contextManager,
              adapter,
              options,
              { systemPrompt: currentSystemPrompt, tools: currentTools, force: true },
              abortSignal,
              compactionRetry(),
            )
            if (compaction.batchesApplied > 0) {
              lastObservedContextTokens = undefined
              refreshMessagesRef()
            }
            if (!compaction.ok) {
              // max_tokens 已是 context 打满的硬信号，压缩又没压成 —— 再 continue 只是
              // 拿同样超大的 input 重跑一次。诚实收尾，不把"没压成"当成配额耗尽。
              if (compaction.aborted) {
                return finishResult('aborted')
              }
              return { ...finishResult('failed',
                `上下文超限：上下文压缩失败：${compaction.failedReason}`), contextRecoveryRequired: true }
            }
            continue
          }
          // 配额耗尽（或 subagent 禁用了 compact）：input 已被压过两次仍 max_tokens，
          // 再走 forced-summary 会让 input 更大；此时只能诚实返回空 finalText。
          return finishTask()
        }

        // 真静默 end_turn：早 return 路径不 fire onTurn，这里先补 fire 让 trace 看到这一轮。
        // 但 caller 可通过 suppressForcedSummary 回调表达"silent end_turn 是正常完成态"——
        // 用于新 unified loop（交付走 send_message 工具、不写 finalText）。
        if (isSilentText && options.suppressForcedSummary?.() === true) {
          fireOnTurn(buildTurnEvent(llmResponseEvent, []))
          if (options.endTurnGate) {
            const gateResult = await options.endTurnGate()
            if (typeof gateResult === 'string') {
              messages.push(createUserMessage(gateResult))
              options.onSystemInjection?.({
                type: 'forced_summary',
                text: gateResult,
                turnNumber: totalTurns,
                injectedAtMs: Date.now(),
              })
              continue
            }
            if (gateResult?.kind === 'fail') {
              return finishResult('failed', gateResult.reason)
            }
          }
          if (preemptedAssistantText && options.assistantTextEndTurnHandler) {
            const wasPreempted = preemptedAssistantText
            preemptedAssistantText = false
            const assistantTextResult = await options.assistantTextEndTurnHandler({
              assistantText: processed.text,
              turnNumber: totalTurns,
              preempted: wasPreempted,
            })
            if (assistantTextResult.kind === 'inject') {
              messages.push(createUserMessage(assistantTextResult.text))
              options.onSystemInjection?.({
                type: 'assistant_text_end_turn',
                text: assistantTextResult.text,
                turnNumber: totalTurns,
                injectedAtMs: Date.now(),
              })
              continue
            }
          }
          return finishTask()
        }
        if (isSilentText && silentEndTurnCount < MAX_SILENT_END_TURN_RETRIES) {
          silentEndTurnCount++
          fireOnTurn(buildTurnEvent(llmResponseEvent, []))
          messages.push(createUserMessage(FORCED_SUMMARY_PROMPT))
          options.onSystemInjection?.({
            type: 'forced_summary',
            text: FORCED_SUMMARY_PROMPT,
            turnNumber: totalTurns,
            injectedAtMs: Date.now(),
          })
          pendingForcedSummaryAttempt = silentEndTurnCount
          continue
        }

        // 有文字的 end_turn / forced_summary 次数耗尽的静默 end_turn：同样属于"早 return 路径"，
        // 补 fire 让 trace 看到这一轮（同 suppressForcedSummary 路径的处理逻辑）。
        fireOnTurn(buildTurnEvent(llmResponseEvent, []))
        if (options.endTurnGate) {
          const gateResult = await options.endTurnGate()
          if (typeof gateResult === 'string') {
            messages.push(createUserMessage(gateResult))
            options.onSystemInjection?.({
              type: 'forced_summary',
              text: gateResult,
              turnNumber: totalTurns,
              injectedAtMs: Date.now(),
            })
            continue
          }
          if (gateResult?.kind === 'fail') {
            return finishResult('failed', gateResult.reason)
          }
        }
        if (!isSilentText && stopReason === 'end_turn' && options.assistantTextEndTurnHandler) {
          const wasPreempted = preemptedAssistantText
          preemptedAssistantText = false
          const assistantTextResult = await options.assistantTextEndTurnHandler({
            assistantText: processed.text,
            turnNumber: totalTurns,
            ...(wasPreempted ? { preempted: true } : {}),
          })
          if (assistantTextResult.kind === 'inject') {
            messages.push(createUserMessage(assistantTextResult.text))
            options.onSystemInjection?.({
              type: 'assistant_text_end_turn',
              text: assistantTextResult.text,
              turnNumber: totalTurns,
              injectedAtMs: Date.now(),
            })
            continue
          }
          return finishTask()
        }
        return finishTask()
      }

      // ── Barrier check: wait for potential supplement before executing tools ──
      if (options.humanMessageQueue?.hasBarrier) {
        await options.humanMessageQueue.waitBarrier(abortSignal)

        // Check abort after waiting
        if (abortSignal?.aborted) {
          fireUnexecutedTurn()
          return finishResult('aborted')
        }

        // If supplement arrived during wait, cancel tools and inject
        if (options.humanMessageQueue.hasPending) {
          const cancelledResults = processed.toolUseBlocks.map(block => ({
            tool_use_id: block.id,
            content: '[操作已取消：收到用户实时纠偏，请根据新指示重新决策]',
            is_error: false,
          }))
          messages.push(createBatchToolResultMessage(cancelledResults))

          if (hasRemainingTurn) {
            const supplements = options.humanMessageQueue.drainPending()
            if (supplements.length > 0) sendMessageGuard.reset()
            for (const content of supplements) {
              messages.push(createUserMessage(content))
              options.onSystemInjection?.({
                type: 'supplement',
                text: typeof content === 'string' ? content : '[ContentBlock[] supplement]',
                turnNumber: totalTurns,
                injectedAtMs: Date.now(),
              })
            }
          }

          // Fire onTurn with cancelled tools for trace recording.
          // Cancelled tools never executed → omit per-tool timing entirely.
          fireOnTurn(buildTurnEvent(llmResponseEvent, processed.toolUseBlocks.map(b => ({
              callId: toolCallIds.get(b.id)!,
              id: b.id,
              name: b.name,
              input: b.input,
              output: '[cancelled by supplement]',
              isError: false,
            }))))

          continue  // Skip tool execution, go to next LLM turn
        }
        // else: barrier cleared without supplement → proceed normally
      }

      // turnZeroOnly 强制：在 turn 0 之后的轮次，turnZeroOnly 工具调用被拒绝
      const isAfterTurnZero = totalTurns > 1  // totalTurns=1 表示刚处理完 turn 0 响应
      if (isAfterTurnZero) {
        const violatingBlocks = processed.toolUseBlocks
          .filter(b => currentTools.find(t => t.name === b.name)?.turnZeroOnly === true)
        const violatingIds = new Set(violatingBlocks.map(b => b.id))
        const turnZeroViolationMessage = (name: string) =>
          `[Tool '${name}' is only callable on turn 0; the trigger message has already been processed. If you need to early-exit, you cannot do so anymore—proceed with the task normally.]`

        if (violatingBlocks.length > 0) {
          const violatingResults = processed.toolUseBlocks
          .map(b => ({
            tool_use_id: b.id,
            content: violatingIds.has(b.id)
              ? turnZeroViolationMessage(b.name)
              : '[skipped: turnZeroOnly violation in same turn]',
            is_error: violatingIds.has(b.id),
          }))

          // 本轮只要有 turnZeroOnly 违规，就跳过实际工具执行；但必须为所有
          // tool_use 补齐 tool_result，否则下一轮重放会触发 LLM API 400。
          messages.push(createBatchToolResultMessage(violatingResults))
          // fire onTurn for trace recording
          fireOnTurn(buildTurnEvent(llmResponseEvent, processed.toolUseBlocks.map(b => ({
              callId: toolCallIds.get(b.id)!,
              id: b.id,
              name: b.name,
              input: b.input,
              output: violatingResults.find(r => r.tool_use_id === b.id)?.content ?? '',
              isError: violatingResults.find(r => r.tool_use_id === b.id)?.is_error ?? false,
            }))))
          continue
        }
      }

      // exitsLoop 检测：先运行退出前只读校验，拒绝时保留本轮并继续原 loop。
      // 不调用 call，但仍 push 合成 tool_result，保证 finalMessages / checkpoint
      // 可被 LLM API 重放（assistant tool_use 不能悬空）。
      const exitBlocks = processed.toolUseBlocks.filter(b => {
        const def = currentTools.find(t => t.name === b.name)
        return def?.exitsLoop === true
      })
      const exitBlock = exitBlocks[0]
      if (exitBlock) {
        const validationErrors = new Map<string, string>()
        for (const block of exitBlocks) {
          const definition = currentTools.find(t => t.name === block.name)!
          const decision = await checkToolPermission(block.name, block.input as Record<string, unknown>, definition, options.permissionConfig)
          if (!decision.allowed) {
            validationErrors.set(block.id, decision.reason)
            continue
          }
          const validateExit = definition.validateExit
          if (!validateExit) continue
          try {
            const error = await validateExit(block.input as Record<string, unknown>, processed.toolUseBlocks.length)
            if (error !== undefined) validationErrors.set(block.id, error)
          } catch (error) {
            validationErrors.set(block.id, `Exit validation failed: ${error instanceof Error ? error.message : String(error)}`)
          }
          if (abortSignal?.aborted) break
        }
        const validationAborted = abortSignal?.aborted === true
        const exitToolResultById = new Map<string, { content: string; isError: boolean }>(processed.toolUseBlocks.map(b => {
          if (validationAborted) return [b.id, { content: '[aborted: exit validation cancelled]', isError: true }] as const
          if (validationErrors.size) return [b.id, {
            content: validationErrors.get(b.id) ?? '[skipped: exit validation failed in same turn]', isError: true,
          }] as const
          const def = currentTools.find(t => t.name === b.name)
          const content = def?.exitsLoop === true ? '[exit_tool]' : '[skipped: exitsLoop tool selected]'
          return [b.id, { content, isError: def?.exitsLoop !== true }] as const
        }))
        messages.push(createBatchToolResultMessage(processed.toolUseBlocks.map(b => {
          const r = exitToolResultById.get(b.id)
          return {
            tool_use_id: b.id,
            content: r?.content ?? '[skipped: exitsLoop tool selected]',
            is_error: r?.isError ?? false,
          }
        })))
        // Fire onTurn for trace recording after all same-turn tool_use blocks have results.
        fireOnTurn(buildTurnEvent(llmResponseEvent, processed.toolUseBlocks.map(b => {
            const r = exitToolResultById.get(b.id)
            return {
              callId: toolCallIds.get(b.id)!,
              id: b.id,
              name: b.name,
              input: b.input,
              output: r?.content ?? '[skipped: exitsLoop tool selected]',
              isError: r?.isError ?? false,
            }
          })))
        if (validationAborted) {
          return finishResult('aborted')
        }
        if (validationErrors.size) continue
        exitToolCall = { name: exitBlock.name, input: exitBlock.input as Record<string, unknown> }
        return finishTask()
      }

      // Execute tools
      const executionTools = options.prepareToolBatch ? await options.prepareToolBatch({
        assertExecutionProtectionReady: options.assertExecutionProtectionReady,
        systemPrompt: currentSystemPrompt, messages, tools: currentTools, calls: processed.toolUseBlocks,
        callIds: toolCallIds, adapter, model: options.model, thinking: options.thinking, signal: abortSignal,
        configChangedSignal: options.configChangedSignal, subscribeConfigChanged: options.subscribeConfigChanged,
        configGeneration: options.configGeneration, initialConfigGeneration: appliedConfigGeneration, onConfigChanged,
      }) : currentTools
      const batches = partitionToolCalls(processed.toolUseBlocks, executionTools)
      // Live progress: tools about to start
      if (options.onLiveProgress) {
        options.onLiveProgress({
          type: 'tools_start',
          tools: processed.toolUseBlocks.map(b => ({
            name: b.name,
            input_summary: summarizeToolInput(b.input),
          })),
        })
      }
      const toolResults = await executeToolBatches(batches, executionTools, {
        assertExecutionProtectionReady: options.assertExecutionProtectionReady,
        abortSignal,
        unavailableToolResult: options.unavailableToolResult,
        ...(options.timezone ? { timezone: options.timezone } : {}),
        ...(options.hasPendingExternalInputs ? { hasPendingExternalInput: options.hasPendingExternalInputs } : {}),
      }, options.permissionConfig, hooks, {
        responseId: llmResponseEvent.responseId,
        turnNumber: totalTurns,
        callIds: toolCallIds,
        onToolResult: result => completedTools.set(result.tool_use_id, result),
        onToolLifecycle: event => {
          if (event.type === 'tool_started') startedTools.add(event.toolUseId)
          options.onToolLifecycle?.(event)
        },
      }, sendMessageGuard)
      // Live progress: tools finished
      if (options.onLiveProgress) {
        options.onLiveProgress({
          type: 'tools_end',
          results: processed.toolUseBlocks.map((b, i) => ({
            name: b.name,
            input_summary: summarizeToolInput(b.input),
            is_error: toolResults[i]?.is_error ?? false,
          })),
        })
      }

      // Process images based on model capability
      let processedResults: typeof toolResults
      if (options.supportsVision) {
        // VLM: compress images (resize + JPEG) then pass through
        const imageReads = new Set(processed.toolUseBlocks.filter(block => block.name === 'fetch_image' || currentTools.find(tool => tool.name === block.name)?.traceMetadata?.computer_use_standard === true).map(block => block.id))
        processedResults = await Promise.all(toolResults.map(async result => imageReads.has(result.tool_use_id)
          ? result : (await compressToolResultImages([result]))[0]))
      } else {
        // LLM: save images to temp files, replace with text description
        processedResults = toolResults.map((r) => {
          if (!r.images?.length) return r

          const descriptions: string[] = [r.content]
          let isError = r.is_error
          for (const img of r.images) {
            try {
              const extension = ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' } as Record<string, string>)[img.media_type] ?? 'bin'
              const tempDir = tmpdir()
              fs.mkdirSync(tempDir, { recursive: true })
              const filePath = path.join(tempDir, `screenshot-${randomUUID()}.${extension}`)
              fs.writeFileSync(filePath, Buffer.from(img.data, 'base64'), { flag: 'wx', mode: 0o600 })
              descriptions.push(`[Image saved to ${filePath}] Use Bash tool to analyze with OCR if needed.`)
            } catch (error) {
              isError = true
              descriptions.push(`[Image could not be saved: ${formatError(error)}]`)
            }
          }
          return { ...r, is_error: isError, content: descriptions.join('\n'), images: undefined }
        })
      }

      // Add tool results as a single batched message
      messages.push(createBatchToolResultMessage(processedResults))

      // Fire onTurn only after tool_result is in messages. Checkpoint/resume and
      // progress observers treat onTurn as the clean turn boundary, so every
      // assistant tool_use must already have matching toolResults here.
      fireOnTurn(buildTurnEvent(llmResponseEvent, processed.toolUseBlocks.map((b, i) => {
          const r = toolResults[i]
          const tc: EngineTurnEvent['toolCalls'][number] = {
            callId: toolCallIds.get(b.id)!,
            id: b.id,
            name: b.name,
            input: b.input,
            ...(r?.traceMetadata !== undefined ? { traceMetadata: r.traceMetadata } : {}),
            output: r?.content ?? '',
            isError: r?.is_error ?? false,
            ...(r?.duration_ms !== undefined ? { durationMs: r.duration_ms } : {}),
            ...(r?.started_at_ms !== undefined ? { startedAtMs: r.started_at_ms } : {}),
          }
          return tc
        })))

      // ── Post-tool barrier check ──
      // 工具可能在执行中 setBarrier（如 send_message(intent='ask_human')）。
      // 若 barrier 已设，等待人类回复后再进入下一轮 LLM；
      // pending push 会自动 clearBarrier；wait 结束后 drain pending 注入为新 user message。
      //
      // 注意：这里不做 abort check——先让下方 drainPending 把 supplement 注入 messages，
      // 再由下一轮 LLM call（callNonStreaming）响应 abortSignal。
      // 这样即使 abort 和 supplement 同时到达，supplement 也不会被 abort 路径吞掉。
      // （pre-tool barrier check 因为需要取消工具执行，必须先 check abort；这里无此需要。）
      if (options.humanMessageQueue?.hasBarrier) {
        await options.humanMessageQueue.waitBarrier(abortSignal)
      }

      // Inject any pending human supplement messages.
      if (hasRemainingTurn && options.humanMessageQueue) {
        const supplements = options.humanMessageQueue.drainPending()
        if (supplements.length > 0) sendMessageGuard.reset()
        for (const content of supplements) {
          messages.push(createUserMessage(content))
          options.onSystemInjection?.({
            type: 'supplement',
            text: typeof content === 'string' ? content : '[ContentBlock[] supplement]',
            turnNumber: totalTurns,
            injectedAtMs: Date.now(),
          })
        }
      }

      // Prune old images — keep only the most recent N screenshots
      if (options.supportsVision) {
        pruneOldImages(messages)
      }
    }

    // Loop exhausted
    return finishResult('max_turns')
  } catch (error) {
    if (error instanceof ExecutionProtectionError) return { ...finishResult('failed', error.message), executionProtectionBlocked: true }
    throw error
  } finally {
    // Also close on thrown host/checkpoint errors, preserving their recovery path.
    closeToolCalls()
    refreshMessagesRef()
  }
}

// --- Helpers ---

type CompactionOutcome =
  | {
      readonly ok: true
      readonly batchesApplied: number
      readonly consumedMessages: number
    }
  | {
      readonly ok: false
      readonly aborted: boolean
      readonly failedReason: string
      readonly batchesApplied: number
      readonly consumedMessages: number
    }

async function compactInPlace(
  messages: EngineMessage[],
  contextManager: ContextManager,
  adapter: LLMAdapter,
  options: EngineOptions,
  request: {
    readonly systemPrompt: string
    readonly tools: ReadonlyArray<ToolDefinition>
    readonly force: boolean
    readonly protectedMessageIds?: ReadonlySet<string>
  },
  abortSignal?: AbortSignal,
  retry?: CompactionRetryOptions,
): Promise<CompactionOutcome> {
  const startedAtMs = Date.now()
  const beforeCount = messages.length
  options.onCompactionStart?.()
  let failedReason: string | undefined
  let batchesApplied = 0
  let consumedMessages = 0
  try {
    const fixedTokens = contextManager.estimateStaticPromptTokens(request.systemPrompt, request.tools)
    const assembly = options.prepareCompaction?.(messages, fixedTokens, adapter)
    const wrapAdapter = assembly?.wrapAdapter
    const onConfigChanged = retry?.onConfigChanged
      ? async () => {
          const update = await retry.onConfigChanged!()
          if (!update) return undefined
          return wrapAdapter && update.adapter
            ? { ...update, adapter: wrapAdapter(update.adapter) }
            : update
        }
      : undefined
    const compactionRetry: CompactionRetryOptions = {
      ...retry,
      ...(onConfigChanged ? { onConfigChanged } : {}),
    }
    const target = {
      kind: 'fit_hard_cap' as const,
      hardCapTokens: contextManager.getHardCapTokens(),
      ...(request.force ? { force: true } : {}),
    }
    const applyMessages = (batch: import('./context-manager').CompactionBatchApplication): void => {
      messages.length = 0
      messages.push(...batch.messages)
      batchesApplied = batch.batchNumber
      consumedMessages = batch.totalConsumedMessages
    }
    const result = assembly
      ? await contextManager.compactIncrementally({
        state: assembly.state,
        profile: { ...assembly.profile, onBatchApplied: async (batch) => {
          await assembly.profile.onBatchApplied?.(batch)
          applyMessages(batch)
        } },
        target, adapter: assembly.adapter ?? adapter, model: options.model,
        onRequestLifecycle: options.onRequestLifecycle ? (event) => options.onRequestLifecycle!(event, 'compaction') : undefined,
        ...compactionRetry,
        ...(abortSignal ? { signal: abortSignal } : {}),
      })
      : await contextManager.compactBuiltinMessages({
        messages, adapter, model: options.model, target,
        mainRequestFixedTokens: fixedTokens,
        protectedMessageIds: request.protectedMessageIds,
        onRequestLifecycle: options.onRequestLifecycle ? (event) => options.onRequestLifecycle!(event, 'compaction') : undefined,
        ...compactionRetry,
        ...(abortSignal ? { signal: abortSignal } : {}),
        onBatchApplied: applyMessages,
      })
    batchesApplied = result.batchesApplied
    consumedMessages = result.consumedMessages
    if (result.aborted) {
      failedReason = 'aborted'
      return { ok: false, aborted: true, failedReason, batchesApplied, consumedMessages }
    }
    if (result.failedReason !== undefined) {
      failedReason = result.failedReason
      return { ok: false, aborted: false, failedReason, batchesApplied, consumedMessages }
    }
    const finalMessages = options.onAfterCompaction
      ? options.onAfterCompaction(result.messages)
      : result.messages
    messages.length = 0
    messages.push(...finalMessages)
    return { ok: true, batchesApplied, consumedMessages }
  } catch (error) {
    if (error instanceof ExecutionProtectionError) {
      failedReason = error.message
      throw error
    }
    if (abortSignal?.aborted === true || (error instanceof Error && error.name === 'AbortError')) {
      failedReason = 'aborted'
      return { ok: false, aborted: true, failedReason, batchesApplied, consumedMessages }
    }
    console.error('[query-loop] context compaction failed:', error)
    failedReason = formatError(error)
    return { ok: false, aborted: false, failedReason, batchesApplied, consumedMessages }
  } finally {
    options.onCompactionEnd?.({
      beforeCount,
      afterCount: messages.length,
      batchesApplied,
      consumedMessages,
      durationMs: Date.now() - startedAtMs,
      ...(failedReason !== undefined ? { failedReason } : {}),
    })
  }
}

function buildTurnEvent(
  response: EngineLlmResponseEvent,
  toolCalls: EngineTurnEvent['toolCalls'],
): EngineTurnEvent {
  return {
    responseId: response.responseId,
    turnNumber: response.turnNumber,
    assistantText: response.assistantText,
    toolCalls,
    stopReason: response.stopReason,
    llmCallMs: response.llmCallMs,
    llmStartedAtMs: response.llmStartedAtMs,
    ...(response.forcedSummaryAttempt !== undefined ? { forcedSummaryAttempt: response.forcedSummaryAttempt } : {}),
    ...(response.usage ? { usage: response.usage } : {}),
    ...(response.diagnostics ? { diagnostics: response.diagnostics } : {}),
  }
}

function buildResult(
  outcome: EngineResult['outcome'],
  finalText: string,
  totalTurns: number,
  contextManager: ContextManager,
  messages: readonly EngineMessage[],
  exitToolCall: { name: string; input: Record<string, unknown> } | undefined,
  toolCallCount: number,
  wroteMemoryOrScene: boolean,
  error?: string
): EngineResult {
  const usage = contextManager.getCumulativeUsage()
  return {
    outcome,
    finalText,
    totalTurns,
    usage,
    // 浅拷贝防共享：runEngine 退出后 messages 不再被改，但 buildResult 直接持有引用会让
    // 未来的重构面临"我以为 EngineResult 是不可变的，结果上游 push 了一条消息"的隐患。
    finalMessages: [...messages],
    tool_call_count: toolCallCount,
    wrote_memory_or_scene: wroteMemoryOrScene,
    ...(exitToolCall !== undefined ? { exitToolCall } : {}),
    ...(error !== undefined ? { error } : {}),
  }
}

function buildAssistantContent(
  reasoningBlocks: ReadonlyArray<RawReasoningBlock>,
  text: string,
  toolUseBlocks: ReadonlyArray<ToolUseBlock>
): ContentBlock[] {
  const blocks: ContentBlock[] = []

  // Reasoning must precede text/tool_use so Codex replay keeps encrypted_content intact
  for (const block of reasoningBlocks) {
    blocks.push(block)
  }

  if (text.length > 0) {
    blocks.push({ type: 'text', text })
  }

  for (const block of toolUseBlocks) {
    blocks.push(block)
  }

  return blocks
}

function partitionResponseContent(content: ReadonlyArray<ContentBlock>): {
  readonly text: string
  readonly toolUseBlocks: ReadonlyArray<ToolUseBlock>
  readonly reasoningBlocks: ReadonlyArray<RawReasoningBlock>
} {
  const textParts: string[] = []
  const toolUseBlocks: ToolUseBlock[] = []
  const reasoningBlocks: RawReasoningBlock[] = []
  for (const block of content) {
    if (block.type === 'text') textParts.push(block.text)
    else if (block.type === 'tool_use') toolUseBlocks.push(block)
    else if (block.type === 'raw_reasoning') reasoningBlocks.push(block)
  }
  return { text: textParts.join(''), toolUseBlocks, reasoningBlocks }
}

function normalizeStopReason(
  raw: string | null
): 'end_turn' | 'tool_use' | 'max_tokens' | 'stop_sequence' | null {
  switch (raw) {
    case 'end_turn':
    case 'tool_use':
    case 'max_tokens':
    case 'stop_sequence':
      return raw
    default:
      return null
  }
}

/**
 * 把工具输入压缩成 200 字以内的人类可读摘要，用于 live snapshot。
 * Bash 优先取 command 第一行；其它工具走 JSON.stringify 截断。
 */
function summarizeToolInput(input: Record<string, unknown> | undefined): string {
  if (!input || typeof input !== 'object') return ''
  const cmd = (input as { command?: unknown }).command
  if (typeof cmd === 'string') {
    const firstLine = cmd.split('\n', 1)[0].trim()
    return firstLine.length > 200 ? firstLine.slice(0, 200) + '…' : firstLine
  }
  const file = (input as { file_path?: unknown }).file_path
  if (typeof file === 'string') return file.length > 200 ? file.slice(0, 200) + '…' : file
  try {
    const json = JSON.stringify(input)
    return json.length > 200 ? json.slice(0, 200) + '…' : json
  } catch {
    return ''
  }
}
