import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { RuntimeRpcError } from 'crabot-shared'
import type { UserSandboxChange, UserSandboxOwnerConfirmation, UserSandboxSettingAuthority,
  VerifiedUserSandboxSetting } from 'crabot-shared/dist/user-sandbox-setting.js'
import { ExecutionPlatformRecordFile } from './execution-platform-record-file.js'

interface UserSandboxBinding {
  installation_id: string
  machine_id: string
  owner_uid: number
  data_dir: string
}

interface UserSandboxSettingRecord {
  version: 1
  binding: UserSandboxBinding
  desired_policy: 'enabled' | 'disabled'
  settings_revision: number
  last_challenge_id: string | null
}

interface UserSandboxSettingHost {
  /** Root's native write lease and the original registered installation, independent of the execution backend. */
  assertOwner(): void
  /** Recheck the original human Admin generation/session and native owner/session. */
  requireCurrent(change: Readonly<UserSandboxChange>, signal: AbortSignal): Promise<void>
  /** Qualified native auth_self action; this never accepts an Admin-supplied authentication result. */
  authenticateOwner(change: Readonly<UserSandboxChange>, signal: AbortSignal): Promise<void>
}

const uuid = (value: unknown): value is string => typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0
  && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value)
const revision = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const closed = (value: unknown, fields: string): boolean => !!value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === fields
const unavailable = () => new RuntimeRpcError('NOT_READY', '本机沙盒设置状态需重新核验。')
const denied = () => new RuntimeRpcError('FORBIDDEN', '本次沙盒设置未取得有效的本人确认。')

function openSettings(directory: string, source: UserSandboxBinding, assertOwner: () => void) {
  assertOwner()
  if (!closed(source, 'data_dir,installation_id,machine_id,owner_uid') || !uuid(source.installation_id)
    || !/^[0-9a-f]{32}$/.test(source.machine_id) || !revision(source.owner_uid) || source.owner_uid > 0xfffffffe
    || typeof source.data_dir !== 'string' || source.data_dir.length > 4096 || source.data_dir.includes('\0')
    || source.data_dir !== path.resolve(source.data_dir) || source.data_dir === path.parse(source.data_dir).root) throw unavailable()
  const binding = Object.freeze({ ...source })
  const decode = (value: UserSandboxSettingRecord): UserSandboxSettingRecord => {
    if (!closed(value, 'binding,desired_policy,last_challenge_id,settings_revision,version') || value.version !== 1
      || !closed(value.binding, 'data_dir,installation_id,machine_id,owner_uid')
      || Object.keys(binding).some(key => value.binding[key as keyof UserSandboxBinding] !== binding[key as keyof UserSandboxBinding])
      || !['enabled', 'disabled'].includes(value.desired_policy) || !revision(value.settings_revision)
      || (value.settings_revision === 0 ? value.desired_policy !== 'enabled' || value.last_challenge_id !== null : !uuid(value.last_challenge_id))) {
      throw unavailable()
    }
    return structuredClone(value)
  }
  const file = new ExecutionPlatformRecordFile(path.join(directory, 'user-sandbox-setting.json'), 8192,
    assertOwner, decode, () => { throw unavailable() }, true)
  return { binding, file, current: file.confirmDurable() }
}

/** Called under the same native settings lock before Root persists a new Core startup. */
export function readLinuxUserStartupPolicy(directory: string, binding: UserSandboxBinding, assertOwner: () => void) {
  const { current } = openSettings(directory, binding, assertOwner)
  return { policy: current?.desired_policy ?? 'enabled', settings_revision: current?.settings_revision ?? 0 }
}

/** A bounded Root-owned setting transaction. Native identity/authentication and transport are supplied by the fixed host service. */
export class LinuxUserSandboxSettingAuthority implements UserSandboxSettingAuthority {
  private readonly binding: UserSandboxBinding
  private readonly file: ExecutionPlatformRecordFile<UserSandboxSettingRecord>
  private busy = false
  private uncertain = false
  private confirmation?: { change: Readonly<UserSandboxChange>; receipt: string; signal: AbortSignal }

  constructor(directory: string, binding: UserSandboxBinding,
    private readonly runningPolicy: VerifiedUserSandboxSetting['running_policy'], private readonly host: UserSandboxSettingHost) {
    if (!['enabled', 'disabled'].includes(runningPolicy)) throw unavailable()
    const opened = openSettings(directory, binding, () => this.assertOwner())
    this.binding = opened.binding
    this.file = opened.file
    if (runningPolicy === 'disabled' && !opened.current?.settings_revision) throw unavailable()
  }

  async read(): Promise<VerifiedUserSandboxSetting> {
    return this.result(this.current())
  }

  async confirmDisable(input: Readonly<UserSandboxChange>, signal: AbortSignal): Promise<UserSandboxOwnerConfirmation> {
    if (this.busy || this.confirmation && this.confirmation.change.expires_at > Date.now() && !this.confirmation.signal.aborted) {
      throw unavailable()
    }
    this.confirmation = undefined
    this.busy = true
    try {
      const change = this.capture(input)
      this.requireChange(change, signal)
      if (change.desired_policy !== 'disabled' || this.current().desired_policy === 'disabled') throw denied()
      await this.host.requireCurrent(change, signal)
      this.requireChange(change, signal)
      await this.host.authenticateOwner(change, signal)
      this.requireChange(change, signal)
      await this.host.requireCurrent(change, signal)
      this.requireChange(change, signal)
      const receipt = randomUUID()
      this.confirmation = { change, receipt, signal }
      return { challenge_id: change.challenge_id, receipt }
    } finally { this.busy = false }
  }

  async save(input: Readonly<UserSandboxChange>, confirmation: UserSandboxOwnerConfirmation | undefined,
    signal: AbortSignal): Promise<VerifiedUserSandboxSetting> {
    if (this.busy) throw unavailable()
    this.busy = true
    try {
      const change = this.capture(input)
      this.requireChange(change, signal)
      await this.host.requireCurrent(change, signal)
      const previous = this.requireChange(change, signal)
      if (previous.desired_policy === change.desired_policy) return this.result(previous)
      if (previous.settings_revision === Number.MAX_SAFE_INTEGER) throw unavailable()
      if (change.desired_policy === 'disabled') {
        const issued = this.confirmation
        if (!issued || issued.signal.aborted || !confirmation || !closed(confirmation, 'challenge_id,receipt')
          || confirmation.challenge_id !== change.challenge_id || confirmation.receipt !== issued.receipt
          || Object.keys(change).some(key => change[key as keyof UserSandboxChange] !== issued.change[key as keyof UserSandboxChange])) throw denied()
      } else if (confirmation !== undefined) throw denied()

      // Receipt consumption and revision are persisted together; uncertain writes cannot reuse the in-memory grant.
      this.confirmation = undefined
      const next: UserSandboxSettingRecord = { ...previous, desired_policy: change.desired_policy,
        settings_revision: previous.settings_revision + 1, last_challenge_id: change.challenge_id }
      try { this.file.write(next);this.assertOwner() } catch {
        this.uncertain = true
        throw new RuntimeRpcError('OUTCOME_UNKNOWN', '无法核对本次保存结果，请重新读取最新沙盒状态。')
      }
      return this.result(next)
    } finally { this.busy = false }
  }

  private assertOwner(): void {
    if (this.uncertain) throw unavailable()
    this.host.assertOwner()
  }

  private current(): UserSandboxSettingRecord {
    this.assertOwner()
    return this.file.read() ?? { version: 1, binding: this.binding, desired_policy: 'enabled', settings_revision: 0, last_challenge_id: null }
  }

  private capture(change: Readonly<UserSandboxChange>): Readonly<UserSandboxChange> {
    if (!closed(change, 'admin_runtime_id,challenge_id,desired_policy,expected_revision,expires_at,human_session,installation_id,owner')
      || !uuid(change.challenge_id) || !revision(change.expires_at) || !revision(change.expected_revision)
      || !text(change.admin_runtime_id) || !text(change.human_session) || !['enabled', 'disabled'].includes(change.desired_policy)
      || change.installation_id !== this.binding.installation_id || change.owner !== String(this.binding.owner_uid)) throw denied()
    return Object.freeze({ ...change })
  }

  private requireChange(change: Readonly<UserSandboxChange>, signal: AbortSignal): UserSandboxSettingRecord {
    const current = this.current(), now = Date.now()
    if (signal.aborted || change.expires_at <= now || change.expires_at > now + 60_000) throw denied()
    if (current.settings_revision !== change.expected_revision) throw unavailable()
    if (current.last_challenge_id === change.challenge_id) throw denied()
    return current
  }

  private result(record: UserSandboxSettingRecord): VerifiedUserSandboxSetting {
    return { installation_id: this.binding.installation_id, owner: String(this.binding.owner_uid),
      desired_policy: record.desired_policy, settings_revision: record.settings_revision, running_policy: this.runningPolicy }
  }
}
