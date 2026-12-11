import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { RuntimeRpcError } from 'crabot-shared'
import type { LinuxUserInstallationAccount, LinuxUserInstallationRecord } from './linux-user-installation-types.js'

const environment = { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C.UTF-8' }
const unavailable = () => new RuntimeRpcError('NOT_READY', '本机机器标识或 Linux 账号无法核验，请检查系统账号和本机个人安装登记。')
const canonical = (value: string) => Buffer.byteLength(value) <= 4096 && value === path.resolve(value)
  && value !== path.parse(value).root && !/[\u0000-\u001f\u007f]/.test(value)

function protectedParents(file: string): void {
  if (fs.realpathSync(file) !== file) throw unavailable()
  for (let directory = path.dirname(file);; directory = path.dirname(directory)) {
    const stat = fs.lstatSync(directory)
    if (!stat.isDirectory() || stat.uid !== 0 || stat.mode & 0o022) throw unavailable()
    if (directory === path.dirname(directory)) return
  }
}

function machineId(): string {
  const file = '/etc/machine-id'
  protectedParents(file)
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const original = fs.fstatSync(fd, { bigint: true })
    if (!original.isFile() || original.uid !== 0n || original.mode & 0o022n || original.nlink !== 1n || original.size > 64n) throw unavailable()
    const bytes = Buffer.alloc(65)
    let size = 0, count = 0
    while (size < bytes.length && (count = fs.readSync(fd, bytes, size, bytes.length - size, size)) > 0) size += count
    const after = fs.fstatSync(fd, { bigint: true })
    if (size > 64 || size !== Number(original.size) || ['dev', 'ino', 'uid', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs'].some(
      key => after[key as keyof typeof after] !== original[key as keyof typeof original])) throw unavailable()
    const value = bytes.subarray(0, size).toString('utf8')
    if (!/^[a-f0-9]{32}\n?$/.test(value)) throw unavailable()
    return value.slice(0, 32)
  } finally { fs.closeSync(fd) }
}

function account(uid: number): LinuxUserInstallationAccount {
  protectedParents('/usr/bin/getent')
  const program = fs.lstatSync('/usr/bin/getent')
  if (!program.isFile() || program.uid !== 0 || program.mode & 0o022 || !(program.mode & 0o111)) throw unavailable()
  const output = execFileSync('/usr/bin/getent', ['passwd', String(uid)], {
    env: environment, cwd: '/', encoding: 'utf8', timeout: 5000, maxBuffer: 16384, killSignal: 'SIGKILL',
  })
  const lines = output.replace(/\n$/, '').split('\n'), fields = lines[0].split(':')
  const [user, , actualUid, gid, , home] = fields
  if (lines.length !== 1 || fields.length !== 7 || actualUid !== String(uid) || !/^(0|[1-9][0-9]*)$/.test(gid)
    || !Number.isSafeInteger(Number(gid)) || Number(gid) > 0xfffffffe
    || !user || Buffer.byteLength(user) > 256 || /[\s\u0000-\u001f\u007f/:]/.test(user) || !canonical(home)) throw unavailable()
  return { uid, gid: Number(gid), user, home }
}

/** Root's actual fixed system identity sources only; no environment-selected files or caller username. */
function assertRoot(): void {
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0) throw unavailable()
}

export function readLinuxUserMachineId(): string {
  assertRoot()
  try { return machineId() } catch { throw unavailable() }
}

export function readLinuxUserAccount(uid: number): LinuxUserInstallationAccount {
  assertRoot()
  if (!Number.isSafeInteger(uid) || uid <= 0 || uid > 0xfffffffe) throw unavailable()
  try { return account(uid) } catch { throw unavailable() }
}

export function readLinuxUserInstallationIdentity(uid: number): Pick<LinuxUserInstallationRecord, 'machine_id' | 'account'> {
  try { return { account: readLinuxUserAccount(uid), machine_id: readLinuxUserMachineId() } }
  catch { throw unavailable() }
}
