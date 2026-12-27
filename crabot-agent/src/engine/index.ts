// --- Core Loop ---
export { runEngine } from './query-loop'
export type { RunEngineParams } from './query-loop'

// --- Types ---
export type {
  EngineOptions,
  EngineResult,
  EngineLlmResponseEvent,
  EngineTurnEvent,
  EngineToolLifecycleEvent,
  LiveProgressEvent,
  ToolDefinition,
  ToolCallContext,
  ToolCallResult,
  ToolPermissionLevel,
  ToolCategory,
  PermissionMode,
  ToolPermissionConfig,
  PermissionDecision,
  EngineMessage,
  EngineMessagesRef,
  EngineUserMessage,
  EngineAssistantMessage,
  EngineToolResultMessage,
  ContentBlock,
  TextBlock,
  ImageBlock,
  ToolUseBlock,
  ToolResultBlock,
  StreamChunk,
} from './types'
export { createUserMessage, createAssistantMessage, createToolResultMessage } from './types'

// --- LLM Adapter ---
export type { LLMAdapter, LLMAdapterConfig, LLMStreamParams, LLMFormat, CreateAdapterConfig, LLMCallResponse, LLMJsonResponseFormat } from './llm-adapter'
export { AnthropicAdapter, normalizeMessagesForAnthropic, OpenAIAdapter, normalizeMessagesForOpenAI, toOpenAITool, readSSELines, createAdapter, callNonStreaming, parseLlmJson } from './llm-adapter'

// --- Tool Framework ---
export { defineTool, findTool, partitionToolCalls } from './tool-framework'

// --- Tool Orchestration ---
export { executeToolBatches } from './tool-orchestration'

// --- Permission Checker ---
export { checkToolPermission, filterToolsByPermission } from './permission-checker'

// --- Stream Processor ---
export { StreamProcessor, isPlainTextReasoningData } from './stream-processor'

// --- Context Manager ---
export {
  ContextManager,
  MANAGER_SUMMARY_RECALL_HINT,
  formatCompactionSummaryMessage,
  parseCompactionSummaryMessage,
} from './context-manager'
export type { KeyDirectiveExcerpt } from './context-manager'

// --- Sub-Agent ---
export { forkEngine } from './sub-agent'
export type { ForkEngineParams, ForkEngineResult } from './sub-agent'

// --- Built-in Tools ---
export { getAllBuiltinTools, getConfiguredBuiltinTools } from './tools/index'

// --- Progress Digest ---
export { ProgressDigest } from './progress-digest'
export type { ProgressDigestConfig, ProgressDigestDeps } from './progress-digest'

// --- Human Message Queue ---
export { HumanMessageQueue } from './human-message-queue'
export type { QueueContent, QueueTransform } from './human-message-queue'
