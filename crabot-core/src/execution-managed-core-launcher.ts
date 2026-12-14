import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import type { WorkerProcessIdentity } from 'crabot-shared'
import type { ExecutionResourceLedger } from './execution-resource-ledger.js'
import type { ExecutionControlPoolLease } from './execution-resource-types.js'
import type { LinuxExecutionManagedCoreBirth, LinuxExecutionManagedCoreDiagnostic, LinuxExecutionManagedCoreLaunch, LinuxExecutionManagedCoreRecord, LinuxUserCorePolicy } from './execution-managed-core-types.js'
import type { ExecutionControllerProof } from './execution-startup-types.js'
import { LinuxExecutionManagedCoreAuthority } from './execution-managed-core-authority.js'
import type { PrivateExecutionJournal } from './private-execution-journal.js'
import { assertExecutionManagedCoreLaunch, copyExecutionManagedCoreRecord, copyLinuxUserCorePolicy } from './execution-managed-core-record.js'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import type { LinuxExecutionObjectCapacity } from './execution-linux-object-capacity.js'

interface Account { uid: number; gid: number; user: string; home: string; data_dir: string; port_offset: number; enabled: boolean; autostart: boolean; registration_binding?: string }
interface Native {
  inspectProcess(pid: number): WorkerProcessIdentity | null
  inspectProcessArguments(pid: number): string[]
}
interface Configuration {
  deployment_mode?: 'system' | 'user'
  pool_lease?: ExecutionControlPoolLease
  baseline_id: string
  instance_id: string
  account: Account
  node: string
  controller_entry: string
  core_entry: string
  launch: Omit<LinuxExecutionManagedCoreLaunch, 'startup_id' | 'unit' | 'user_sandbox'>
  wait_ms: number
}
interface Dependencies {
  native: Native
  ledger: Pick<ExecutionResourceLedger, 'getBaseline'>
    & Partial<Pick<ExecutionResourceLedger, 'getPoolBaseline' | 'snapshot' | 'persistenceBlocked' | 'markControlSlotUnknown'>>
  assertOwner(): void
  qualifyInstallation(): Promise<boolean>
  verifyAccount(account: Account): boolean
  captureUserPolicy?(uid: number): LinuxUserCorePolicy
  prepareParent(record: LinuxExecutionManagedCoreRecord, launch: Configuration['launch'], assertCurrent: () => void): Promise<boolean>
  objects?: LinuxExecutionObjectCapacity
  diagnose?(value: LinuxExecutionManagedCoreDiagnostic): void
}
const env = { PATH: '/usr/bin:/bin', LANG: 'C', SYSTEMD_COLORS: '0', SYSTEMD_PAGER: 'cat' }
const positive = (value: number) => Number.isSafeInteger(value) && value > 0
const unavailable = (): never => { throw new ExecutionControlError('NOT_READY') }
const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
const canonical = (value: string) => typeof value === 'string' && path.isAbsolute(value) && path.normalize(value) === value && value !== '/' && !/[\0\r\n]/.test(value)
const same = (left: WorkerProcessIdentity, right: WorkerProcessIdentity | null) => !!right && left.pid === right.pid
  && left.parent === right.parent && left.owner === right.owner && left.started === right.started && left.executable === right.executable
function read(file: string, maximum = 8192): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const info = fs.fstatSync(fd)
    if (!info.isFile() || file.startsWith('/sys/fs/cgroup/') && (info.uid !== 0 || info.mode & 0o022)) return unknown()
    const bytes = Buffer.alloc(maximum + 1);let length = 0, count = 0
    while (length < bytes.length && (count = fs.readSync(fd, bytes, length, bytes.length - length, null)) > 0) length += count
    if (length > maximum) return unknown()
    return bytes.subarray(0, length).toString('utf8').trim()
  } finally { fs.closeSync(fd) }
}
function protectedPath(file: string, directory: boolean): void {
  if (!canonical(file) || fs.realpathSync(file) !== file) return unavailable()
  for (let current = file;; current = path.dirname(current)) {
    const info = fs.lstatSync(current)
    if (info.uid !== 0 || info.mode & 0o022 || (current === file && !directory ? !info.isFile() : !info.isDirectory())) return unavailable()
    if (current === '/') return
  }
}
function missing(file: string): boolean {
  try { fs.lstatSync(file);return false } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;throw error }
}
async function command(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => execFile(file, args, { env, cwd: '/', timeout: 5000, maxBuffer: 16384, encoding: 'utf8' },
    (error, stdout) => error ? reject(new ExecutionControlError('OUTCOME_UNKNOWN')) : resolve(stdout.trim())))
}
const properties = ['Id', 'LoadState', 'Transient', 'FragmentPath', 'ControlGroup', 'InvocationID', 'MainPID', 'Job', 'Description']
async function facts(unit: string, allowJob = false): Promise<Map<string, string>> {
  const expected = unit.endsWith('.slice') ? properties.filter(name => name !== 'MainPID') : properties
  const value = await command('/usr/bin/systemctl', ['show', unit, ...expected.map(name => '--property=' + name)])
  const result = new Map<string, string>()
  for (const line of value.split('\n')) {
    const at = line.indexOf('='), key = line.slice(0, at)
    if (at < 1 || !expected.includes(key) || result.has(key)) return unknown()
    result.set(key, line.slice(at + 1))
  }
  if (result.size !== expected.length || result.get('Id') !== unit || !allowJob && result.get('Job') !== '') return unknown()
  return result
}

/** One original, already charged Core slot. The root service owns the OS lock and qualification. */
export class LinuxExecutionManagedCoreLauncher {
  private readonly configuration: Configuration
  private record: LinuxExecutionManagedCoreRecord
  private blocked = false
  private busy = false
  private pendingController?: LinuxExecutionManagedCoreBirth

  constructor(configuration: Configuration, private readonly journal: Pick<PrivateExecutionJournal<LinuxExecutionManagedCoreRecord>, 'initial' | 'write'>,
    private readonly dependencies: Dependencies) {
    if (process.platform !== 'linux' || process.getuid?.() !== 0 || typeof dependencies.assertOwner !== 'function'
      || typeof dependencies.qualifyInstallation !== 'function' || typeof dependencies.verifyAccount !== 'function'
      || typeof dependencies.prepareParent !== 'function') unavailable()
    this.configuration = structuredClone(configuration)
    const c = this.configuration, a = c.account
    const mode = c.deployment_mode === undefined ? 'system' : c.deployment_mode
    if (!controlUuid(c.baseline_id) || !/^[a-f0-9]{64}$/.test(c.instance_id) || !a || !positive(a.uid) || a.uid > 0xfffffffe
      || !Number.isSafeInteger(a.gid) || a.gid < 0 || a.gid > 0xfffffffe || typeof a.user !== 'string' || !/^[^\s\x00-\x1f\x7f/:.-][^\s\x00-\x1f\x7f/:]{0,255}$/.test(a.user)
      || !['system', 'user'].includes(mode) || !canonical(a.home) || !canonical(a.data_dir) || !Number.isSafeInteger(a.port_offset)
      || (mode === 'user' ? a.port_offset !== 0 : a.port_offset < 100 || a.port_offset > 20000 || a.port_offset % 100 !== 0)
      || (mode === 'user' ? typeof a.registration_binding !== 'string' || !/^[a-f0-9]{64}$/.test(a.registration_binding) : a.registration_binding !== undefined)
      || typeof a.enabled !== 'boolean' || typeof a.autostart !== 'boolean'
      || c.instance_id !== createHash('sha256').update(String(a.uid) + '\0' + a.data_dir).digest('hex')
      || ![c.node, c.controller_entry, c.core_entry].every(canonical) || !positive(c.wait_ms) || c.wait_ms > 90000) unavailable()
    assertExecutionManagedCoreLaunch({ ...c.launch, startup_id: randomUUID(), unit: 'unused.service' }, false)
    this.record = copyExecutionManagedCoreRecord(journal.initial, {
      baseline_id: c.baseline_id, instance_id: c.instance_id, uid: a.uid,
      parent: c.launch.parent, identity: c.launch.parent_identity,
    }, c.node, a.registration_binding)
    if (c.pool_lease !== undefined && (mode !== 'system' || !this.hasBudget())) unavailable()
    dependencies.assertOwner()
  }

  snapshot(): LinuxExecutionManagedCoreRecord { return structuredClone(this.record) }
  checkController(peer: WorkerProcessIdentity): ExecutionControllerProof {
    const r = this.record
    let birth: LinuxExecutionManagedCoreBirth | undefined
    if (r.phase === 'running') birth = this.lookup(r.instance_id)
    else if (this.busy && r.phase === 'starting') birth = this.pendingController
    if (this.blocked || !birth || birth.startup_id !== r.launch?.startup_id || !same(birth.controller, peer)
      || !this.hasBudget()
      || this.dependencies.verifyAccount(structuredClone(this.configuration.account)) !== true) return unavailable()
    this.dependencies.assertOwner();this.parentLimits(r.launch!, false)
    const verifier = new LinuxExecutionManagedCoreAuthority(this.dependencies.native, () => birth,
      this.configuration.node, this.configuration.controller_entry, this.configuration.core_entry)
    if (!verifier.verifyController(peer, r.instance_id)) return unavailable()
    this.dependencies.assertOwner()
    if (this.record !== r) return unavailable()
    return { verified: true, instance_id: r.instance_id, startup_id: birth.startup_id }
  }
  lookup(instance_id: string): LinuxExecutionManagedCoreBirth | undefined {
    // Keep one original object so manager receipts cannot cross a startup record.
    if (this.blocked || this.record.phase !== 'running' || instance_id !== this.configuration.instance_id) return undefined
    try {
      this.dependencies.assertOwner()
      if (this.dependencies.verifyAccount(structuredClone(this.configuration.account)) !== true) return undefined
      if (!this.hasBudget()) return undefined
      this.parentLimits(this.record.launch!, false)
      return this.record.birth ?? undefined
    } catch { return undefined }
  }

  async start(assertCurrent: () => void = () => {}): Promise<LinuxExecutionManagedCoreBirth> {
    if (this.busy || this.blocked || this.record.phase !== 'idle') return unavailable()
    if (this.configuration.pool_lease !== undefined && !this.hasBudget(this.record, true)) return unavailable()
    this.busy = true
    let stage: LinuxExecutionManagedCoreDiagnostic['stage'] = 'verify_installation'
    let reason: LinuxExecutionManagedCoreDiagnostic['reason'] | undefined
    try {
      const c = this.configuration
      assertCurrent()
      this.dependencies.assertOwner()
      if (await this.dependencies.qualifyInstallation() !== true) return unavailable()
      stage = 'verify_capacity';this.dependencies.assertOwner();await this.checkCapacity(false, c.pool_lease !== undefined)
      stage = 'prepare_parent'
      if (await this.dependencies.prepareParent(this.snapshot(), structuredClone(c.launch), assertCurrent) !== true) return unavailable()
      stage = 'verify_capacity';this.dependencies.assertOwner();await this.checkCapacity()
      stage = 'verify_programs'
      for (const file of [c.node, c.controller_entry, c.core_entry, '/usr/bin/env']) protectedPath(file, false)
      const startup_id = c.pool_lease?.startup_id ?? randomUUID()
      const launch: LinuxExecutionManagedCoreLaunch = { ...structuredClone(c.launch), startup_id, unit: 'crabot-core-' + startup_id.replace(/-/g, '') + '.service' }
      // Do not inherit the caller or manager's environment into Node. Limits and
      // UID apply to env as well, before it execs the fixed controller.
      const a = c.account, clean = ['HOME=' + a.home, 'USER=' + a.user, 'LOGNAME=' + a.user, 'PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
        'LANG=C.UTF-8', 'XDG_RUNTIME_DIR=/run/user/' + a.uid, 'DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/' + a.uid + '/bus',
        'DATA_DIR=' + a.data_dir, 'CRABOT_PORT_OFFSET=' + a.port_offset]
      const argv = ['/usr/bin/env', '-i', ...clean, c.node, c.controller_entry]
      const p = [['Description', 's', 'crabot-managed-core-' + startup_id], ['Type', 's', 'exec'], ['Slice', 's', launch.parent.parent],
        ['User', 's', String(a.uid)], ['Group', 's', String(a.gid)], ['UMask', 'u', '63'], ['NoNewPrivileges', 'b', 'true'],
        ['MemoryAccounting', 'b', 'true'], ['CPUAccounting', 'b', 'true'], ['TasksAccounting', 'b', 'true'],
        ['MemoryMax', 't', String(launch.limits.memory_bytes)], ['MemorySwapMax', 't', '0'], ['TasksMax', 't', String(launch.limits.pids)],
        ['CPUQuotaPerSecUSec', 't', String(launch.limits.nano_cpus / 1000)], ['CPUQuotaPeriodUSec', 't', '100000'],
        ['Restart', 's', 'no'], ['KillMode', 's', 'mixed'], ['SendSIGKILL', 'b', 'false'], ['TimeoutStopUSec', 't', '90000000'],
        ['CollectMode', 's', 'inactive-or-failed'], ['WorkingDirectory', 's', '/'], ['StandardOutput', 's', 'null'], ['StandardError', 's', 'null'],
        ['UnsetEnvironment', 'as', '5', 'NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT'],
        ['ExecStartEx', 'a(sasas)', '1', argv[0], String(argv.length), ...argv, '1', 'no-env-expand']]
      stage = 'verify_capacity';await this.checkCapacity();this.dependencies.assertOwner()
      assertCurrent()
      stage = 'persist_starting'
      if (c.deployment_mode === 'user') {
        try { launch.user_sandbox = copyLinuxUserCorePolicy(this.dependencies.captureUserPolicy?.(a.uid), a.registration_binding) }
        catch { return unavailable() }
        this.dependencies.assertOwner()
        assertCurrent()
      }
      this.save({ ...this.record, phase: 'starting', launch })
      stage = 'dispatch_start'
      await command('/usr/bin/busctl', ['--system', '--', 'call', 'org.freedesktop.systemd1', '/org/freedesktop/systemd1', 'org.freedesktop.systemd1.Manager',
        'StartTransientUnit', 'ssa(sv)a(sa(sv))', launch.unit, 'fail', String(p.length), ...p.flat(), '0'])
      const deadline = Date.now() + c.wait_ms
      do {
        this.dependencies.assertOwner()
        const birth = await this.observeBirth(launch, value => { stage = value })
        if (birth) { stage = 'persist_running';this.save({ ...this.record, phase: 'running', birth });return structuredClone(birth) }
        if (Date.now() >= deadline) break
        await new Promise(resolve => setTimeout(resolve, 50))
      } while (true)
      reason = 'DEADLINE_EXCEEDED';return unknown()
    } catch (error) {
      try { if (this.currentPoolLease()) this.markPoolUnknown() } catch { reason = 'PERSISTENCE_FAILED' }
      this.diagnose('start_core', stage, error, reason);throw error
    } finally { this.pendingController = undefined;this.busy = false }
  }

  async stop(startup_id: string, duringShutdown = false): Promise<void> {
    if (this.busy || this.blocked || !this.record.birth || this.record.launch?.startup_id !== startup_id) return unavailable()
    this.busy = true
    let stage: LinuxExecutionManagedCoreDiagnostic['stage'] = 'observe_original'
    let reason: LinuxExecutionManagedCoreDiagnostic['reason'] | undefined
    try {
      const launch = this.record.launch!, birth = this.record.birth
      stage = 'persist_stopping';this.markPoolUnknown()
      if (this.record.phase === 'starting' || this.record.phase === 'running') {
        // Withdraw authority durably before asking the original unit to stop.
        stage = 'persist_stopping';this.save({ ...this.record, phase: 'stopping' })
        stage = 'observe_original'
        const actual = await facts(launch.unit, duringShutdown);this.dependencies.assertOwner()
        if (this.collected(birth, actual)) { stage = 'persist_idle';this.save({ ...this.record, phase: 'idle', launch: null, birth: null });return }
        if (!this.originalManager(actual, launch) || actual.get('InvocationID') !== birth.identity.invocation_id) {
          reason = 'IDENTITY_UNVERIFIED';return unknown()
        }
        // PID 1 may already own the stop job. Its completion still has to prove collection of the original birth.
        if (actual.get('Job') === '') {
          const directory = '/sys/fs/cgroup' + birth.cgroup_path
          if (actual.get('ControlGroup') !== birth.cgroup_path || actual.get('MainPID') !== String(birth.controller.pid)
            || !same(birth.controller, this.dependencies.native.inspectProcess(birth.controller.pid))
            || !isDeepStrictEqual(this.dependencies.native.inspectProcessArguments(birth.controller.pid), [this.configuration.node, this.configuration.controller_entry])
            || read('/proc/sys/kernel/random/boot_id', 64) !== birth.identity.boot_id
            || fs.statSync(directory, { bigint: true }).ino.toString() !== birth.identity.cgroup_inode
            || read('/proc/' + birth.controller.pid + '/cgroup', 1024) !== '0::' + birth.cgroup_path) { reason = 'IDENTITY_UNVERIFIED';return unknown() }
          protectedPath(directory, true)
          stage = 'dispatch_stop'
          await command('/usr/bin/systemctl', ['stop', '--no-block', launch.unit])
        }
      } else if (this.record.phase !== 'stopping') return unavailable()
      const deadline = Date.now() + this.configuration.wait_ms
      stage = 'observe_stopped'
      do {
        this.dependencies.assertOwner()
        const actual = await facts(launch.unit, true)
        this.dependencies.assertOwner()
        if (this.collected(birth, actual)) {
          stage = 'persist_idle';this.save({ ...this.record, phase: 'idle', launch: null, birth: null });return
        }
        if (Date.now() >= deadline) break
        await new Promise(resolve => setTimeout(resolve, 50))
      } while (true)
      reason = 'DEADLINE_EXCEEDED';return unknown()
    } catch (error) {
      this.diagnose('stop_core', stage, error, reason);throw error
    } finally { this.busy = false }
  }

  private collected(birth: LinuxExecutionManagedCoreBirth, actual: Map<string, string>): boolean {
    return actual.get('Job') === '' && actual.get('LoadState') === 'not-found' && actual.get('MainPID') === '0' && actual.get('ControlGroup') === ''
      && read('/proc/sys/kernel/random/boot_id', 64) === birth.identity.boot_id
      && !same(birth.controller, this.dependencies.native.inspectProcess(birth.controller.pid))
      && missing('/sys/fs/cgroup' + birth.cgroup_path) && missing('/run/systemd/transient/' + birth.unit)
      && missing('/run/systemd/transient/' + birth.unit + '.d')
  }
  private currentPoolLease(): ExecutionControlPoolLease | null {
    const ref = this.configuration.pool_lease, ledger = this.dependencies.ledger
    if (!ref || !['reserved', 'committed', 'unknown'].includes(ref.state) || ledger.persistenceBlocked !== false || typeof ledger.snapshot !== 'function') return null
    const current = ledger.snapshot().leases.find(row => row.lease_id === ref.lease_id)
    return current?.kind === 'control' && isDeepStrictEqual({ ...current, state: ref.state }, ref) ? current : null
  }
  private hasBudget(record = this.record, starting = false): boolean {
    const c = this.configuration, ledger = this.dependencies.ledger
    if (c.pool_lease === undefined) {
      const baseline = ledger.getBaseline(c.baseline_id)
      return !!baseline && baseline.instance_id === c.instance_id
        && baseline.resources.memory_bytes === c.launch.limits.memory_bytes && baseline.resources.pids === c.launch.limits.pids
    }
    const lease = this.currentPoolLease()
    if (!lease || typeof ledger.getPoolBaseline !== 'function' || typeof ledger.markControlSlotUnknown !== 'function') return false
    const baseline = ledger.getPoolBaseline(c.baseline_id)
    if (!baseline || baseline.kind !== 'control' || lease.state === 'reserved' || starting && lease.state !== 'committed'
      || lease.instance_id !== c.instance_id || lease.uid !== c.account.uid || lease.gid !== c.account.gid || lease.boot_id !== c.launch.parent_identity.boot_id
      || lease.baseline_id !== baseline.baseline_id || lease.pool_id !== baseline.pool_id || lease.slot_id !== baseline.slot_id
      || record.launch && record.launch.startup_id !== lease.startup_id) return false
    const memory = baseline.resources.memory_bytes + baseline.commitment_resources.memory_bytes,
      pids = baseline.resources.pids + baseline.commitment_resources.pids
    return Number.isSafeInteger(memory) && Number.isSafeInteger(pids) && memory === c.launch.limits.memory_bytes && pids === c.launch.limits.pids
  }
  private markPoolUnknown(): void {
    if (this.configuration.pool_lease === undefined) return
    const lease = this.currentPoolLease()
    if (!lease) return unavailable()
    if (lease.state === 'committed') {
      if (typeof this.dependencies.ledger.markControlSlotUnknown !== 'function') return unavailable()
      this.dependencies.ledger.markControlSlotUnknown(lease)
    }
  }
  private async checkCapacity(empty = true, beforeActivation = false): Promise<void> {
    const c = this.configuration, identity = c.launch.parent_identity
    if (this.dependencies.verifyAccount(structuredClone(c.account)) !== true || !c.account.enabled || !this.hasBudget(this.record, true)) return unavailable()
    const baseline = beforeActivation ? this.dependencies.ledger.getPoolBaseline?.(c.baseline_id) : null
    if (beforeActivation && !baseline) return unavailable()
    const p = baseline ? { ...c.launch.parent, memory_bytes: baseline.resources.memory_bytes, pids: baseline.resources.pids } : c.launch.parent
    const actual = await facts(p.parent);this.dependencies.assertOwner()
    if (actual.get('LoadState') !== 'loaded' || actual.get('Transient') !== 'yes'
      || actual.get('FragmentPath') !== '/run/systemd/transient/' + p.parent || actual.get('ControlGroup') !== p.cgroup_path
      || actual.get('InvocationID') !== identity.invocation_id) return unavailable()
    if(empty)await this.dependencies.objects?.verify('control',{parent:p,identity})
    this.dependencies.assertOwner()
    this.parentLimits({ ...c.launch, parent: p }, empty)
  }
  private parentLimits(launch: Configuration['launch'], empty: boolean): void {
    const p = launch.parent, identity = launch.parent_identity, directory = '/sys/fs/cgroup' + p.cgroup_path
    protectedPath(directory, true)
    for (let current = directory;; current = path.dirname(current)) {
      for (const name of ['cgroup.procs', 'cgroup.threads', 'cgroup.subtree_control']) {
        const info = fs.lstatSync(current + '/' + name)
        if (!info.isFile() || info.uid !== 0 || info.mode & 0o022) return unavailable()
      }
      if (current === '/sys/fs/cgroup') break
    }
    if (read('/proc/sys/kernel/random/boot_id', 64) !== identity.boot_id || fs.statSync(directory, { bigint: true }).ino.toString() !== identity.cgroup_inode
      || read(directory + '/memory.max', 128) !== String(p.memory_bytes) || read(directory + '/memory.swap.max', 128) !== '0'
      || read(directory + '/pids.max', 128) !== String(p.pids)) return unavailable()
    if (empty) {
      const fields = (file: string) => {
        const result = new Map<string, string>()
        for (const line of read(directory + '/' + file).split('\n')) {
          const [key, value, extra] = line.split(' ')
          if (!key || value === undefined || extra !== undefined || result.has(key)) return unavailable()
          result.set(key, value)
        }
        return result
      }
      const stats = fields('cgroup.stat')
      const dying=stats.get('nr_dying_descendants')
      if (fields('cgroup.events').get('populated') !== '0' || stats.get('nr_descendants') !== '0'
        || !/^(0|[1-9][0-9]*)$/.test(dying??'')||!Number.isSafeInteger(Number(dying))
        || !this.dependencies.objects&&dying!=='0') return unavailable()
    }
    const cpu = read(directory + '/cpu.max', 128).split(' ')
    if (cpu.length !== 2 || !cpu.every(v => /^[1-9][0-9]*$/.test(v)) || BigInt(cpu[0]) * 1000000000n !== BigInt(p.nano_cpus) * BigInt(cpu[1])) return unavailable()
  }
  private originalManager(actual: Map<string, string>, launch: LinuxExecutionManagedCoreLaunch): boolean {
    return actual.get('LoadState') === 'loaded' && actual.get('Transient') === 'yes'
      && actual.get('FragmentPath') === '/run/systemd/transient/' + launch.unit && actual.get('Description') === 'crabot-managed-core-' + launch.startup_id
  }
  private async observeController(launch: LinuxExecutionManagedCoreLaunch): Promise<LinuxExecutionManagedCoreBirth | null> {
    const actual = await facts(launch.unit, true);this.dependencies.assertOwner()
    if (actual.get('MainPID') === '0' || actual.get('Job') !== '') return null
    if (!this.originalManager(actual, launch) || actual.get('ControlGroup') !== launch.parent.cgroup_path + '/' + launch.unit) return unknown()
    const controller = this.dependencies.native.inspectProcess(Number(actual.get('MainPID'))), directory = '/sys/fs/cgroup' + actual.get('ControlGroup')
    if (!controller) return unknown()
    const birth: LinuxExecutionManagedCoreBirth = { instance_id: this.configuration.instance_id, uid: this.configuration.account.uid,
      startup_id: launch.startup_id, unit: launch.unit, cgroup_path: actual.get('ControlGroup')!, limits: { ...launch.limits }, controller,
      identity: { boot_id: launch.parent_identity.boot_id, cgroup_inode: fs.statSync(directory, { bigint: true }).ino.toString(), invocation_id: actual.get('InvocationID')! } }
    const verifier = new LinuxExecutionManagedCoreAuthority(this.dependencies.native, () => birth,
      this.configuration.node, this.configuration.controller_entry, this.configuration.core_entry)
    return verifier.verifyController(controller, birth.instance_id) ? birth : null
  }
  private async observeBirth(launch: LinuxExecutionManagedCoreLaunch,
    stage: (value: LinuxExecutionManagedCoreDiagnostic['stage']) => void): Promise<LinuxExecutionManagedCoreBirth | null> {
    stage('observe_controller')
    const birth = await this.observeController(launch)
    if (!birth) return null
    if (this.record.birth && !isDeepStrictEqual(this.record.birth, birth)) return unknown()
    if (!this.record.birth) { stage('persist_controller');this.save({ ...this.record, birth }) }
    stage('observe_core')
    this.dependencies.assertOwner()
    this.pendingController = this.record.birth!
    const controller = birth.controller, directory = '/sys/fs/cgroup' + birth.cgroup_path
    const verifier = new LinuxExecutionManagedCoreAuthority(this.dependencies.native, () => birth,
      this.configuration.node, this.configuration.controller_entry, this.configuration.core_entry)
    const list = read(directory + '/cgroup.procs', Math.min(1048576, launch.limits.pids * 16)).split('\n')
    for (const value of list) {
      if (!/^[1-9][0-9]*$/.test(value)) return unknown()
      const peer = this.dependencies.native.inspectProcess(Number(value))
      if (peer?.parent === controller.pid && verifier.verify(peer, birth.instance_id)) return birth
    }
    return null
  }
  private diagnose(operation: LinuxExecutionManagedCoreDiagnostic['operation'], stage: LinuxExecutionManagedCoreDiagnostic['stage'],
    error: unknown, reason?: LinuxExecutionManagedCoreDiagnostic['reason']): void {
    try {
      const code = (error as { code?: unknown } | null)?.code
      const observed = code === 'NOT_READY' || code === 'CAPACITY_WAIT' || code === 'OUTCOME_UNKNOWN' ? code : 'OPERATION_FAILED'
      const persistenceFailed = this.blocked || this.configuration.pool_lease !== undefined && this.dependencies.ledger.persistenceBlocked === true
      const result: unknown = this.dependencies.diagnose?.({ operation, uid: this.configuration.account.uid,
        startup_id: this.record.launch?.startup_id ?? null, phase: this.record.phase, stage,
        reason: persistenceFailed ? 'PERSISTENCE_FAILED' : reason ?? observed })
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') void Promise.resolve(result).catch(() => {})
    } catch { /* Diagnostic failure must not replace the original protected operation result. */ }
  }
  private save(value: LinuxExecutionManagedCoreRecord): void {
    this.dependencies.assertOwner()
    if (this.configuration.pool_lease !== undefined && !this.hasBudget(value)) return unavailable()
    try { this.journal.write(value);this.record = value }
    catch { this.blocked = true;return unknown() }
  }
}
