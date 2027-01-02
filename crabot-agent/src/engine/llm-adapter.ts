/**
 * LLM Adapter — Factory 和 Re-exports
 *
 * 各 adapter 实现在独立文件中：
 * - anthropic-adapter.ts
 * - openai-adapter.ts
 * - openai-responses-adapter.ts
 *
 * 共享类型和工具函数在 llm-adapter-types.ts
 */

import { GeminiAdapter } from './gemini-adapter.js'
import { AnthropicAdapter } from './anthropic-adapter.js'
import { OpenAIAdapter } from './openai-adapter.js'
import { OpenAIResponsesAdapter } from './openai-responses-adapter.js'
import type { LLMAdapter } from './llm-adapter-types.js'
import {
  defaultProviderConcurrencyGate,
  DEFAULT_PROVIDER_MAX_CONCURRENCY,
  ProviderConcurrencyGate,
  type LLMPriority,
} from './provider-concurrency.js'

// Re-export types and helpers
export type {
  LLMAdapter,
  LLMAdapterConfig,
  LLMStreamParams,
  LLMCallResponse,
  LLMJsonResponseFormat,
} from './llm-adapter-types.js'

export {
  parseLlmJson,
  resetJsonFormatCapabilityCacheForTests,
  resetStreamOptionsCapabilityCacheForTests,
} from './llm-json.js'

export {
  ProviderConcurrencyGate,
  defaultProviderConcurrencyGate,
  DEFAULT_PROVIDER_MAX_CONCURRENCY,
  type LLMPriority,
}

export {
  callNonStreaming,
  isToolResultMessage,
  extractText,
  buildImageUrl,
  readSSEEvents,
  readSSELines,
} from './llm-adapter-types.js'

// Re-export adapter classes and their normalization functions
export { GeminiAdapter, normalizeMessagesForGemini } from './gemini-adapter.js'
export { AnthropicAdapter, normalizeMessagesForAnthropic } from './anthropic-adapter.js'
export { OpenAIAdapter, normalizeMessagesForOpenAI, toOpenAITool } from './openai-adapter.js'
export { OpenAIResponsesAdapter, normalizeMessagesForResponses } from './openai-responses-adapter.js'

// --- Adapter Factory ---

export type LLMFormat = 'anthropic' | 'openai' | 'gemini' | 'openai-responses'

export interface CreateAdapterConfig {
  readonly endpoint: string
  readonly apikey: string
  readonly format: LLMFormat
  readonly accountId?: string
  readonly providerId?: string
  readonly maxConcurrency?: number
}

export function createAdapter(config: CreateAdapterConfig): LLMAdapter {
  if (config.providerId) {
    defaultProviderConcurrencyGate.configureProvider(config.providerId, config.maxConcurrency)
  }

  let adapter: LLMAdapter
  switch (config.format) {
    case 'anthropic':
      adapter = new AnthropicAdapter({ endpoint: config.endpoint, apikey: config.apikey })
      break
    case 'openai':
      adapter = new OpenAIAdapter({ endpoint: config.endpoint, apikey: config.apikey })
      break
    case 'gemini':
      adapter = new GeminiAdapter({ endpoint: config.endpoint, apikey: config.apikey })
      break
    case 'openai-responses':
      adapter = new OpenAIResponsesAdapter({
        endpoint: config.endpoint,
        apikey: config.apikey,
        ...(config.accountId ? { accountId: config.accountId } : {}),
      })
      break
    default: {
      const exhaustiveCheck: never = config.format
      throw new Error(`Unsupported LLM format: ${exhaustiveCheck}`)
    }
  }

  const mutableAdapter = adapter as { traceIdentity?: { readonly providerId?: string; readonly format?: string } }
  mutableAdapter.traceIdentity = {
    ...(config.providerId ? { providerId: config.providerId } : {}),
    format: config.format,
  }
  return adapter
}
