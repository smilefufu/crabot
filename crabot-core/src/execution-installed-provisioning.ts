import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import type { LinuxExecutionObjectCapacityProfile } from './execution-linux-object-types.js'
import type { LinuxExecutionInstancePlan, LinuxExecutionPreparedInstance } from './execution-linux-instance-provisioner.js'
import type { ExecutionInstanceProvision } from './execution-platform-state-types.js'
import type { LinuxExecutionResourceIdentity } from './execution-domain-types.js'
import type { ExecutionBackendRoleLimit } from './execution-opensandbox-types.js'
import type { LinuxExecutionServiceConfiguration, createLinuxExecutionServices } from './execution-linux-service.js'
import { installedExecutionInstancePlan, installedExecutionInstanceParents } from './execution-installed-catalog.js'
import { ExecutionPlatformState } from './execution-platform-state.js'
import { observeLinuxExecutionWorkspaceAnchor, prepareLinuxExecutionWorkspaceAnchor, verifyLinuxExecutionWorkspaceSource } from './execution-linux-workspace-anchor.js'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import { PrivateExecutionJournal } from './private-execution-journal.js'
import { executionSystemdDirectory as systemdRuntime, executionShutdownConfig, executionShutdownDropIn as shutdownDropIn,
  hasExecutionShutdownOrdering } from './execution-systemd-shutdown.js'

type Registry = Parameters<typeof createLinuxExecutionServices>[1]['registry']
type Account = LinuxExecutionServiceConfiguration['controls'][number]['account']
const state = '/var/lib/crabot-execution', workspaceRoot = '/run/crabot-execution-workspaces'
interface Receipt { version: 1; operation_id: string; binding_sha256: string; profile_sha256: string; prepared: LinuxExecutionPreparedInstance }
const receiptDirectory = state + '/provision-results', receiptMaximum = 65536
type Stage = 'probe_parents' | 'create_parents' | 'verify_workspace_source' | 'prepare_workspace' | 'verify_original_effects' | 'persist_prepare_receipt' | 'read_original_receipt'
function diagnose(uid: number, stage: Stage, error: unknown): void {
  const code = error instanceof ExecutionControlError ? error.code : 'OPERATION_FAILED'
  let repair: string
  if (stage === 'persist_prepare_receipt' || stage === 'read_original_receipt') {
    repair = '检查原 provision-results/u' + uid + '.json、目录权限、可用空间及匹配发行；保留原意图与收据，不重建空记录。'
  } else if (stage === 'verify_workspace_source') {
    repair = '请从本人原安装初始化默认工作区，并核对现有目录的归属与权限后重试。首次开通尚未预留额度。'
  } else if (stage === 'prepare_workspace') {
    repair = '检查本人原 workspaces/default 的身份、私有权限及原只读挂载事实；不放宽跨用户权限或重复挂载。'
  } else {
    repair = '检查原开通意图和固定 slice 的关机配置、实际 Before/Conflicts 依赖、boot、InvocationID、控制组和限额；未知副作用不重发。'
  }
  try { console.error('[crabot-execution] prepare_instance uid=' + uid + ' stage=' + stage + ' code=' + code + '；' + repair) }
  catch { /* Diagnostic output never replaces the original operation failure. */ }
}
const environment = { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C', SYSTEMD_COLORS: '0', SYSTEMD_PAGER: 'cat' }
const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
const shutdownConfig = Buffer.from(executionShutdownConfig)
const helperSettings = ['MemoryMax', 'TasksMax', 'Description'] as const
const properties = ['Id', 'LoadState', 'Transient', 'FragmentPath', 'ControlGroup', 'InvocationID', 'Job', 'Description',
  'DefaultDependencies', 'DropInPaths', 'Before', 'Conflicts', 'MemoryMax', 'TasksMax']
function readProtected(file: string, max: number, singleLink = false): Buffer {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const info = fs.fstatSync(fd)
    if (!info.isFile() || info.uid !== 0 || info.mode & 0o022 || (singleLink && info.nlink !== 1)) return unknown()
    const bytes = Buffer.alloc(max + 1);let size = 0, n = 0
    while (size < bytes.length && (n = fs.readSync(fd, bytes, size, bytes.length - size, null)) > 0) size += n
    if (size > max) return unknown()
    return bytes.subarray(0, size)
  } finally { fs.closeSync(fd) }
}
const read = (file: string, max = 4096) => readProtected(file, max).toString('utf8').trim()
function protectedDirectory(directory: string): void {
  if (fs.realpathSync(directory) !== directory) return unknown()
  for (let current = directory;; current = path.dirname(current)) {
    const s = fs.lstatSync(current)
    if (!s.isDirectory() || s.uid !== 0 || s.mode & 0o022) return unknown()
    if (current === '/') break
  }
}
function absent(file: string): boolean {
  try { fs.lstatSync(file);return false } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;throw error }
}
function command(file: '/usr/bin/systemctl' | '/usr/bin/busctl', args: string[]): Promise<string> {
  return new Promise((resolve, reject) => execFile(file, args, { env: environment, cwd: '/', timeout: 5000, maxBuffer: 16384, encoding: 'utf8' },
    (error, stdout) => error ? reject(new ExecutionControlError('OUTCOME_UNKNOWN')) : resolve(stdout.trim())))
}
async function facts(unit: string): Promise<Map<string, string>> {
  const text = await command('/usr/bin/systemctl', ['--system', '--no-pager', '--no-ask-password', 'show', unit, ...properties.map(p => '--property=' + p)])
  const rows = new Map<string, string>()
  for (const line of text.split('\n')) {
    const i = line.indexOf('='), key = line.slice(0, i)
    if (i < 1 || !properties.includes(key) || rows.has(key)) return unknown()
    rows.set(key, line.slice(i + 1))
  }
  if (rows.size !== properties.length || rows.get('Id') !== unit || rows.get('Job') !== '') return unknown()
  return rows
}
async function parentFacts(role: ExecutionBackendRoleLimit, current: () => void): Promise<Map<string, string>> {
  const f = await facts(role.parent);current()
  const config = shutdownDropIn(role.parent)
  const paths = f.get('DropInPaths')!.split(/\s+/)
  const dropIns = new Set(paths)
  if (f.get('LoadState') !== 'loaded' || f.get('Transient') !== 'yes' || f.get('ControlGroup') !== role.cgroup_path
    || f.get('FragmentPath') !== '/run/systemd/transient/' + role.parent || !/^[a-f0-9]{32}$/.test(f.get('InvocationID') ?? '')
    || !hasExecutionShutdownOrdering(f.get('DefaultDependencies')!, f.get('Before')!, f.get('Conflicts')!)
    || dropIns.size !== paths.length || !dropIns.delete(config)) return unknown()
  try {
    protectedDirectory(path.dirname(config))
    if (!readProtected(config, shutdownConfig.length, true).equals(shutdownConfig)) return unknown()
    if (dropIns.size > 0) {
      // Normal work-slot activation and reclaim update these three native runtime properties.
      if (!/-work-slot[0-9]+\.slice$/.test(role.parent) || dropIns.size !== helperSettings.length) return unknown()
      const directory = '/run/systemd/transient/' + role.parent + '.d'
      protectedDirectory(directory)
      for (const prop of helperSettings) {
        const file = path.join(directory, '50-' + prop + '.conf')
        if (!dropIns.delete(file)) return unknown()
        const section = prop === 'Description' ? 'Unit' : 'Slice'
        const contents = readProtected(file, 1024, true).toString('utf8').split('\n').filter(line => line && !line.startsWith('#')).join('\n')
        if (contents !== '[' + section + ']\n' + prop + '=' + f.get(prop)) return unknown()
      }
    }
  } catch { return unknown() }
  return f
}
function kernel(role: ExecutionBackendRoleLimit, identity: LinuxExecutionResourceIdentity, maximum: number, extra = { memory_bytes: 0, pids: 0 }): void {
  const directory = '/sys/fs/cgroup' + role.cgroup_path
  protectedDirectory(directory)
  if (read('/proc/sys/kernel/random/boot_id', 64) !== identity.boot_id || fs.statfsSync(directory, { bigint: true }).type !== 0x63677270n
    || fs.statSync(directory, { bigint: true }).ino.toString() !== identity.cgroup_inode
    || read(directory + '/memory.max') !== String(role.memory_bytes + extra.memory_bytes) || read(directory + '/memory.swap.max') !== '0'
    || read(directory + '/pids.max') !== String(role.pids + extra.pids) || read(directory + '/cgroup.max.descendants') !== String(maximum)) return unknown()
  const cpu = read(directory + '/cpu.max').split(' ')
  if (cpu.length !== 2 || cpu.some(n => !/^[1-9][0-9]*$/.test(n))
    || BigInt(cpu[0]) * 1000000000n !== BigInt(role.nano_cpus) * BigInt(cpu[1])) return unknown()
  for (let parent = directory;; parent = path.dirname(parent)) {
    for (const name of ['cgroup.procs', 'cgroup.threads', 'cgroup.subtree_control']) {
      const s = fs.lstatSync(parent + '/' + name)
      if (!s.isFile() || s.uid !== 0 || s.mode & 0o022) return unknown()
    }
    if (parent === '/sys/fs/cgroup') break
  }
}

/** Sole persisted prepare_instance attempt. Unknown partial OS work is observed, never redispatched. */
export function installedExecutionProvisioning(profile: LinuxExecutionInstalledProfile, objects: LinuxExecutionObjectCapacityProfile,
  registry: Registry, assertOwner: () => void) {
  const resolve = (uid: number) => {
    assertOwner()
    const account = registry.read().find(a => a.uid === uid)
    if (!account?.enabled || !isDeepStrictEqual(registry.verifyAccount(account), { uid: account.uid, gid: account.gid, user: account.user, home: account.home })) {
      throw new ExecutionControlError('NOT_READY')
    }
    return installedExecutionInstancePlan(account as Account, profile)
  }
  const anchor = (plan: LinuxExecutionInstancePlan) => ({ source: path.join(plan.account.data_dir, 'workspaces/default'),
    target: path.join(workspaceRoot, plan.instance_id), uid: plan.account.uid, gid: plan.account.gid })
  const verify = async (plan: LinuxExecutionInstancePlan, value: LinuxExecutionPreparedInstance, current: () => void) => {
    current()
    const parents = installedExecutionInstanceParents(plan, profile)
    if (value.control.baseline_id !== plan.control_baseline_id || value.control.instance_id !== plan.instance_id || value.control.uid !== plan.account.uid
      || !isDeepStrictEqual(value.control.parent, parents.control) || value.work_slots.length !== parents.slots.length
      || value.work_slots.some(row => row.instance_id !== plan.instance_id || !parents.slots.some(parent => isDeepStrictEqual(row.parent, parent)))) return unknown()
    if (!observeLinuxExecutionWorkspaceAnchor(anchor(plan), current)) return unknown()
    await parentFacts(parents.instance, current)
    await parentFacts(parents.work, current)
    const rows = [value.control, ...value.work_slots]
    for (const row of rows) {
      const f = await parentFacts(row.parent, current);current()
      if (f.get('InvocationID') !== row.identity.invocation_id) return unknown()
      const lease = 'lease' in row ? row.lease : null
      kernel(row.parent, row.identity, 'uid' in row ? objects.control_max_descendants : objects.work_max_descendants, lease?.resources)
    }
    current()
    return { control: structuredClone(value.control), work_slots: value.work_slots.map(s => ({ ...structuredClone(s), lease: null })) }
  }
  const resources = (plan: LinuxExecutionInstancePlan) => {
    const parents = installedExecutionInstanceParents(plan, profile)
    const workMaximum = profile.work_slots_per_instance * (objects.work_max_descendants + 1)
    const roles = [
      { role: parents.instance, maximum: objects.control_max_descendants + workMaximum + 2 },
      { role: parents.control, maximum: objects.control_max_descendants },
      { role: parents.work, maximum: workMaximum },
      ...parents.slots.map(role => ({ role, maximum: objects.work_max_descendants })),
    ]
    return { parents, roles }
  }
  const parentIdentity = async (role: ExecutionBackendRoleLimit, description: string, current: () => void) => {
    const f = await parentFacts(role, current);current()
    if (f.get('Description') !== description) return unknown()
    return { boot_id: read('/proc/sys/kernel/random/boot_id', 64),
      cgroup_inode: fs.statSync('/sys/fs/cgroup' + role.cgroup_path, { bigint: true }).ino.toString(), invocation_id: f.get('InvocationID')! }
  }
  const preparedValue = (plan: LinuxExecutionInstancePlan, parents: ReturnType<typeof resources>['parents'],
    identities: Map<string, LinuxExecutionResourceIdentity>): LinuxExecutionPreparedInstance => ({
    control: { baseline_id: plan.control_baseline_id, instance_id: plan.instance_id, uid: plan.account.uid,
      parent: parents.control, identity: identities.get(parents.control.parent)! },
    work_slots: plan.baselines.filter(b => b.baseline_id !== plan.control_baseline_id).map((b, i) => ({ baseline_id: b.baseline_id,
      instance_id: plan.instance_id, parent: parents.slots[i], identity: identities.get(parents.slots[i].parent)!, lease: null })),
  })
  const createResources = async (plan: LinuxExecutionInstancePlan, description: string, current: () => void, progress: (stage: Stage) => void) => {
    current();protectedDirectory(workspaceRoot);protectedDirectory(systemdRuntime)
    const { parents, roles } = resources(plan), binding = anchor(plan)
    if (!absent(binding.target)) return unknown()
    for (const { role } of roles) {
      // Show can load an implicit slice. Probe fixed paths and use fail mode for sole dispatch.
      const locations = ['/etc/systemd/system', systemdRuntime, '/run/systemd/transient', '/usr/local/lib/systemd/system', '/usr/lib/systemd/system', '/lib/systemd/system']
      if (!absent('/sys/fs/cgroup' + role.cgroup_path) || locations.some(directory => !absent(path.join(directory, role.parent))
        || !absent(path.join(directory, role.parent + '.d')))) return unknown()
      current()
    }
    const identities = new Map<string, LinuxExecutionResourceIdentity>()
    progress('create_parents')
    for (const { role, maximum } of roles) {
      current()
      const config = shutdownDropIn(role.parent)
      fs.mkdirSync(path.dirname(config), { mode: 0o755 })
      // The manager resolves default dependencies during the first load, before applying D-Bus properties.
      fs.writeFileSync(config, shutdownConfig, { flag: 'wx', mode: 0o644 })
      const p = [['Description', 's', description], ['DefaultDependencies', 'b', 'false'], ['MemoryAccounting', 'b', 'true'], ['CPUAccounting', 'b', 'true'],
        ['TasksAccounting', 'b', 'true'], ['MemoryMax', 't', String(role.memory_bytes)], ['MemorySwapMax', 't', '0'], ['TasksMax', 't', String(role.pids)],
        ['CPUQuotaPerSecUSec', 't', String(role.nano_cpus / 1000)], ['CPUQuotaPeriodUSec', 't', '100000'], ['StopWhenUnneeded', 'b', 'false'], ['CollectMode', 's', 'inactive']]
      await command('/usr/bin/busctl', ['--system', 'call', 'org.freedesktop.systemd1', '/org/freedesktop/systemd1', 'org.freedesktop.systemd1.Manager',
        'StartTransientUnit', 'ssa(sv)a(sa(sv))', role.parent, 'fail', String(p.length), ...p.flat(), '0']);current()
      await command('/usr/bin/systemctl', ['start', role.parent]);current()
      const identity = await parentIdentity(role, description, current)
      const group = '/sys/fs/cgroup' + role.cgroup_path
      protectedDirectory(group)
      fs.writeFileSync(group + '/cgroup.max.descendants', String(maximum))
      kernel(role, identity, maximum);identities.set(role.parent, identity)
    }
    progress('prepare_workspace');current();fs.mkdirSync(binding.target, { mode: 0o700 })
    await prepareLinuxExecutionWorkspaceAnchor(binding, current, 'user');current()
    progress('verify_original_effects')
    return verify(plan, preparedValue(plan, parents, identities), current)
  }
  const readReceipt = (plan: LinuxExecutionInstancePlan, original: ExecutionInstanceProvision) => {
    const file = 'u' + plan.account.uid + '.json'
    if (absent(path.join(receiptDirectory, file))) return null
    const receipt = new PrivateExecutionJournal<Receipt>(receiptDirectory, file, receiptMaximum).initial
    const preparedProfile = original.prepared_profile_sha256 ?? original.profile_sha256
    if (!receipt || Object.keys(receipt).sort().join(',') !== 'binding_sha256,operation_id,prepared,profile_sha256,version'
      || receipt.version !== 1 || receipt.operation_id !== original.operation_id || receipt.binding_sha256 !== original.binding_sha256
      || receipt.profile_sha256 !== preparedProfile) return unknown()
    return receipt.prepared
  }
  const checkBootIdle = (plan: LinuxExecutionInstancePlan, current: () => void) => {
    current()
    for (const { role } of resources(plan).roles) {
      if (!read('/sys/fs/cgroup' + role.cgroup_path + '/cgroup.events').split('\n').includes('populated 0')) return unknown()
    }
  }
  const verifySource = (plan: LinuxExecutionInstancePlan, current: () => void) => verifyLinuxExecutionWorkspaceSource(anchor(plan), current)
  return {
    resolve,
    verifyWorkspaceSource: (plan: LinuxExecutionInstancePlan, current: () => void) => {
      try { verifySource(plan, current) }
      catch (error) { diagnose(plan.account.uid, 'verify_workspace_source', error);throw error }
    },
    boot: {
      source: readReceipt,
      verifySource,
      prepare: async (plan: LinuxExecutionInstancePlan, operationId: string, current: () => void) => {
        if (!controlUuid(operationId)) return unknown()
        const prepared = await createResources(plan, 'crabot-boot-' + operationId, current, () => {})
        checkBootIdle(plan, current)
        return prepared
      },
      observe: async (plan: LinuxExecutionInstancePlan, operationId: string, current: () => void) => {
        if (!controlUuid(operationId)) return unknown()
        const { parents, roles } = resources(plan), identities = new Map<string, LinuxExecutionResourceIdentity>()
        for (const { role, maximum } of roles) {
          const identity = await parentIdentity(role, 'crabot-boot-' + operationId, current)
          kernel(role, identity, maximum);identities.set(role.parent, identity)
        }
        checkBootIdle(plan, current)
        return verify(plan, preparedValue(plan, parents, identities), current)
      },
    },
    prepare: async (plan: LinuxExecutionInstancePlan, original: ExecutionInstanceProvision, current: () => void): Promise<LinuxExecutionPreparedInstance> => {
      let stage: Stage = 'probe_parents'
      try {
        current();protectedDirectory(workspaceRoot)
        protectedDirectory(receiptDirectory)
        const receiptName = 'u' + plan.account.uid + '.json', receiptFile = path.join(receiptDirectory, receiptName)
        if (!absent(receiptFile)) return unknown()
        const checked = await createResources(plan, 'crabot-provision-' + original.operation_id, current, next => { stage = next })
        const receipt: Receipt = { version: 1, operation_id: original.operation_id, binding_sha256: original.binding_sha256,
          profile_sha256: original.profile_sha256, prepared: checked }
        if (Buffer.byteLength(JSON.stringify(receipt)) + 1 > receiptMaximum) return unknown()
        stage = 'persist_prepare_receipt';current();PrivateExecutionJournal.initialize(receiptDirectory, receiptName, receipt)
        return checked
      } catch (error) { diagnose(plan.account.uid, stage, error);throw error }
    },
    observe: async (plan: LinuxExecutionInstancePlan, original: ExecutionInstanceProvision, current: () => void) => {
      let stage: Stage = 'read_original_receipt'
      try {
        current()
        let value: LinuxExecutionPreparedInstance | undefined
        if (original.phase === 'prepared') {
          const store = new ExecutionPlatformState(state, profile.state_limits, assertOwner, true)
          try {
            const control = store.read('control_slot', plan.control_baseline_id), work_slots = store.list('work_slot').filter(s => s.instance_id === plan.instance_id)
            if (!control) return null
            value = { control, work_slots }
          } finally { store.close() }
        } else {
          const receipt = readReceipt(plan, original)
          if (!receipt) return null
          value = receipt
        }
        // The receipt transports original OS observations; only the original SQL transaction may publish ready.
        stage = 'verify_original_effects'
        return value ? await verify(plan, value, current) : null
      } catch (error) { diagnose(plan.account.uid, stage, error);throw error }
    },
  }
}
