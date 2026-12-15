export interface SystemExecutionTurnParams {
  action: 'request' | 'finish'
  turn_id: string
}
export type SystemExecutionTurnResult =
  | { state: 'waiting'; turn_id: string; retry_after_ms: number }
  | { state: 'ready'; turn_id: string; valid_for_ms: number }
  | { state: 'finished'; turn_id: string }

export function isSystemExecutionTurnParams(value: unknown): value is SystemExecutionTurnParams {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join(',') !== 'action,turn_id') return false
  const { action, turn_id } = value as SystemExecutionTurnParams
  return (action === 'request' || action === 'finish') && typeof turn_id === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(turn_id)
}

export function isSystemExecutionTurnResult(value: unknown, params: SystemExecutionTurnParams): value is SystemExecutionTurnResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const result = value as SystemExecutionTurnResult
  if (result.turn_id !== params.turn_id) return false
  const fields = Object.keys(value).sort().join(',')
  if (params.action === 'finish') return result.state === 'finished' && fields === 'state,turn_id'
  if (result.state === 'waiting') return fields === 'retry_after_ms,state,turn_id'
    && Number.isSafeInteger(result.retry_after_ms) && result.retry_after_ms > 0 && result.retry_after_ms <= 30_000
  return result.state === 'ready' && fields === 'state,turn_id,valid_for_ms'
    && Number.isSafeInteger(result.valid_for_ms) && result.valid_for_ms > 0 && result.valid_for_ms <= 5000
}
