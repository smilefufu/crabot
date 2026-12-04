import type { Readable } from 'node:stream'
import { TextDecoder } from 'node:util'
import { EXECUTION_WORKLOAD_MAX_BODY_BYTES, parseExecutionWorkloadRequest, type ExecutionWorkloadRequest } from './execution-workload.js'

export type ExecutionTerminalRequest = { id: number } & (
  | { operation: 'start'; workload: Extract<ExecutionWorkloadRequest, { version: 1 }> }
  | { operation: 'read' | 'enter' | 'interrupt' | 'stop' }
  | { operation: 'paste'; text: string }
)

export interface ExecutionTerminalViewport {
  text: string
  styled_text: string
  cursor: { x: number; y: number }
  alive: boolean
}

export type ExecutionTerminalResponse = { id: number } & (
  | { ok: true; result: { started: true } | { viewport: ExecutionTerminalViewport }
      | { accepted: true } | { retired: true } }
  | { ok: false; error: 'INVALID_REQUEST' | 'NOT_READY' | 'OUTCOME_UNKNOWN' }
)

const maxBodyBytes = EXECUTION_WORKLOAD_MAX_BODY_BYTES
const invalid = (): Error => new Error('INVALID_REQUEST')
const utf8 = new TextDecoder('utf-8', { fatal: true })
const nonTextControl = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]|\r(?!\n)/u

export function parseExecutionTerminalRequest(bytes: Buffer): ExecutionTerminalRequest {
  try {
    if (bytes.length < 1 || bytes.length > maxBodyBytes) throw invalid()
    const input = JSON.parse(utf8.decode(bytes)) as Partial<ExecutionTerminalRequest>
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
      case 'read':
      case 'enter':
      case 'interrupt':
      case 'stop':
        if (keys === 'id,operation') return { id, operation: input.operation }
        break
    }
  } catch { throw invalid() }
  throw invalid()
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
