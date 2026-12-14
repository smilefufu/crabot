/** Admin protocol §3.10.4. Human login checks and qualified local settings contracts. */
export type AdminUserSandboxSettingParams =
  | { action: 'read' }
  | { action: 'confirm_disable'; change: UserSandboxChange }
  | { action: 'save'; change: UserSandboxChange; confirmation?: UserSandboxOwnerConfirmation }
  | { action: 'cancel'; challenge_id: string }

export type VerifyUserSandboxHumanParams = Record<string, never> | { challenge_id: string }
export interface VerifyUserSandboxHumanResult {
  verified: true
  human_session: string
}

export interface VerifiedUserSandboxSetting {
  installation_id: string
  owner: string
  desired_policy: 'enabled' | 'disabled'
  running_policy: 'enabled' | 'disabled'
  settings_revision: number
}

export interface UserSandboxChange {
  challenge_id: string
  expires_at: number
  installation_id: string
  owner: string
  admin_runtime_id: string
  human_session: string
  desired_policy: 'enabled' | 'disabled'
  expected_revision: number
}

export interface UserSandboxOwnerConfirmation {
  challenge_id: string
  receipt: string
}

export interface UserSandboxSettingAuthority {
  read(): Promise<VerifiedUserSandboxSetting>
  confirmDisable(change: Readonly<UserSandboxChange>, signal: AbortSignal): Promise<UserSandboxOwnerConfirmation>
  save(change: Readonly<UserSandboxChange>, confirmation: UserSandboxOwnerConfirmation | undefined,
    signal: AbortSignal): Promise<VerifiedUserSandboxSetting>
}

function fields(value: unknown, names: string): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === names
}
function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value)
}
function revision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}
function policy(value: unknown): boolean { return value === 'enabled' || value === 'disabled' }

export function isUserSandboxChallengeId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)
}

export function isVerifiedUserSandboxSetting(value: unknown): value is VerifiedUserSandboxSetting {
  return fields(value, 'desired_policy,installation_id,owner,running_policy,settings_revision')
    && text(value.installation_id) && text(value.owner) && policy(value.desired_policy) && policy(value.running_policy)
    && revision(value.settings_revision)
}

function isChange(value: unknown): value is UserSandboxChange {
  return fields(value, 'admin_runtime_id,challenge_id,desired_policy,expected_revision,expires_at,human_session,installation_id,owner')
    && isUserSandboxChallengeId(value.challenge_id) && text(value.installation_id) && text(value.owner) && text(value.admin_runtime_id)
    && typeof value.human_session === 'string' && /^[0-9a-f]{64}$/.test(value.human_session)
    && revision(value.expires_at) && revision(value.expected_revision) && policy(value.desired_policy)
}

export function isUserSandboxOwnerConfirmation(value: unknown): value is UserSandboxOwnerConfirmation {
  return fields(value, 'challenge_id,receipt') && isUserSandboxChallengeId(value.challenge_id)
    && typeof value.receipt === 'string' && value.receipt.length > 0 && value.receipt.length <= 4096
}

export function isAdminUserSandboxSettingParams(input: unknown): input is AdminUserSandboxSettingParams {
  if (fields(input, 'action')) return input.action === 'read'
  if (fields(input, 'action,challenge_id')) return input.action === 'cancel' && isUserSandboxChallengeId(input.challenge_id)
  if (fields(input, 'action,change') && isChange(input.change)) {
    return input.change.desired_policy === 'enabled' ? input.action === 'save' : input.action === 'confirm_disable'
  }
  return fields(input, 'action,change,confirmation') && input.action === 'save' && isChange(input.change)
    && input.change.desired_policy === 'disabled' && isUserSandboxOwnerConfirmation(input.confirmation)
    && input.confirmation.challenge_id === input.change.challenge_id
}
