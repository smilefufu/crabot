import path from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import type { LinuxExecutionServiceConfiguration } from './execution-linux-service.js'
import type { LinuxExecutionInstancePlan } from './execution-linux-instance-provisioner.js'
import type { LinuxExecutionAccount } from './execution-linux-resources.js'
import type { ExecutionBackendRoleLimit } from './execution-opensandbox-types.js'
import type { ExecutionPlatformState } from './execution-platform-state.js'
import { hasExecutionInstanceProvisionShape } from './execution-platform-state-types.js'
import { copyExecutionControlSlot } from './execution-control-reclaim.js'
import { ExecutionControlError } from './execution-control-protocol.js'

type Account = LinuxExecutionServiceConfiguration['controls'][number]['account']
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const instance = (a: Account) => hash(a.uid + '\0' + a.data_dir)
const invalid = (): never => { throw new ExecutionControlError('NOT_READY') }
const uuid = (s: string) => { const h = hash(s);return h.slice(0, 8) + '-' + h.slice(8, 12) + '-4' + h.slice(13, 16) + '-8' + h.slice(17, 20) + '-' + h.slice(20, 32) }
const platformGroup = '/crabot.slice/crabot-execution.slice'

/** Fixed names are derived from the root registry, never supplied by an execution request. */
export function installedExecutionInstancePlan(account: Account, profile: LinuxExecutionInstalledProfile): LinuxExecutionInstancePlan {
  const id = instance(account), prefix = 'crabot-execution-u' + account.uid
  const control = uuid(id + '\0control'), baselines = [{ baseline_id: control, instance_id: id,
    resources: { memory_bytes: profile.core_budget.memory_bytes, pids: profile.core_budget.pids } }]
  for (let i = 0; i < profile.work_slots_per_instance; i++) baselines.push({ baseline_id: uuid(id + '\0work\0' + i), instance_id: id,
    resources: { ...profile.work_baseline } })
  const parent = { parent: prefix + '-work.slice', cgroup_path: platformGroup + '/' + prefix + '.slice/' + prefix + '-work.slice', ...profile.work_parent }
  const workspaceRoot = '/run/crabot-execution-workspaces', target = path.join(workspaceRoot, id)
  return { account: structuredClone(account), instance_id: id, profile_sha256: hash(JSON.stringify(profile)),
    limit: { memory_bytes: profile.work_parent.memory_bytes + profile.core_budget.memory_bytes, pids: profile.work_parent.pids + profile.core_budget.pids },
    baselines, control_baseline_id: control, wait_ms: profile.core_wait_ms,
    resources: { uid: account.uid, gid: account.gid, parent, workspaces: new Map([['default', { path: target, volume: workspaceRoot }]]),
      taskWorkspacesRoot: path.join(account.data_dir, 'workspaces'),
      workerRuntimeRoot: path.join(account.data_dir, 'agent', 'worker-runtime') } }
}

export function installedExecutionInstanceParents(plan: LinuxExecutionInstancePlan, profile: LinuxExecutionInstalledProfile): {
  instance: ExecutionBackendRoleLimit; control: ExecutionBackendRoleLimit; work: ExecutionBackendRoleLimit; slots: ExecutionBackendRoleLimit[]
} {
  const work = plan.resources.parent, prefix = 'crabot-execution-u' + plan.account.uid
  const base = platformGroup + '/' + prefix + '.slice'
  return { instance: { parent: prefix + '.slice', cgroup_path: base, ...plan.limit, nano_cpus: profile.work_parent.nano_cpus },
    control: { parent: prefix + '-control.slice', cgroup_path: base + '/' + prefix + '-control.slice', ...profile.core_budget }, work,
    slots: plan.baselines.filter(b => b.baseline_id !== plan.control_baseline_id).map((b, i) => ({ parent: prefix + '-work-slot' + i + '.slice',
      cgroup_path: work.cgroup_path + '/' + prefix + '-work-slot' + i + '.slice', ...b.resources, nano_cpus: profile.work_parent.nano_cpus })) }
}

/** Recover original SQL facts; no empty initialization, account provisioning or kernel-identity adoption. */
export function recoverInstalledExecutionCatalog(store: ExecutionPlatformState, accounts: ReadonlyArray<Account>, profile: LinuxExecutionInstalledProfile,
  bootId?: string, withheld?: ReadonlySet<string>): {
  instance_limits: LinuxExecutionServiceConfiguration['instance_limits']
  baselines: LinuxExecutionServiceConfiguration['baselines']
  work_slots: LinuxExecutionServiceConfiguration['work_slots']
  controls: LinuxExecutionServiceConfiguration['controls']
  resources: Map<string, LinuxExecutionAccount>
} {
  store.assertAvailable()
  const instances = store.list('instance'), baselines = store.list('baseline'), work_slots = store.list('work_slot')
  if (instances.length > 99 || new Set(accounts.map(a => a.uid)).size !== accounts.length
    || new Set(accounts.map(instance)).size !== accounts.length) return invalid()
  const instance_limits = new Map(instances.map(row => [row.instance_id, row.limit]))
  const resources = new Map<string, LinuxExecutionAccount>(), controls: LinuxExecutionServiceConfiguration['controls'][number][] = []
  for (const raw of store.list('control_slot')) {
    let row
    try { row = copyExecutionControlSlot(raw) } catch { continue }
    const account = accounts.find(a => a.uid === row.uid && instance(a) === row.instance_id)
    // A removed/rebound account cannot adopt an old slot; its resource commitments remain in the shared ledger.
    if (!account) continue
    const plan = installedExecutionInstancePlan(account, profile), parents = installedExecutionInstanceParents(plan, profile)
    if (row.baseline_id !== plan.control_baseline_id || !isDeepStrictEqual(row.parent, parents.control)
      || !isDeepStrictEqual(instance_limits.get(row.instance_id), plan.limit)
      || plan.baselines.some(b => !baselines.some(original => isDeepStrictEqual(original, b)))) continue
    const original = store.read('provision', plan.instance_id)
    const a = account, binding = hash(JSON.stringify({ uid: a.uid, gid: a.gid, user: a.user, home: a.home, data_dir: a.data_dir, port_offset: a.port_offset }))
    if (!original || !hasExecutionInstanceProvisionShape(original) || original.phase !== 'prepared'
      || original.uid !== account.uid || original.profile_sha256 !== plan.profile_sha256
      || original.binding_sha256 !== binding) continue
    const slots = work_slots.filter(s => s.instance_id === row.instance_id)
    if (slots.length !== parents.slots.length || slots.some(slot => !plan.baselines.some(b => b.baseline_id === slot.baseline_id
      && b.baseline_id !== plan.control_baseline_id && b.resources.memory_bytes === profile.work_baseline.memory_bytes && b.resources.pids === profile.work_baseline.pids)
      || !parents.slots.some(parent => isDeepStrictEqual(parent, slot.parent)))
      || new Set(slots.map(s => s.parent.cgroup_path)).size !== slots.length) return invalid()
    if (withheld?.has(row.instance_id) || bootId !== undefined && (row.identity.boot_id !== bootId || slots.some(slot => slot.identity.boot_id !== bootId))) continue
    resources.set(row.instance_id, plan.resources)
    controls.push({ baseline_id: row.baseline_id, instance_id: row.instance_id, account: structuredClone(account), wait_ms: profile.core_wait_ms,
      launch: { parent: row.parent, parent_identity: row.identity, limits: { ...profile.core_budget } } })
  }
  store.assertAvailable()
  return { instance_limits, baselines, work_slots, controls, resources }
}
