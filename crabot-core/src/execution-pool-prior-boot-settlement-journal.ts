import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import { ExecutionPlatformRecordFile } from './execution-platform-record-file.js'
import { assertExecutionInstallBinding, type ExecutionInstallBinding } from './execution-platform-install.js'
import { hasExecutionInstanceProvisionShape, type ExecutionPoolInstancePriorBootSettlement } from './execution-platform-state-types.js'
import { copyExecutionPoolBootSource } from './execution-pool-boot-source.js'
import { copyLinuxExecutionPoolSlot } from './execution-resource-pool-slot.js'
import { executionPoolPriorBootExitScope } from './execution-pool-prior-boot-native-exit.js'
import { executionPoolPriorBootRemovalTargets } from './execution-pool-prior-boot-removal.js'
import { executionPoolPriorBootSettlementChanges } from './execution-pool-prior-boot-settlement-state.js'
import type { ExecutionPriorBootRemovalTarget } from './execution-prior-boot-removal.js'
import type { readExecutionPoolPriorBootObjects } from './execution-pool-prior-boot-objects.js'
import type { ExecutionPoolInstancePriorBootSource, ExecutionPoolInstancePriorBootNativeExit } from './execution-pool-prior-boot-types.js'
import type { LinuxExecutionResourcePoolSlot } from './execution-control-pool-types.js'
import type { ExecutionPoolBootSlotSource } from './execution-pool-boot-types.js'

type Objects = Awaited<ReturnType<typeof readExecutionPoolPriorBootObjects>>
type Helper = Parameters<typeof copyExecutionPoolBootSource>[2]
interface Continuation {
  binding: ExecutionInstallBinding
  boot_operation_id: string
  instance_operation_id: string
  stocks: LinuxExecutionResourcePoolSlot[]
}
export interface ExecutionPoolPriorBootSettlementAttempt {
  origin: {
    uid: number
    gid: number
    operation_id: string
    binding: ExecutionInstallBinding
    boot_operation_id: string
    instance_operation_id: string
    source: ExecutionPoolInstancePriorBootSource
    objects: Objects
    native_exit: ExecutionPoolInstancePriorBootNativeExit
  }
  targets: ExecutionPriorBootRemovalTarget[]
  final_native_exit: ExecutionPoolInstancePriorBootNativeExit | null
  phase: 'removing' | 'ready' | 'committing' | 'committed'
  continuation?: Continuation
}
interface RecordFile {
  version: 1
  current: ExecutionPoolPriorBootSettlementAttempt
  previous: ExecutionPoolPriorBootSettlementAttempt | null
}
export const executionPoolPriorBootSettlementsDirectory = '/var/lib/crabot-execution/pool-prior-boot-instances'
const maximum = 1048576
const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const hash = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
function keys(value: unknown, expected: string): void {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== expected) unknown()
}

export function executionPoolPriorBootSettlementContext(attempt: ExecutionPoolPriorBootSettlementAttempt) {
  const { binding, boot_operation_id, instance_operation_id } = attempt.continuation ?? attempt.origin
  return structuredClone({ binding, boot_operation_id, instance_operation_id })
}

/** Original logical ownership is immutable. A continuation replaces only actual, newly qualified physical stock. */
export function executionPoolPriorBootSettlementSource(attempt: ExecutionPoolPriorBootSettlementAttempt): ExecutionPoolInstancePriorBootSource {
  const source = structuredClone(attempt.origin.source), stocks = attempt.continuation?.stocks
  if (stocks) {
    if (stocks.length !== source.slots.length) return unknown()
    source.slots = source.slots.map((row, index) => {
      const stock = copyLinuxExecutionPoolSlot(stocks[index])
      if (!isDeepStrictEqual(stock, { ...row.stock, identity: stock.identity })) return unknown()
      return { ...row, stock }
    })
  }
  return source
}

/** Scope extraction only; the real owner rechecks all saved files and Native evidence before effects. */
export function executionPoolPriorBootSettlementDomains(objects: Objects) {
  return [...objects.domains.map(row => ({ baseline_id: row.baseline_id, domain_id: row.objects.domains[0].domain_id,
    limits: row.objects.domains[0].limits })), ...objects.settled.map(row => ({ baseline_id: row.baseline_id,
    domain_id: row.material.domain_id, limits: row.material.limits }))]
}

function nativeExit(value: ExecutionPoolInstancePriorBootNativeExit, source: ExecutionPoolInstancePriorBootSource,
  objects: Objects, binding: ExecutionInstallBinding): void {
  keys(value, 'binding,slots,source_sha256')
  if (value.source_sha256 !== digest(source) || !isDeepStrictEqual(value.binding, binding)
    || !Array.isArray(value.slots) || value.slots.length !== source.slots.length) return unknown()
  const domains = executionPoolPriorBootSettlementDomains(objects)
  source.slots.forEach((row, index) => {
    const observed = value.slots[index], host = observed?.host
    keys(observed, 'baseline_id,host,identity');keys(host, 'absent_cgroups,absent_runtime,boot_id,mountinfo_sha256,source_boot_id,units')
    const scope = executionPoolPriorBootExitScope(row, domains.find(d => d.baseline_id === row.stock.baseline.baseline_id))
    const names = scope.groups.map(g => g.unit).sort()
    if (observed.baseline_id !== row.stock.baseline.baseline_id || !isDeepStrictEqual(observed.identity, row.stock.identity)
      || host.source_boot_id !== row.source.slot.identity.boot_id || host.boot_id !== binding.boot_id || !hash(host.mountinfo_sha256)
      || !isDeepStrictEqual(host.absent_cgroups, scope.groups.map(g => '/sys/fs/cgroup' + g.cgroup_path).sort())
      || !isDeepStrictEqual(host.absent_runtime, scope.runtime) || !Array.isArray(host.units)
      || !isDeepStrictEqual(host.units.map(u => u.Id), names)) return unknown()
    for (const unit of host.units) {
      keys(unit, 'ActiveState,ControlGroup,FragmentPath,Id,InvocationID,Job,LoadState')
      if (unit.ActiveState !== 'inactive' || unit.LoadState !== 'not-found' && (unit.LoadState !== 'loaded' || !unit.Id.endsWith('.slice'))
        || [unit.ControlGroup, unit.FragmentPath, unit.InvocationID, unit.Job].some(v => v !== '')) return unknown()
    }
  })
}

function proof(attempt: ExecutionPoolPriorBootSettlementAttempt): ExecutionPoolInstancePriorBootSettlement {
  const origin = attempt.origin, context = executionPoolPriorBootSettlementContext(attempt)
  return { version: 1, operation_id: origin.operation_id, binding: context.binding, boot_operation_id: context.boot_operation_id,
    source_sha256: digest(executionPoolPriorBootSettlementSource(attempt)),
    intent_sha256: digest(attempt.continuation ? { origin, continuation: attempt.continuation } : origin),
    native_exit_sha256: digest(attempt.final_native_exit),
    objects_exit_sha256: digest({ objects: origin.objects, targets: attempt.targets }) }
}

/** Validates saved shape and monotone facts, never grants OS/engine/source or SQL authority. */
function decodeAttempt(attempt: ExecutionPoolPriorBootSettlementAttempt, uid: number, node: string, helper: Helper,
  historicalNode?:(source:ExecutionPoolBootSlotSource)=>string): void {
  keys(attempt, Object.prototype.hasOwnProperty.call(attempt, 'continuation') ? 'continuation,final_native_exit,origin,phase,targets' : 'final_native_exit,origin,phase,targets')
  const origin = attempt.origin, source = origin?.source
  keys(origin, 'binding,boot_operation_id,gid,instance_operation_id,native_exit,objects,operation_id,source,uid')
  assertExecutionInstallBinding(origin.binding)
  if (origin.uid !== uid || !Number.isSafeInteger(origin.gid) || origin.gid < 0 || origin.gid > 0xfffffffe
    || ![origin.operation_id, origin.boot_operation_id, origin.instance_operation_id].every(controlUuid)
    || new Set([origin.operation_id, origin.boot_operation_id, origin.instance_operation_id]).size !== 3) return unknown()
  keys(source, 'gid,instance,provision,slots,uid,version');keys(source.instance, 'instance_id,limit');keys(source.instance.limit, 'memory_bytes,pids')
  if (source.version !== 1 || source.uid !== uid || source.gid !== origin.gid || !hash(source.instance.instance_id)
    || !Object.values(source.instance.limit).every(v => Number.isSafeInteger(v) && v > 0)
    || !hasExecutionInstanceProvisionShape(source.provision) || source.provision.version !== 1 || !controlUuid(source.provision.operation_id)
    || !hash(source.provision.binding_sha256) || !hash(source.provision.profile_sha256) || source.provision.uid !== uid || source.provision.phase !== 'prepared'
    || source.provision.instance_id !== source.instance.instance_id || !Array.isArray(source.slots) || !source.slots.length || source.slots.length > 401) return unknown()
  source.slots.forEach((row, index) => {
    keys(row, 'source,stock')
    const stock = copyLinuxExecutionPoolSlot(row.stock), original = copyExecutionPoolBootSource(row.source, historicalNode?.(row.source)??node, helper), lease = original.lease
    if (!isDeepStrictEqual(stock, { ...original.slot, identity: stock.identity }) || stock.identity.boot_id !== origin.binding.boot_id
      || original.slot.identity.boot_id === stock.identity.boot_id || index > 0 && source.slots[index - 1].stock.baseline.baseline_id >= stock.baseline.baseline_id
      || lease && (lease.uid !== uid || lease.gid !== origin.gid || lease.binding_sha256 !== source.provision.binding_sha256
        || (lease.kind === 'control' ? lease.instance_id : lease.owner.instance_id) !== source.instance.instance_id)
      || !lease && (!original.work_slot?.lease || original.work_slot.instance_id !== source.instance.instance_id)) return unknown()
  })
  if (attempt.continuation) {
    const c = attempt.continuation
    keys(c, 'binding,boot_operation_id,instance_operation_id,stocks');assertExecutionInstallBinding(c.binding)
    if (c.binding.core_id !== origin.binding.core_id || c.binding.profile_sha256 !== origin.binding.profile_sha256
      || c.binding.boot_id === origin.binding.boot_id || !controlUuid(c.boot_operation_id) || !controlUuid(c.instance_operation_id)
      || c.boot_operation_id === origin.boot_operation_id || c.instance_operation_id === origin.instance_operation_id
      || new Set([origin.operation_id, c.boot_operation_id, c.instance_operation_id]).size !== 3
      || !Array.isArray(c.stocks) || c.stocks.some(s => s.identity.boot_id !== c.binding.boot_id)) return unknown()
  } else if (Object.prototype.hasOwnProperty.call(attempt, 'continuation')) return unknown()
  const objects = origin.objects
  keys(objects, 'boot_inventory_sha256,domains,not_dispatched,settled')
  if (!hash(objects.boot_inventory_sha256) || ![objects.domains, objects.not_dispatched, objects.settled].every(rows => Array.isArray(rows) && rows.length <= 201)) return unknown()
  const covered = new Set<string>()
  for (const [kind, parts] of [['domains', objects.domains], ['not_dispatched', objects.not_dispatched], ['settled', objects.settled]] as const) {
    for (const part of parts) {
      keys(part, kind === 'domains' ? 'baseline_id,objects,source_boot_id' : kind === 'not_dispatched' ? 'baseline_id,domain_id,source_boot_id' : 'baseline_id,disposition,material,source_boot_id')
      const row = source.slots.find(r => r.stock.baseline.baseline_id === part.baseline_id), domain = row?.source.domain
      if (!row || !domain || covered.has(part.baseline_id) || part.source_boot_id !== row.source.slot.identity.boot_id) return unknown()
      covered.add(part.baseline_id)
      if ('domain_id' in part) {
        if (part.domain_id !== domain.domain_id || row.source.commitment?.state !== 'reserved' || row.source.work_slot?.lease
          || domain.state !== 'preparing' || domain.sandbox_id !== null || domain.stop_requested) return unknown()
      } else if ('material' in part) {
        if (part.material.domain_id !== domain.domain_id || !['preparing', 'prepared', 'closed_before_acceptance', 'rejected_before_effect', 'rolled_back', 'retired', 'resources_returned'].includes(part.disposition)) return unknown()
      }
    }
  }
  if (covered.size !== source.slots.filter(row => row.source.domain).length) return unknown()
  const targets = executionPoolPriorBootRemovalTargets({ source, original: objects, context: {
    binding: origin.binding, operation_id: origin.boot_operation_id, source_boot_id: source.slots[0].source.slot.identity.boot_id } })
  if (!Array.isArray(attempt.targets) || attempt.targets.length !== targets.length || attempt.targets.some((row, i) => {
    keys(row, 'container_id,domain_id,state')
    return !isDeepStrictEqual({ ...row, state: 'pending' }, targets[i]) || !['pending', 'dispatching', 'absent'].includes(row.state)
  }) || !['removing', 'ready', 'committing', 'committed'].includes(attempt.phase)) return unknown()
  nativeExit(origin.native_exit, source, objects, origin.binding)
  const effective = executionPoolPriorBootSettlementSource(attempt), context = executionPoolPriorBootSettlementContext(attempt)
  if (attempt.phase === 'removing') { if (attempt.final_native_exit !== null) return unknown() }
  else {
    if (attempt.targets.some(t => t.state !== 'absent') || !attempt.final_native_exit) return unknown()
    nativeExit(attempt.final_native_exit, effective, objects, context.binding)
  }
  executionPoolPriorBootSettlementChanges(effective, proof(attempt))
}

/** Must only be used after a journal has decoded the original and the owner has independently qualified all effects. */
export function executionPoolPriorBootSettlementProof(attempt: ExecutionPoolPriorBootSettlementAttempt): ExecutionPoolInstancePriorBootSettlement {
  try {
    if (!['ready', 'committing', 'committed'].includes(attempt.phase) || attempt.targets.some(t => t.state !== 'absent') || !attempt.final_native_exit) return unknown()
    const source = executionPoolPriorBootSettlementSource(attempt), context = executionPoolPriorBootSettlementContext(attempt)
    nativeExit(attempt.final_native_exit, source, attempt.origin.objects, context.binding)
    const result = proof(attempt)
    executionPoolPriorBootSettlementChanges(source, result)
    return result
  } catch { return unknown() }
}

export class ExecutionPoolPriorBootSettlementJournal {
  private readonly storage: ExecutionPlatformRecordFile<RecordFile>
  constructor(directory: string, uid: number, node: string, helper: Helper, assertOwner: () => void,
    historicalNode?:(source:ExecutionPoolBootSlotSource)=>string) {
    const decode = (value: RecordFile): RecordFile => {
      keys(value, 'current,previous,version')
      if (value.version !== 1 || Buffer.byteLength(JSON.stringify(value) + '\n') > maximum) return unknown()
      decodeAttempt(value.current, uid, node, helper,historicalNode)
      if (value.previous !== null) {
        decodeAttempt(value.previous, uid, node, helper,historicalNode)
        if (value.previous.phase !== 'committed' || value.previous.origin.operation_id === value.current.origin.operation_id
          || value.previous.origin.source.instance.instance_id !== value.current.origin.source.instance.instance_id
          || !isDeepStrictEqual(value.current.origin.source.provision.pool_prior_boot_settlement, proof(value.previous))) return unknown()
      }
      return structuredClone(value)
    }
    const bounds = (record: RecordFile) => {
      const completed = structuredClone(record), attempt = completed.current, source = executionPoolPriorBootSettlementSource(attempt), context = executionPoolPriorBootSettlementContext(attempt)
      attempt.phase = 'committing';attempt.targets.forEach(t => { t.state = 'absent' })
      attempt.final_native_exit = { source_sha256: digest(source), binding: context.binding,
        slots: attempt.origin.native_exit.slots.map((row, i) => ({ ...row, identity: source.slots[i].stock.identity,
          host: { ...row.host, boot_id: context.binding.boot_id } })) }
      decode(completed)
    }
    try {
      assertOwner()
      const info = fs.lstatSync(directory)
      if (!Number.isSafeInteger(uid) || uid < 1 || uid > 0xfffffffe || !process.getuid || directory !== path.resolve(directory)
        || directory === '/' || fs.realpathSync(directory) !== directory || !info.isDirectory() || info.uid !== process.getuid()
        || (info.mode & 0o7777) !== 0o700) unknown()
      this.storage = new ExecutionPlatformRecordFile(path.join(directory, 'u' + uid + '.json'), maximum, assertOwner, decode, unknown, true)
    } catch { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
    this.transition = (before, after) => {
      const next = after.current
      if (!before || before.current.origin.operation_id !== next.origin.operation_id) {
        if (next.phase !== 'removing' || next.targets.some(t => t.state !== 'pending') || next.final_native_exit !== null || next.continuation) return unknown()
        if (!before) { if (after.previous !== null || next.origin.source.provision.pool_prior_boot_settlement) return unknown() }
        else if (before.current.phase !== 'committed' || !isDeepStrictEqual(after.previous, before.current)
          || !isDeepStrictEqual(next.origin.source.provision.pool_prior_boot_settlement, proof(before.current))) return unknown()
        bounds(after);return
      }
      const old = before.current
      if (!isDeepStrictEqual(before.previous, after.previous) || !isDeepStrictEqual(old.origin, next.origin)) return unknown()
      if (!isDeepStrictEqual(old.continuation, next.continuation)) {
        const previous = executionPoolPriorBootSettlementContext(old), current = executionPoolPriorBootSettlementContext(next)
        if (!['removing', 'ready'].includes(old.phase) || next.phase !== 'removing' || next.final_native_exit !== null || !next.continuation
          || current.binding.boot_id === previous.binding.boot_id || current.boot_operation_id === previous.boot_operation_id
          || current.instance_operation_id === previous.instance_operation_id || !isDeepStrictEqual(old.targets, next.targets)) return unknown()
        bounds(after);return
      }
      const phases = { removing: ['removing', 'ready'], ready: ['ready', 'committing'], committing: ['committing', 'committed'], committed: ['committed'] }
      const states = { pending: ['pending', 'dispatching'], dispatching: ['dispatching', 'absent'], absent: ['absent'] }
      if (!phases[old.phase].includes(next.phase) || old.targets.some((t, i) => !states[t.state].includes(next.targets[i].state))
        || old.final_native_exit !== null && !isDeepStrictEqual(old.final_native_exit, next.final_native_exit)) return unknown()
    }
  }
  private readonly transition: (before: RecordFile | null, after: RecordFile) => void
  read(): RecordFile | null { try { return this.storage.read() } catch { return unknown() } }
  confirmDurable(): RecordFile | null { try { return this.storage.confirmDurable() } catch { return unknown() } }
  write(value: RecordFile): void { try { this.storage.write(value, this.transition) } catch { return unknown() } }
}
