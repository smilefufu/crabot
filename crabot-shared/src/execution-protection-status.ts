export const EXECUTION_CONTROL_REASON_CODES = [
  'CONTROL_UNVERIFIED', 'BACKEND_UNAVAILABLE', 'PROFILE_UNQUALIFIED', 'RESOURCE_UNVERIFIED',
  'CAPACITY_EXHAUSTED', 'PRIOR_RUNTIME_UNSETTLED', 'STORAGE_UNAVAILABLE', 'OWNER_UNVERIFIED',
] as const

export type ExecutionControlReasonCode = typeof EXECUTION_CONTROL_REASON_CODES[number]

interface ExecutionProtectionStatusFields {
  state: 'ready' | 'not_ready' | 'unknown'
  reason_codes: ExecutionControlReasonCode[]
  core_version: string | null
  observed_at: string
}

export type ExecutionProtectionStatus = ExecutionProtectionStatusFields & {
  deployment_mode: 'system' | 'unverified'
}

export const EXECUTION_PROTECTION_UNAVAILABLE = 'EXECUTION_PROTECTION_UNAVAILABLE'
export const EXECUTION_PROTECTION_RETRY_MESSAGE = '执行保护不可用，请在管理后台查看故障原因，修复后重试。'

export function isExecutionProtectionUnavailable(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === EXECUTION_PROTECTION_UNAVAILABLE
}

export interface VerifyAdminChatExecutionReadyParams {}
export interface VerifyAdminChatExecutionReadyResult { ready: true }

export interface GetExecutionProtectionStatusParams {}
export type GetExecutionProtectionStatusResult = ExecutionProtectionStatus

export function isExecutionProtectionStatus(value: unknown): value is ExecutionProtectionStatus {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const status = value as ExecutionProtectionStatus
  if (Object.keys(value).sort().join(',') !== 'core_version,deployment_mode,observed_at,reason_codes,state'
    || !['system', 'unverified'].includes(status.deployment_mode)
    || !['ready', 'not_ready', 'unknown'].includes(status.state)
    || !Array.isArray(status.reason_codes) || status.reason_codes.length > EXECUTION_CONTROL_REASON_CODES.length
    || status.reason_codes.some(code => !EXECUTION_CONTROL_REASON_CODES.includes(code))
    || status.state === 'ready' && status.reason_codes.length !== 0
    || status.core_version !== null && (typeof status.core_version !== 'string' || status.core_version.length > 128
      || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(status.core_version))
    || typeof status.observed_at !== 'string' || status.observed_at.length !== 24) return false
  const time = new Date(status.observed_at)
  if (!Number.isFinite(time.getTime()) || time.toISOString() !== status.observed_at) return false
  return status.deployment_mode === 'system' || status.state === 'unknown' && status.reason_codes.length === 0 && status.core_version === null
}
