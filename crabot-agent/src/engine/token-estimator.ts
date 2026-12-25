/**
 * Deterministic Dual-Track Token Estimator for Crabot Harness.
 *
 * Used strictly as an observability fallback when an LLM provider omits `usage`
 * (or returns dummy 0/0 usage) in streaming responses, without mutating raw
 * `LLMCallResponse.usage` contracts.
 */

import type { ProcessedResponse } from './stream-processor.js'
import type { ContentBlock, EngineMessage, LLMTokenUsage, ToolDefinition } from './types.js'
import { isToolResultMessage } from './llm-adapter-types.js'

const IMAGE_FIXED_TOKEN_ESTIMATE = 258
const MESSAGE_OVERHEAD_TOKENS = 4
const TOOL_OVERHEAD_TOKENS = 8

function safeJson(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return ''
  }
}

/**
 * Calibrated CJK + ASCII/code + symbol heuristic:
 * - ASCII alphanumeric: ~4 chars / token
 * - CJK ideographs & CJK punctuation: ~1.8 chars / token
 * - Whitespace-collapsed symbols/punctuation: ~3 chars / token
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0
  const compact = text.replace(/\s+/g, ' ').trim()
  if (!compact) return 0

  let latin = 0
  let cjk = 0
  for (let i = 0; i < compact.length; i++) {
    const code = compact.charCodeAt(i)
    if (
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a)
    ) {
      latin++
    } else if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++
    }
  }
  const other = Math.max(0, compact.length - latin - cjk)
  return Math.max(1, Math.round(latin / 4 + cjk / 1.8 + other / 3))
}

export function estimateContentBlocksTokens(blocks: ReadonlyArray<ContentBlock>): number {
  let total = 0
  for (const block of blocks) {
    switch (block.type) {
      case 'text':
        total += estimateTextTokens(block.text)
        break
      case 'image':
        total += IMAGE_FIXED_TOKEN_ESTIMATE
        break
      case 'tool_use':
        total += estimateTextTokens(block.name) + estimateTextTokens(safeJson(block.input)) + 6
        break
      case 'tool_result':
        total += estimateTextTokens(block.content) + 6
        break
      case 'raw_reasoning': {
        const rc = block.data?.reasoning_content
        total += typeof rc === 'string'
          ? estimateTextTokens(rc)
          : estimateTextTokens(safeJson(block.data))
        break
      }
    }
  }
  return total
}

function estimateMessagesTokens(messages: ReadonlyArray<EngineMessage>): number {
  let total = 0
  for (const msg of messages) {
    total += MESSAGE_OVERHEAD_TOKENS
    if (isToolResultMessage(msg)) {
      for (const tr of msg.toolResults) {
        total += estimateTextTokens(tr.content) + 6
        if (tr.images?.length) {
          total += tr.images.length * IMAGE_FIXED_TOKEN_ESTIMATE
        }
      }
      continue
    }
    if (typeof msg.content === 'string') {
      total += estimateTextTokens(msg.content)
    } else {
      total += estimateContentBlocksTokens(msg.content)
    }
  }
  return total
}

function estimateToolsTokens(tools: ReadonlyArray<ToolDefinition>): number {
  let total = 0
  for (const tool of tools) {
    total +=
      TOOL_OVERHEAD_TOKENS +
      estimateTextTokens(tool.name) +
      estimateTextTokens(tool.description) +
      estimateTextTokens(safeJson(tool.inputSchema))
  }
  return total
}

export interface EstimatableRequestParams {
  readonly systemPrompt: string
  readonly messages: ReadonlyArray<EngineMessage>
  readonly tools: ReadonlyArray<ToolDefinition>
}

export type EstimatableResponse = Pick<ProcessedResponse, 'text' | 'toolUseBlocks' | 'reasoningBlocks'>

export function estimateLlmCallUsage(
  params: EstimatableRequestParams,
  response: EstimatableResponse,
): LLMTokenUsage {
  const input =
    estimateTextTokens(params.systemPrompt) +
    estimateMessagesTokens(params.messages) +
    estimateToolsTokens(params.tools)

  const output =
    estimateTextTokens(response.text) +
    estimateContentBlocksTokens(response.reasoningBlocks) +
    estimateContentBlocksTokens(response.toolUseBlocks)

  const hasNonEmptyOutput =
    response.text.trim().length > 0 ||
    response.reasoningBlocks.length > 0 ||
    response.toolUseBlocks.length > 0

  return {
    inputTokens: Math.max(1, input),
    outputTokens: hasNonEmptyOutput ? Math.max(1, output) : 0,
  }
}

export interface ResolvedDualTrackUsage {
  readonly usage: LLMTokenUsage
  readonly usageSource: 'provider' | 'estimated'
}

function isValidNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/**
 * Resolves token usage with dual-track provenance:
 * - Uses provider usage (`usageSource = 'provider'`) when valid and non-dummy.
 * - Falls back to local estimation (`usageSource = 'estimated'`) when `providerUsage`
 *   is missing, has invalid numbers, or returns a dummy all-zero placeholder on a
 *   non-empty request/response.
 */
export function resolveDualTrackUsage(
  providerUsage: LLMTokenUsage | undefined,
  params: EstimatableRequestParams,
  response: EstimatableResponse,
): ResolvedDualTrackUsage {
  const hasInputPayload =
    params.systemPrompt.trim().length > 0 ||
    params.messages.length > 0 ||
    params.tools.length > 0
  const hasOutputPayload =
    response.text.trim().length > 0 ||
    response.reasoningBlocks.length > 0 ||
    response.toolUseBlocks.length > 0

  if (
    providerUsage &&
    isValidNonNegativeNumber(providerUsage.inputTokens) &&
    isValidNonNegativeNumber(providerUsage.outputTokens)
  ) {
    const cacheRead = isValidNonNegativeNumber(providerUsage.cacheReadTokens)
      ? providerUsage.cacheReadTokens
      : undefined
    const cacheCreate = isValidNonNegativeNumber(providerUsage.cacheCreationTokens)
      ? providerUsage.cacheCreationTokens
      : undefined
    const grossTotal =
      providerUsage.inputTokens +
      providerUsage.outputTokens +
      (cacheRead ?? 0) +
      (cacheCreate ?? 0)

    // Guard against relays returning dummy { prompt_tokens: 0, completion_tokens: 0 }
    if (grossTotal > 0 || (!hasInputPayload && !hasOutputPayload)) {
      return {
        usage: {
          inputTokens: providerUsage.inputTokens,
          outputTokens: providerUsage.outputTokens,
          ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
          ...(cacheCreate !== undefined ? { cacheCreationTokens: cacheCreate } : {}),
        },
        usageSource: 'provider',
      }
    }
  }

  return {
    usage: estimateLlmCallUsage(params, response),
    usageSource: 'estimated',
  }
}
