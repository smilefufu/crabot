import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import Database from 'better-sqlite3'
import { RuntimeRpcError } from 'crabot-shared'
import {
  isAdminUserSandboxSettingParams, isUserSandboxChallengeId, isUserSandboxOwnerConfirmation,
  type UserSandboxChange, type UserSandboxOwnerConfirmation, type UserSandboxSettingAuthority, type VerifiedUserSandboxSetting,
} from 'crabot-shared/dist/user-sandbox-setting.js'

type Policy = VerifiedUserSandboxSetting['desired_policy']
export interface WindowsSettingBinding {
  installation_id: string
  machine_id: string
  owner: string
  data_id: string
  file_id: string
}

/** Original private file and exclusive writer, held until this Core closes the database. */
export interface WindowsSettingLease {
  readonly file: string
  readonly fresh: boolean
  readonly binding: Readonly<WindowsSettingBinding>
  assertCurrent(): void
  close(): void
}

interface WindowsSettingVerifier {
  requireCurrent(change: Readonly<UserSandboxChange>, signal: AbortSignal): Promise<void>
  logon(): string
  /** Resolves only after the original native program returned a verified result and exited. */
  authenticate(change: Readonly<UserSandboxChange>, signal: AbortSignal, logon: string): Promise<void>
}

const unavailable = () => new RuntimeRpcError('NOT_READY', '本机沙盒设置暂不可用。请核对原安装和本人账户。')
const denied = () => new RuntimeRpcError('FORBIDDEN', '本次沙盒设置未取得有效的 Windows 本人确认。')
const uncertain = () => new RuntimeRpcError('OUTCOME_UNKNOWN', '请重新读取沙盒设置，核实本次保存结果。')
const schema = `CREATE TABLE preference (
  id INTEGER PRIMARY KEY CHECK (id=1), installation_id TEXT NOT NULL, machine_id TEXT NOT NULL,
  owner TEXT NOT NULL, data_id TEXT NOT NULL, file_id TEXT NOT NULL,
  desired_policy TEXT NOT NULL CHECK (desired_policy IN ('enabled','disabled')),
  settings_revision INTEGER NOT NULL CHECK (settings_revision>=0), last_challenge_id TEXT
) STRICT`
const projection = 'SELECT installation_id, machine_id, owner, data_id, file_id, desired_policy, settings_revision, last_challenge_id FROM preference WHERE id=1'

interface Record extends WindowsSettingBinding {
  desired_policy: Policy
  settings_revision: number
  last_challenge_id: string | null
}
function setting(r: Record, running: Policy): VerifiedUserSandboxSetting {
  return { installation_id: r.installation_id, owner: r.owner, desired_policy: r.desired_policy,
    settings_revision: r.settings_revision, running_policy: running }
}

export class WindowsSandboxSettings {
  private readonly db: Database.Database
  private readonly binding: Readonly<WindowsSettingBinding>
  private closed = false
  private uncertainWrite = false
  private busy = false
  private confirmation?: { change: UserSandboxChange; receipt: string; signal: AbortSignal; logon: string }

  constructor(private readonly lease: WindowsSettingLease) {
    let db: Database.Database | undefined
    try {
      lease.assertCurrent()
      const { installation_id, machine_id, owner, data_id, file_id } = lease.binding
      const fileId = /^[0-9]{1,20}:[0-9a-f]{32}$/
      if (!isUserSandboxChallengeId(installation_id) || !isUserSandboxChallengeId(machine_id)
        || !/^S-1-[0-9]{1,15}(?:-[0-9]{1,10}){1,15}$/.test(owner) || !fileId.test(data_id) || !fileId.test(file_id)) throw unavailable()
      this.binding = Object.freeze({ installation_id, machine_id, owner, data_id, file_id })
      const stat = fs.lstatSync(lease.file)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 65536 || lease.fresh !== (stat.size === 0)) throw unavailable()
      this.db = db = new Database(lease.file, { fileMustExist: true, timeout: 0 })
      db.pragma('trusted_schema = OFF')
      db.pragma('temp_store = MEMORY')
      db.pragma('synchronous = EXTRA')
      if (db.pragma('locking_mode = EXCLUSIVE', { simple: true }) !== 'exclusive'
        || db.pragma('journal_mode', { simple: true }) !== 'delete' || db.pragma('synchronous', { simple: true }) !== 3
        || db.pragma('max_page_count = 16', { simple: true }) !== 16 || db.pragma('page_size', { simple: true }) !== 4096) throw unavailable()
      db.transaction(() => {
        if (lease.fresh) {
          this.db.exec(schema)
          this.db.prepare("INSERT INTO preference VALUES (1,?,?,?,?,?,'enabled',0,NULL)").run(installation_id, machine_id, owner, data_id, file_id)
        }
        const objects = this.db.prepare('SELECT sql FROM sqlite_schema').pluck().all()
        if (objects.length !== 1 || objects[0] !== schema || this.db.pragma('quick_check', { simple: true }) !== 'ok') throw unavailable()
        this.record()
      }).exclusive()
    } catch {
      db?.close()
      lease.close()
      throw unavailable()
    }
  }

  startupPolicy(): Policy { return this.record().desired_policy }
  read(running: Policy): VerifiedUserSandboxSetting { return setting(this.record(), running) }

  authority(running: Policy, host: WindowsSettingVerifier): UserSandboxSettingAuthority {
    if (!['enabled', 'disabled'].includes(running) || running === 'disabled' && !this.record().settings_revision) throw unavailable()
    return {
      read: async () => this.read(running),
      confirmDisable: async (input, signal) => {
        if (this.busy || this.confirmation && !this.confirmation.signal.aborted && Date.now() < this.confirmation.change.expires_at) throw unavailable()
        if (!isAdminUserSandboxSettingParams({ action: 'confirm_disable', change: input })) throw denied()
        const change = Object.freeze({ ...input })
        this.busy = true
        this.confirmation = undefined
        try {
          const check = () => {
            const current = this.forChange(change, signal)
            if (current.desired_policy !== 'enabled' || change.desired_policy !== 'disabled') throw denied()
          }
          check()
          const logon = host.logon()
          await host.requireCurrent(change, signal)
          check()
          if (!logon || host.logon() !== logon) throw denied()
          await host.authenticate(change, signal, logon)
          check()
          await host.requireCurrent(change, signal)
          check()
          if (host.logon() !== logon) throw denied()
          const receipt = randomUUID()
          this.confirmation = { change, receipt, signal, logon }
          return { challenge_id: change.challenge_id, receipt }
        } finally { this.busy = false }
      },
      save: async (input, confirmation, signal) => {
        if (this.busy || this.uncertainWrite) throw unavailable()
        if (!isAdminUserSandboxSettingParams({ action: 'save', change: input, ...(confirmation && { confirmation }) })) throw denied()
        const change = Object.freeze({ ...input })
        this.busy = true
        try {
          this.forChange(change, signal)
          await host.requireCurrent(change, signal)
          const current = this.forChange(change, signal)
          if (current.desired_policy === change.desired_policy) return setting(current, running)
          if (change.desired_policy === 'disabled') this.checkConfirmation(change, confirmation, host)
          if (current.settings_revision === Number.MAX_SAFE_INTEGER) throw unavailable()
          this.confirmation = undefined
          try {
            const result = this.db.prepare('UPDATE preference SET desired_policy=?, settings_revision=?, last_challenge_id=? WHERE id=1 AND settings_revision=?')
              .run(change.desired_policy, change.expected_revision + 1, change.challenge_id, change.expected_revision)
            const saved = this.record()
            if (result.changes !== 1 || saved.settings_revision !== change.expected_revision + 1
              || saved.desired_policy !== change.desired_policy || saved.last_challenge_id !== change.challenge_id) throw uncertain()
            return setting(saved, running)
          } catch {
            this.uncertainWrite = true
            throw uncertain()
          }
        } finally { this.busy = false }
      },
    }
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.confirmation = undefined
    try { this.db.close() } finally { this.lease.close() }
  }

  private checkConfirmation(change: UserSandboxChange, receipt: UserSandboxOwnerConfirmation | undefined, host: WindowsSettingVerifier) {
    const issued = this.confirmation
    if (!issued || issued.signal.aborted || !isUserSandboxOwnerConfirmation(receipt) || !isDeepStrictEqual(change, issued.change)
      || receipt.challenge_id !== change.challenge_id || receipt.receipt !== issued.receipt || host.logon() !== issued.logon) throw denied()
  }

  private forChange(change: UserSandboxChange, signal: AbortSignal) {
    const current = this.record(), now = Date.now()
    if (this.uncertainWrite) throw unavailable()
    if (signal.aborted || change.expires_at <= now || change.expires_at > now + 60_000 || change.installation_id !== current.installation_id
      || change.owner !== current.owner || change.challenge_id === current.last_challenge_id) throw denied()
    if (change.expected_revision !== current.settings_revision) throw unavailable()
    return current
  }

  private record(): Record {
    if (this.closed) throw unavailable()
    this.lease.assertCurrent()
    const value = this.db.prepare(projection).get() as Record | undefined
    if (!value) throw unavailable()
    const { desired_policy, settings_revision, last_challenge_id, ...binding } = value
    if (!isDeepStrictEqual(binding, this.binding) || !['enabled', 'disabled'].includes(desired_policy)
      || !Number.isSafeInteger(settings_revision) || settings_revision < 0
      || (settings_revision === 0 ? desired_policy !== 'enabled' || last_challenge_id !== null : !isUserSandboxChallengeId(last_challenge_id))) throw unavailable()
    return value
  }
}
