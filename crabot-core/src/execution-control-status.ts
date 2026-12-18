import { EXECUTION_CONTROL_REASON_CODES } from 'crabot-shared/dist/execution-protection-status.js'
import type { ExecutionControlStatus } from './execution-control-types.js'

export function isExecutionControlStatus(value: unknown): value is ExecutionControlStatus {
  if (!value || typeof value !== 'object' || Object.keys(value).sort().join(',') !== 'owner,reason_codes,state') return false
  const s = value as ExecutionControlStatus
  return !!s.owner && typeof s.owner === 'object' && Object.keys(s.owner).sort().join(',') === 'instance_id,runtime_id'
    && [s.owner.instance_id,s.owner.runtime_id].every(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id))
    && ['ready','not_ready','unknown'].includes(s.state) && Array.isArray(s.reason_codes)
    && s.reason_codes.length <= EXECUTION_CONTROL_REASON_CODES.length && s.reason_codes.every(c => EXECUTION_CONTROL_REASON_CODES.includes(c))
    && (s.state !== 'ready' || s.reason_codes.length === 0)
}
