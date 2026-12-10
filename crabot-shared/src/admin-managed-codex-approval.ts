import { isManagedCodexId } from './managed-codex-session.js'

export type AdminManagedCodexApprovalRequest =
  | { operation: 'observe'; worker_id: string; incarnation_id: string }
  | { operation: 'answer'; decision_id: string; decision: 'accept' | 'decline' }

export interface ManagedCodexHumanApproval {
  decision_id: string
  worker_id: string
  incarnation_id: string
  command: string
  expires_at: number
}

export type AdminManagedCodexApprovalResult =
  | { approval: ManagedCodexHumanApproval | null }
  | { accepted: true }

export type VerifyManagedCodexHumanParams = Record<string, never>
export interface VerifyManagedCodexHumanResult {
  verified: true
  human_session: string
}
export interface VerifyManagedCodexWorkerParams {
  worker_id: string
  incarnation_id: string
}
export interface VerifyManagedCodexWorkerResult {
  verified: true
}

export function parseVerifyManagedCodexWorkerParams(input: unknown): VerifyManagedCodexWorkerParams {
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const value = input as Record<string, unknown>
    if (Object.keys(value).sort().join(',') === 'incarnation_id,worker_id' && typeof value.worker_id === 'string'
      && value.worker_id.startsWith('w-') && isManagedCodexId(value.worker_id.slice(2)) && isManagedCodexId(value.incarnation_id)) {
      return { worker_id: value.worker_id, incarnation_id: value.incarnation_id }
    }
  }
  throw Object.assign(new Error('Invalid managed Codex worker verification'), { code: 'INVALID_PARAMS' })
}

export function parseAdminManagedCodexApprovalResult(input: unknown, request: AdminManagedCodexApprovalRequest): AdminManagedCodexApprovalResult {
  const invalid = (): never => { throw Object.assign(new Error('Invalid managed Codex human decision result'), { code: 'OUTCOME_UNKNOWN' }) }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid()
  const value = input as Record<string, unknown>
  if (request.operation === 'answer') {
    if (Object.keys(value).join(',') !== 'accepted' || value.accepted !== true) return invalid()
    return { accepted: true }
  }
  if (Object.keys(value).join(',') !== 'approval') return invalid()
  if (value.approval === null) return { approval: null }
  if (!value.approval || typeof value.approval !== 'object' || Array.isArray(value.approval)) return invalid()
  const approval = value.approval as Record<string, unknown>
  if (Object.keys(approval).sort().join(',') !== 'command,decision_id,expires_at,incarnation_id,worker_id'
    || !isManagedCodexId(approval.decision_id) || approval.worker_id !== request.worker_id || approval.incarnation_id !== request.incarnation_id
    || typeof approval.command !== 'string' || !approval.command.length || Buffer.byteLength(approval.command) > 2000
    || /[\u0000-\u001f\u007f]/u.test(approval.command) || Buffer.from(approval.command).toString('utf8') !== approval.command
    || typeof approval.expires_at !== 'number' || !Number.isSafeInteger(approval.expires_at) || approval.expires_at <= 0) return invalid()
  return { approval: { decision_id: approval.decision_id, worker_id: request.worker_id, incarnation_id: request.incarnation_id,
    command: approval.command, expires_at: approval.expires_at } }
}

export function parseAdminManagedCodexApprovalRequest(input: unknown): AdminManagedCodexApprovalRequest {
  const invalid = (): never => { throw Object.assign(new Error('Invalid managed Codex human decision'), { code: 'INVALID_PARAMS' }) }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid()
  const value = input as Record<string, unknown>, fields = Object.keys(value).sort().join(',')
  if (fields === 'incarnation_id,operation,worker_id' && value.operation === 'observe'
    && typeof value.worker_id === 'string' && value.worker_id.startsWith('w-') && isManagedCodexId(value.worker_id.slice(2))
    && isManagedCodexId(value.incarnation_id)) {
    return { operation: 'observe', worker_id: value.worker_id, incarnation_id: value.incarnation_id }
  }
  if (fields === 'decision,decision_id,operation' && value.operation === 'answer' && isManagedCodexId(value.decision_id)
    && (value.decision === 'accept' || value.decision === 'decline')) {
    return { operation: 'answer', decision_id: value.decision_id, decision: value.decision }
  }
  return invalid()
}
