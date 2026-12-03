export const EXECUTION_CONTROL_REASON_CODES = [
  'CONTROL_UNVERIFIED', 'BACKEND_UNAVAILABLE', 'PROFILE_UNQUALIFIED', 'RESOURCE_UNVERIFIED',
  'CAPACITY_EXHAUSTED', 'PRIOR_RUNTIME_UNSETTLED', 'STORAGE_UNAVAILABLE', 'OWNER_UNVERIFIED',
] as const

export type ExecutionControlReasonCode = typeof EXECUTION_CONTROL_REASON_CODES[number]

/** Current instance facts from Admin §3.10.2. */
export interface ExecutionProtectionStatus {
  deployment_mode: 'system' | 'unverified'
  state: 'ready' | 'not_ready' | 'unknown'
  reason_codes: ExecutionControlReasonCode[]
  core_version: string | null
  observed_at: string
}

export interface GetExecutionProtectionStatusParams {}
export type GetExecutionProtectionStatusResult = ExecutionProtectionStatus

export function isExecutionProtectionStatus(value: unknown): value is ExecutionProtectionStatus {
  if (!value || typeof value !== 'object'
    || Object.keys(value).sort().join(',') !== 'core_version,deployment_mode,observed_at,reason_codes,state') return false
  const status = value as ExecutionProtectionStatus
  if (!['system', 'unverified'].includes(status.deployment_mode) || !['ready', 'not_ready', 'unknown'].includes(status.state)
    || !Array.isArray(status.reason_codes) || status.reason_codes.length > EXECUTION_CONTROL_REASON_CODES.length
    || status.reason_codes.some(code => !EXECUTION_CONTROL_REASON_CODES.includes(code))
    || status.state === 'ready' && status.reason_codes.length !== 0
    || status.core_version !== null && (typeof status.core_version !== 'string' || status.core_version.length > 128
      || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(status.core_version))
    || typeof status.observed_at !== 'string' || status.observed_at.length !== 24) return false
  const time = new Date(status.observed_at)
  return Number.isFinite(time.getTime()) && time.toISOString() === status.observed_at
    && (status.deployment_mode === 'system' || status.state === 'unknown' && status.reason_codes.length === 0 && status.core_version === null)
}
