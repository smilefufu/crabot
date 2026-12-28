import { jsonrepair } from 'jsonrepair'
import type { EngineMessage } from './types.js'
import { HttpResponseError, isContextWindowError } from './retry-utils.js'

export interface LLMJsonResponseFormat {
  readonly type: 'json_object'
}

interface JsonCandidate {
  readonly text: string
  readonly truncated: boolean
}

const THINK_TAG_RE = /<(?:think|thinking)\b[^>]*>[\s\S]*?<\/(?:think|thinking)>/gi
const GREEDY_FENCE_RE = /```(?:json)?\s*([\s\S]*)\s*```/i
const GLOBAL_FENCE_RE = /```(?:json)?\s*([\s\S]*?)\s*```/gi
const MAX_SCAN_STARTS = 128
const MAX_UNSUPPORTED_CACHE = 256
const NON_DOWNGRADEABLE_ERROR_RE =
  /invalid_api_key|invalid_authentication|api[_ ]?key[_ ]?not[_ ]?valid|api_key_invalid|insufficient_quota|quota_exceeded|balance_exhausted|credit_exhausted|billing_not_active|insufficient.*(?:balance|credit)|content_filter|data_inspection_failed/i

const unsupportedJsonFormatEndpoints = new Set<string>()
const unsupportedStreamOptionsEndpoints = new Set<string>()

function capabilityKey(format: string, endpoint: string, model: string): string {
  return `${format}\0${endpoint.trim().replace(/\/+$/, '')}\0${model.trim()}`
}

function addBoundedCapability(cache: Set<string>, key: string): void {
  if (cache.has(key)) return
  if (cache.size >= MAX_UNSUPPORTED_CACHE) {
    const oldest = cache.values().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.add(key)
}

export function isJsonFormatUnsupported(format: string, endpoint: string, model: string): boolean {
  return unsupportedJsonFormatEndpoints.has(capabilityKey(format, endpoint, model))
}

export function markJsonFormatUnsupported(format: string, endpoint: string, model: string): void {
  addBoundedCapability(unsupportedJsonFormatEndpoints, capabilityKey(format, endpoint, model))
}

export function resetJsonFormatCapabilityCacheForTests(): void {
  unsupportedJsonFormatEndpoints.clear()
}

export function isStreamOptionsUnsupported(format: string, endpoint: string, model: string): boolean {
  return unsupportedStreamOptionsEndpoints.has(capabilityKey(format, endpoint, model))
}

export function markStreamOptionsUnsupported(format: string, endpoint: string, model: string): void {
  addBoundedCapability(unsupportedStreamOptionsEndpoints, capabilityKey(format, endpoint, model))
}

export function resetStreamOptionsCapabilityCacheForTests(): void {
  unsupportedStreamOptionsEndpoints.clear()
}

export function isStreamOptionsRejectionError(status: number, errorBody: string): boolean {
  if (status !== 400 && status !== 422) return false
  return /stream_options|include_usage/i.test(errorBody)
}

export function hasJsonPromptHint(systemPrompt: string, messages: ReadonlyArray<EngineMessage>): boolean {
  if (/json/i.test(systemPrompt)) return true
  for (const msg of messages) {
    if ('toolResults' in msg) {
      if (msg.toolResults.some((tr) => /json/i.test(tr.content))) return true
      continue
    }
    if (typeof msg.content === 'string') {
      if (/json/i.test(msg.content)) return true
      continue
    }
    for (const block of msg.content) {
      if (block.type === 'text' && /json/i.test(block.text)) return true
      if (block.type === 'tool_use' && /json/i.test(block.name)) return true
    }
  }
  return false
}

export function canDowngradeJsonFormatError(status: number, errorBody: string): boolean {
  if (status !== 400 && status !== 422) return false
  if (isStreamOptionsRejectionError(status, errorBody)) {
    return false
  }
  if (isContextWindowError(new HttpResponseError(status, errorBody, 'json-format-check'), true)) {
    return false
  }
  if (NON_DOWNGRADEABLE_ERROR_RE.test(errorBody)) {
    return false
  }
  return true
}

export interface FetchWithJsonFallbackResult {
  readonly response: Response
  readonly consumedErrorText?: string
}

/**
 * Send an LLM HTTP request with optional JSON-mode wire constraint, retrying once
 * without the constraint when the gateway rejects it with a downgradeable HTTP 400/422.
 */
export async function fetchWithJsonFormatFallback(options: {
  readonly format: string
  readonly endpoint: string
  readonly model: string
  readonly enabled: boolean
  readonly signal?: AbortSignal
  readonly sendRequest: (withJsonFormat: boolean) => Promise<Response>
}): Promise<FetchWithJsonFallbackResult> {
  const response = await options.sendRequest(options.enabled)
  if (response.ok || !options.enabled) {
    return { response }
  }
  const errorText = await response.text()
  if (options.signal?.aborted || !canDowngradeJsonFormatError(response.status, errorText)) {
    return { response, consumedErrorText: errorText }
  }
  const retryResponse = await options.sendRequest(false)
  if (retryResponse.ok) {
    markJsonFormatUnsupported(options.format, options.endpoint, options.model)
  }
  return { response: retryResponse }
}

function collectCandidates(cleaned: string): JsonCandidate[] {
  const candidates: JsonCandidate[] = []
  const seen = new Set<string>()
  const push = (raw: string, truncated = false) => {
    const t = raw.trim()
    if (!t || (t[0] !== '{' && t[0] !== '[')) return
    const key = `${truncated ? '1' : '0'}:${t}`
    if (seen.has(key)) return
    seen.add(key)
    candidates.push({ text: t, truncated })
  }

  push(cleaned)

  const greedyFence = cleaned.match(GREEDY_FENCE_RE)
  if (greedyFence?.[1]) {
    push(greedyFence[1])
  }

  for (const match of cleaned.matchAll(GLOBAL_FENCE_RE)) {
    if (match[1]) push(match[1])
  }

  const balancedObjs: JsonCandidate[] = []
  const balancedArrs: JsonCandidate[] = []
  const tailObjs: JsonCandidate[] = []
  const tailArrs: JsonCandidate[] = []

  let scanStarts = 0
  for (let start = 0; start < cleaned.length && scanStarts < MAX_SCAN_STARTS; start++) {
    const open = cleaned[start]
    if (open !== '{' && open !== '[') continue
    scanStarts++

    const stack: string[] = [open]
    let inString = false
    let quoteChar = ''
    let escape = false
    let closedAt = -1

    for (let i = start + 1; i < cleaned.length; i++) {
      const ch = cleaned[i]
      if (inString) {
        if (escape) {
          escape = false
        } else if (ch === '\\') {
          escape = true
        } else if (ch === quoteChar) {
          inString = false
        }
        continue
      }
      if (ch === '"' || ch === "'") {
        inString = true
        quoteChar = ch
        continue
      }
      if (ch === '{' || ch === '[') {
        stack.push(ch)
        continue
      }
      if (ch === '}' || ch === ']') {
        const expectedOpen = ch === '}' ? '{' : '['
        if (stack[stack.length - 1] !== expectedOpen) {
          break
        }
        stack.pop()
        if (stack.length === 0) {
          closedAt = i
          break
        }
      }
    }

    if (closedAt >= 0) {
      const slice = cleaned.slice(start, closedAt + 1)
      ;(open === '{' ? balancedObjs : balancedArrs).push({ text: slice, truncated: false })
      start = closedAt
    } else if (stack.length > 0) {
      const slice = cleaned.slice(start)
      ;(open === '{' ? tailObjs : tailArrs).push({ text: slice, truncated: true })
    }
  }

  for (const item of [...balancedObjs, ...balancedArrs]) {
    push(item.text, false)
  }

  const objStart = cleaned.indexOf('{')
  const objEnd = cleaned.lastIndexOf('}')
  const arrStart = cleaned.indexOf('[')
  const arrEnd = cleaned.lastIndexOf(']')
  if (objStart >= 0 && objEnd > objStart && (arrStart < 0 || objStart < arrStart || objEnd > arrEnd)) {
    push(cleaned.slice(objStart, objEnd + 1))
  }
  if (arrStart >= 0 && arrEnd > arrStart && (objStart < 0 || arrStart < objStart || arrEnd > objEnd)) {
    push(cleaned.slice(arrStart, arrEnd + 1))
  }

  for (const item of [...tailObjs, ...tailArrs]) {
    push(item.text, true)
  }

  return candidates
}

function skipWs(text: string, pos: number): number {
  let p = pos
  while (p < text.length && (text[p] === ' ' || text[p] === '\t' || text[p] === '\r' || text[p] === '\n')) {
    p++
  }
  return p
}

function looksLikeJsonFollowerAfterComma(text: string, pos: number, stack: ReadonlyArray<string>): boolean {
  const k = skipWs(text, pos)
  if (k >= text.length) return true
  const nxt = text[k]
  if (nxt === '"' || nxt === "'" || nxt === '{' || nxt === '[' || nxt === '}' || nxt === ']' || nxt === '-' || (nxt >= '0' && nxt <= '9')) {
    return true
  }
  if (stack.length > 0 && stack[stack.length - 1] === '{') {
    const rest = text.slice(k)
    return /^[A-Za-z_$][A-Za-z0-9_$-]*\s*:/.test(rest)
  }
  const rest = text.slice(k)
  return /^(?:true|false|null|True|False|None)(?![A-Za-z0-9_])/.test(rest)
}

function escapeUnescapedInnerQuotes(cand: string): string {
  const out: string[] = []
  const stack: string[] = []
  const states: string[] = []
  let inString = false
  let quoteChar = ''
  let escape = false

  for (let i = 0; i < cand.length; i++) {
    const ch = cand[i]
    if (inString) {
      if (escape) {
        escape = false
        out.push(ch)
        continue
      }
      if (ch === '\\') {
        escape = true
        out.push(ch)
        continue
      }
      if (quoteChar === '"' && ch === '"') {
        const j = skipWs(cand, i + 1)
        if (j >= cand.length) {
          out.push('"')
          inString = false
          continue
        }
        const nxt = cand[j]
        if (stack.length > 0 && stack[stack.length - 1] === '{' && states[states.length - 1] === 'key') {
          if (nxt === ':') {
            out.push('"')
            inString = false
            states[states.length - 1] = 'colon'
          } else {
            out.push('\\"')
          }
          continue
        }
        if (nxt === '}' || nxt === ']' || (nxt === ',' && looksLikeJsonFollowerAfterComma(cand, j + 1, stack))) {
          out.push('"')
          inString = false
        } else {
          out.push('\\"')
        }
        continue
      }
      if (quoteChar === "'" && ch === "'") {
        inString = false
      }
      out.push(ch)
      continue
    }

    if (ch === '"' || ch === "'") {
      inString = true
      quoteChar = ch
      out.push(ch)
      continue
    }
    if (ch === '{' || ch === '[') {
      stack.push(ch)
      states.push(ch === '{' ? 'key' : 'value')
      out.push(ch)
      continue
    }
    if (ch === '}' || ch === ']') {
      const expected = ch === '}' ? '{' : '['
      if (stack.length > 0 && stack[stack.length - 1] === expected) {
        stack.pop()
        states.pop()
      }
      out.push(ch)
      continue
    }
    if (ch === ',') {
      if (stack.length > 0) {
        states[states.length - 1] = stack[stack.length - 1] === '{' ? 'key' : 'value'
      }
      out.push(ch)
      continue
    }
    if (ch === ':') {
      if (stack.length > 0 && stack[stack.length - 1] === '{') {
        states[states.length - 1] = 'value'
      }
      out.push(ch)
      continue
    }
    out.push(ch)
  }

  return out.join('')
}

function tryRepairCandidate(candidateText: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: unknown } {
  let lastError: unknown
  for (const input of [candidateText, escapeUnescapedInnerQuotes(candidateText)]) {
    try {
      const repaired = jsonrepair(input)
      const parsed: unknown = JSON.parse(repaired)
      if (parsed !== null && typeof parsed === 'object') {
        const inner = candidateText.slice(1, -1).trim()
        if (Array.isArray(parsed)) {
          if (inner.length > 0 && !/["'{[\]},]|^(?:-?\d+(?:\.\d+)?|true|false|null|none|undefined)$/i.test(inner)) {
            continue
          }
        } else if (inner.length > 0 && !candidateText.includes(':')) {
          continue
        }
        return { ok: true, value: parsed }
      }
    } catch (error) {
      lastError = error
    }
  }
  return { ok: false, error: lastError }
}

/**
 * Parse a JSON object or array from an LLM response with tolerance for
 * thinking blocks, markdown fences, prose wrappers, and repairable syntax defects.
 * Throws SyntaxError on plain prose or non-object/non-array payloads.
 */
export function parseLlmJson(raw: string): unknown {
  const cleaned = raw.replace(THINK_TAG_RE, '').trim()
  if (!cleaned) {
    throw new SyntaxError('Empty LLM JSON response')
  }

  const candidates = collectCandidates(cleaned)
  if (candidates.length === 0) {
    throw new SyntaxError('No JSON object or array found in LLM response')
  }

  let lastError: unknown
  for (const candidate of candidates) {
    if (candidate.truncated) continue
    try {
      const parsed: unknown = JSON.parse(candidate.text)
      if (parsed !== null && typeof parsed === 'object') {
        return parsed
      }
    } catch (error) {
      lastError = error
    }
  }

  for (const candidate of candidates) {
    const attempt = tryRepairCandidate(candidate.text)
    if (attempt.ok) return attempt.value
    if (attempt.error !== undefined) lastError = attempt.error
  }

  if (lastError instanceof SyntaxError) throw lastError
  throw new SyntaxError(lastError instanceof Error ? lastError.message : 'Failed to parse LLM JSON response')
}
