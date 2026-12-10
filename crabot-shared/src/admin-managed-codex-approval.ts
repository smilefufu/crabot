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
