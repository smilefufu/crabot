/** Admin protocol §3.10.4. Human login checks and qualified local settings contracts. */
export type VerifyUserSandboxHumanParams = Record<string, never>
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
