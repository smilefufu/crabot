import { randomUUID } from 'node:crypto'
import { RuntimeRpcError } from 'crabot-shared'
import {
  isSetUserSandboxPreferenceRequest,
  type SetUserSandboxPreferenceRequest,
  type SetUserSandboxPreferenceResult,
} from 'crabot-shared/dist/execution-protection-status.js'

type Policy = SetUserSandboxPreferenceRequest['desired_policy']

interface VerifiedUserSandboxSetting {
  installation_id: string
  owner: string
  desired_policy: Policy
  running_policy: Policy
  settings_revision: number
}

interface UserSandboxChange {
  challenge_id: string
  expires_at: number
  installation_id: string
  owner: string
  admin_runtime_id: string
  human_session: string
  desired_policy: Policy
  expected_revision: number
}

interface UserSandboxOwnerConfirmation {
  challenge_id: string
  receipt: string
}

/** Only a qualified local platform service can supply this authority. */
export interface UserSandboxSettingAuthority {
  read(): Promise<VerifiedUserSandboxSetting>
  confirmDisable(change: Readonly<UserSandboxChange>, signal: AbortSignal): Promise<UserSandboxOwnerConfirmation>
  /** The native store checks the original scope and revision and consumes an off receipt with the write. */
  save(change: Readonly<UserSandboxChange>, confirmation: UserSandboxOwnerConfirmation | undefined,
    signal: AbortSignal): Promise<VerifiedUserSandboxSetting>
}

interface HumanSandboxSettingContext {
  admin_runtime_id: string
  human_session: string
  signal: AbortSignal
  requireCurrent: () => Promise<void>
}

const operationTimeoutMs = 60_000
const unavailable = () => new RuntimeRpcError('NOT_READY', '本机沙盒设置服务暂不可用。')
const rejected = () => new RuntimeRpcError('FORBIDDEN', '本次沙盒设置未取得有效的本人确认。')
const changed = () => new RuntimeRpcError('NOT_READY', '沙盒设置已更新，请核验当前选择后重试。')
const unknown = () => new RuntimeRpcError('OUTCOME_UNKNOWN', '无法核对本次保存结果，请重新读取最新沙盒状态。')

/** HTTP passes only the desired setting and expected revision. The Admin supplies all identity and freshness facts. */
export class UserSandboxSettingController {
  private pending = false

  constructor(private readonly authority: UserSandboxSettingAuthority) {}

  async save(input: unknown, caller: HumanSandboxSettingContext): Promise<SetUserSandboxPreferenceResult> {
    if (!isSetUserSandboxPreferenceRequest(input)) throw new RuntimeRpcError('INVALID_PARAMS', '无法识别本次沙盒设置。')
    if (this.pending) throw new RuntimeRpcError('NOT_READY', '正在处理本人确认，请完成当前操作后重试。')
    this.pending = true
    const expires_at = Date.now() + operationTimeoutMs
    const expiration = new AbortController()
    const timer = setTimeout(() => expiration.abort(), operationTimeoutMs)
    timer.unref()
    const signal = AbortSignal.any([caller.signal, expiration.signal])
    const requireCurrent = async () => {
      if (signal.aborted || Date.now() >= expires_at) throw rejected()
      await caller.requireCurrent()
      if (signal.aborted || Date.now() >= expires_at) throw rejected()
    }
    try {
      await requireCurrent()
      const current = await this.authority.read()
      await requireCurrent()
      if (!current.installation_id || !current.owner || !['enabled', 'disabled'].includes(current.running_policy)
        || !isSetUserSandboxPreferenceRequest({ desired_policy: current.desired_policy, expected_revision: current.settings_revision })
        || !caller.admin_runtime_id || !caller.human_session) throw unavailable()
      if (input.expected_revision !== current.settings_revision) throw changed()
      if (input.desired_policy === current.desired_policy) return this.result(current)
      if (current.settings_revision === Number.MAX_SAFE_INTEGER) throw unavailable()

      const change = Object.freeze({
        challenge_id: randomUUID(),
        expires_at,
        installation_id: current.installation_id,
        owner: current.owner,
        admin_runtime_id: caller.admin_runtime_id,
        human_session: caller.human_session,
        desired_policy: input.desired_policy,
        expected_revision: input.expected_revision,
      })
      let confirmation: UserSandboxOwnerConfirmation | undefined
      if (change.desired_policy === 'disabled') {
        confirmation = await this.authority.confirmDisable(change, signal)
        if (confirmation?.challenge_id !== change.challenge_id || typeof confirmation.receipt !== 'string'
          || !confirmation.receipt || confirmation.receipt.length > 4096) throw rejected()
      }
      await requireCurrent()
      const saved = await this.authority.save(change, confirmation, signal)
      if (saved.installation_id !== change.installation_id || saved.owner !== change.owner
        || saved.settings_revision !== change.expected_revision + 1 || saved.desired_policy !== change.desired_policy
        || saved.running_policy !== current.running_policy) {
        throw unknown()
      }
      try { await requireCurrent() } catch { throw unknown() }
      return this.result(saved)
    } finally {
      clearTimeout(timer)
      this.pending = false
    }
  }

  private result(setting: VerifiedUserSandboxSetting): SetUserSandboxPreferenceResult {
    return { desired_policy: setting.desired_policy, settings_revision: setting.settings_revision,
      restart_required: setting.running_policy !== setting.desired_policy }
  }
}
