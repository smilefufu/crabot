import path from 'node:path'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { RuntimeRpcError } from 'crabot-shared'
import { ExecutionPlatformRecordFile } from './execution-platform-record-file.js'
import type { LinuxUserInstallationAccount, LinuxUserInstallationRecord, LinuxUserInstallationSelection } from './linux-user-installation-types.js'
import { copyLinuxUserInstallationIdentity, copyLinuxUserInstallationRecord, copyLinuxUserInstallationSelection } from './linux-user-installation-record.js'

interface InstallationIdentity {
  machine_id: string
  account: LinuxUserInstallationAccount
}
interface InstallationHost {
  /** The fixed Root preparer's original native exclusive write lease. */
  assertOwner(): void
  /** Current actual OS account; an async result or caller-supplied account claim is not a proof. */
  verifyAccount(account: Readonly<LinuxUserInstallationAccount>): boolean
  /** Read-only: qualified Root release/data paths and, for a changed release, proven original runtime/work exit. */
  qualifyPrepared(next: Readonly<LinuxUserInstallationRecord>, previous: Readonly<LinuxUserInstallationRecord> | null): boolean
}

const unavailable = () => new RuntimeRpcError('NOT_READY', '本机个人安装登记无法核验，请核对原安装及本机准备状态。')
const captured = (record: LinuxUserInstallationRecord) => Object.freeze({ ...record, account: Object.freeze({ ...record.account }) })
function present(file: string): boolean {
  try { fs.lstatSync(file); return true }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/** Private registration storage only; this does not install, launch, authorize work or issue a sandbox setting. */
export class LinuxUserInstallationStore {
  private readonly identity: Readonly<InstallationIdentity>
  private readonly file: ExecutionPlatformRecordFile<LinuxUserInstallationRecord>
  private uncertain = false

  constructor(directory: string, identity: InstallationIdentity, private readonly host: InstallationHost) {
    host.assertOwner()
    const verified = copyLinuxUserInstallationIdentity(identity)
    this.identity = Object.freeze({ machine_id: verified.machine_id, account: Object.freeze(verified.account) })
    this.assertOwner()
    const file = path.join(directory, 'installation.json')
    if (!present(file) && ['user-sandbox-setting.json', 'user-sandbox-setting.json.tmp'].some(name => present(path.join(directory, name)))) {
      throw unavailable()
    }
    this.file = new ExecutionPlatformRecordFile(file, 16384, () => this.assertOwner(),
      value => this.decode(value), () => { throw unavailable() }, true)
    this.file.confirmDurable()
  }

  read(): LinuxUserInstallationRecord | null {
    this.assertOwner()
    const record = this.file.read()
    return record ? structuredClone(record) : null
  }

  register(input: LinuxUserInstallationSelection): LinuxUserInstallationRecord {
    this.assertOwner()
    const selection = copyLinuxUserInstallationSelection(input), previous = this.read()
    if (previous && (previous.data_dir !== selection.data_dir || previous.source_scope !== selection.source_scope)) throw unavailable()
    const next: LinuxUserInstallationRecord = { version: 1, installation_id: previous?.installation_id ?? randomUUID(),
      machine_id: this.identity.machine_id, account: { ...this.identity.account }, ...selection }
    this.qualify(next, previous)
    if (previous?.core_id === next.core_id) return structuredClone(previous)
    try {
      this.file.write(next)
      this.qualify(next, previous)
    } catch {
      this.uncertain = true
      throw new RuntimeRpcError('OUTCOME_UNKNOWN', '无法核对本次个人安装登记的发布结果，请由原准备入口重新读取并核验。')
    }
    return structuredClone(next)
  }

  private assertOwner(): void {
    if (this.uncertain) throw unavailable()
    this.host.assertOwner()
    if (this.host.verifyAccount({ ...this.identity.account }) !== true) throw unavailable()
  }

  private qualify(next: LinuxUserInstallationRecord, previous: LinuxUserInstallationRecord | null): void {
    if (this.host.qualifyPrepared(captured(next), previous && captured(previous)) !== true) throw unavailable()
    this.assertOwner()
  }

  private decode(value: LinuxUserInstallationRecord): LinuxUserInstallationRecord {
    const record = copyLinuxUserInstallationRecord(value)
    if (record.machine_id !== this.identity.machine_id || !isDeepStrictEqual(record.account, this.identity.account)) throw unavailable()
    return record
  }
}
