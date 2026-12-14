import path from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { LinuxExecutionServiceConfiguration } from './execution-linux-service.js'
import type { OriginalGuestRole } from './macos-user-guest-work-authority.js'
import { hasExecutionInstanceProvisionShape, type ExecutionPlatformRecordMap } from './execution-platform-state-types.js'
import { executionAccountBinding } from './execution-account-binding.js'
import type { ExecutionResourceLedger } from './execution-resource-ledger.js'
import type { LinuxExecutionManagedCoreRecord } from './execution-managed-core-types.js'
import type { LinuxExecutionWorkspace } from './execution-linux-resources.js'
import type { observeLinuxExecutionWorkspaceAnchor } from './execution-linux-workspace-anchor.js'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'

type Control = LinuxExecutionServiceConfiguration['controls'][number]
type Subject = Pick<OriginalGuestRole, 'uid' | 'gid' | 'dataDir' | 'guestBoot' | 'limits'>
type Slot = ExecutionPlatformRecordMap['control_slot']
interface Sources {
  current(): void
  accounts(): ReadonlyArray<Control['account']>
  verify(account: Control['account']): boolean
  slot(): Slot | null
  baseline(): ReturnType<ExecutionResourceLedger['getBaseline']>
  provision(): ExecutionPlatformRecordMap['provision'] | null
  core(): LinuxExecutionManagedCoreRecord | null
  workspace(): LinuxExecutionWorkspace | undefined
  observeWorkspace: typeof observeLinuxExecutionWorkspaceAnchor
  inspectParent(parent: Control['launch']['parent'], identity: Control['launch']['parent_identity'], expectedChildren: 0 | 1): boolean
}
const stale = (): never => { throw new ExecutionControlError('STALE_INSTANCE') }

/** Sources come from the one installed guest Root while it holds the ordinary platform writer lock. */
export function macGuestRegisteredControl(original: Control, role: Subject, source: Sources, initialChildren: 0 | 1 = 1) {
  const control = structuredClone(original)
  const account = control.account
  const id = createHash('sha256').update(String(account.uid) + '\0' + account.data_dir).digest('hex')
  const base = 'crabot-execution-u' + account.uid, parent = control.launch.parent
  const parentName = base + '-control.slice', root = '/crabot.slice/crabot-execution.slice/'
  const workspace = { path: '/run/crabot-execution-workspaces/' + id, volume: '/run/crabot-execution-workspaces' }
  const binding = { source: path.join(account.data_dir, 'workspaces/default'), target: workspace.path, uid: account.uid, gid: account.gid }
  const limits = control.launch.limits, identity = control.launch.parent_identity
  if (control.instance_id !== id || role.uid !== account.uid || role.gid !== account.gid || role.dataDir !== account.data_dir
    || !account.enabled || account.port_offset !== 0 || typeof account.registration_binding !== 'string' || !/^[a-f0-9]{64}$/.test(account.registration_binding)
    || parent.parent !== parentName || parent.cgroup_path !== root + base + '.slice/' + parentName
    || role.guestBoot !== identity.boot_id || !isDeepStrictEqual(limits, role.limits)
    || ![limits.nano_cpus,limits.memory_bytes,limits.pids].every(n => Number.isSafeInteger(n) && n > 0)
    || parent.nano_cpus !== limits.nano_cpus || parent.memory_bytes !== limits.memory_bytes || parent.pids !== limits.pids) stale()
  const slot = { baseline_id: control.baseline_id, instance_id: id, uid: account.uid, parent, identity }
  const baseline = { baseline_id: control.baseline_id, instance_id: id, resources: { memory_bytes: limits.memory_bytes, pids: limits.pids } }
  source.current()
  const prepared = source.provision()
  if (!prepared || !hasExecutionInstanceProvisionShape(prepared) || prepared.phase !== 'prepared'
    || prepared.version !== 1 || !controlUuid(prepared.operation_id) || prepared.instance_id !== id || prepared.uid !== account.uid
    || prepared.binding_sha256 !== executionAccountBinding(account) || !/^[a-f0-9]{64}$/.test(prepared.profile_sha256)) stale()
  const idleCore = { version: 1, baseline_id: control.baseline_id, instance_id: id, uid: account.uid, phase: 'idle', launch: null, birth: null }
  const requireCurrent = (expectedChildren: 0 | 1 = 1) => {
    source.current()
    const accounts = source.accounts()
    if (accounts.length !== 1 || !isDeepStrictEqual(accounts[0], account) || source.verify(account) !== true
      || !isDeepStrictEqual(source.slot(), slot) || !isDeepStrictEqual(source.baseline(), baseline)
      || !isDeepStrictEqual(source.provision(), prepared) || !isDeepStrictEqual(source.core(), idleCore)
      || !isDeepStrictEqual(source.workspace(), workspace) || source.observeWorkspace(binding, source.current) !== true
      || source.inspectParent(parent, identity, expectedChildren) !== true) stale()
    source.current()
  }
  requireCurrent(initialChildren)
  return { group: parent.cgroup_path + '/guest-work', requireCurrent }
}
