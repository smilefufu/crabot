/**
 * OpenAI Chat Completions LLM Adapter
 */

import type { LLMAdapter, LLMAdapterConfig, LLMStreamParams } from './llm-adapter-types.js'
import { isToolResultMessage, extractText, buildImageUrl, readSSELines, mergeConsecutiveUserMessages, capToolResultForLLM, thinkingEffortValue } from './llm-adapter-types.js'
import type { EngineMessage, ToolDefinition, StreamChunk, ContentBlock, LLMTokenUsage } from './types.js'
import { HttpResponseError, StreamProtocolError, parseRetryAfterMs } from './retry-utils.js'

const MAX_DIAGNOSTIC_EVENTS = 256
const MAX_DIAGNOSTIC_BYTES = 256 * 1024
import { withStreamTimeout } from './stream-timeout.js'
import { fetchLlm } from './llm-fetch.js'
import { buildPromptCacheKey } from './prompt-cache-key.js'
import {
  fetchWithJsonFormatFallback,
  hasJsonPromptHint,
  isJsonFormatUnsupported,
  isStreamOptionsRejectionError,
  isStreamOptionsUnsupported,
  markStreamOptionsUnsupported,
} from './llm-json.js'

// --- OpenAI Message Types ---

interface OpenAITextContent {
  readonly type: 'text'
  readonly text: string
}

interface OpenAIImageUrlContent {
  readonly type: 'image_url'
  readonly image_url: { readonly url: string }
}

type OpenAIContentPart = OpenAITextContent | OpenAIImageUrlContent

interface OpenAIToolCall {
  readonly id: string
  readonly type: 'function'
  readonly function: {
    readonly name: string
    readonly arguments: string
  }
}

interface OpenAIAssistantMessage {
  readonly role: 'assistant'
  readonly content: string | null
  readonly tool_calls?: OpenAIToolCall[]
  // DeepSeek thinking mode 扩展字段；tool-use loop 中必须原样回传，其它 OpenAI 兼容 endpoint 忽略
  readonly reasoning_content?: string
}

interface OpenAIToolMessage {
  readonly role: 'tool'
  readonly tool_call_id: string
  readonly content: string
}

type OpenAIMessage =
  | { readonly role: 'user'; readonly content: string | OpenAIContentPart[] }
  | OpenAIAssistantMessage
  | OpenAIToolMessage
  | { readonly role: 'system'; readonly content: string }

interface OpenAITool {
  readonly type: 'function'
  readonly function: {
    readonly name: string
    readonly description: string
    readonly parameters: Record<string, unknown>
  }
}

// --- OpenAI Message Normalization ---

export function normalizeMessagesForOpenAI(messages: ReadonlyArray<EngineMessage>): OpenAIMessage[] {
  const result: OpenAIMessage[] = []

  for (const msg of messages) {
    if (isToolResultMessage(msg)) {
      for (const tr of msg.toolResults) {
        result.push({ role: 'tool', tool_call_id: tr.tool_use_id, content: capToolResultForLLM(tr.content) })
      }
      // Chat Completions tool messages accept text only. Keep batch outputs contiguous,
      // then attach their pixels as user content without changing the Engine history.
      const images: OpenAIContentPart[] = msg.toolResults.flatMap((tr) => tr.images?.length ? [
        { type: 'text' as const, text: `Images from tool result ${tr.tool_use_id}:` },
        ...tr.images.map((image) => ({ type: 'image_url' as const,
          image_url: { url: buildImageUrl({ type: 'base64', ...image }) } })),
      ] : [])
      if (images.length > 0) result.push({ role: 'user', content: images })
      continue
    }

    if (msg.role === 'assistant') {
      const textContent = extractText(msg.content)
      const toolUseParts = msg.content.filter((b) => b.type === 'tool_use')

      const toolCalls: OpenAIToolCall[] = toolUseParts.map((b) => {
        const tu = b as { id: string; name: string; input: Record<string, unknown> }
        return {
          id: tu.id,
          type: 'function' as const,
          function: { name: tu.name, arguments: JSON.stringify(tu.input) },
        }
      })

      // DeepSeek thinking mode 契约：tool-use loop 中 assistant 消息必须把 reasoning_content
      // 原样回传，否则 400。其它 OpenAI 兼容 endpoint 会把这个字段当 unknown 字段忽略。
      const reasoningContent = msg.content
        .filter((b): b is { type: 'raw_reasoning'; data: Record<string, unknown> } => b.type === 'raw_reasoning')
        .map((b) => (typeof b.data.reasoning_content === 'string' ? b.data.reasoning_content : ''))
        .join('')

      result.push({
        role: 'assistant',
        // 百炼等兼容端点仅在有 tool_calls 时接受 null；空回复和纯思考消息保留空字符串。
        content: textContent || (toolCalls.length > 0 ? null : ''),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
      } as OpenAIAssistantMessage)
      continue
    }

    if (typeof msg.content === 'string') {
      result.push({ role: 'user', content: msg.content })
      continue
    }

    const contentParts: OpenAIContentPart[] = msg.content.map((block: ContentBlock): OpenAIContentPart => {
      if (block.type === 'image') {
        return { type: 'image_url', image_url: { url: buildImageUrl(block.source) } }
      }
      return { type: 'text', text: block.type === 'text' ? block.text : '' }
    })

    result.push({ role: 'user', content: contentParts })
  }

  return mergeConsecutiveUserMessages(result, (content) =>
    Array.isArray(content) ? content : [{ type: 'text' as const, text: content as string } as OpenAITextContent],
  )
}

// --- OpenAI Tool Conversion ---

export function toOpenAITool(tool: ToolDefinition): OpenAITool {
  return {
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
  }
}

type OpenAIFinishReason = 'stop' | 'tool_calls' | 'length' | 'content_filter' | 'function_call'
type EngineStopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'stop_sequence' | null

function mapOpenAIFinishReason(raw: string | null | undefined): EngineStopReason {
  switch (raw as OpenAIFinishReason | null | undefined) {
    case 'stop':
      return 'end_turn'
    case 'tool_calls':
      return 'tool_use'
    case 'length':
      return 'max_tokens'
    default:
      return null
  }
}

type TaggedThinkingMode = 'pending' | 'reasoning' | 'visible'

interface TaggedThinkingState {
  mode: TaggedThinkingMode
  pending: string
  reasoning: string
}

interface TaggedThinkingOutput {
  reasoning: string[]
  text: string[]
}

const THINKING_OPEN = '<thinking>'
const THINKING_CLOSE = '</thinking>'

/**
 * Compatibility normalization for gateways that put a thinking prefix in content instead of
 * using OpenAI's reasoning_content field. Only an unambiguous prefix is treated as reasoning;
 * ordinary content remains streaming and is never scanned for inline tags.
 */
function consumeTaggedThinking(state: TaggedThinkingState, content: string): TaggedThinkingOutput {
  if (state.mode === 'visible') return { reasoning: [], text: [content] }

  if (state.mode === 'pending') {
    state.pending += content
    const leading = state.pending.trimStart()
    const lowerLeading = leading.toLowerCase()
    if (THINKING_OPEN.startsWith(lowerLeading)) return { reasoning: [], text: [] }
    if (lowerLeading.startsWith(THINKING_OPEN)) {
      state.mode = 'reasoning'
      state.reasoning = leading.slice(THINKING_OPEN.length)
      state.pending = ''
    } else {
      state.mode = 'visible'
      const text = state.pending
      state.pending = ''
      return { reasoning: [], text: [text] }
    }
  } else {
    state.reasoning += content
  }

  const close = state.reasoning.toLowerCase().indexOf(THINKING_CLOSE)
  if (close < 0) return { reasoning: [], text: [] }
  const reasoning = state.reasoning.slice(0, close)
  const text = state.reasoning.slice(close + THINKING_CLOSE.length)
  state.mode = 'visible'
  state.reasoning = ''
  return {
    reasoning: reasoning ? [reasoning] : [],
    text: text ? [text] : [],
  }
}

function flushTaggedThinking(state: TaggedThinkingState): TaggedThinkingOutput {
  if (state.mode === 'visible') return { reasoning: [], text: [] }
  if (state.mode === 'pending') {
    const leading = state.pending.trimStart()
    if (!leading.toLowerCase().startsWith(THINKING_OPEN)) {
      return { reasoning: [], text: state.pending ? [state.pending] : [] }
    }
    state.mode = 'reasoning'
    state.reasoning = leading.slice(THINKING_OPEN.length)
    state.pending = ''
  }
  const reasoning = state.reasoning
  state.reasoning = ''
  return { reasoning: reasoning ? [reasoning] : [], text: [] }
}

// --- OpenAI Adapter ---

export class OpenAIAdapter implements LLMAdapter {
  private config: LLMAdapterConfig

  constructor(config: LLMAdapterConfig, private readonly format: 'openai' | 'gemini' = 'openai') {
    this.config = config
  }

  updateConfig(config: Partial<LLMAdapterConfig>): void {
    this.config = {
      endpoint: config.endpoint ?? this.config.endpoint,
      apikey: config.apikey ?? this.config.apikey,
    }
  }

  async *stream(params: LLMStreamParams): AsyncGenerator<StreamChunk> {
    // 只加 TTFB/空闲超时；重试统一由 callNonStreaming 单层处理（含配置热切换唤醒）。
    yield* withStreamTimeout((signal) => this.streamOnce({ ...params, signal }), params.signal)
  }

  private async *streamOnce(params: LLMStreamParams): AsyncGenerator<StreamChunk> {
    const messages = normalizeMessagesForOpenAI(params.messages)
    const tools = params.tools.map(toOpenAITool)

    const includeStreamOptions = !isStreamOptionsUnsupported(this.format, this.config.endpoint, params.model)
    const body: Record<string, unknown> = {
      model: params.model,
      ...(params.maxTokens !== undefined ? { max_tokens: params.maxTokens } : {}),
      messages: [{ role: 'system', content: params.systemPrompt }, ...messages],
      stream: true,
      ...(includeStreamOptions ? { stream_options: { include_usage: true } } : {}),
    }

    if (this.format === 'openai') {
      body.prompt_cache_key = buildPromptCacheKey(params.model, params.systemPrompt)
    }

    // 思考强度（spec 2026-08 §5.2）：跟随默认不发；off→'none'；low/medium/high/自定义字符串
    // 字面量透传。gemini format 复用本 adapter（OpenAI 兼容层），同样经 reasoning_effort 映射。
    const reasoningEffort = thinkingEffortValue(params.thinking)
    if (reasoningEffort !== undefined) body.reasoning_effort = reasoningEffort

    if (tools.length > 0) {
      body.tools = tools
    }

    const useJsonFormat =
      params.responseFormat?.type === 'json_object' &&
      !isJsonFormatUnsupported(this.format, this.config.endpoint, params.model) &&
      hasJsonPromptHint(params.systemPrompt, params.messages)

    const sendWithBody = (baseBody: Record<string, unknown>) =>
      fetchWithJsonFormatFallback({
        format: this.format,
        endpoint: this.config.endpoint,
        model: params.model,
        enabled: useJsonFormat,
        signal: params.signal,
        sendRequest: (withJsonFormat) => {
          const requestBody = withJsonFormat
            ? { ...baseBody, response_format: { type: 'json_object' } }
            : baseBody
          return fetchLlm(`${this.config.endpoint}/chat/completions`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${this.config.apikey}`,
            },
            body: JSON.stringify(requestBody),
            signal: params.signal,
          })
        },
      })

    let { response, consumedErrorText } = await sendWithBody(body)

    if (!response.ok) {
      const errorText = consumedErrorText ?? (await response.text())
      if (
        includeStreamOptions &&
        !params.signal?.aborted &&
        isStreamOptionsRejectionError(response.status, errorText)
      ) {
        const { stream_options: _omitted, ...bodyWithoutStreamOptions } = body
        const retryResult = await sendWithBody(bodyWithoutStreamOptions)
        response = retryResult.response
        consumedErrorText = retryResult.consumedErrorText
        if (response.ok) {
          markStreamOptionsUnsupported(this.format, this.config.endpoint, params.model)
        } else {
          const retryErrorText = consumedErrorText ?? (await response.text())
          const retryAfter = parseRetryAfterMs(response.headers.get('retry-after'))
          throw new HttpResponseError(response.status, retryErrorText, 'openai-adapter', retryAfter)
        }
      } else {
        const retryAfter = parseRetryAfterMs(response.headers.get('retry-after'))
        throw new HttpResponseError(response.status, errorText, 'openai-adapter', retryAfter)
      }
    }

    if (!response.body) {
      throw new Error('openai-adapter: no response body received')
    }

    let messageStarted = false
    const activeToolCalls = new Map<number, string>()
    // Chat Completions 流式把 finish_reason 和（include_usage 的）usage 分别放在两个尾包里：
    // 先来 choices[0].finish_reason，再来一个 choices=[] 只带 usage 的收尾包。message_end 必须
    // 在整条流结束后只发一次，携带累积的 stopReason + usage —— 与 anthropic/responses adapter
    // 的「单次 message_end」契约一致。早期实现对两个尾包各发一次 message_end，第二次
    // stopReason=null 经 StreamProcessor 覆盖把 'tool_use' 抹成 null，导致 query-loop 不执行工具、
    // 留下无 output 的 function_call，下一轮被后端拒为 "No tool output found for function call"。
    let finalStopReason: EngineStopReason = null
    let finalUsage: LLMTokenUsage | undefined = undefined
    const taggedThinking: TaggedThinkingState = { mode: 'pending', pending: '', reasoning: '' }
    const rawEvents: string[] = []
    let rawBytes = 0
    let sawDone = false
    let diagnosticError: string | undefined
    // response.body 是 ReadableStream。提前 break（[DONE]）或异常退出时不显式 cancel，
    // undici 在 keep-alive 路径下可能晚释放 socket / decompressor（这块是 native heap，
    // V8 看不见）。详见 2026-06-06 kernel watchdog panic 复盘 —— anthropic-adapter 是
    // 主因，这里属同类防御。
    const sseBody = response.body
    try {
      for await (const line of readSSELines(sseBody)) {
      const lineBytes = Buffer.byteLength(line, 'utf8')
      if (rawEvents.length < MAX_DIAGNOSTIC_EVENTS && rawBytes + lineBytes <= MAX_DIAGNOSTIC_BYTES) {
        rawEvents.push(line)
        rawBytes += lineBytes
      }
      if (line === '[DONE]') {
        sawDone = true
        break
      }

      let data: Record<string, unknown>
      try {
        data = JSON.parse(line)
      } catch {
        continue
      }

      // Some OpenAI-compatible gateways return an application error as a
      // 200/SSE event instead of an HTTP error. Preserve that error so the
      // retry classifier can distinguish quota/auth/request failures from
      // a genuinely truncated stream.
      const streamError = data.error
      if (streamError && typeof streamError === 'object') {
        const error = streamError as { status?: unknown }
        const status = typeof error.status === 'number' ? error.status : 502
        throw new HttpResponseError(
          status,
          JSON.stringify({ error: streamError }),
          'openai-adapter stream',
        )
      }

      let emittedChunk = false
      if (!messageStarted) {
        messageStarted = true
        yield { type: 'message_start', messageId: (data as { id?: string }).id ?? 'msg_openai' }
      }

      const usage = extractOpenAIUsage(data.usage)
      if (usage) finalUsage = usage
      const choices = data.choices as Array<{
        delta?: {
          content?: string | null
          reasoning_content?: string | null
          tool_calls?: Array<{
            index: number
            id?: string
            function?: { name?: string; arguments?: string }
          }>
        }
        finish_reason?: string | null
      }> | undefined

      if (choices && choices.length > 0) {
        const choice = choices[0]
        const delta = choice.delta

        if (delta) {
          // DeepSeek thinking mode：reasoning_content fragment 先发，保证 reasoning → text → tool_use
          // 的顺序（query-loop.buildAssistantContent 依赖 raw_reasoning 在前）
          if (delta.reasoning_content) {
            emittedChunk = true
            yield { type: 'raw_reasoning', data: { reasoning_content: delta.reasoning_content } }
          }

          if (delta.content) {
            const normalized = consumeTaggedThinking(taggedThinking, delta.content)
            for (const reasoning of normalized.reasoning) {
              emittedChunk = true
              yield { type: 'raw_reasoning', data: { reasoning_content: reasoning } }
            }
            for (const text of normalized.text) {
              emittedChunk = true
              yield { type: 'text_delta', text }
            }
          }

          if (delta.tool_calls) {
            for (const tc of delta.tool_calls) {
              if (tc.id) {
                activeToolCalls.set(tc.index, tc.id)
                emittedChunk = true
                yield { type: 'tool_use_start', id: tc.id, name: tc.function?.name ?? '' }
              }
              if (tc.function?.arguments) {
                emittedChunk = true
                yield { type: 'tool_use_delta', id: activeToolCalls.get(tc.index) ?? '', inputJson: tc.function.arguments }
              }
            }
          }
        }

        if (choice.finish_reason === 'content_filter') {
          throw new HttpResponseError(
            400,
            JSON.stringify({ code: 'content_filter', message: 'OpenAI chat completion stopped by content_filter' }),
            'openai-adapter',
          )
        }
        if (choice.finish_reason === 'function_call') {
          throw new Error('openai-adapter legacy function_call streaming is not supported')
        }

        const stopReason = mapOpenAIFinishReason(choice.finish_reason)
        if (stopReason !== null) {
          finalStopReason = stopReason
          if (choice.finish_reason === 'tool_calls') {
            for (const [, id] of activeToolCalls) {
              emittedChunk = true
              yield { type: 'tool_use_end', id }
            }
            activeToolCalls.clear()
          }
        }

        if (!emittedChunk && delta) {
          const extraDelta = delta as Record<string, unknown>
          const hasBufferedOrUnmappedActivity = Boolean(delta.content)
            || (typeof extraDelta.reasoning === 'string' && extraDelta.reasoning.length > 0)
            || (Array.isArray(extraDelta.reasoning_details) && extraDelta.reasoning_details.length > 0)
          if (hasBufferedOrUnmappedActivity) {
            yield { type: 'heartbeat' }
          }
        }
      }
      }
    } catch (error) {
      diagnosticError = error instanceof Error ? error.message : String(error)
      throw error
    } finally {
      try { await sseBody.cancel() } catch { /* already drained / errored */ }
      if (!diagnosticError && finalStopReason === null) {
        diagnosticError = 'openai-adapter stream ended without finish_reason'
      }
      params.onStreamDiagnostic?.({
        status: finalStopReason === null ? 'failed' : 'completed',
        rawEvents,
        bytes: rawBytes,
        sawDone,
        finishReason: finalStopReason,
        ...(diagnosticError ? { error: diagnosticError } : {}),
      })
    }

    const normalizedTail = flushTaggedThinking(taggedThinking)
    for (const reasoning of normalizedTail.reasoning) {
      yield { type: 'raw_reasoning', data: { reasoning_content: reasoning } }
    }
    for (const text of normalizedTail.text) {
      yield { type: 'text_delta', text }
    }

    // 单次 message_end：流正常结束（[DONE] / 自然收尾）后发出。中途 throw 不会走到这里
    // （异常从 for-await 抛出，经 finally 后传播），符合「不重放半截流」的重试语义。
    if (messageStarted) {
      if (finalStopReason === null) {
        throw new StreamProtocolError('openai-adapter stream ended without finish_reason')
      }
      yield {
        type: 'message_end',
        stopReason: finalStopReason,
        ...(finalUsage ? { usage: finalUsage } : {}),
      }
    }
  }
}

/**
 * 从 OpenAI Chat Completions usage 提取 token。
 *
 * 语义对齐（关键）：OpenAI 原生 `prompt_tokens` 是"全量输入（含 cached）"，
 * 而 Anthropic 原生 `input_tokens` 是"未命中缓存的输入"。这里把 OpenAI 拍成
 * Anthropic 语义——`inputTokens = prompt_tokens - cached_tokens`，让全链路统一：
 *   inputTokens         = 未命中缓存的输入（实际计费的 prompt 部分）
 *   cacheReadTokens     = 命中缓存读取的部分（享受折扣价）
 *   cacheCreationTokens = 写入缓存的部分（Anthropic 专属，OpenAI 缺省）
 *   全量 prompt size    = inputTokens + cacheReadTokens + cacheCreationTokens
 */
function extractOpenAIUsage(raw: unknown): LLMTokenUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const u = raw as {
    prompt_tokens?: number
    completion_tokens?: number
    prompt_tokens_details?: { cached_tokens?: number }
  }
  if (typeof u.prompt_tokens !== 'number' || typeof u.completion_tokens !== 'number') return undefined
  const promptTokens = u.prompt_tokens
  const cached = u.prompt_tokens_details?.cached_tokens
  const uncached = Math.max(0, promptTokens - (cached ?? 0))
  return {
    inputTokens: uncached,
    outputTokens: u.completion_tokens,
    ...(typeof cached === 'number' ? { cacheReadTokens: cached } : {}),
  }
}
