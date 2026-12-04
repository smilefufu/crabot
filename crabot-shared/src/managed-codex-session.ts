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
