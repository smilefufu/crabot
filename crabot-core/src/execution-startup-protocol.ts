import { controlInteger, controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import type { ExecutionStartupRequest } from './execution-startup-types.js'

export const executionStartupMethod = (method: unknown): boolean => ['get_core', 'check_controller', 'start_core', 'stop_core', 'prepare_instance', 'recover_instance'].includes(method as string)
export const executionStartupMutation = (method: unknown): boolean => ['start_core', 'stop_core', 'prepare_instance', 'recover_instance'].includes(method as string)

export function parseExecutionStartupRequest(value: unknown): ExecutionStartupRequest {
  const r = value as ExecutionStartupRequest
  if (!r || typeof r !== 'object' || Array.isArray(r) || r.version !== 1 || !controlInteger(r.id, 1) || !controlUuid(r.generation)
    || !executionStartupMethod(r.method) || !controlInteger(r.uid, 1) || r.uid > 0xfffffffe
    || Object.keys(r).sort().join(',') !== (r.method === 'stop_core' ? 'generation,id,method,startup_id,uid,version' : 'generation,id,method,uid,version')
    || r.method === 'stop_core' && !controlUuid(r.startup_id)) throw new ExecutionControlError('INVALID_REQUEST')
  return { ...r }
}
