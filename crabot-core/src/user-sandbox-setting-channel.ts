import { RuntimeRpcError } from 'crabot-shared'
import { isAdminUserSandboxSettingParams, isUserSandboxOwnerConfirmation, isVerifiedUserSandboxSetting,
  type AdminUserSandboxSettingParams, type UserSandboxChange, type UserSandboxSettingAuthority } from 'crabot-shared/dist/user-sandbox-setting.js'

export type CreateUserSandboxSettingAuthority = (
  requireCurrent: (change: Readonly<UserSandboxChange>, signal: AbortSignal) => Promise<void>,
) => UserSandboxSettingAuthority

interface CurrentAdmin {
  peer: object
  runtimeId: string
  human: string
  assertCurrent(): void
  verifyInstallation(needsOwnerVerification: boolean): Promise<void>
  verifyHuman(challengeId?: string): Promise<void>
  onDisconnect(cancel: () => void): () => void
}

interface PendingSetting {
  change: Readonly<UserSandboxChange>
  caller: CurrentAdmin
  controller: AbortController
  dispose(): void
  working: boolean
  confirmed: boolean
}

const denied = () => new RuntimeRpcError('FORBIDDEN', '原沙盒设置请求或本人登录已失效。')
const unavailable = () => new RuntimeRpcError('NOT_READY', '本机沙盒设置暂不可用。')
const unknown = () => new RuntimeRpcError('OUTCOME_UNKNOWN', '请重新读取沙盒设置，核实本次保存结果。')

function sameChange(left: Readonly<UserSandboxChange>, right: Readonly<UserSandboxChange>): boolean {
  return (Object.keys(left) as Array<keyof UserSandboxChange>).every(key => left[key] === right[key])
}

/** Holds only the current human request. The installation's authority owns OS authentication and durable settings. */
export class UserSandboxSettingChannel {
  private readonly authority: UserSandboxSettingAuthority
  private pending?: PendingSetting

  constructor(createAuthority: CreateUserSandboxSettingAuthority) {
    this.authority = createAuthority((change, signal) => this.requireCurrent(change, signal))
  }

  async call(input: unknown, caller: CurrentAdmin) {
    caller.assertCurrent()
    if (!isAdminUserSandboxSettingParams(input)) throw new RuntimeRpcError('INVALID_PARAMS', '无法识别本次沙盒设置。')
    try { return await this.dispatch(input, caller) }
    catch (error) {
      if (error instanceof RuntimeRpcError) {
        if (error.code === 'FORBIDDEN') throw denied()
        if (error.code === 'NOT_READY') throw unavailable()
        if (error.code === 'OUTCOME_UNKNOWN') throw unknown()
      }
      throw input.action === 'save' ? unknown() : unavailable()
    }
  }

  private async dispatch(input: AdminUserSandboxSettingParams, caller: CurrentAdmin) {
    if (input.action === 'read') {
      await caller.verifyInstallation(false)
      await caller.verifyHuman()
      caller.assertCurrent()
      const value = await this.authority.read()
      caller.assertCurrent()
      await caller.verifyHuman()
      if (!isVerifiedUserSandboxSetting(value)) throw unavailable()
      return value
    }

    const pending = this.pending
    if (input.action === 'cancel') {
      if (pending?.change.challenge_id === input.challenge_id) {
        if (pending.caller.peer !== caller.peer || pending.caller.runtimeId !== caller.runtimeId || pending.caller.human !== caller.human) throw denied()
        this.cancel()
      }
      await caller.verifyInstallation(false)
      await caller.verifyHuman()
      return { acknowledged: true as const }
    }

    const change = Object.freeze({ ...input.change })
    const remaining = change.expires_at - Date.now()
    if (change.admin_runtime_id !== caller.runtimeId || change.human_session !== caller.human || remaining <= 0 || remaining > 60_000) throw denied()
    if (pending && (pending.caller.peer !== caller.peer || !sameChange(pending.change, change))) throw unavailable()
    if (pending && (input.action === 'confirm_disable' || pending.working)) throw unavailable()
    if (input.action === 'save' && change.desired_policy === 'disabled' && !pending?.confirmed) throw denied()

    const operation = pending ?? this.start(change, caller, remaining)
    operation.working = true
    const signal = operation.controller.signal
    try {
      await caller.verifyInstallation(change.desired_policy === 'disabled')
      await this.requireCurrent(change, signal)
      if (input.action === 'confirm_disable') {
        const confirmation = await this.authority.confirmDisable(change, signal)
        await this.requireCurrent(change, signal)
        if (!isUserSandboxOwnerConfirmation(confirmation) || confirmation.challenge_id !== change.challenge_id) throw denied()
        operation.confirmed = true
        return confirmation
      }
      const saved = await this.authority.save(change, input.confirmation, signal)
      try {
        await this.requireCurrent(change, signal)
        const current = await this.authority.read()
        await this.requireCurrent(change, signal)
        if (!isVerifiedUserSandboxSetting(saved) || !isVerifiedUserSandboxSetting(current)
          || saved.installation_id !== change.installation_id || saved.owner !== change.owner || saved.desired_policy !== change.desired_policy
          || (saved.settings_revision !== change.expected_revision && saved.settings_revision !== change.expected_revision + 1)
          || (Object.keys(saved) as Array<keyof typeof saved>).some(key => saved[key] !== current[key])) throw unknown()
        return current
      } catch { throw unknown() }
    } finally {
      operation.working = false
      if (input.action === 'save' || !operation.confirmed || signal.aborted) this.cancel()
    }
  }

  cancel(): void {
    const pending = this.pending
    if (!pending) return
    pending.controller.abort()
    if (!pending.working) {
      pending.dispose()
      this.pending = undefined
    }
  }

  private start(change: Readonly<UserSandboxChange>, caller: CurrentAdmin, remaining: number): PendingSetting {
    const controller = new AbortController()
    const abort = () => { if (this.pending?.controller === controller) this.cancel() }
    const unsubscribe = caller.onDisconnect(abort)
    const timer = setTimeout(abort, remaining)
    timer.unref()
    const pending = { change, caller, controller, working: false, confirmed: false,
      dispose: () => { clearTimeout(timer); unsubscribe() } }
    this.pending = pending
    return pending
  }

  private async requireCurrent(change: Readonly<UserSandboxChange>, signal: AbortSignal): Promise<void> {
    const pending = this.pending
    if (!pending || !sameChange(pending.change, change)) throw denied()
    const check = () => {
      if (this.pending !== pending || pending.controller.signal.aborted || signal.aborted
        || Date.now() >= pending.change.expires_at) throw denied()
      pending.caller.assertCurrent()
    }
    check()
    await pending.caller.verifyHuman(change.challenge_id)
    check()
  }
}
