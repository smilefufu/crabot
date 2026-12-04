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

export interface UserSandboxStatus {
  platform: 'linux' | 'darwin' | 'win32'
  desired_policy: 'enabled' | 'disabled'
  running_policy: 'enabled' | 'disabled'
  settings_revision: number
  owner_verification: 'available' | 'unavailable'
}

/** Current instance facts from Admin §3.10.2. */
export type ExecutionProtectionStatus = ExecutionProtectionStatusFields & (
  | { deployment_mode: 'system' | 'unverified' }
  | { deployment_mode: 'user'; user_sandbox: UserSandboxStatus }
)

export interface GetExecutionProtectionStatusParams {}
export type GetExecutionProtectionStatusResult = ExecutionProtectionStatus

export function isExecutionProtectionStatus(value: unknown): value is ExecutionProtectionStatus {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const status = value as ExecutionProtectionStatus
  const fields = 'core_version,deployment_mode,observed_at,reason_codes,state'
  if (Object.keys(value).sort().join(',') !== (status.deployment_mode === 'user' ? fields + ',user_sandbox' : fields)
    || !['system', 'unverified', 'user'].includes(status.deployment_mode)
    || !['ready', 'not_ready', 'unknown'].includes(status.state)
    || !Array.isArray(status.reason_codes) || status.reason_codes.length > EXECUTION_CONTROL_REASON_CODES.length
    || status.reason_codes.some(code => !EXECUTION_CONTROL_REASON_CODES.includes(code))
    || status.state === 'ready' && status.reason_codes.length !== 0
    || status.core_version !== null && (typeof status.core_version !== 'string' || status.core_version.length > 128
      || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(status.core_version))
    || typeof status.observed_at !== 'string' || status.observed_at.length !== 24) return false
  const time = new Date(status.observed_at)
  if (!Number.isFinite(time.getTime()) || time.toISOString() !== status.observed_at) return false
  if (status.deployment_mode !== 'user') {
    return status.deployment_mode === 'system' || status.state === 'unknown' && status.reason_codes.length === 0 && status.core_version === null
  }

  const preferences = status.user_sandbox
  return !!preferences && typeof preferences === 'object' && !Array.isArray(preferences)
    && Object.keys(preferences).sort().join(',') === 'desired_policy,owner_verification,platform,running_policy,settings_revision'
    && ['linux', 'darwin', 'win32'].includes(preferences.platform)
    && ['enabled', 'disabled'].includes(preferences.desired_policy)
    && ['enabled', 'disabled'].includes(preferences.running_policy)
    && Number.isSafeInteger(preferences.settings_revision) && preferences.settings_revision >= 0
    && ['available', 'unavailable'].includes(preferences.owner_verification)
    && (preferences.running_policy === 'enabled' || status.state === 'not_ready' && status.reason_codes.length === 0)
}
