import { decodeExecutionFrameBody } from './execution-frames.js'

export type ManagedCodexOperation =
  | { operation: 'open' | 'observe' | 'interrupt' | 'retire' }
  | { operation: 'submit'; text: string }
  | { operation: 'answer'; approval_id: string; decision: 'accept' | 'decline' }

export type ManagedCodexRequest = { id: number } & ManagedCodexOperation

export interface ManagedCodexObservation {
  turn: { id: string; status: 'running' | 'completed' | 'failed' | 'interrupted' } | null
  approval: { id: string; command: string } | null
  output: string
}

export type ManagedCodexResponse = { id: number } & (
  | { ok: true; result: { thread_id: string } | { turn_id: string }
      | { observation: ManagedCodexObservation } | { accepted: true } | { retired: true } }
  | { ok: false; error: 'INVALID_REQUEST' | 'NOT_READY' | 'OUTCOME_UNKNOWN' }
)

export function isManagedCodexId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)
}

export function parseManagedCodexRequest(bytes: Buffer): ManagedCodexRequest {
  const invalid = () => new Error('INVALID_REQUEST')
  try {
    const frame = decodeExecutionFrameBody(bytes)
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)
      || !('id' in frame) || typeof frame.id !== 'number' || !Number.isSafeInteger(frame.id) || frame.id < 1
      || !('operation' in frame)) throw invalid()
    const { id, operation } = frame
    const keys = Object.keys(frame).sort().join(',')
    switch (operation) {
      case 'open':
      case 'observe':
      case 'interrupt':
      case 'retire':
        if (keys === 'id,operation') return { id, operation }
        break
      case 'submit':
        if (keys === 'id,operation,text' && 'text' in frame && typeof frame.text === 'string'
          && frame.text.length && !frame.text.includes('\0') && Buffer.byteLength(frame.text) <= 12000
          && Buffer.from(frame.text).toString('utf8') === frame.text) return { id, operation, text: frame.text }
        break
      case 'answer':
        if (keys === 'approval_id,decision,id,operation' && 'approval_id' in frame && isManagedCodexId(frame.approval_id)
          && 'decision' in frame && (frame.decision === 'accept' || frame.decision === 'decline')) {
          return { id, operation, approval_id: frame.approval_id, decision: frame.decision }
        }
        break
    }
  } catch { throw invalid() }
  throw invalid()
}

export function parseManagedCodexResponse(bytes: Buffer, request: ManagedCodexRequest): ManagedCodexResponse {
  const invalid = () => new Error('INVALID_REQUEST')
  try {
    const frame = decodeExecutionFrameBody(bytes)
    if (exactFields(frame, 'error,id,ok') && frame.id === request.id && frame.ok === false
      && (frame.error === 'INVALID_REQUEST' || frame.error === 'NOT_READY' || frame.error === 'OUTCOME_UNKNOWN')) {
      return { id: request.id, ok: false, error: frame.error }
    }
    if (!exactFields(frame, 'id,ok,result') || frame.id !== request.id || frame.ok !== true) throw invalid()
    const value = frame.result
    switch (request.operation) {
      case 'open':
        if (exactFields(value, 'thread_id') && isManagedCodexId(value.thread_id)) {
          return { id: request.id, ok: true, result: { thread_id: value.thread_id } }
        }
        break
      case 'submit':
        if (exactFields(value, 'turn_id') && isManagedCodexId(value.turn_id)) {
          return { id: request.id, ok: true, result: { turn_id: value.turn_id } }
        }
        break
      case 'observe':
        if (exactFields(value, 'observation') && isManagedCodexObservation(value.observation)) {
          return { id: request.id, ok: true, result: { observation: value.observation } }
        }
        break
      case 'retire':
        if (exactFields(value, 'retired') && value.retired === true) return { id: request.id, ok: true, result: { retired: true } }
        break
      case 'answer':
      case 'interrupt':
        if (exactFields(value, 'accepted') && value.accepted === true) return { id: request.id, ok: true, result: { accepted: true } }
        break
    }
  } catch { throw invalid() }
  throw invalid()
}

function exactFields(value: unknown, fields: string): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === fields
}

function isManagedCodexObservation(value: unknown): value is ManagedCodexObservation {
  if (!exactFields(value, 'approval,output,turn') || typeof value.output !== 'string' || Buffer.byteLength(value.output) > 4000
    || Buffer.from(value.output).toString('utf8') !== value.output) return false
  const { approval, turn } = value
  if (turn !== null && (!exactFields(turn, 'id,status') || !isManagedCodexId(turn.id)
    || typeof turn.status !== 'string' || !['running', 'completed', 'failed', 'interrupted'].includes(turn.status))) return false
  return approval === null || (turn !== null && turn.status === 'running'
    && exactFields(approval, 'command,id') && isManagedCodexId(approval.id)
    && typeof approval.command === 'string' && approval.command.length > 0 && Buffer.byteLength(approval.command) <= 2000
    && !/[\u0000-\u001f\u007f]/u.test(approval.command) && Buffer.from(approval.command).toString('utf8') === approval.command)
}
