import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { RuntimeRpcError } from 'crabot-shared'
import type { UserSandboxStatus } from 'crabot-shared/dist/execution-protection-status.js'
import type { CreateUserSandboxSettingAuthority } from './user-sandbox-setting-channel.js'
import { WindowsSandboxSettings } from './windows-user-sandbox-setting.js'
import { WindowsSettingOwnerProcess } from './windows-user-sandbox-hello.js'

const helper = 'crabot-native/build/Release/crabot-user-sandbox-owner.exe'
const unavailable = () => new RuntimeRpcError('NOT_READY', '无法核验本机的原安装或沙盒设置，请检查安装并重试。')
function bytes(file: string, max: number): Buffer {
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size < 1 || stat.size > max) throw unavailable()
  const fd = fs.openSync(file, fs.constants.O_RDONLY)
  try {
    const open = fs.fstatSync(fd), data = Buffer.alloc(stat.size)
    if (!open.isFile() || open.nlink !== 1 || open.size !== stat.size || open.dev !== stat.dev || open.ino !== stat.ino) throw unavailable()
    let offset = 0
    while (offset < data.length) {
      const read = fs.readSync(fd, data, offset, data.length - offset, offset)
      if (!read) throw unavailable()
      offset += read
    }
    if (fs.fstatSync(fd).size !== data.length) throw unavailable()
    return data
  } finally { fs.closeSync(fd) }
}
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex')

/** The registered desktop and its selected inventory are the only sources of installation identity and helper bytes. */
export function windowsUserSandboxForCore(coreRoot: string, dataDir: string, running: 'enabled' | 'disabled') {
  const native = require('../../scripts/lib/process-identity.cjs')
  const { locateDesktopCore } = require('../../scripts/lib/desktop-installation.cjs')
  const { ensurePrivateDataRoot } = require('../../scripts/lib/desktop-management.cjs')
  const installed = locateDesktopCore(coreRoot)
  if (!installed || installed.coreRoot !== coreRoot || installed.dataDir !== dataDir || native.isWindowsExecutionStandardUser() !== true
    || running !== 'enabled' && running !== 'disabled') throw unavailable()
  const { installation_id, owner } = installed.record, release = installed.selection.core_id
  const controlParent = path.join(installed.root, 'app'), control = path.join(controlParent, 'sandbox-settings')
  const relative = path.relative(dataDir, control)
  if (!(relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))) throw unavailable()
  const pins: object[] = []
  const pin = (dir: string): { identity: string } => {
    const handle = native.pinDirectory(dir)
    pins.push(handle)
    return handle
  }
  let selected: { owner: string; file_id: string; machine_id: string; system_root: string; fresh: boolean } | undefined
  let closed = false
  const releaseFiles = () => {
    if (closed) return
    closed = true
    try { if (selected) native.closeWindowsSandboxSettings(selected) }
    finally { while (pins.length) native.releaseDirectoryPin(pins.pop()) }
  }
  let settings: WindowsSandboxSettings | undefined
  try {
    pin(controlParent)
    const dataId = pin(dataDir).identity
    ensurePrivateDataRoot(control)
    const directory = pin(control)
    const original = selected = native.openWindowsSandboxSettings(directory) as NonNullable<typeof selected>
    const current = () => {
      if (closed) throw unavailable()
      const at = locateDesktopCore(coreRoot)
      if (!at || at.coreRoot !== coreRoot || at.root !== installed.root || at.dataDir !== dataDir || at.record.owner !== owner
        || at.record.installation_id !== installation_id || at.selection.core_id !== release || native.isWindowsExecutionStandardUser() !== true) throw unavailable()
      const identity = native.inspectWindowsSandboxSettings(original)
      if (original.owner !== owner || identity.owner !== owner || identity.machine_id !== original.machine_id
        || identity.file_id !== original.file_id || identity.system_root !== original.system_root) throw unavailable()
    }
    current()
    // A crashed SQLite writer may have left its original rollback journal; validate it before opening for recovery.
    const directoryReader = fs.opendirSync(control)
    try {
      for (let entry = directoryReader.readSync(); entry; entry = directoryReader.readSync()) {
        if (entry.name === 'owner.lock' || entry.name === 'settings.sqlite') continue
        const file = path.join(control, entry.name), stat = fs.lstatSync(file)
        if (entry.name !== 'settings.sqlite-journal' || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1
          || stat.size > 131072 || native.isOwnerOnlyFile(file) !== true) throw unavailable()
      }
    } finally { directoryReader.closeSync() }
    const store = settings = new WindowsSandboxSettings({ file: path.join(control, 'settings.sqlite'), fresh: original.fresh,
      binding: { installation_id, owner, machine_id: original.machine_id, file_id: original.file_id, data_id: dataId }, assertCurrent: current, close: releaseFiles })
    if (running === 'disabled' && store.startupPolicy() !== 'disabled') throw unavailable()

    const binary = path.join(coreRoot, helper), cwd = path.dirname(binary)
    const logon = (): string => native.windowsSandboxSettingLogon()
    const agent = new WindowsSettingOwnerProcess({
      spawn: action => spawn(binary, [action], { cwd, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
        env: { SystemRoot: original.system_root, windir: original.system_root, Path: path.join(original.system_root, 'System32') } }),
      bind: (pid, session) => {
        current()
        const child = native.inspectProcess(pid)
        if (child.pid !== pid || child.owner !== owner || native.bindWindowsSandboxSettingHelper(original, pid, child.started, session) !== true) throw unavailable()
      },
    })
    const active = new AbortController()
    let availableLogon: string | undefined
    // Capability is sampled at startup without requesting consent. Status reads never open an authentication window.
    const readiness = (async () => {
      native.pinWindowsSandboxSettingHelper(original, pin(cwd))
      const inventory = bytes(path.join(coreRoot, 'core-files.json'), 64 * 1024 * 1024)
      if (sha(inventory) !== release) throw unavailable()
      const index = JSON.parse(inventory.toString('utf8')), record = index.files?.[helper], image = bytes(binary, 8 * 1024 * 1024)
      if (index.schema_version !== 1 || record?.type !== 'file' || record.size !== image.length || record.sha256 !== sha(image)) throw unavailable()
      const session = logon()
      await agent.run('availability', randomUUID(), session, active.signal, Date.now() + 2500)
      current()
      if (logon() === session) availableLogon = session
    })().catch(() => {})
    const available = () => {
      try { return !!availableLogon && logon() === availableLogon }
      catch { return false }
    }
    const createUserSandboxSettingAuthority: CreateUserSandboxSettingAuthority = requireCurrent => store.authority(running, {
      requireCurrent, logon,
      authenticate: async (change, signal, session) => {
        await readiness
        if (!available() || session !== availableLogon) throw unavailable()
        await agent.run('verify', change.challenge_id, session, signal, change.expires_at)
      },
    })
    return {
      observedAt: new Date().toISOString(),
      createUserSandboxSettingAuthority,
      async observe(): Promise<UserSandboxStatus> {
        await readiness
        const { desired_policy, running_policy, settings_revision } = store.read(running)
        return { platform: 'win32', desired_policy, running_policy, settings_revision, owner_verification: available() ? 'available' : 'unavailable' }
      },
      close() { active.abort(); agent.close(); store.close() },
    }
  } catch {
    if (settings) settings.close()
    else releaseFiles()
    throw unavailable()
  }
}
