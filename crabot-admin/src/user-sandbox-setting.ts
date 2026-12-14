import { randomUUID } from 'node:crypto'
import { RuntimeRpcError } from 'crabot-shared'
import {
  isSetUserSandboxPreferenceRequest,
  type SetUserSandboxPreferenceResult,
} from 'crabot-shared/dist/execution-protection-status.js'
import { isUserSandboxOwnerConfirmation, isVerifiedUserSandboxSetting, type UserSandboxChange, type UserSandboxOwnerConfirmation, type UserSandboxSettingAuthority,
  type VerifiedUserSandboxSetting } from 'crabot-shared/dist/user-sandbox-setting.js'
export type { UserSandboxSettingAuthority } from 'crabot-shared/dist/user-sandbox-setting.js'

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

  private active?: { change: Readonly<UserSandboxChange>; signal: AbortSignal }

  constructor(private readonly authority: UserSandboxSettingAuthority, private readonly cancel?: (challengeId: string) => Promise<void>) {}

  isLiveChallenge(id: string, human: string, adminRuntime: string | undefined): boolean {
    const active = this.active
    return !!active && !active.signal.aborted && active.change.expires_at > Date.now()
      && active.change.challenge_id === id && active.change.human_session === human && active.change.admin_runtime_id === adminRuntime
  }

  async save(input: unknown, caller: HumanSandboxSettingContext): Promise<SetUserSandboxPreferenceResult> {
    if (!isSetUserSandboxPreferenceRequest(input)) throw new RuntimeRpcError('INVALID_PARAMS', '无法识别本次沙盒设置。')
    if (this.pending) throw new RuntimeRpcError('NOT_READY', '正在处理本人确认，请完成当前操作后重试。')
    this.pending = true
    const expires_at = Date.now() + operationTimeoutMs
    const expiration = new AbortController()
    const timer = setTimeout(() => expiration.abort(), operationTimeoutMs)
    timer.unref()
    const signal = AbortSignal.any([caller.signal, expiration.signal])
    const revoke = () => {
      const active = this.active
      this.active = undefined
      if (active) void this.cancel?.(active.change.challenge_id).catch(() => {})
    }
    signal.addEventListener('abort', revoke, { once: true })
    const requireCurrent = async () => {
      if (signal.aborted || Date.now() >= expires_at) throw rejected()
      await caller.requireCurrent()
      if (signal.aborted || Date.now() >= expires_at) throw rejected()
    }
    try {
      await requireCurrent()
      const current = await this.authority.read()
      await requireCurrent()
      if (!isVerifiedUserSandboxSetting(current) || !caller.admin_runtime_id || !caller.human_session) throw unavailable()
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
      this.active = { change, signal }
      let confirmation: UserSandboxOwnerConfirmation | undefined
      if (change.desired_policy === 'disabled') {
        confirmation = await this.authority.confirmDisable(change, signal)
        if (!isUserSandboxOwnerConfirmation(confirmation) || confirmation.challenge_id !== change.challenge_id) throw rejected()
      }
      await requireCurrent()
      const saved = await this.authority.save(change, confirmation, signal)
      if (!isVerifiedUserSandboxSetting(saved) || saved.installation_id !== change.installation_id || saved.owner !== change.owner
        || saved.settings_revision !== change.expected_revision + 1 || saved.desired_policy !== change.desired_policy
        || saved.running_policy !== current.running_policy) {
        throw unknown()
      }
      try { await requireCurrent() } catch { throw unknown() }
      this.active = undefined
      return this.result(saved)
    } finally {
      signal.removeEventListener('abort', revoke)
      revoke()
      clearTimeout(timer)
      this.pending = false
    }
  }

  private result(setting: VerifiedUserSandboxSetting): SetUserSandboxPreferenceResult {
    return { desired_policy: setting.desired_policy, settings_revision: setting.settings_revision,
      restart_required: setting.running_policy !== setting.desired_policy }
  }
}
