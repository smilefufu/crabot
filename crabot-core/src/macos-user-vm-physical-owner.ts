import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { RuntimeRpcError, type WorkerProcessIdentity } from 'crabot-shared'
import { ExecutionPlatformRecordFile } from './execution-platform-record-file.js'
import { createMacUserSandboxVmCarrier } from './macos-user-vm-carrier.js'
import { macVmTerminalContent } from './macos-user-vm-terminal.js'
import { bindMacUserGuestHost } from './macos-user-guest-session.js'
import { isMacUserVmInitialization, isMacUserVmOriginalIntent, isMacUserVmOwnerBinding, isMacUserVmOwnerRecord, macVmInitialization, sameMacVmOriginalFile } from './macos-user-vm-record.js'
import type { macGuestWorkClient } from './macos-user-guest-work-client.js'
import type { MacUserVmInitialization, MacUserVmOriginalFile, MacUserVmOriginalIntent, MacUserVmOwnerBinding, MacUserVmOwnerRecord, MacUserSandboxVmTerminalBinding } from './macos-user-vm-types.js'

/** Produced by the installed local startup facility, never from an Agent/Guest request. */
export interface MacUserVmSelectedInstallation {
  installRoot: string
  coreRoot: string
  dataDir: string
  registrationDir: string
  scope: 'user' | 'desktop'
  releaseId: string
  node: string
  coreGeneration: string
  assertCurrent(): void
}
const unavailable = (): never => { throw new RuntimeRpcError('NOT_READY', '原执行环境的记录或归属无法核实。请保留原安装和私有盘，在管理后台重试。') }
const readFlags = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW
const directoryFlags = readFlags | fs.constants.O_DIRECTORY
const uid = () => {
  const owner = process.getuid?.()
  if (process.platform !== 'darwin' || !owner || process.geteuid?.() !== owner) return unavailable()
  return owner
}
let localNative: { inspectProcess(pid: number): WorkerProcessIdentity | null; inspectMacVmOriginal(fd: number): MacUserVmOriginalFile
  lockMacVmWriter(fd: number): boolean; macVmMachineBinding(id: string): string } | undefined
function native(): NonNullable<typeof localNative> {
  return localNative ??= require(require('../../scripts/lib/native-build.cjs').resolveNative(path.resolve(__dirname, '../..')))
}
function fileId(fd: number): MacUserVmOriginalFile { return native().inspectMacVmOriginal(fd) }
function differentOriginal(expected: MacUserVmOriginalFile, observed: MacUserVmOriginalFile, changedBoot: boolean) {
  // Across boots, a device number alone cannot identify a replacement.
  return !changedBoot && (expected.device !== observed.device || expected.inode !== observed.inode)
    || !!expected.persistent && !!observed.persistent && !isDeepStrictEqual(expected.persistent, observed.persistent)
}
function pinned(fd: number, name: string, directory: boolean, privateOnly: boolean) {
  if (name !== fs.realpathSync(name)) unavailable()
  const stat = fs.fstatSync(fd, { bigint: true }), linked = fs.lstatSync(name, { bigint: true })
  if (stat.dev !== linked.dev || stat.ino !== linked.ino || stat.uid !== linked.uid || stat.mode !== linked.mode
    || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n)
    || stat.uid !== 0n && stat.uid !== BigInt(uid()) || stat.mode & 0o022n
    || privateOnly && (stat.uid !== BigInt(uid()) || (stat.mode & 0o7777n) !== (directory ? 0o700n : 0o600n))) unavailable()
  return stat
}
// Descriptor numbers may be reused while the profile and signed VMM are being verified.
function observeBootFile(fd: number, label: string): (selectedFd?: number) => void {
  const owner = BigInt(uid())
  const stamp = (descriptor: number) => {
    try {
      const file = fs.fstatSync(descriptor, { bigint: true })
      if (file.isFile() && file.nlink === 1n && (file.uid === 0n || file.uid === owner) && !(file.mode & 0o022n)
        && file.size > 0n && file.size <= 512n * 1024n * 1024n) return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs]
    } catch { /* No original stat for a closed descriptor. */ }
    return null
  }
  const original = stamp(fd)
  return selectedFd => {
    try {
      // Native independently requires O_RDONLY and verifies the full sealed digest before configuring the guest.
      if (original && isDeepStrictEqual(original, stamp(fd)) && (selectedFd === undefined || isDeepStrictEqual(original, stamp(selectedFd)))
        && fs.readSync(fd, Buffer.alloc(1), 0, 1, 0) === 1) return
    } catch { /* A write-only or closed descriptor cannot supply the guest. */ }
    throw new RuntimeRpcError('NOT_READY', '本次私有虚拟机的' + label + '文件已变化、无法读取或不符合发行要求。请使用原安装包修复执行保护后，在管理后台重试。')
  }
}
function terminalSnapshot(fd: number, name: string) {
  const inspect = () => pinned(fd, name, false, true), before = inspect()
  if (before.size > 8192n) unavailable()
  const bytes = Buffer.alloc(Number(before.size))
  let count = 0
  while (count < bytes.length) {
    const read = fs.readSync(fd, bytes, count, bytes.length - count, count)
    if (!read) unavailable()
    count += read
  }
  const requireCurrent = () => {
    const after = inspect()
    if ((['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const).some(key => before[key] !== after[key])) unavailable()
  }
  requireCurrent()
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex'), requireCurrent }
}
export function macVmHostBoot(): string {
  const id = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'],
    { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LANG: 'C' }, timeout: 1000, maxBuffer: 256 }).trim().toLowerCase()
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) unavailable()
  return id
}
export const macVmRegistration = 'macos-vm-installation.json'
export const macVmFacility = 'macos-user-vm'
export const macVmRecord = 'vm-owner.json'
export const macVmWriter = 'writer'
export { native as macVmNative, pinned as checkMacVmPath, uid as macVmUid }
type PhysicalProfile = Pick<MacUserVmOriginalIntent, 'vm_id' | 'kernel_sha256' | 'initrd_sha256' | 'cpu_count' | 'memory_bytes'>

/** One live OS writer. The file class checks the current UID, fixed private record, parent chain and durable replacement. */
export class MacUserVmPhysicalOwner {
  private readonly pins = new Map<string, { fd: number; directory: boolean; privateOnly: boolean }>()
  private readonly facility: string
  private readonly enrollment: ExecutionPlatformRecordFile<{ version: 1; binding: MacUserVmOwnerBinding }>
  private readonly record: ExecutionPlatformRecordFile<MacUserVmOwnerRecord>
  private readonly binding: MacUserVmOwnerBinding
  private closed = false
  private stopping?: Promise<void>
  private launching?: Promise<unknown>
  private live?: { open: ReturnType<typeof macGuestWorkClient>; stop(): Promise<'stopped' | 'not_started' | 'unknown'> }
  private confirmCurrentExit?: () => void
  private currentCarrier?: ReturnType<typeof createMacUserSandboxVmCarrier>

  constructor(private readonly selected: MacUserVmSelectedInstallation) {
    uid()
    selected.assertCurrent()
    this.facility = path.join(selected.dataDir, macVmFacility)
    try {
      this.pin(selected.installRoot, true, false)
      this.pin(selected.dataDir, true, false)
      this.pin(selected.registrationDir, true, selected.scope === 'desktop')
      this.pin(this.facility, true, true)
      const writer = this.pin(path.join(this.facility, macVmWriter), false, true)
      if (native().lockMacVmWriter(writer) !== true) unavailable()
      this.enrollment = new ExecutionPlatformRecordFile(path.join(selected.registrationDir, macVmRegistration),
        65536, () => this.checkPins(), value => {
          if (value?.version !== 1 || Object.keys(value).sort().join(',') !== 'binding,version' || !isMacUserVmOwnerBinding(value.binding)) unavailable()
          return value
        }, unavailable)
      this.binding = this.enrollment.confirmDurable()?.binding ?? unavailable()
      this.assertOwner()
      this.record = new ExecutionPlatformRecordFile(path.join(this.facility, macVmRecord), 65536, () => this.assertOwner(),
        value => isMacUserVmOwnerRecord(value) && isDeepStrictEqual(value.binding, this.binding) ? value : unavailable(), unavailable, true)
      if (!this.record.confirmDurable()) unavailable()
    } catch (error) { this.close(); throw error }
  }

  close(): void {
    this.closed = true
    for (const item of this.pins.values()) fs.closeSync(item.fd)
    this.pins.clear()
  }
  currentWork(): ReturnType<typeof macGuestWorkClient> | undefined {
    this.assertOwner()
    return this.stopping ? undefined : this.live?.open
  }

  closeForCore(): Promise<void> {
    return this.stopping ??= Promise.resolve().then(() => this.stopCurrentVm())
  }

  private async stopCurrentVm(): Promise<void> {
    if (this.closed) return
    // A native process may already have been spawned while its binding is still pending.
    await this.launching?.catch(() => {})
    await this.live?.stop()
    this.confirmCurrentExit?.()
    this.close()
  }

  private pin(name: string, directory: boolean, privateOnly: boolean): number {
    const prior = this.pins.get(name)
    if (prior) { pinned(prior.fd, name, directory, privateOnly); return prior.fd }
    const fd = fs.openSync(name, directory ? directoryFlags : fs.constants.O_RDWR | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW)
    try {
      pinned(fd, name, directory, privateOnly)
      this.pins.set(name, { fd, directory, privateOnly })
      return fd
    } catch (error) { fs.closeSync(fd); throw error }
  }
  private checkPins(): void {
    if (this.closed || this.selected.assertCurrent() !== undefined) unavailable()
    for (const [name, pin] of this.pins) pinned(pin.fd, name, pin.directory, pin.privateOnly)
  }
  assertOwner(): void {
    this.checkPins()
    const s = this.selected, b = this.binding, actualUid = uid()
    if (!isDeepStrictEqual(this.enrollment.read()?.binding, b) || b.owner_uid !== actualUid || b.install_scope !== s.scope
      || b.install_root !== s.installRoot || b.data_dir !== s.dataDir || b.machine_binding_sha256 !== native().macVmMachineBinding(b.installation_id)
      || b.instance_id !== createHash('sha256').update(String(actualUid) + '\0' + s.dataDir).digest('hex')) unavailable()
    const anchors: [string, MacUserVmOriginalFile][] = [[s.installRoot, b.install_identity], [s.dataDir, b.data_identity],
      [this.facility, b.facility_identity], [path.join(this.facility, macVmWriter), b.writer_identity]]
    for (const [name, original] of anchors) {
      const observed = fileId(this.pins.get(name)!.fd)
      if (!sameMacVmOriginalFile(original, observed, original.device !== observed.device)) unavailable()
    }
  }
  read(): MacUserVmOwnerRecord {
    const value = this.record.read() ?? unavailable()
    this.assertOwner()
    return value
  }
  private persist(prior: MacUserVmOwnerRecord, next: MacUserVmOwnerRecord): void {
    this.record.write(next, current => { if (!isDeepStrictEqual(current, prior)) unavailable() })
    if (!isDeepStrictEqual(this.record.confirmDurable(), next)) unavailable()
    this.assertOwner()
  }

  private terminalPath(terminal: MacUserVmOriginalFile): string {
    const entry = [0, 1].map(slot => path.join(this.facility, 'terminal-' + slot)).find(name => {
      try {
        const s = fs.lstatSync(name, { bigint: true })
        return String(s.dev) === terminal.device && String(s.ino) === terminal.inode
      } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
    })
    return entry ?? unavailable()
  }
  private firstDisk(boot: string, confirm: boolean) {
    const file = new ExecutionPlatformRecordFile<MacUserVmInitialization>(path.join(this.selected.dataDir, macVmInitialization),
      65536, () => this.assertOwner(), value => isMacUserVmInitialization(value) ? value : unavailable(), unavailable)
    const job = confirm ? file.confirmDurable() : file.read()
    if (!job) return
    if (!job.first_disk || !job.registration_source || !isDeepStrictEqual(job.binding, this.binding)) return unavailable()
    const name = path.join(this.selected.registrationDir, macVmRegistration), fd = fs.openSync(name, readFlags)
    try {
      pinned(fd, name, false, true)
      const acrossBoot = job.host_boot_id !== boot
      if (!sameMacVmOriginalFile(job.registration_source, fileId(fd), acrossBoot) || !isDeepStrictEqual(file.read(), job)) unavailable()
      this.assertOwner()
      return { reference: job.first_disk, acrossBoot }
    } finally { fs.closeSync(fd) }
  }
  /** Records a qualified profile before spawn. It does not launch a carrier or admit guest work. */
  reserve(profile: PhysicalProfile, diskFd: number, terminalFd: number, expectedNativeSha256?: string): MacUserVmOriginalIntent {
    const prior = this.read(), core = native().inspectProcess(process.pid), boot = macVmHostBoot()
    if (prior.physical_outcome === 'held' || !core || core.pid !== process.pid || core.executable !== this.selected.node
      || core.owner !== String(uid()) || diskFd === terminalFd) unavailable()
    const disk = pinned(diskFd, path.join(this.facility, 'disk.raw'), false, true), diskId = fileId(diskFd), terminal = fileId(terminalFd)
    const targetName = this.terminalPath(terminal)
    if (disk.size <= 0n || disk.size > BigInt(Number.MAX_SAFE_INTEGER)
      || prior.original && (!sameMacVmOriginalFile(prior.original.disk, diskId, prior.original.host_boot_id !== boot)
        || BigInt(prior.original.disk.bytes) !== disk.size || prior.original.vm_id === profile.vm_id)
      || prior.original && sameMacVmOriginalFile(prior.original.terminal, terminal, prior.original.terminal.device !== terminal.device)) unavailable()
    const { program, sha256 } = require('../../scripts/lib/native-build.cjs').inspectMacUserSandboxVm(this.selected.coreRoot, expectedNativeSha256)
    const original = { ...profile, host_boot_id: boot, core_generation: this.selected.coreGeneration, core: core!,
      selected_core_id: this.selected.releaseId, native_executable: program, native_sha256: sha256,
      disk: { ...diskId, bytes: Number(disk.size) }, terminal, native: null }
    if (!isMacUserVmOriginalIntent(original, uid())) unavailable()
    const next: MacUserVmOwnerRecord = { ...prior, original, physical_outcome: 'held' }
    if (prior.original) next.previous_terminal = this.rotateTerminal(prior, boot, diskFd, terminalFd, targetName)
    else {
      const first = this.firstDisk(boot, true) ?? unavailable()
      const current = pinned(diskFd, path.join(this.facility, 'disk.raw'), false, true)
      if (!sameMacVmOriginalFile(first.reference, fileId(diskFd), first.acrossBoot) || current.size !== BigInt(first.reference.bytes)
        || pinned(terminalFd, targetName, false, true).size !== 0n) unavailable()
    }
    this.persist(prior, next)
    return original
  }

  private rotateTerminal(prior: MacUserVmOwnerRecord, boot: string, diskFd: number, targetFd: number, targetName: string) {
    const current = prior.original!, outcome = prior.physical_outcome, previous = prior.previous_terminal
    if (!current.native || !outcome || outcome === 'held' || outcome === 'host_rebooted' && boot === current.host_boot_id) return unavailable()
    const other = path.basename(targetName) === 'terminal-0' ? 'terminal-1' : 'terminal-0'
    const currentName = path.join(this.facility, other), currentFd = fs.openSync(currentName, readFlags)
    try {
      const checkSources = () => {
        if (!isDeepStrictEqual(this.read(), prior) || macVmHostBoot() !== boot
          || pinned(diskFd, path.join(this.facility, 'disk.raw'), false, true).size !== BigInt(current.disk.bytes)
          || !sameMacVmOriginalFile(current.disk, fileId(diskFd), boot !== current.host_boot_id)
          || !sameMacVmOriginalFile(current.terminal, fileId(currentFd), boot !== current.host_boot_id)
          || previous && !sameMacVmOriginalFile(previous.terminal, fileId(targetFd), boot !== previous.host_boot_id)) unavailable()
      }
      checkSources()
      if (!isDeepStrictEqual(this.record.confirmDurable(), prior)) unavailable()
      const settled = terminalSnapshot(currentFd, currentName)
      if (settled.bytes.length) {
        const receipt = macVmTerminalContent(settled.bytes, this.terminalBinding(current, current.native))
        if (outcome !== 'host_rebooted' && receipt.event !== outcome) unavailable()
      } else if (outcome !== 'host_rebooted') unavailable()
      const target = terminalSnapshot(targetFd, targetName)
      if (target.bytes.length && (!previous || previous.sha256 !== target.sha256)) {
        throw new RuntimeRpcError('NOT_READY', '备用退出记录的来源或内容无法核验。请保留原安装和私有盘，恢复原记录后从管理后台重试。')
      }
      checkSources()
      settled.requireCurrent()
      target.requireCurrent()
      if (previous) {
        if (target.bytes.length) fs.ftruncateSync(targetFd, 0)
        // A verified empty previous slot may have been cleared before its last sync completed.
        fs.fsyncSync(targetFd)
      }
      checkSources()
      settled.requireCurrent()
      if (pinned(targetFd, targetName, false, true).size !== 0n) unavailable()
      return { host_boot_id: current.host_boot_id, terminal: current.terminal, sha256: settled.sha256 }
    } finally { fs.closeSync(currentFd) }
  }

  /** Local qualified owner only. The caller holds its four original descriptors until confirmed physical exit. */
  async launchQualified(profile: PhysicalProfile, materials: readonly [number, number, number, number], requireProfile: () => Promise<void>) {
    if (this.closed || this.stopping || this.launching) unavailable()
    const attempt = this.startQualified(profile, materials, requireProfile)
    this.launching = attempt
    try { return await attempt } finally { this.launching = undefined }
  }

  private async startQualified(profile: PhysicalProfile, materials: readonly [number, number, number, number], requireProfile: () => Promise<void>) {
    const plan = { ...profile }, fds: [number, number, number, number] = [...materials]
    if (new Set(fds).size !== 4 || fds.some(fd => !Number.isSafeInteger(fd) || fd <= 2)) unavailable()
    const bootFiles = [observeBootFile(fds[0], 'Linux 内核'), observeBootFile(fds[1], '启动映像（initrd）')]
    const requireQualified = async () => {
      if (this.stopping || await requireProfile() !== undefined || this.stopping) unavailable()
    }
    await requireQualified()
    const { verifyMacUserVmProgram } = require('../../scripts/lib/macos-vm-release.cjs')
    const { sha256 } = await verifyMacUserVmProgram(this.selected.coreRoot)
    await requireQualified()
    for (const check of bootFiles) check()
    if (this.read().physical_outcome === 'held') unavailable()
    const { openMacUserVmGuestMaterials } = require('../../scripts/lib/macos-vm-guest-materials.cjs')
    const release = await openMacUserVmGuestMaterials(this.selected.coreRoot, this.selected.releaseId).catch(unavailable)
    try {
      await requireQualified()
      try { release.assertCurrent() } catch { return unavailable() }
      if (release.kernelSha256 !== plan.kernel_sha256 || release.initrdSha256 !== plan.initrd_sha256) unavailable()
      bootFiles[0](release.kernelFd)
      bootFiles[1](release.initrdFd)
    } finally { release.close() }
    if (this.stopping) unavailable()
    const original = this.reserve(plan, fds[2], fds[3], sha256), { disk, terminal } = original
    const currentOriginal = () => {
      const prior = this.read()
      if (!prior.original || !isDeepStrictEqual({ ...prior.original, native: null }, original) || original.host_boot_id !== macVmHostBoot()
        || !isDeepStrictEqual(original.core, native().inspectProcess(process.pid)) || original.core_generation !== this.selected.coreGeneration
        || original.selected_core_id !== this.selected.releaseId
        || require('../../scripts/lib/native-build.cjs').resolveMacUserSandboxVm(this.selected.coreRoot, original.native_sha256) !== original.native_executable
        || !sameMacVmOriginalFile(disk, fileId(fds[2]), false) || !sameMacVmOriginalFile(terminal, fileId(fds[3]), false)
        || pinned(fds[2], path.join(this.facility, 'disk.raw'), false, true).size !== BigInt(disk.bytes)
        || pinned(fds[3], this.terminalPath(terminal), false, true).size > 8192n) unavailable()
      return prior
    }
    const carrier = createMacUserSandboxVmCarrier(this.selected.coreRoot, {
      assertOwner: () => this.assertOwner(), requireCurrent: async () => {
        await requireQualified()
        if (currentOriginal().physical_outcome !== 'held') unavailable()
        for (const check of bootFiles) check()
      },
      bindOriginal: binding => this.bindOriginal(binding), confirmTerminalDirectory: binding => this.confirmTerminalDirectory(binding),
      commitPhysicalOutcome: (binding, outcome) => {
        const prior = currentOriginal()
        this.confirmTerminalDirectory(binding)
        if (prior.physical_outcome === outcome && isDeepStrictEqual(this.record.confirmDurable(), prior)) return
        if (prior.physical_outcome !== 'held') unavailable()
        this.persist(prior, { ...prior, physical_outcome: outcome })
      },
    })
    this.currentCarrier = carrier
    this.confirmCurrentExit = () => {
      currentOriginal()
      const outcome = this.recover(), settled = currentOriginal()
      if (outcome !== 'stopped' && outcome !== 'not_started' || outcome !== settled.physical_outcome
        || !isDeepStrictEqual(this.record.confirmDurable(), settled)) unavailable()
    }
    const live = await carrier.launch({ ...plan, disk: { device: disk.device, inode: disk.inode, bytes: disk.bytes },
      terminal: { device: terminal.device, inode: terminal.inode } }, fds)
    let binding: ReturnType<typeof bindMacUserGuestHost> | undefined
    let stopping = false
    const bindGuestChannels = async () => {
      if (binding || stopping || this.stopping) unavailable()
      binding = bindMacUserGuestHost(live.transport, () => {
        const prior = currentOriginal(), nativeProcess = prior.original?.native
        if (stopping || this.stopping || prior.physical_outcome !== 'held' || !nativeProcess || !isDeepStrictEqual(nativeProcess, native().inspectProcess(nativeProcess.pid))) unavailable()
        return { installation_id: this.binding.installation_id, instance_id: this.binding.instance_id,
          core_generation: original.core_generation, vm_id: original.vm_id }
      })
      return binding
    }
    const open: ReturnType<typeof macGuestWorkClient> = async limits => {
      const check = async () => {
        await requireQualified()
        if (this.live?.open !== open || stopping || currentOriginal().physical_outcome !== 'held') unavailable()
      }
      await check()
      const { openWork } = await (binding ?? bindGuestChannels())
      const result = await openWork(limits)
      try { await check(); return result } catch (error) { result.client.close(); throw error }
    }
    const stop = async () => {
      stopping = true
      const outcome = await live.stop()
      if (outcome !== 'unknown' && this.live?.open === open) {
        this.live = undefined
        this.confirmCurrentExit = undefined
      }
      return outcome
    }
    this.live = { open, stop }
    if (this.stopping) { await stop(); return unavailable() }
    return { ...live, stop, bindGuestChannels }
  }

  /** Only the selected carrier's actual new OS child can complete the pre-configure write. */
  bindOriginal(binding: MacUserSandboxVmTerminalBinding): void {
    const prior = this.read(), original = prior.original, self = native().inspectProcess(process.pid)
    const subject = binding.subject, child = native().inspectProcess(subject.pid)
    if (!original || original.native || prior.physical_outcome !== 'held' || !isDeepStrictEqual(original.core, self)
      || original.core_generation !== this.selected.coreGeneration || original.selected_core_id !== this.selected.releaseId
      || original.host_boot_id !== macVmHostBoot() || binding.host_boot_id !== original.host_boot_id
      || binding.vm_id !== original.vm_id || binding.terminal.device !== original.terminal.device || binding.terminal.inode !== original.terminal.inode
      || !self || subject.parent_pid !== self.pid || subject.parent_started !== self.started || subject.owner_uid !== uid()
      || !child || child.parent !== self.pid || child.owner !== self.owner || child.started !== binding.started
      || child.executable !== original.native_executable) return unavailable()
    const build = require('../../scripts/lib/native-build.cjs')
    if (build.resolveMacUserSandboxVm(this.selected.coreRoot, original.native_sha256) !== child.executable) unavailable()
    this.persist(prior, { ...prior, original: { ...original, native: child } })
  }

  confirmTerminalDirectory(binding: MacUserSandboxVmTerminalBinding): void {
    const original = this.read().original
    if (!original?.native || original.vm_id !== binding.vm_id || original.host_boot_id !== binding.host_boot_id
      || original.core.pid !== binding.subject.parent_pid || original.core.started !== binding.subject.parent_started
      || String(binding.subject.owner_uid) !== original.core.owner || original.native.pid !== binding.subject.pid
      || original.native.started !== binding.started || original.terminal.device !== binding.terminal.device
      || original.terminal.inode !== binding.terminal.inode) unavailable()
    fs.fsyncSync(this.pins.get(this.facility)!.fd)
    this.assertOwner()
  }

  /** Reconcile only the VM's host reservation. Guest work and its ledger stay untouched. */
  recover(): MacUserVmOwnerRecord['physical_outcome'] {
    const outcome = this.recoverOriginal()
    return outcome === 'STORAGE_UNAVAILABLE' ? 'held' : outcome
  }

  recoverStatusReason(): 'STORAGE_UNAVAILABLE' | 'PRIOR_RUNTIME_UNSETTLED' | 'CONTROL_UNVERIFIED' | undefined {
    if (!this.read().original) {
      const first = this.firstDisk(macVmHostBoot(), false)
      if (!first) return 'STORAGE_UNAVAILABLE'
      const name = path.join(this.facility, 'disk.raw')
      let fd: number
      try { fd = fs.openSync(name, readFlags) } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'STORAGE_UNAVAILABLE'
        throw error
      }
      try {
        const size = pinned(fd, name, false, true).size, identity = fileId(fd)
        if (size !== BigInt(first.reference.bytes) || differentOriginal(first.reference, identity, first.acrossBoot)) return 'STORAGE_UNAVAILABLE'
        if (!sameMacVmOriginalFile(first.reference, identity, first.acrossBoot)) return 'CONTROL_UNVERIFIED'
        return
      } finally { fs.closeSync(fd) }
    }
    try {
      const outcome = this.recoverOriginal(true)
      if (outcome !== 'STORAGE_UNAVAILABLE') return outcome === 'held' ? 'PRIOR_RUNTIME_UNSETTLED' : undefined
    } catch (error) {
      const failure = error as NodeJS.ErrnoException
      if (failure.code !== 'ENOENT' || failure.path !== path.join(this.facility, 'disk.raw')) throw error
    }
    const { original, physical_outcome } = this.read()
    if (original && physical_outcome !== 'held') return 'STORAGE_UNAVAILABLE'
    if (original?.native) {
      const { probeKnownProcessExit } = require('../../scripts/lib/known-process-exit.cjs')
      try {
        if (probeKnownProcessExit([original.core, original.native]).state === 'stopped') return 'STORAGE_UNAVAILABLE'
      } catch { /* The earlier process generation is still unverified. */ }
    }
    return 'PRIOR_RUNTIME_UNSETTLED'
  }

  private recoverOriginal(inspectSettledDisk = false): MacUserVmOwnerRecord['physical_outcome'] | 'STORAGE_UNAVAILABLE' {
    const prior = this.read(), original = prior.original, held = prior.physical_outcome === 'held'
    if (!original?.native || !held && !inspectSettledDisk) return prior.physical_outcome
    if (held && this.currentCarrier && isDeepStrictEqual(original.core, native().inspectProcess(process.pid))) {
      const result = this.currentCarrier.reobserve(this.terminalBinding(original, original.native))
      return result === 'unknown' ? 'held' : result
    }
    const build = require('../../scripts/lib/native-build.cjs')
    const programStillMatches = () => {
      try { return this.selected.releaseId === original.selected_core_id && this.selected.node === original.core.executable
        && build.resolveMacUserSandboxVm(this.selected.coreRoot, original.native_sha256) === original.native_executable }
      catch { return false }
    }
    if (!programStillMatches()) return prior.physical_outcome
    const boot = macVmHostBoot(), changedBoot = boot !== original.host_boot_id
    const matches = (expected: MacUserVmOriginalFile, fd: number) => sameMacVmOriginalFile(expected, fileId(fd), changedBoot)
    const diskName = path.join(this.facility, 'disk.raw'), disk = fs.openSync(diskName, readFlags)
    try {
      const diskStat = pinned(disk, diskName, false, true)
      if (diskStat.size !== BigInt(original.disk.bytes)) return 'STORAGE_UNAVAILABLE'
      const diskIdentity = fileId(disk)
      if (!sameMacVmOriginalFile(original.disk, diskIdentity, changedBoot)) {
        if (differentOriginal(original.disk, diskIdentity, changedBoot)) return 'STORAGE_UNAVAILABLE'
        return prior.physical_outcome
      }
      // A settled VM still needs its registered disk for the next start.
      if (!held) return prior.physical_outcome
      let slotsWithoutOriginal = 0
      for (const slot of [0, 1]) {
        const name = path.join(this.facility, 'terminal-' + slot)
        let terminal: number
        try { terminal = fs.openSync(name, readFlags) } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          slotsWithoutOriginal++
          continue
        }
        try {
          const terminalStat = pinned(terminal, name, false, true)
          const identity = fileId(terminal)
          if (!sameMacVmOriginalFile(original.terminal, identity, changedBoot)) {
            if (differentOriginal(original.terminal, identity, changedBoot)) slotsWithoutOriginal++
            continue
          }
          if (terminalStat.size > 8192n) return 'STORAGE_UNAVAILABLE'
          const recheck = () => {
            this.assertOwner()
            if (!isDeepStrictEqual(this.read(), prior) || macVmHostBoot() !== boot || !programStillMatches() || !matches(original.disk, disk)
              || !matches(original.terminal, terminal) || pinned(terminal, name, false, true).size > 8192n
              || pinned(disk, diskName, false, true).size !== diskStat.size) unavailable()
          }
          const outcome = this.observeOriginal(original, original.native, terminal, changedBoot, recheck)
          if (outcome === 'held') return outcome
          recheck()
          this.persist(prior, { ...prior, physical_outcome: outcome })
          return outcome
        } finally { fs.closeSync(terminal) }
      }
      return slotsWithoutOriginal === 2 ? 'STORAGE_UNAVAILABLE' : 'held'
    } finally { fs.closeSync(disk) }
  }
  private observeOriginal(original: MacUserVmOriginalIntent, producer: WorkerProcessIdentity, terminalFd: number,
    changedBoot: boolean, recheck: () => void): 'held' | 'stopped' | 'not_started' | 'host_rebooted' {
    if (changedBoot) {
      const { install_identity, data_identity, facility_identity, writer_identity } = this.binding
      return [install_identity, data_identity, facility_identity, writer_identity].every(anchor => anchor.persistent) ? 'host_rebooted' : 'held'
    }
    const binding = this.terminalBinding(original, producer)
    const carrier = createMacUserSandboxVmCarrier(this.selected.coreRoot, {
      assertOwner: recheck, requireCurrent: async () => unavailable(), bindOriginal: () => unavailable(),
      previousForRecovery: () => ({ binding, core: original.core, native: producer, nativeSha256: original.native_sha256, terminalFd }),
      confirmTerminalDirectory: () => fs.fsyncSync(this.pins.get(this.facility)!.fd),
    })
    const result = carrier.reobservePrevious(binding)
    return result === 'unknown' ? 'held' : result
  }
  private terminalBinding(original: MacUserVmOriginalIntent, producer: WorkerProcessIdentity): MacUserSandboxVmTerminalBinding {
    return { vm_id: original.vm_id, subject: { pid: producer.pid, parent_pid: original.core.pid, parent_started: original.core.started,
      owner_uid: this.binding.owner_uid }, started: producer.started, host_boot_id: original.host_boot_id,
      terminal: { device: original.terminal.device, inode: original.terminal.inode } }
  }
}
