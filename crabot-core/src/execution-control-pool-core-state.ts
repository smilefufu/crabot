import { isDeepStrictEqual } from 'node:util'
import type { ExecutionPlatformState, ExecutionPlatformStateChange } from './execution-platform-state.js'
import type { ExecutionControlPoolLease } from './execution-resource-types.js'
import type { LinuxExecutionControlPoolSlot } from './execution-control-pool-types.js'
import type { LinuxExecutionManagedCoreRecord } from './execution-managed-core-types.js'
import { copyExecutionManagedCoreRecord } from './execution-managed-core-record.js'

/** Pure staging under the Root writer: no OS proof, execution, mutation or credit return. */
export function stageExecutionControlPoolCore(store: ExecutionPlatformState, slot: LinuxExecutionControlPoolSlot, node: string,
  before: ExecutionControlPoolLease | null, after: ExecutionControlPoolLease | null): Extract<ExecutionPlatformStateChange, { kind: 'core' }> {
  const lease = after || before, b = slot?.baseline
  if (!lease || !b || lease.kind !== 'control' || b.kind !== 'control' || lease.baseline_id !== b.baseline_id || lease.pool_id !== b.pool_id
    || lease.slot_id !== b.slot_id || lease.boot_id !== slot.identity.boot_id
    || before && after && !isDeepStrictEqual({ ...before, state: after.state }, after)) throw new Error('Original control Core binding differs')
  if (!isDeepStrictEqual(store.read('pool_baseline', b.baseline_id), b)) throw new Error('Original control pool baseline differs')
  const memory = b.resources.memory_bytes + b.commitment_resources.memory_bytes, pids = b.resources.pids + b.commitment_resources.pids
  if (![memory, pids].every(n => Number.isSafeInteger(n) && n > 0)
    || slot.parent.memory_bytes !== b.resources.memory_bytes || slot.parent.pids !== b.resources.pids) throw new Error('Invalid control pool budget')
  const binding = { baseline_id: lease.baseline_id, instance_id: lease.instance_id, uid: lease.uid,
    parent: { ...slot.parent, memory_bytes: memory, pids }, identity: slot.identity }
  const original = store.read('core', lease.baseline_id)
  let next: LinuxExecutionManagedCoreRecord
  if (!before) {
    if (!after || after.state !== 'reserved') throw new Error('Control Core reservation is not original')
    if (original) {
      const previous = copyExecutionManagedCoreRecord(original, { ...binding, instance_id: original.instance_id, uid: original.uid }, node)
      if (previous.phase !== 'idle') throw new Error('Previous control Core is not idle')
    }
    next = { version: 1, baseline_id: lease.baseline_id, instance_id: lease.instance_id, uid: lease.uid, phase: 'idle', launch: null, birth: null }
    next = copyExecutionManagedCoreRecord(next, binding, node)
  } else {
    if (!original) throw new Error('Original control Core record is missing')
    next = copyExecutionManagedCoreRecord(original, binding, node)
    if (next.launch && next.launch.startup_id !== lease.startup_id
      || (!after || before.state === 'reserved' && after.state === 'committed') && next.phase !== 'idle') throw new Error('Original control Core is not settled')
  }
  return { kind: 'core', key: lease.baseline_id, before: original, after: next }
}
