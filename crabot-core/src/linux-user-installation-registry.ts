import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { PrivateExecutionJournal } from './private-execution-journal.js'
import { copyLinuxUserInstallationRecord, linuxUserRegistrationBinding } from './linux-user-installation-record.js'
import { readLinuxUserAccount, readLinuxUserMachineId } from './linux-user-installation-identity.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import type { LinuxUserInstallationRecord } from './linux-user-installation-types.js'
import type { LinuxExecutionManagedCoreLauncher } from './execution-managed-core-launcher.js'

type Account = ConstructorParameters<typeof LinuxExecutionManagedCoreLauncher>[0]['account']
type Problem = 'RECORD_UNVERIFIED' | 'ACCOUNT_UNVERIFIED'
const root = '/var/lib/crabot-user-sandbox', maximum = 99
const fail = (): never => { throw Object.assign(new ExecutionControlError('NOT_READY'), { root_stage: 'verify_user_registration' }) }
const sameFile = (a: fs.BigIntStats, b: fs.BigIntStats) => ['dev', 'ino', 'uid', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs'].every(
  key => a[key as keyof fs.BigIntStats] === b[key as keyof fs.BigIntStats])
const validUid = (uid: number) => Number.isSafeInteger(uid) && uid > 0 && uid <= 0xfffffffe

function directory(file: string, privateLeaf = false): fs.BigIntStats {
  if (fs.realpathSync(file) !== file) return fail()
  for (let p = file;; p = path.dirname(p)) {
    const info = fs.lstatSync(p, { bigint: true })
    if (!info.isDirectory() || info.uid !== 0n || info.mode & 0o7022n || p === file && privateLeaf && info.mode & 0o077n) return fail()
    if (p === '/') break
  }
  return fs.lstatSync(file, { bigint: true })
}

/** Read-only Root inventory. Does not acquire the settings writer, repair, sync or publish any registration. */
export class LinuxUserInstallationRegistry {
  private readonly original: fs.BigIntStats
  private readonly machine: string
  private readonly problems = new Map<number, Problem>()

  constructor(private readonly core_id: string, private readonly report?: (uid: number, reason: Problem) => void) {
    if (typeof core_id !== 'string' || !/^[a-f0-9]{64}$/.test(core_id)) fail()
    this.assertRoot()
    this.original = directory(root)
    this.machine = readLinuxUserMachineId()
  }

  read(): Account[] {
    this.assertCurrent()
    const entries = fs.opendirSync(root), uids: number[] = []
    try {
      for (let entry; (entry = entries.readSync()) !== null;) {
        const uid = Number(entry.name)
        if (uids.length >= maximum || !/^[1-9][0-9]*$/.test(entry.name) || !validUid(uid) || String(uid) !== entry.name || uids.includes(uid)) return fail()
        uids.push(uid)
      }
    } finally { entries.closeSync() }
    for (const uid of this.problems.keys()) if (!uids.includes(uid)) this.problems.delete(uid)
    const result: Account[] = []
    for (const uid of uids) {
      try {
        result.push(this.account(this.record(uid)))
        if (this.problems.get(uid) === 'RECORD_UNVERIFIED') this.problems.delete(uid)
      } catch { this.problem(uid, 'RECORD_UNVERIFIED') }
    }
    this.assertCurrent()
    return result
  }

  /** Exact retry observes the original registration without competing with the independent settings writer. */
  readInstallation(uid: number): LinuxUserInstallationRecord {
    this.assertCurrent()
    if (!validUid(uid)) return fail()
    try {
      const record = this.record(uid), actual = readLinuxUserAccount(uid)
      if (!isDeepStrictEqual(record.account, actual) || !isDeepStrictEqual(this.record(uid), record)) return fail()
      this.assertCurrent()
      this.problems.delete(uid)
      return structuredClone(record)
    } catch { this.problem(uid, 'ACCOUNT_UNVERIFIED'); return fail() }
  }

  verifyAccount(expected: Account) {
    this.assertCurrent()
    if (!expected || !validUid(expected.uid)) return fail()
    try {
      const record = this.record(expected.uid), original = this.account(record)
      if (!isDeepStrictEqual(original, expected)) return fail()
      const actual = readLinuxUserAccount(expected.uid)
      this.assertCurrent()
      if (!isDeepStrictEqual(record.account, actual) || !isDeepStrictEqual(this.record(expected.uid), record)) return fail()
      this.problems.delete(expected.uid)
      return actual
    } catch { this.problem(expected.uid, 'ACCOUNT_UNVERIFIED');return fail() }
  }

  private record(uid: number): LinuxUserInstallationRecord {
    this.assertCurrent()
    const leaf = path.join(root, String(uid)), before = directory(leaf, true), file = path.join(leaf, 'installation.json')
    const original = fs.lstatSync(file, { bigint: true })
    const record = copyLinuxUserInstallationRecord(new PrivateExecutionJournal<unknown>(leaf, 'installation.json', 16384).initial)
    const after = directory(leaf, true)
    if (before.dev !== after.dev || before.ino !== after.ino || !sameFile(original, fs.lstatSync(file, { bigint: true }))
      || record.account.uid !== uid || record.machine_id !== this.machine || record.core_id !== this.core_id) return fail()
    this.assertCurrent()
    return record
  }

  private account(r: LinuxUserInstallationRecord): Account {
    return { ...r.account, data_dir: r.data_dir, port_offset: 0, enabled: true, autostart: false,
      registration_binding: linuxUserRegistrationBinding(r) }
  }

  private assertRoot(): void {
    if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0) return fail()
  }

  private assertCurrent(): void {
    this.assertRoot()
    const info = directory(root)
    if (info.dev !== this.original.dev || info.ino !== this.original.ino || readLinuxUserMachineId() !== this.machine) return fail()
  }

  private problem(uid: number, reason: Problem): void {
    if (this.problems.get(uid) === reason) return
    if (!this.problems.has(uid) && this.problems.size >= maximum) return fail()
    this.problems.set(uid, reason)
    try { this.report?.(uid, reason) } catch { /* Diagnostics never grant or replace identity. */ }
  }
}
