import { isDeepStrictEqual } from 'node:util'
import type { EngineToolLifecycleEvent, ToolDefinition, ToolCallContext, ToolPermissionConfig, ToolTraceMetadata, ToolCallResult } from './types'
import { findTool, type ToolBatch } from './tool-framework'
import { checkToolPermission } from './permission-checker'
import type { HookExecutorContext } from '../hooks/types'
import type { HookRegistry } from '../hooks/hook-registry'
import { executeHooks } from '../hooks/hook-executor'
import { stampToolResult, resolveTimezone } from '../utils/time'
import { capWithMarker } from './byte-cap'
import { assertExecutionProtection, createExecutionProtectionCheck, ExecutionProtectionError } from './execution-protection.js'

export interface ToolResultEntry {
  readonly tool_use_id: string
  readonly content: string
  readonly images?: ReadonlyArray<{ readonly media_type: string; readonly data: string }>
  readonly is_error: boolean
  readonly duration_ms?: number
  readonly started_at_ms?: number
  readonly traceMetadata?: ToolTraceMetadata
}

export interface HookConfig {
  readonly registry: HookRegistry
  readonly context: HookExecutorContext
}

export interface ToolLifecycleContext {
  readonly responseId: string
  readonly turnNumber: number
  readonly callIds: ReadonlyMap<string, string>
  readonly onToolLifecycle?: (event: EngineToolLifecycleEvent) => void
  /** Internal result receipt, before fallible post-processing or turn callbacks. */
  readonly onToolResult?: (result: ToolResultEntry) => void
}

/** Per Engine execution; snapshot raw inputs before repair/hooks can mutate them. */
export class SendMessageGuard {
  private previousInput?: Record<string, unknown>

  reset(): void {
    this.previousInput = undefined
  }

  observe(name: string, input: Record<string, unknown>): boolean {
    const duplicate = name === 'send_message' && this.previousInput !== undefined
      && isDeepStrictEqual(this.previousInput, input)
    this.previousInput = name === 'send_message' ? structuredClone(input) : undefined
    return duplicate
  }
}

const MAX_CONCURRENT = 10

/**
 * 工具结果统一字节兜底——任何工具（含 MCP / 第三方 / 未来新加的）若返回超大输出，
 * 都在编排层硬截到 100KB。每个工具内部的截断（如 bash 50K / read 50KB）是更友好的
 * 软截断，但这里是 LLM context 层的最后保险——**不能让单个 toolResult > 几百 KB**：
 *   - OpenAI Responses API 协议层 10MB 单字符串硬上限会让整轮 task fail
 *   - >50KB 的 tool 输出对 LLM 推理也基本是噪声，应该走 Bash 摘要 / Read 截断查看
 *
 * 历史背景：曾在第 11 轮被 Grep 撞到 72MB 单条，触发 openai-responses HTTP 400
 * `string_above_max_length`。最初兜底 256KB，2026-07 随 bash/read 截断收紧一并降到
 * 100KB——MCP 工具（get_history 等）合理结果较大，留 2 倍于单工具自截的空间。
 */
const MAX_TOOL_OUTPUT_BYTES = 100_000

function capToolOutput(content: string): string {
  const result = capWithMarker(content, MAX_TOOL_OUTPUT_BYTES, (originalBytes) =>
    `\n\n[orchestration: tool output truncated from ${originalBytes} bytes to ${MAX_TOOL_OUTPUT_BYTES} bytes. ` +
    `工具未自截断或单条超大，已强制裁剪。请改用更精确的查询参数或分页参数（如 limit / offset / cursor）收窄后重试。]`,
  )
  return result.content
}

export function extractFilePaths(input: Record<string, unknown>): string[] {
  const paths: string[] = []
  const fp = input.file_path ?? input.filePath ?? input.path
  if (typeof fp === 'string') paths.push(fp)
  return paths
}

async function executeSingleTool(
  block: { readonly id: string; readonly name: string; readonly input: Record<string, unknown> },
  tools: ReadonlyArray<ToolDefinition>,
  context: ToolCallContext,
  permissionConfig?: ToolPermissionConfig,
  hooks?: HookConfig,
  lifecycle?: ToolLifecycleContext,
  sendMessageGuard?: SendMessageGuard,
): Promise<ToolResultEntry> {
  if (context.abortSignal?.aborted) {
    const cancelled = { tool_use_id: block.id, content: stampToolResult('[cancelled: tool was not executed.]', context.timezone ?? resolveTimezone(undefined)), is_error: true }
    lifecycle?.onToolResult?.(cancelled)
    return cancelled
  }
  // Observe synchronously so parallel completion order cannot change adjacency.
  const duplicateSend = sendMessageGuard?.observe(block.name, block.input) ?? false
  const startedAtMs = Date.now()
  const callId = lifecycle?.callIds.get(block.id)
  const tool = findTool(tools, block.name)
  const observe = (event: EngineToolLifecycleEvent): void => {
    try {
      lifecycle?.onToolLifecycle?.(event)
    } catch {
      console.warn('[engine] tool lifecycle observer failed')
    }
  }
  if (callId !== undefined && lifecycle !== undefined) {
    observe({
      type: 'tool_started',
      responseId: lifecycle.responseId,
      callId,
      turnNumber: lifecycle.turnNumber,
      toolUseId: block.id,
      name: block.name,
      input: block.input,
      ...(tool?.traceMetadata !== undefined ? { traceMetadata: tool.traceMetadata } : {}),
      startedAtMs,
    })
  }
  const finish = (entry: ToolResultEntry): ToolResultEntry => {
    const endedAtMs = Date.now()
    const traceMetadata = tool?.traceMetadata !== undefined || entry.traceMetadata !== undefined
      ? { ...tool?.traceMetadata, ...entry.traceMetadata }
      : undefined
    const stamped = {
      ...entry,
      ...(traceMetadata !== undefined ? { traceMetadata } : {}),
      started_at_ms: startedAtMs,
      duration_ms: endedAtMs - startedAtMs,
    }
    lifecycle?.onToolResult?.(stamped)
    if (callId !== undefined && lifecycle !== undefined) {
      observe({
        type: 'tool_finished',
        responseId: lifecycle.responseId,
        callId,
        turnNumber: lifecycle.turnNumber,
        toolUseId: block.id,
        name: block.name,
        input: block.input,
        ...(traceMetadata !== undefined ? { traceMetadata } : {}),
        output: stamped.content,
        isError: stamped.is_error,
        startedAtMs,
        endedAtMs,
        durationMs: stamped.duration_ms,
      })
    }
    return stamped
  }
  // context.timezone 由调用方（runEngine）保证已 resolve；缺省时兜底
  const timezone = context.timezone ?? resolveTimezone(undefined)
  const stamp = (content: string): string => stampToolResult(content, timezone)
  const hookContext = hooks ? { ...hooks.context,
    assertExecutionProtectionReady: context.assertExecutionProtectionReady ?? hooks.context.assertExecutionProtectionReady,
  } : undefined
  const refuse = (): void => {
    finish({ tool_use_id: block.id, content: stamp('[cancelled: tool was not executed; preparation or hooks may have run. Do not automatically replay this call.]'), is_error: true })
  }

  if (tool === undefined) {
    if (context.unavailableToolResult) {
      const result = context.unavailableToolResult(block.name)
      return finish({ tool_use_id: block.id, content: stamp(result.output), is_error: true, traceMetadata: result.traceMetadata })
    }
    return finish({ tool_use_id: block.id, content: stamp(`Tool not found: ${block.name}`), is_error: true })
  }

  let permission
  try {
    if (context.assertExecutionProtectionReady) await assertExecutionProtection(context.assertExecutionProtectionReady)
    permission = await checkToolPermission(block.name, block.input, tool, permissionConfig)
    if (context.assertExecutionProtectionReady) await assertExecutionProtection(context.assertExecutionProtectionReady)
  } catch (error) {
    if (error instanceof ExecutionProtectionError) { refuse(); throw error }
    const message = error instanceof Error ? error.message : String(error)
    finish({ tool_use_id: block.id, content: stamp(`Tool execution error: ${message}`), is_error: true })
    throw error
  }
  if (!permission.allowed) {
    return finish({ tool_use_id: block.id, content: stamp(`Permission denied: ${permission.reason}`), is_error: true })
  }

  if (duplicateSend) {
    return finish({
      tool_use_id: block.id,
      content: stamp('禁止重复发送消息。如无其他事，则立即结束本回合。'),
      is_error: true,
    })
  }

  // --- 确定性参数修复（spec 2026-09-03-tool-input-repair）---
  // 规则不适用/抛错/返回非对象一律原样透传，不产生任何错误或附加输出（组件语义红线）。
  let effectiveInput = block.input
  if (tool.repairInput) {
    try {
      const repaired = await tool.repairInput(effectiveInput)
      if (repaired && typeof repaired === 'object') effectiveInput = repaired
    } catch (error) {
      if (error instanceof ExecutionProtectionError) { refuse(); throw error }
      // 修复失败 → 透传
    }
  }

  // --- PreToolUse hook ---
  try {
    if (context.assertExecutionProtectionReady) await assertExecutionProtection(context.assertExecutionProtectionReady)
    if (hooks) {
      const filePaths = extractFilePaths(effectiveInput)
      const preInput = {
        event: 'PreToolUse' as const,
        toolName: block.name,
        toolInput: effectiveInput,
        workingDirectory: hooks.context.workingDirectory,
        filePaths,
      }
      const matching = hooks.registry.getMatching('PreToolUse', preInput)
      if (matching.length > 0) {
        const preResult = await executeHooks(matching, preInput, hookContext!)
        if (preResult.action === 'block') {
          return finish({ tool_use_id: block.id, content: stamp(preResult.message ?? 'Blocked by hook'), is_error: true })
        }
        if (preResult.modifiedInput) {
          effectiveInput = { ...effectiveInput, ...preResult.modifiedInput }
        }
      }
    }
  } catch (error) {
    if (error instanceof ExecutionProtectionError) { refuse(); throw error }
    const message = error instanceof Error ? error.message : String(error)
    finish({ tool_use_id: block.id, content: stamp(`Tool execution error: ${message}`), is_error: true })
    throw error
  }

  let returned: ToolCallResult | undefined
  let entered = false
  try {
    if (context.assertExecutionProtectionReady) await assertExecutionProtection(context.assertExecutionProtectionReady)
    if (context.abortSignal?.aborted) {
      return finish({ tool_use_id: block.id, content: stamp('[cancelled: tool was not executed.]'), is_error: true })
    }
    entered = true
    const result = await tool.call(effectiveInput, { ...context, toolCallId: callId })
    returned = result

    // --- PostToolUse hook ---
    let finalContent = result.output
    if (hooks) {
      const filePaths = extractFilePaths(effectiveInput)
      const postInput = {
        event: 'PostToolUse' as const,
        toolName: block.name,
        toolInput: effectiveInput,
        toolOutput: result.output,
        workingDirectory: hooks.context.workingDirectory,
        filePaths,
      }
      const matching = hooks.registry.getMatching('PostToolUse', postInput)
      if (matching.length > 0) {
        const postResult = await executeHooks(matching, postInput, hookContext!)
        if (postResult.message) {
          const suffix = postResult.action === 'block'
            ? `\n\n${postResult.message}\n\n请修复以上问题后继续。`
            : `\n\n${postResult.message}`
          finalContent = finalContent + suffix
        }
      }
    }

    return finish({
      tool_use_id: block.id,
      content: stamp(capToolOutput(finalContent)),
      ...(result.images !== undefined ? { images: result.images } : {}),
      ...(result.traceMetadata !== undefined ? { traceMetadata: result.traceMetadata } : {}),
      is_error: result.isError,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (returned) {
      const result = finish({ tool_use_id: block.id,
        content: stamp(capToolOutput(`${returned.output}\n\n[PostToolUse failed after tool returned: ${message}. Do not automatically replay this call.]`)),
        images: returned.images, traceMetadata: returned.traceMetadata, is_error: true })
      if (error instanceof ExecutionProtectionError) throw error
      return result
    }
    if (error instanceof ExecutionProtectionError) {
      if (entered) finish({ tool_use_id: block.id,
        content: stamp('[interrupted/unknown: execution protection failed after entering the tool; side effects are unknown. Do not automatically replay this call.]'), is_error: true })
      else refuse()
      throw error
    }
    const failure = context.abortSignal?.aborted
      ? `[interrupted/unknown: tool execution was cancelled; side effects are unknown. Do not automatically replay this call.] ${message}`
      : `Tool execution error: ${message}`
    return finish({ tool_use_id: block.id, content: stamp(failure), is_error: true })
  }
}

async function executeParallelBatch(
  batch: ToolBatch,
  tools: ReadonlyArray<ToolDefinition>,
  context: ToolCallContext,
  permissionConfig?: ToolPermissionConfig,
  hooks?: HookConfig,
  lifecycle?: ToolLifecycleContext,
  sendMessageGuard?: SendMessageGuard,
): Promise<ReadonlyArray<ToolResultEntry>> {
  const blocks = batch.blocks
  const results: ToolResultEntry[] = new Array(blocks.length)

  // Process in chunks of MAX_CONCURRENT
  for (let i = 0; i < blocks.length; i += MAX_CONCURRENT) {
    const chunk = blocks.slice(i, i + MAX_CONCURRENT)
    const chunkResults = await Promise.allSettled(
      chunk.map((block) => executeSingleTool(block, tools, context, permissionConfig, hooks, lifecycle, sendMessageGuard))
    )
    // Wait for already-started peers before failing the batch; their outputs are authoritative.
    const failed = chunkResults.find(result => result.status === 'rejected')
    if (failed?.status === 'rejected') throw failed.reason
    for (let j = 0; j < chunkResults.length; j++) {
      const result = chunkResults[j]
      if (result.status === 'fulfilled') results[i + j] = result.value
    }
  }

  return results
}

async function executeSerialBatch(
  batch: ToolBatch,
  tools: ReadonlyArray<ToolDefinition>,
  context: ToolCallContext,
  permissionConfig?: ToolPermissionConfig,
  hooks?: HookConfig,
  lifecycle?: ToolLifecycleContext,
  sendMessageGuard?: SendMessageGuard,
): Promise<ReadonlyArray<ToolResultEntry>> {
  const results: ToolResultEntry[] = []
  for (const block of batch.blocks) {
    const result = await executeSingleTool(block, tools, context, permissionConfig, hooks, lifecycle, sendMessageGuard)
    results.push(result)
  }
  return results
}

export async function executeToolBatches(
  batches: ReadonlyArray<ToolBatch>,
  tools: ReadonlyArray<ToolDefinition>,
  context?: ToolCallContext,
  permissionConfig?: ToolPermissionConfig,
  hooks?: HookConfig,
  lifecycle?: ToolLifecycleContext,
  sendMessageGuard?: SendMessageGuard,
): Promise<ToolResultEntry[]> {
  const resolvedContext: ToolCallContext = { ...context,
    assertExecutionProtectionReady: createExecutionProtectionCheck(context?.assertExecutionProtectionReady),
  }
  const allResults: ToolResultEntry[] = []

  for (const batch of batches) {
    const batchResults = batch.parallel
      ? await executeParallelBatch(batch, tools, resolvedContext, permissionConfig, hooks, lifecycle, sendMessageGuard)
      : await executeSerialBatch(batch, tools, resolvedContext, permissionConfig, hooks, lifecycle, sendMessageGuard)

    for (const result of batchResults) {
      allResults.push(result)
    }
  }

  return allResults
}
