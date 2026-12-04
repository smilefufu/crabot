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

export const EXECUTION_PROTECTION_UNAVAILABLE = 'EXECUTION_PROTECTION_UNAVAILABLE'
export const EXECUTION_PROTECTION_RETRY_MESSAGE = '执行保护不可用，请在管理后台查看故障原因，修复后重试。'

export function isExecutionProtectionUnavailable(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === EXECUTION_PROTECTION_UNAVAILABLE
}

export interface VerifyAdminChatExecutionReadyParams {}
export interface VerifyAdminChatExecutionReadyResult { ready: true }

export interface GetExecutionProtectionStatusParams {}
export type GetExecutionProtectionStatusResult = ExecutionProtectionStatus
export type GetLocalUserSandboxStatusResult = Extract<ExecutionProtectionStatus, { deployment_mode: 'user' }> | null

export interface SetUserSandboxPreferenceRequest {
  desired_policy: 'enabled' | 'disabled'
  expected_revision: number
}

export interface SetUserSandboxPreferenceResult {
  desired_policy: 'enabled' | 'disabled'
  settings_revision: number
  restart_required: boolean
}

const isSandboxPreference = (value: unknown): value is 'enabled' | 'disabled' => value === 'enabled' || value === 'disabled'
const isSettingsRevision = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

export function isSetUserSandboxPreferenceRequest(value: unknown): value is SetUserSandboxPreferenceRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join(',') !== 'desired_policy,expected_revision') return false
  const preference = value as SetUserSandboxPreferenceRequest
  return isSandboxPreference(preference.desired_policy) && isSettingsRevision(preference.expected_revision)
}

export function isSetUserSandboxPreferenceResult(value: unknown): value is SetUserSandboxPreferenceResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join(',') !== 'desired_policy,restart_required,settings_revision') return false
  const preference = value as SetUserSandboxPreferenceResult
  return isSandboxPreference(preference.desired_policy) && isSettingsRevision(preference.settings_revision)
    && typeof preference.restart_required === 'boolean'
}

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
    && isSandboxPreference(preferences.desired_policy)
    && isSandboxPreference(preferences.running_policy)
    && isSettingsRevision(preferences.settings_revision)
    && ['available', 'unavailable'].includes(preferences.owner_verification)
    && (preferences.running_policy === 'enabled' || status.state === 'not_ready' && status.reason_codes.length === 0)
}
