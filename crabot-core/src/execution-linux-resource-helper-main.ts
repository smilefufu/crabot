import path from 'node:path'
import type { LinuxExecutionResourceOperationRequest, LinuxExecutionResourceOperationResult, LinuxExecutionResourceSlotSnapshot } from './execution-opensandbox-types.js'
import { PrivateExecutionJournal } from './private-execution-journal.js'
import { executeLinuxResourceOperation, executeLinuxControlReclaim, executeLinuxControlPoolTransition } from './execution-linux-resource-helper.js'
import type { LinuxExecutionControlReclaimRequest, LinuxExecutionControlReclaimResult } from './execution-control-reclaim-types.js'
import type { LinuxExecutionManagedCoreRecord } from './execution-managed-core-types.js'
import { assertIdleExecutionControlRecord, copyExecutionControlSlot } from './execution-control-reclaim.js'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import { isDeepStrictEqual } from 'node:util'
import { readExecutionPlatformCurrentRecord, readExecutionPlatformCurrentRecords } from './execution-platform-state.js'
import { LinuxExecutionObjectCapacity } from './execution-linux-object-capacity.js'
import type { LinuxExecutionControlPoolRequest, LinuxExecutionControlPoolResult } from './execution-control-pool-types.js'
import { copyLinuxExecutionControlPoolSlot, copyControlPoolLease, assertCurrentControlPoolLease } from './execution-resource-pool-slot.js'
import { assertExecutionWorkPoolOperation } from './execution-work-pool-operation.js'

/** Private fixed-file transport only; no arbitrary command, stdin program or employee API. */
export function runLinuxResourceHelper(file: string): void {
  runResourceHelper(file, true)
}

/** Explicit old-fixture reproduction only; the fixed product entrypoint never selects this path. */
export function runLegacyLinuxResourceHelper(file: string): void {
  runResourceHelper(file, false)
}

function runResourceHelper(file: string, sqlite: boolean): void {
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || typeof file !== 'string' || file !== path.resolve(file)) {
    throw new Error('Qualified Linux resource helper required')
  }
  const directory = path.dirname(file), name = path.basename(file)
  if (/^pool-core-operation-/.test(name)) {
    if (!sqlite) throw new Error('Platform pool operations require the original SQLite store')
    runLinuxControlPoolHelper(directory, name);return
  }
  if (/^core-operation-/.test(name)) { runLinuxControlReclaimHelper(directory, name, sqlite);return }
  if (!/^slot-operation-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.json$/.test(name)) throw new Error('Invalid resource operation file')
  const request = new PrivateExecutionJournal<LinuxExecutionResourceOperationRequest>(directory, name, 8192).initial
  if (!request || Object.keys(request).sort().join(',') !== (request.pool_lease ? 'helper,kind,operation_id,pool_lease,slot,slots_max_bytes,version' : 'helper,kind,operation_id,slot,slots_max_bytes,version')
    || request.version !== 1 || !controlUuid(request.operation_id) || !controlUuid(request.slot?.baseline_id)
    || !controlUuid(request.slot.lease?.lease_id) || name !== 'slot-operation-' + request.slot.baseline_id + '.json'
    || !Number.isSafeInteger(request.slots_max_bytes) || request.slots_max_bytes < 1 || request.slots_max_bytes > 64 * 1024 * 1024) {
    throw new Error('Invalid resource operation request')
  }
  const journal = new PrivateExecutionJournal<LinuxExecutionResourceOperationResult>(directory, 'slot-result-' + request.slot.baseline_id + '.json', 8192)
  const pending = journal.initial
  if (!pending || Object.keys(pending).sort().join(',') !== 'baseline_id,helper_invocation_id,lease_id,memory_current_bytes,operation_id,resource_floor,state,version'
    || pending.version !== 1 || pending.operation_id !== request.operation_id || pending.baseline_id !== request.slot.baseline_id
    || pending.lease_id !== request.slot.lease!.lease_id || pending.state !== 'pending' || pending.helper_invocation_id !== null
    || pending.memory_current_bytes !== null || pending.resource_floor !== null) throw new Error('Invalid pending resource operation')
  const expected = JSON.stringify(request)
  const transportCurrent = () => {
    if (JSON.stringify(new PrivateExecutionJournal(directory, name, 8192).initial) !== expected) throw new Error('Original resource request changed')
  }
  const assertCurrent = (): void => {
    transportCurrent()
    let slot = sqlite ? readExecutionPlatformCurrentRecord(directory, 'work_slot', request.slot.baseline_id) : null
    if (!sqlite) {
      const snapshot = new PrivateExecutionJournal<LinuxExecutionResourceSlotSnapshot>(directory, 'resource-slots.json', request.slots_max_bytes).initial
      if (!snapshot || snapshot.version !== 1 || !Array.isArray(snapshot.slots)
        || snapshot.slots.filter(value => value.baseline_id === request.slot.baseline_id).length !== 1) throw new Error('Invalid original resource slots')
      slot = snapshot.slots.find(value => value.baseline_id === request.slot.baseline_id)!
    }
    if (JSON.stringify(slot) !== JSON.stringify(request.slot)) {
      throw new Error('Resource operation no longer owns the original slot')
    }
    const configured = sqlite ? readExecutionPlatformCurrentRecord(directory, 'pool_slot', request.slot.baseline_id) : null
    if (configured || request.pool_lease) {
      if (!sqlite || !configured || !request.pool_lease
        || !isDeepStrictEqual(readExecutionPlatformCurrentRecord(directory, 'pool_baseline', request.slot.baseline_id), configured.baseline)) throw new Error('Original work pool configuration missing')
      const dispatch = readExecutionPlatformCurrentRecord(directory, 'work_dispatch', request.slot.baseline_id)
      if (!dispatch || dispatch.version !== 1 || dispatch.phase !== 'dispatching' || !isDeepStrictEqual(dispatch.request, request)
        || dispatch.helper_invocation_id !== null || dispatch.helper_exit !== null || dispatch.observed_result !== null) throw new Error('Original work dispatch changed')
      assertExecutionWorkPoolOperation(request, configured, readExecutionPlatformCurrentRecords(directory, 'pool_lease'),
        readExecutionPlatformCurrentRecord(directory, 'commitment', request.slot.lease!.commitment_id),
        readExecutionPlatformCurrentRecord(directory, 'domain', request.slot.lease!.domain_id))
    }
  }
  try {
    assertCurrent()
    const objects=sqlite?new LinuxExecutionObjectCapacity(directory):undefined
    const result = executeLinuxResourceOperation(request, assertCurrent,objects?()=>{
      if(request.kind==='activate')objects.verifyInHelper('work',request.slot)
      else objects.verifyInHelper('helper')
    }:undefined)
    assertCurrent()
    journal.write(result)
  } catch {
    try {
      transportCurrent()
      if (isDeepStrictEqual(new PrivateExecutionJournal(directory, 'slot-result-' + request.slot.baseline_id + '.json', 8192).initial, pending)) {
        const value = process.env.INVOCATION_ID
        journal.write({ ...pending, state: 'unknown', helper_invocation_id: value && /^[a-f0-9]{32}$/.test(value) ? value : null })
      }
    } catch { /* Never overwrite a replacement operation's result. */ }
    throw new Error('Resource operation outcome is unknown')
  }
}

function runLinuxControlReclaimHelper(directory: string, name: string, sqlite: boolean): void {
  if (!/^core-operation-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.json$/.test(name)) throw new Error('Invalid control operation file')
  const request = new PrivateExecutionJournal<LinuxExecutionControlReclaimRequest>(directory, name, 8192).initial
  if (!request || Object.keys(request).sort().join(',') !== 'helper,kind,operation_id,slot,version'
    || request.version !== 1 || request.kind !== 'reclaim_control' || !controlUuid(request.operation_id)) throw new Error('Invalid control operation request')
  const slot = copyExecutionControlSlot(request.slot)
  if (name !== 'core-operation-' + slot.baseline_id + '.json') throw new Error('Invalid control operation binding')
  const journal = new PrivateExecutionJournal<LinuxExecutionControlReclaimResult>(directory, 'core-result-' + slot.baseline_id + '.json', 8192), pending = journal.initial
  if (!pending || Object.keys(pending).sort().join(',') !== 'baseline_id,helper_invocation_id,memory_current_bytes,operation_id,state,version'
    || pending.version !== 1 || pending.operation_id !== request.operation_id || pending.baseline_id !== slot.baseline_id
    || pending.state !== 'pending' || pending.helper_invocation_id !== null || pending.memory_current_bytes !== null) throw new Error('Invalid pending control operation')
  const expected = JSON.stringify(request)
  const assertCurrent = () => {
    if (JSON.stringify(new PrivateExecutionJournal(directory, name, 8192).initial) !== expected) throw new Error('Control operation request changed')
    if (sqlite && !isDeepStrictEqual(readExecutionPlatformCurrentRecord(directory, 'control_slot', slot.baseline_id), slot)) {
      throw new Error('Original control slot changed')
    }
    const record = sqlite ? readExecutionPlatformCurrentRecord(directory, 'core', slot.baseline_id)
      : new PrivateExecutionJournal<LinuxExecutionManagedCoreRecord>(directory, 'core-' + slot.baseline_id + '.json', 16384).initial
    if (!record) throw new Error('Original control state is missing')
    assertIdleExecutionControlRecord(record, slot)
  }
  try {
    assertCurrent()
    const objects=sqlite?new LinuxExecutionObjectCapacity(directory):undefined
    const result = executeLinuxControlReclaim(request, assertCurrent,objects?()=>objects.verifyInHelper('helper'):undefined,
      objects?()=>{try{objects.verifyInHelper('control',slot);return true}catch(error){
        if(error instanceof ExecutionControlError&&error.code==='CAPACITY_WAIT')return false
        throw error
      }}:undefined)
    assertCurrent();journal.write(result)
  } catch {
    const invocation = process.env.INVOCATION_ID
    journal.write({ ...pending, state: 'unknown', helper_invocation_id: invocation && /^[a-f0-9]{32}$/.test(invocation) ? invocation : null })
    throw new Error('Control operation outcome is unknown')
  }
}

function runLinuxControlPoolHelper(directory: string, name: string): void {
  if (!/^pool-core-operation-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.json$/.test(name)) throw new Error('Invalid pool control operation file')
  const request = new PrivateExecutionJournal<LinuxExecutionControlPoolRequest>(directory, name, 8192).initial
  if (!request || Object.keys(request).sort().join(',') !== 'helper,kind,lease,operation_id,slot,version' || request.version !== 1
    || !controlUuid(request.operation_id) || !['activate_control', 'park_control'].includes(request.kind)) throw new Error('Invalid pool control request')
  const slot = copyLinuxExecutionControlPoolSlot(request.slot), lease = copyControlPoolLease(request.lease), id = slot.baseline.baseline_id
  if (name !== 'pool-core-operation-' + id + '.json' || lease.baseline_id !== id || lease.pool_id !== slot.baseline.pool_id
    || lease.slot_id !== slot.baseline.slot_id || lease.boot_id !== slot.identity.boot_id || lease.state === 'reserved') throw new Error('Invalid pool control binding')
  const journal = new PrivateExecutionJournal<LinuxExecutionControlPoolResult>(directory, 'pool-core-result-' + id + '.json', 8192), pending = journal.initial
  if (!pending || Object.keys(pending).sort().join(',') !== 'baseline_id,helper_invocation_id,lease_id,memory_current_bytes,operation_id,state,version'
    || pending.version !== 1 || pending.operation_id !== request.operation_id || pending.baseline_id !== id || pending.lease_id !== lease.lease_id
    || pending.helper_invocation_id !== null || pending.memory_current_bytes !== null || pending.state !== 'pending') throw new Error('Invalid pending pool control result')
  const transportCurrent = () => {
    if (!isDeepStrictEqual(new PrivateExecutionJournal(directory, name, 8192).initial, request)) throw new Error('Original pool control request changed')
  }
  const assertCurrent = () => {
    transportCurrent()
    const dispatch = readExecutionPlatformCurrentRecord(directory, 'pool_control_dispatch', id)
    if (!dispatch || Object.keys(dispatch).sort().join(',') !== 'helper_exit,helper_invocation_id,observed_result,phase,request,version'
      || dispatch.version !== 1 || dispatch.phase !== 'dispatching' || !isDeepStrictEqual(dispatch.request, request)
      || dispatch.helper_invocation_id !== null || dispatch.helper_exit !== null || dispatch.observed_result !== null
      || !isDeepStrictEqual(readExecutionPlatformCurrentRecord(directory, 'pool_slot', id), slot)
      || !isDeepStrictEqual(readExecutionPlatformCurrentRecord(directory, 'pool_baseline', id), slot.baseline)) throw new Error('Original pool control dispatch changed')
    const current = readExecutionPlatformCurrentRecord(directory, 'pool_lease', lease.lease_id), core = readExecutionPlatformCurrentRecord(directory, 'core', id)
    if (!current || current.kind !== 'control' || !core) throw new Error('Original pool control owner missing')
    assertCurrentControlPoolLease(current, lease)
    assertIdleExecutionControlRecord(core, { baseline_id: id, instance_id: lease.instance_id, uid: lease.uid })
  }
  try {
    assertCurrent()
    const objects = new LinuxExecutionObjectCapacity(directory)
    const result = executeLinuxControlPoolTransition(request, assertCurrent, () => objects.verifyInHelper('helper'), () => {
      try { objects.verifyInHelper('control', slot);return true }
      catch (error) { if (error instanceof ExecutionControlError && error.code === 'CAPACITY_WAIT') return false;throw error }
    })
    assertCurrent();journal.write(result)
  } catch {
    try {
      transportCurrent()
      if (isDeepStrictEqual(new PrivateExecutionJournal(directory, 'pool-core-result-' + id + '.json', 8192).initial, pending)) {
        const invocation = process.env.INVOCATION_ID
        journal.write({ ...pending, state: 'unknown', helper_invocation_id: invocation && /^[a-f0-9]{32}$/.test(invocation) ? invocation : null })
      }
    } catch { /* Never overwrite a replacement operation's result. */ }
    throw new Error('Pool control operation outcome is unknown')
  }
}

if (require.main === module) {
  try {
    if (process.argv.length !== 3) throw new Error('Invalid fixed resource helper invocation')
    runLinuxResourceHelper(process.argv[2])
  } catch {
    process.stderr.write('Execution resource helper did not complete\n')
    process.exitCode = 1
  }
}
