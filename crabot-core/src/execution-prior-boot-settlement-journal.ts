import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import { ExecutionPlatformRecordFile } from './execution-platform-record-file.js'
import { assertExecutionInstallBinding, type ExecutionInstallBinding } from './execution-platform-install.js'
import { executionPriorBootRemovalTargets, type ExecutionPriorBootRemovalTarget } from './execution-prior-boot-removal.js'
import { executionPriorBootSettlementChanges } from './execution-prior-boot-settlement-state.js'
import type { ExecutionInstancePriorBootSettlement } from './execution-platform-state-types.js'
import type { readExecutionPriorBootSource } from './execution-prior-boot-source.js'
import type { readExecutionPriorBootObjects } from './execution-prior-boot-objects.js'
import type { readExecutionPriorBootNativeExit } from './execution-prior-boot-native-exit.js'

export const executionPriorBootSettlementsDirectory = '/var/lib/crabot-execution/prior-boot-instances'
type NativeExit = Awaited<ReturnType<typeof readExecutionPriorBootNativeExit>>
export interface ExecutionPriorBootSettlementContinuation {
  binding: ExecutionInstallBinding
  boot_operation_id: string
  instance_operation_id: string
}
export interface ExecutionPriorBootSettlementAttempt {
  origin: {
    uid: number
    gid: number
    operation_id: string
    binding: ExecutionInstallBinding
    boot_operation_id: string
    instance_operation_id: string
    source: ReturnType<typeof readExecutionPriorBootSource>
    objects: Awaited<ReturnType<typeof readExecutionPriorBootObjects>>
    native_exit: NativeExit
  }
  targets: ExecutionPriorBootRemovalTarget[]
  final_native_exit: NativeExit | null
  phase: 'removing' | 'ready' | 'committing' | 'committed'
  continuation?: ExecutionPriorBootSettlementContinuation
}
interface RecordFile {
  version: 1
  current: ExecutionPriorBootSettlementAttempt
  previous: ExecutionPriorBootSettlementAttempt | null
}
const maximum = 1048576
const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const hash = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
function keys(value: unknown, expected: string): void {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== expected) unknown()
}
function paths(values: string[], prefix: string, limit: number): void {
  if (!Array.isArray(values) || values.length > limit || new Set(values).size !== values.length
    || !isDeepStrictEqual([...values].sort(), values) || values.some(value => typeof value !== 'string' || value.length > 4096
      || !value.startsWith(prefix + '/') || path.posix.normalize(value) !== value || /[\u0000-\u001f\u007f]/.test(value))) unknown()
}
function nativeExit(value: NativeExit, origin: ExecutionPriorBootSettlementAttempt['origin'], binding = origin.binding): void {
  keys(value, 'absent_cgroups,absent_runtime,boot_id,mountinfo_sha256,original_core,source_boot_id,units')
  if (value.source_boot_id !== origin.source.source_boot_id || value.boot_id !== binding.boot_id
    || !isDeepStrictEqual(value.original_core, origin.source.core) || !hash(value.mountinfo_sha256)) unknown()
  paths(value.absent_cgroups, '/sys/fs/cgroup', 384);paths(value.absent_runtime, '/run/crabot-execution-domains', 64)
  if (!isDeepStrictEqual(value.absent_runtime, origin.source.domains.map(row => '/run/crabot-execution-domains/' + row.domain_id).sort())
    || !Array.isArray(value.units) || value.units.length !== value.absent_cgroups.length) unknown()
  for (const row of value.units) {
    keys(row, 'ActiveState,ControlGroup,FragmentPath,Id,InvocationID,Job,LoadState')
    if (typeof row.Id !== 'string' || !/^[A-Za-z0-9_-]{1,220}\.(slice|service)$/.test(row.Id)
      || (row.LoadState !== 'not-found' && (row.LoadState !== 'loaded' || !row.Id.endsWith('.slice'))) || row.ActiveState !== 'inactive'
      || [row.ControlGroup, row.FragmentPath, row.InvocationID, row.Job].some(value => value !== '')) unknown()
  }
  if (!isDeepStrictEqual(value.units.map(row => row.Id).sort(), value.absent_cgroups.map(group => path.posix.basename(group)).sort())) unknown()
}
export function executionPriorBootSettlementContext(attempt: ExecutionPriorBootSettlementAttempt): ExecutionPriorBootSettlementContinuation {
  return structuredClone(attempt.continuation ?? { binding: attempt.origin.binding, boot_operation_id: attempt.origin.boot_operation_id,
    instance_operation_id: attempt.origin.instance_operation_id })
}
function proof(attempt: ExecutionPriorBootSettlementAttempt): ExecutionInstancePriorBootSettlement {
  const origin = attempt.origin, context = executionPriorBootSettlementContext(attempt)
  return { version: 1, operation_id: origin.operation_id, binding: context.binding, boot_operation_id: context.boot_operation_id,
    source_boot_id: origin.source.source_boot_id, source_sha256: digest(origin.source),
    intent_sha256: digest(attempt.continuation ? { origin, continuation: attempt.continuation } : origin),
    native_exit_sha256: digest(attempt.final_native_exit),
    objects_exit_sha256: digest({ boot_inventory_sha256: origin.objects.boot_inventory_sha256, targets: attempt.targets }),
    original_core: structuredClone(origin.source.core) }
}

/** Shape and saved progression only. Root still revalidates original SQL, plans, native exit and actual object observations. */
function decodeAttempt(attempt: ExecutionPriorBootSettlementAttempt, uid: number): void {
  keys(attempt, Object.prototype.hasOwnProperty.call(attempt, 'continuation') ? 'continuation,final_native_exit,origin,phase,targets' : 'final_native_exit,origin,phase,targets')
  const o = attempt.origin, source = o?.source
  keys(o, 'binding,boot_operation_id,gid,instance_operation_id,native_exit,objects,operation_id,source,uid')
  assertExecutionInstallBinding(o.binding)
  if (o.uid !== uid || !Number.isSafeInteger(o.gid) || o.gid < 0 || o.gid > 0xfffffffe
    || !controlUuid(o.operation_id) || !controlUuid(o.boot_operation_id) || !controlUuid(o.instance_operation_id)
    || new Set([o.operation_id, o.boot_operation_id, o.instance_operation_id]).size !== 3) unknown()
  if (attempt.continuation) {
    const context = attempt.continuation
    keys(context, 'binding,boot_operation_id,instance_operation_id');assertExecutionInstallBinding(context.binding)
    if (context.binding.core_id !== o.binding.core_id || context.binding.profile_sha256 !== o.binding.profile_sha256
      || context.binding.boot_id === o.binding.boot_id || !controlUuid(context.boot_operation_id) || !controlUuid(context.instance_operation_id)
      || context.boot_operation_id === o.boot_operation_id || context.instance_operation_id === o.instance_operation_id
      || new Set([o.operation_id, context.boot_operation_id, context.instance_operation_id]).size !== 3) unknown()
  } else if (Object.prototype.hasOwnProperty.call(attempt, 'continuation')) unknown()
  keys(source, 'commitments,control,control_dispatch,core,domains,provision,source_boot_id,work_dispatches,work_slots')
  if (!controlUuid(source.source_boot_id) || source.source_boot_id === o.binding.boot_id
    || ![source.domains, source.commitments, source.work_slots, source.work_dispatches].every(rows => Array.isArray(rows) && rows.length <= 64)
    || source.control?.uid !== uid || source.core?.uid !== uid || source.provision?.uid !== uid
    || source.control.identity.boot_id !== source.source_boot_id || source.core.baseline_id !== source.control.baseline_id
    || source.core.instance_id !== source.control.instance_id || source.provision.instance_id !== source.control.instance_id
    || source.work_slots.some(row => row.instance_id !== source.control.instance_id || row.identity.boot_id !== source.source_boot_id)
    || new Set(source.domains.map(row => row.domain_id)).size !== source.domains.length) unknown()
  keys(o.objects, 'boot_inventory_sha256,domains')
  const targets = executionPriorBootRemovalTargets({ instance_id: source.control.instance_id, uid, gid: o.gid,
    source_boot_id: source.source_boot_id, core_id: o.binding.core_id }, o.objects)
  if (source.domains.length !== o.objects.domains.length || source.domains.some(row => {
    const saved = o.objects.domains.find(value => value.domain_id === row.domain_id)
    return !saved || saved.receipt.sandbox_id !== row.sandbox_id || saved.creation.execution_id !== row.execution_id
      || saved.creation.commitment_id !== row.commitment_id || !isDeepStrictEqual(saved.creation.owner, row.owner)
  }) || !Array.isArray(attempt.targets) || attempt.targets.length !== targets.length || attempt.targets.some((row, index) => {
    keys(row, 'container_id,domain_id,state')
    return row.container_id !== targets[index].container_id || row.domain_id !== targets[index].domain_id
      || !['pending', 'dispatching', 'absent'].includes(row.state)
  }) || !['removing', 'ready', 'committing', 'committed'].includes(attempt.phase)) unknown()
  nativeExit(o.native_exit, o)
  if (attempt.phase === 'removing') {
    if (attempt.final_native_exit !== null) unknown()
  } else {
    if (attempt.targets.some(row => row.state !== 'absent') || !attempt.final_native_exit) unknown()
    nativeExit(attempt.final_native_exit!, o, executionPriorBootSettlementContext(attempt).binding)
    if (!isDeepStrictEqual({ ...attempt.final_native_exit, boot_id: o.binding.boot_id, mountinfo_sha256: o.native_exit.mountinfo_sha256 }, o.native_exit)) unknown()
  }
  executionPriorBootSettlementChanges(source, proof(attempt))
}
export function executionPriorBootSettlementProof(attempt: ExecutionPriorBootSettlementAttempt): ExecutionInstancePriorBootSettlement {
  try {
    decodeAttempt(attempt, attempt.origin.uid)
    if (attempt.phase === 'removing') return unknown()
    return proof(attempt)
  } catch { return unknown() }
}
function decode(value: RecordFile, uid: number): RecordFile {
  keys(value, 'current,previous,version')
  if (value.version !== 1 || Buffer.byteLength(JSON.stringify(value) + '\n') > maximum) return unknown()
  decodeAttempt(value.current, uid)
  if (value.previous !== null) {
    decodeAttempt(value.previous, uid)
    if (value.previous.phase !== 'committed' || value.previous.origin.operation_id === value.current.origin.operation_id
      || value.previous.origin.source.control.instance_id !== value.current.origin.source.control.instance_id) return unknown()
  }
  return structuredClone(value)
}
function transition(before: RecordFile | null, after: RecordFile): void {
  const next = after.current
  if (!before || before.current.origin.operation_id !== next.origin.operation_id) {
    if (next.phase !== 'removing' || next.targets.some(row => row.state !== 'pending') || next.final_native_exit !== null || next.continuation !== undefined) unknown()
    if (!before) {
      if (after.previous !== null) unknown()
    } else if (before.current.phase !== 'committed' || !isDeepStrictEqual(after.previous, before.current)
      || !isDeepStrictEqual(next.origin.source.provision.prior_boot_settlement, executionPriorBootSettlementProof(before.current))) unknown()
    // Refuse the largest completion form before the first original object can be removed.
    completionBounds(after)
    return
  }
  const previous = before.current, phases = { removing: ['removing', 'ready'], ready: ['ready', 'committing'], committing: ['committing', 'committed'], committed: ['committed'] }
  const states = { pending: ['pending', 'dispatching'], dispatching: ['dispatching', 'absent'], absent: ['absent'] }
  if (!isDeepStrictEqual(before.previous, after.previous) || !isDeepStrictEqual(previous.origin, next.origin)) unknown()
  if (!isDeepStrictEqual(previous.continuation, next.continuation)) {
    const old = executionPriorBootSettlementContext(previous), current = executionPriorBootSettlementContext(next)
    if (!['removing', 'ready'].includes(previous.phase) || next.phase !== 'removing' || next.final_native_exit !== null || !next.continuation
      || current.binding.boot_id === old.binding.boot_id || current.boot_operation_id === old.boot_operation_id
      || current.instance_operation_id === old.instance_operation_id || !isDeepStrictEqual(previous.targets, next.targets)) unknown()
    completionBounds(after);return
  }
  if (!phases[previous.phase].includes(next.phase) || previous.targets.some((row, index) => !states[row.state].includes(next.targets[index].state))
    || previous.final_native_exit !== null && !isDeepStrictEqual(previous.final_native_exit, next.final_native_exit)) unknown()
}
function completionBounds(value: RecordFile): void {
  const completed = structuredClone(value)
  completed.current.phase = 'committing';completed.current.final_native_exit = { ...structuredClone(completed.current.origin.native_exit),
    boot_id: executionPriorBootSettlementContext(completed.current).binding.boot_id }
  for (const row of completed.current.targets) row.state = 'absent'
  decode(completed, completed.current.origin.uid)
}

/** Product supplies only the fixed directory and native verified UID; the directory argument also permits private-file tests. */
export class ExecutionPriorBootSettlementJournal {
  private readonly storage: ExecutionPlatformRecordFile<RecordFile>
  constructor(directory: string, uid: number, assertOwner: () => void) {
    try {
      assertOwner()
      const info = fs.lstatSync(directory)
      if (!Number.isSafeInteger(uid) || uid < 1 || uid > 0xfffffffe || !process.getuid || directory !== path.resolve(directory)
        || directory === '/' || fs.realpathSync(directory) !== directory || !info.isDirectory() || info.uid !== process.getuid()
        || (info.mode & 0o7777) !== 0o700) unknown()
      this.storage = new ExecutionPlatformRecordFile(path.join(directory, 'u' + uid + '.json'), maximum, assertOwner,
        value => decode(value, uid), unknown)
    } catch { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
  }
  read(): RecordFile | null {
    try { return this.storage.read() } catch { return unknown() }
  }
  write(value: RecordFile): void {
    try { this.storage.write(value, transition) } catch { return unknown() }
  }
}
