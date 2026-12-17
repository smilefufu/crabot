import childProcess from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isExecutionTaskWorkspaceBinding, type ExecutionTaskWorkspaceBinding } from 'crabot-shared/dist/agent-builtin-shell.js'
import { WorkspaceCatalog } from 'crabot-shared/dist/workspace-catalog.js'
import { DurableExecutionResourceLedger } from './durable-execution-resource-ledger.js'
import type { ExecutionResourceCommitment, ExecutionResourceVector } from './execution-resource-types.js'
import { createMacSeatbeltReceipt, inspectMacOriginalFile, macSeatbeltOriginalExit, readMacSeatbeltReceipt,
  verifyMacSeatbeltInitialReceipt, type MacSeatbeltFileIdentity } from './macos-seatbelt-receipt.js'
import type { AgentBuiltinShellDomain, WorkerProcessIdentity } from 'crabot-shared'
import { ExecutionPlatformRecordFile } from './execution-platform-record-file.js'
import { syncPrivateExecutionJournalDirectory, verifyPrivateExecutionJournalDirectory } from './private-execution-journal.js'

interface SelectedInstallation {
  installRoot: string
  dataDir: string
  runtimeId: string
  assertCurrent(): void
}
interface OriginalWork {
  host_boot_id: string
  domain_id: string
  commitment_id: string
  core_pid: number
  binding: string
  receipt: MacSeatbeltFileIdentity
}
type WorkSlot = Omit<OriginalWork, 'receipt'> & { receipt: MacSeatbeltFileIdentity | null; runtime_id: string
  execution_id: string; resources: ExecutionResourceVector; source_offered: boolean; exit_verified: boolean }
const journalName = 'native-work-bindings.json'
const fail = (): never => { throw Error('MAC_SEATBELT_ORIGINAL_UNVERIFIED') }
const uuid = (s: string) => typeof s === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(s)
  && s !== '00000000-0000-0000-0000-000000000000'
const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex')
const positive = (n: number) => Number.isSafeInteger(n) && n > 0
export function isMacOriginalFile(file: MacSeatbeltFileIdentity): boolean {
  if (!file || Object.keys(file).sort().join(',') !== 'device,inode,persistent'
    || !/^[1-9][0-9]{0,19}$/.test(file.device) || !/^[1-9][0-9]{0,19}$/.test(file.inode)) return false
  const p = file.persistent
  return p === null || !!p && Object.keys(p).sort().join(',') === 'birth_nanoseconds,birth_seconds,link_id,volume_uuid'
    && uuid(p.volume_uuid) && /^[1-9][0-9]{0,19}$/.test(p.link_id) && /^[1-9][0-9]{0,19}$/.test(p.birth_seconds)
    && Number.isSafeInteger(p.birth_nanoseconds) && p.birth_nanoseconds >= 0 && p.birth_nanoseconds < 1_000_000_000
}
function decode(rows: WorkSlot[]): WorkSlot[] {
  if (!Array.isArray(rows)) return fail()
  const commitments = new Set<string>(), domains = new Set<string>()
  for (const r of rows) {
    if (!r || Object.keys(r).sort().join(',') !== 'binding,commitment_id,core_pid,domain_id,execution_id,exit_verified,host_boot_id,receipt,resources,runtime_id,source_offered'
      || !uuid(r.commitment_id) || !uuid(r.domain_id) || !uuid(r.host_boot_id) || !uuid(r.runtime_id) || !positive(r.core_pid)
      || !/^[a-f0-9]{64}$/.test(r.binding) || typeof r.execution_id !== 'string' || !r.execution_id.length || r.execution_id.length > 256
      || !r.resources || Object.keys(r.resources).sort().join(',') !== 'memory_bytes,pids'
      || !positive(r.resources.memory_bytes) || !positive(r.resources.pids) || typeof r.source_offered !== 'boolean' || typeof r.exit_verified !== 'boolean'
      || (r.receipt === null ? r.source_offered : !isMacOriginalFile(r.receipt))
      || commitments.has(r.commitment_id) || domains.has(r.domain_id)) return fail()
    commitments.add(r.commitment_id); domains.add(r.domain_id)
  }
  return rows
}
function kernelValue(key: 'kern.bootsessionuuid' | 'kern.memorystatus_vm_pressure_level'): string {
  return childProcess.execFileSync('/usr/sbin/sysctl', ['-n', key],
    { env: { PATH: '/usr/bin:/bin', LANG: 'C' }, encoding: 'utf8', timeout: 1000, maxBuffer: 256 }).trim()
}
export function currentMacBoot(): string {
  const id = kernelValue('kern.bootsessionuuid').toLowerCase()
  return uuid(id) ? id : fail()
}
export function macOriginalNative(): { lockMacOriginalWriter(fd: number): boolean; macOriginalMachineBinding(salt: string): string
  inspectProcess(pid: number): WorkerProcessIdentity | null } {
  return require(require('../../scripts/lib/native-build.cjs').resolveNative(path.resolve(__dirname, '../..')))
}
export function macOriginalPath(file: string, descriptor?: number): MacSeatbeltFileIdentity {
  if (fs.realpathSync(file) !== file) return fail()
  const fd = descriptor ?? fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_DIRECTORY)
  try {
    const id = inspectMacOriginalFile(fd), actual = fs.lstatSync(file, { bigint: true })
    if (actual.uid !== BigInt(process.getuid!()) && actual.uid !== 0n || id.device !== String(actual.dev) || id.inode !== String(actual.ino) || actual.mode & 0o022n
      || (descriptor === undefined ? !actual.isDirectory() : !actual.isFile() || actual.nlink !== 1n
        || actual.uid !== BigInt(process.getuid!()) || (actual.mode & 0o7777n) !== 0o600n)) return fail()
    return id
  } finally { if (descriptor === undefined) fs.closeSync(fd) }
}
// APFS identity survives a device-number change. Without it, a binding can only be used in its original boot.
function fileBinding(file: MacSeatbeltFileIdentity) {
  const p = file.persistent
  return p ? [file.inode, p.volume_uuid, p.link_id, p.birth_seconds, p.birth_nanoseconds] : [file.inode, file.device]
}

class MacSeatbeltAccount extends DurableExecutionResourceLedger {
  constructor(bindOriginal: (row: ExecutionResourceCommitment) => void, ...args: ConstructorParameters<typeof DurableExecutionResourceLedger>) {
    super(...args)
    this.beforeReservationPublish = bindOriginal
  }
}

/** Opens an existing private resource ledger only. Initialization and selection belong to the qualified original installation. */
export class MacSeatbeltWorkLedger {
  private fd = -1
  private readonly ids: MacSeatbeltFileIdentity[]
  private readonly account: DurableExecutionResourceLedger
  private readonly records: ExecutionPlatformRecordFile<WorkSlot[]>
  private readonly instanceId: string
  private readonly slotLimit: number
  private readonly issuing = new Set<string>()
  private readonly openChannels = new Set<string>()

  constructor(private readonly selected: SelectedInstallation, private readonly directory: string, capacity: ExecutionResourceVector,
    instanceLimits: ReadonlyMap<string, ExecutionResourceVector>, ledgerBytes: number, fresh = false, requireRegistration?: (ids: readonly MacSeatbeltFileIdentity[]) => void) {
    const uid = process.getuid?.()
    if (process.platform !== 'darwin' || !uid || process.geteuid?.() !== uid || !uuid(selected.runtimeId)
      || !directory.startsWith(selected.dataDir + path.sep)) fail()
    selected.assertCurrent()
    verifyPrivateExecutionJournalDirectory(directory)
    this.instanceId = digest(String(uid) + '\0' + selected.dataDir)
    this.slotLimit = instanceLimits.get(this.instanceId)?.pids ?? fail()
    this.fd = fs.openSync(path.join(directory, 'writer'), fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      this.ids = this.observe()
      if (macOriginalNative().lockMacOriginalWriter(this.fd) !== true) fail()
      requireRegistration?.(this.ids)
      this.assertOwner()
      this.account = new MacSeatbeltAccount(row => this.bindReservation(row), directory, capacity, instanceLimits, ledgerBytes)
      this.records = new ExecutionPlatformRecordFile(path.join(directory, journalName), ledgerBytes, () => this.assertOwner(), decode, fail, !fresh)
      if (fresh) {
        if (this.records.read() || this.account.snapshot().commitments.length
          || !isDeepStrictEqual(fs.readdirSync(directory).sort(), ['resource-commitments.json', 'writer'])) fail()
        this.records.write([])
      }
      if (this.records.confirmDurable() === null) fail()
    } catch (error) { this.close(); throw error }
  }
  close(): void {
    if (this.fd >= 0) { const fd = this.fd; this.fd = -1; fs.closeSync(fd) }
  }
  private observe(): MacSeatbeltFileIdentity[] {
    this.selected.assertCurrent()
    if (this.fd < 0) fail()
    verifyPrivateExecutionJournalDirectory(this.directory)
    return [macOriginalPath(this.selected.installRoot), macOriginalPath(this.selected.dataDir),
      macOriginalPath(this.directory), macOriginalPath(path.join(this.directory, 'writer'), this.fd)]
  }
  private assertOwner(): void {
    if (!isDeepStrictEqual(this.observe(), this.ids)) fail()
  }
  async requireWorkspace(binding: ExecutionTaskWorkspaceBinding): Promise<string> {
    this.assertOwner()
    if (!isExecutionTaskWorkspaceBinding(binding)) return fail()
    const catalog = new WorkspaceCatalog({ dataRoot: this.selected.dataDir, files: require('../../scripts/lib/process-identity.cjs') })
    const { root } = await catalog.get('default')
    const directory = binding.layout === 'default_task'
      ? path.join(root, 'tasks', binding.worker_id) : path.join(path.dirname(root), binding.worker_id)
    const st = fs.lstatSync(directory, { bigint: true })
    if (fs.realpathSync(directory) !== directory || !st.isDirectory() || st.uid !== BigInt(process.getuid!())
      || st.mode & 0o7022n || String(st.dev) !== binding.device || String(st.ino) !== binding.inode) return fail()
    this.assertOwner()
    return directory
  }
  reserve(executionId: string, amount: ExecutionResourceVector) {
    const slots = this.slots()
    const charges = new Map(this.account.snapshot().commitments.map(c => [c.commitment_id, c]))
    for (const slot of slots) {
      const original = charges.get(slot.commitment_id)
      const funding = this.funding(slot, original?.state ?? 'unknown')
      if (original ? !isDeepStrictEqual(original, funding) : !slot.exit_verified) fail()
      if (this.binding(funding, slot.host_boot_id, slot.domain_id, slot.core_pid, slot.receipt) !== slot.binding) fail()
      charges.delete(slot.commitment_id)
    }
    if (charges.size) fail()
    if (slots.length >= this.slotLimit) return { status: 'capacity_wait' as const, scope: 'instance' as const }
    const pressure = kernelValue('kern.memorystatus_vm_pressure_level')
    if (pressure === '2' || pressure === '4') return { status: 'capacity_wait' as const, scope: 'platform' as const }
    if (pressure !== '1') return fail()
    return this.account.reserve({ instance_id: this.instanceId, runtime_id: this.selected.runtimeId }, executionId, amount)
  }
  commit(ref: ExecutionResourceCommitment) {
    this.assertOwner()
    if (ref.owner.instance_id !== this.instanceId || ref.owner.runtime_id !== this.selected.runtimeId) return fail()
    this.originalPending(this.slots(), this.current(ref.commitment_id))
    const committed = this.account.commit(ref)
    this.issuing.add(committed.commitment_id)
    return committed
  }
  private current(id: string) {
    this.assertOwner()
    if (this.account.persistenceBlocked || !uuid(id)) return fail()
    const row = this.account.snapshot().commitments.find(c => c.commitment_id === id)
    return row?.owner.instance_id === this.instanceId ? row : fail()
  }
  private binding(row: ExecutionResourceCommitment, boot: string, domain: string, core: number, receipt: MacSeatbeltFileIdentity | null) {
    if (!uuid(domain) || !uuid(boot) || !Number.isSafeInteger(core) || core <= 1) return fail()
    const machine = macOriginalNative().macOriginalMachineBinding(domain)
    if (!/^[0-9a-f]{64}$/.test(machine)) return fail()
    return digest(JSON.stringify([1, process.getuid!(), machine, boot, this.selected.installRoot, this.selected.dataDir, this.directory,
      this.ids.map(fileBinding), receipt && fileBinding(receipt), row.commitment_id, row.owner.instance_id, row.owner.runtime_id,
      row.execution_id, row.resources.memory_bytes, row.resources.pids, domain, core]))
  }
  private slots(): WorkSlot[] { return this.records.read() ?? fail() }
  private save(before: WorkSlot[], after: WorkSlot[]): void {
    this.records.write(after, actual => { if (!isDeepStrictEqual(actual, before)) fail() })
    if (!isDeepStrictEqual(this.records.confirmDurable(), after)) fail()
  }
  private original(slot: WorkSlot): OriginalWork {
    if (!slot.receipt) return fail()
    return { host_boot_id: slot.host_boot_id, domain_id: slot.domain_id, commitment_id: slot.commitment_id,
      core_pid: slot.core_pid, binding: slot.binding, receipt: slot.receipt }
  }
  private funding(slot: WorkSlot, state: ExecutionResourceCommitment['state']): ExecutionResourceCommitment {
    return { commitment_id: slot.commitment_id, owner: { instance_id: this.instanceId, runtime_id: slot.runtime_id },
      execution_id: slot.execution_id, resources: slot.resources, state }
  }
  private bindReservation(row: ExecutionResourceCommitment): void {
    const domain = randomUUID(), boot = currentMacBoot()
    const before = this.slots(), pending: WorkSlot = {
      commitment_id: row.commitment_id, host_boot_id: boot, core_pid: process.pid, domain_id: domain, receipt: null,
      binding: this.binding(row, boot, domain, process.pid, null), runtime_id: row.owner.runtime_id,
      execution_id: row.execution_id, resources: row.resources, source_offered: false, exit_verified: false,
    }
    if (before.length >= this.slotLimit) return fail()
    this.save(before, [...before, pending])
  }
  private originalPending(slots: WorkSlot[], row: ExecutionResourceCommitment): WorkSlot {
    const slot = slots.find(r => r.commitment_id === row.commitment_id)
    if (!slot || slot.receipt !== null || slot.source_offered || slot.exit_verified || slot.core_pid !== process.pid
      || slot.runtime_id !== this.selected.runtimeId || slot.host_boot_id !== currentMacBoot()
      || !isDeepStrictEqual(row, this.funding(slot, row.state))
      || slot.binding !== this.binding(row, slot.host_boot_id, slot.domain_id, slot.core_pid, null)) return fail()
    return slot
  }
  createReceipt(commitmentId: string) {
    const row = this.current(commitmentId), before = this.slots(), pending = this.originalPending(before, row)
    if (row.state !== 'committed' || !this.issuing.delete(commitmentId)) return fail()
    let binding = ''
    const receipt = createMacSeatbeltReceipt(this.directory, pending.domain_id,
      id => binding = this.binding(row, pending.host_boot_id, pending.domain_id, process.pid, id),
      (id, partial) => this.interrupted(pending, id, partial))
    try {
      const ready = { ...pending, binding, receipt: receipt.identity }
      this.save(before, before.map(slot => slot === pending ? ready : slot))
      this.openChannels.add(commitmentId)
      const beforeLaunchFailed = () => {
        if (this.openChannels.has(commitmentId)) this.interrupted(ready, receipt.identity, false)
      }
      return { original: this.original(ready), receipt, beforeLaunchFailed }
    } catch (error) { fs.closeSync(receipt.fd); throw error }
  }
  private interrupted(slot: WorkSlot, identity: MacSeatbeltFileIdentity, partial: boolean): void {
    try {
      this.assertOwner()
      this.reconcile(slot, false, { identity, partial })
    } catch { /* Keep the original failure and the unconfirmed charge for ordinary recovery. */ }
  }
  recordSourceOffer(original: OriginalWork): void {
    const rows = this.slots(), slot = rows.find(r => r.commitment_id === original.commitment_id)
    if (!slot || !slot.receipt || !isDeepStrictEqual(this.original(slot), original) || slot.source_offered || slot.exit_verified
      || slot.runtime_id !== this.selected.runtimeId || slot.core_pid !== process.pid || slot.host_boot_id !== currentMacBoot()) return fail()
    const row = this.current(slot.commitment_id)
    if (row.state !== 'committed' || this.binding(row, slot.host_boot_id, slot.domain_id, slot.core_pid, slot.receipt) !== slot.binding) return fail()
    const ready = readMacSeatbeltReceipt(this.directory, slot.domain_id, slot.binding, slot.receipt, slot.core_pid, true)
    if (!ready.prepared || ready.dispatched || ready.terminal) return fail()
    this.save(rows, rows.map(r => r === slot ? { ...r, source_offered: true } : r))
  }
  /** Physical resources only. Starting the work again or declaring a business outcome is never part of reconciliation. */
  settleEarlierBoot(original: OriginalWork): boolean {
    try {
      const slot = this.slots().find(r => r.commitment_id === original.commitment_id)
      return !!slot?.receipt && isDeepStrictEqual(this.original(slot), original) && slot.host_boot_id !== currentMacBoot() && this.reconcile(slot)
    } catch { return false }
  }
  confirmWorkStopped(domain: AgentBuiltinShellDomain): boolean {
    try {
      const slot = this.slots().find(row => row.domain_id === domain.domain_id && row.execution_id === domain.execution_id)
      return !!slot?.receipt && this.reconcile(slot, true)
    } catch { return false }
  }
  /** The original channel hands back its check only after its controller exits or before any controller was started. */
  channelEnded(commitmentId: string): boolean {
    return this.openChannels.delete(commitmentId)
  }
  recover(): {returned: number; held: number} {
    if (this.account.persistenceBlocked) fail()
    const eligible = (id: string) => !this.openChannels.has(id)
    let returned = 0
    for (const slot of this.slots()) {
      if (!eligible(slot.commitment_id)) continue
      try { if (this.reconcile(slot)) returned++ } catch { /* This one original remains reserved for recheck. */ }
    }
    if (this.account.persistenceBlocked) fail()
    const active = new Set(this.account.snapshot().commitments.map(c => c.commitment_id).filter(eligible))
    for (const slot of this.slots()) if (!slot.exit_verified && eligible(slot.commitment_id)) active.add(slot.commitment_id)
    return { returned, held: active.size }
  }
  private reconcile(slot: WorkSlot, acknowledgePriorExit = false, unlaunched?: { identity: MacSeatbeltFileIdentity; partial: boolean }): boolean {
    const current = this.account.snapshot().commitments.find(c => c.commitment_id === slot.commitment_id)
    if (!current && !slot.exit_verified && slot.receipt !== null) return false
    const row = this.funding(slot, current?.state ?? 'unknown')
    const changed = slot.host_boot_id !== currentMacBoot()
    if (this.account.persistenceBlocked || current && !isDeepStrictEqual(current, row)
      || changed && (this.ids.some(id => !id.persistent) || slot.receipt && !slot.receipt.persistent)
      || this.binding(row, slot.host_boot_id, slot.domain_id, slot.core_pid, slot.receipt) !== slot.binding) return false
    const file = path.join(this.directory, slot.domain_id + '.receipt')
    let actual: MacSeatbeltFileIdentity | null = null
    try {
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
      try { actual = macOriginalPath(file, fd) } finally { fs.closeSync(fd) }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    if (unlaunched && (!actual || changed || current?.state !== 'committed' || slot.source_offered || slot.exit_verified
      || slot.core_pid !== process.pid || slot.runtime_id !== this.selected.runtimeId
      || !isDeepStrictEqual(actual, unlaunched.identity) || slot.receipt && !isDeepStrictEqual(actual, slot.receipt))) return false
    if (actual) {
      const id = slot.receipt ?? actual, header = slot.receipt ? slot.binding : this.binding(row, slot.host_boot_id, slot.domain_id, slot.core_pid, id)
      if (unlaunched) verifyMacSeatbeltInitialReceipt(this.directory, slot.domain_id, header, id, unlaunched.partial)
      else {
        const outcome = readMacSeatbeltReceipt(this.directory, slot.domain_id, header, id, slot.core_pid, true, changed)
        if (!slot.receipt && outcome.prepared) return false
        if (current && !changed && slot.receipt && !macSeatbeltOriginalExit(outcome, slot.source_offered, macOriginalNative().inspectProcess)) return false
      }
    } else if (current && slot.receipt) return false
    // The same Core cannot infer an interrupted publication later from an empty slot.
    if (!unlaunched && !slot.receipt && !changed && slot.runtime_id === this.selected.runtimeId) return false
    this.assertOwner()
    if (current && !slot.exit_verified) {
      const rows = this.slots(), verified = { ...slot, exit_verified: true }
      if (!rows.some(r => isDeepStrictEqual(r, slot))) return false
      this.save(rows, rows.map(r => r.commitment_id === slot.commitment_id ? verified : r))
      slot = verified
    }
    const returned = current ? this.account.release(row, 'stopped') : false
    this.openChannels.delete(slot.commitment_id)
    try { this.clearSettled(slot, file, actual) }
    catch (error) { if (!returned) throw error } // Leave the slot for cleanup after a confirmed payment.
    return returned || acknowledgePriorExit && slot.exit_verified
  }
  private clearSettled(slot: WorkSlot, file: string, actual: MacSeatbeltFileIdentity | null): void {
    if (actual) {
      const st = fs.lstatSync(file, { bigint: true })
      if (String(st.dev) !== actual.device || String(st.ino) !== actual.inode) fail()
      fs.unlinkSync(file)
    }
    syncPrivateExecutionJournalDirectory(this.directory)
    const rows = this.slots()
    if (!rows.some(r => isDeepStrictEqual(r, slot))) fail()
    this.save(rows, rows.filter(r => r.commitment_id !== slot.commitment_id))
  }
}
