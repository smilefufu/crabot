import { ClientError, z } from 'crabot-client'
import type { ManagedCodexHumanApproval } from 'crabot-shared/dist/admin-managed-codex-approval.js'
import { isExecutionProtectionStatus } from 'crabot-shared/dist/execution-protection-status.js'
import { getWebClient } from './api'

const endpoint = '/agent/managed-codex-approval'
const id = z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/)
const command = z.string().min(1).refine(value => {
  const bytes = new TextEncoder().encode(value)
  return bytes.length <= 2000 && new TextDecoder().decode(bytes) === value && !/[\u0000-\u001f\u007f]/u.test(value)
})
const observed = z.object({ approval: z.object({
  decision_id: id, worker_id: z.string().min(1), incarnation_id: id, command,
  expires_at: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
}).strict().nullable() }).strict()
const answered = z.object({ accepted: z.literal(true) }).strict()

export type CodexDecision = 'accept' | 'decline'
export function codexApprovalErrorCode(error: unknown): string | undefined {
  if (!(error instanceof ClientError) || !error.body || typeof error.body !== 'object' || Array.isArray(error.body)) return
  const code = (error.body as { code?: unknown }).code
  if (error.status === 400 && code === 'INVALID_PARAMS') return code
  if (error.status === 403 && code === 'FORBIDDEN') return code
  if (error.status === 409 && (code === 'NOT_READY' || code === 'CAPACITY_WAIT' || code === 'OUTCOME_UNKNOWN')) return code
}

export const managedCodexApprovalService = {
  async protection(signal: AbortSignal) {
    const result = await getWebClient().request('/execution-protection/status', z.unknown(), { signal, timeoutMs: 5000 })
    if (!isExecutionProtectionStatus(result)) throw new Error('Current execution protection unavailable')
    return result
  },
  async observe(worker_id: string, incarnation_id: string, signal: AbortSignal): Promise<ManagedCodexHumanApproval | null> {
    const result = await getWebClient().request(endpoint, observed, { method: 'POST', signal, timeoutMs: 90_000,
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operation: 'observe', worker_id, incarnation_id }) })
    const approval = result.approval
    if (approval && (approval.worker_id !== worker_id || approval.incarnation_id !== incarnation_id)) {
      throw new Error('Original task confirmation unavailable')
    }
    return approval
  },
  async answer(decision_id: string, decision: CodexDecision, signal: AbortSignal): Promise<void> {
    await getWebClient().request(endpoint, answered, { method: 'POST', signal, timeoutMs: 90_000,
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operation: 'answer', decision_id, decision }) })
  },
}
