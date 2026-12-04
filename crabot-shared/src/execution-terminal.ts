import type { Readable } from 'node:stream'
import { TextDecoder } from 'node:util'
import { EXECUTION_WORKLOAD_MAX_BODY_BYTES, parseExecutionWorkloadRequest, type ExecutionWorkloadRequest } from './execution-workload.js'
import { isTerminalControlKey } from './terminal-control-key.js'

export const EXECUTION_WORKER_RUNTIME_DIR = '/run/crabot-worker'

export type ExecutionTerminalOperation =
  | { operation: 'start'; workload: Extract<ExecutionWorkloadRequest, { version: 1 }> }
  | { operation: 'read' | 'readiness' | 'enter' | 'interrupt' | 'stop' }
  | { operation: 'paste'; text: string }
  | { operation: 'keys'; keys: string[] }

export type ExecutionTerminalRequest = { id: number } & ExecutionTerminalOperation

export interface ExecutionWorkerRuntimeBinding {
  device: string
  inode: string
}

export interface ExecutionTerminalViewport {
  text: string
  styled_text: string
  cursor: { x: number; y: number }
  alive: boolean
}

export interface ExecutionTerminalReadiness {
  state: 'ready' | 'not_ready' | 'unknown'
  observed_at?: string
}

export type ExecutionTerminalResponse = { id: number } & (
  | { ok: true; result: { started: true } | { viewport: ExecutionTerminalViewport }
      | { readiness: ExecutionTerminalReadiness } | { accepted: true } | { retired: true } }
  | { ok: false; error: 'INVALID_REQUEST' | 'NOT_READY' | 'OUTCOME_UNKNOWN' }
)

const maxBodyBytes = EXECUTION_WORKLOAD_MAX_BODY_BYTES
const invalid = (): Error => new Error('INVALID_REQUEST')
const utf8 = new TextDecoder('utf-8', { fatal: true })
const nonTextControl = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]|\r(?!\n)/u

const uint64 = (value: unknown): value is string => typeof value === 'string' && /^(?:0|[1-9][0-9]{0,19})$/.test(value)
  && BigInt(value) <= 18446744073709551615n

export function isExecutionWorkerRuntimeBinding(value: unknown): value is ExecutionWorkerRuntimeBinding {
  return fields(value, 'device,inode') && uint64(value.device) && uint64(value.inode) && value.inode !== '0'
}

export function parseExecutionTerminalRequest(bytes: Buffer): ExecutionTerminalRequest {
  try {
    const input = decodeTerminalBody(bytes) as Partial<ExecutionTerminalRequest>
    if (!input || typeof input.id !== 'number' || !Number.isSafeInteger(input.id) || input.id <= 0) throw invalid()
    const id = input.id
    const keys = Object.keys(input).sort().join(',')
    switch (input.operation) {
      case 'start': {
        if (keys !== 'id,operation,workload') throw invalid()
        const workload = parseExecutionWorkloadRequest(input.workload)
        if (workload.version !== 1 || (workload.cwd !== '/workspace' && !workload.cwd.startsWith('/workspace/'))) throw invalid()
        return { id, operation: 'start', workload }
      }
      case 'paste': {
        const text = input.text
        if (keys !== 'id,operation,text' || typeof text !== 'string' || !text.length || nonTextControl.test(text)
          || Buffer.from(text).toString('utf8') !== text) throw invalid()
        return { id, operation: 'paste', text }
      }
      case 'keys': {
        const values = input.keys
        if (keys !== 'id,keys,operation' || !Array.isArray(values) || values.length < 1 || values.length > 16
          || !values.every(isTerminalControlKey)) throw invalid()
        return { id, operation: 'keys', keys: [...values] }
      }
      case 'read':
      case 'readiness':
      case 'enter':
      case 'interrupt':
      case 'stop':
        if (keys === 'id,operation') return { id, operation: input.operation }
        break
    }
  } catch { throw invalid() }
  throw invalid()
}

export function parseExecutionTerminalResponse(bytes: Buffer, request: ExecutionTerminalRequest): ExecutionTerminalResponse {
  try {
    const value = decodeTerminalBody(bytes)
    if (fields(value, 'error,id,ok') && value.id === request.id && value.ok === false
      && (value.error === 'INVALID_REQUEST' || value.error === 'NOT_READY' || value.error === 'OUTCOME_UNKNOWN')) {
      return { id: request.id, ok: false, error: value.error }
    }
    if (!fields(value, 'id,ok,result') || value.id !== request.id || value.ok !== true) throw invalid()
    const result = value.result
    if (request.operation === 'read') {
      if (!fields(result, 'viewport') || !fields(result.viewport, 'alive,cursor,styled_text,text')) throw invalid()
      const { text, styled_text, cursor, alive } = result.viewport
      if (typeof text !== 'string' || Buffer.from(text).toString('utf8') !== text
        || typeof styled_text !== 'string' || Buffer.from(styled_text).toString('utf8') !== styled_text
        || typeof alive !== 'boolean' || !fields(cursor, 'x,y')
        || !isCoordinate(cursor.x) || !isCoordinate(cursor.y)) throw invalid()
      return { id: request.id, ok: true, result: { viewport: { text, styled_text, cursor: { x: cursor.x, y: cursor.y }, alive } } }
    }
    if (request.operation === 'readiness') {
      if (!fields(result, 'readiness')) throw invalid()
      const value = result.readiness
      if (!fields(value, 'state') && !fields(value, 'observed_at,state')) throw invalid()
      const { state, observed_at } = value
      if ((state !== 'ready' && state !== 'not_ready' && state !== 'unknown')
        || ('observed_at' in value && (typeof observed_at !== 'string' || !isObservedTime(observed_at)))) throw invalid()
      return { id: request.id, ok: true, result: { readiness: { state, ...(typeof observed_at === 'string' ? { observed_at } : {}) } } }
    }
    const field = request.operation === 'start' ? 'started' : request.operation === 'stop' ? 'retired' : 'accepted'
    if (!fields(result, field) || result[field] !== true) throw invalid()
    if (field === 'started') return { id: request.id, ok: true, result: { started: true } }
    if (field === 'retired') return { id: request.id, ok: true, result: { retired: true } }
    return { id: request.id, ok: true, result: { accepted: true } }
  } catch { throw invalid() }
}

function decodeTerminalBody(bytes: Buffer): unknown {
  if (bytes.length < 1 || bytes.length > maxBodyBytes) throw invalid()
  return JSON.parse(utf8.decode(bytes))
}

function fields(value: unknown, expected: string): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === expected
}

function isCoordinate(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isObservedTime(value: string): boolean {
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString() === value
}

export function encodeExecutionTerminalFrame(value: ExecutionTerminalRequest | ExecutionTerminalResponse): Buffer {
  const body = Buffer.from(JSON.stringify(value))
  if (body.length < 1 || body.length > maxBodyBytes) throw invalid()
  const header = Buffer.alloc(4)
  header.writeUInt32BE(body.length)
  return Buffer.concat([header, body])
}

/** Read one complete bounded frame at a time; consume no subsequent commands while the caller is busy. */
export async function* readExecutionTerminalFrames(input: Readable): AsyncGenerator<Buffer> {
  const frame = Buffer.alloc(maxBodyBytes + 4)
  let filled = 0, length = 4
  for await (const value of input) {
    if (!Buffer.isBuffer(value)) throw invalid()
    let offset = 0
    while (offset < value.length) {
      const count = Math.min(length - filled, value.length - offset)
      value.copy(frame, filled, offset, offset + count)
      offset += count
      filled += count
      if (filled !== length) continue
      if (length === 4) {
        const size = frame.readUInt32BE()
        if (size < 1 || size > maxBodyBytes) throw invalid()
        length += size
        continue
      }
      yield Buffer.from(frame.subarray(4, length))
      filled = 0
      length = 4
    }
  }
  if (filled) throw invalid()
}
