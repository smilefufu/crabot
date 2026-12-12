import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { ExecutionPlatformRecordFile } from './execution-platform-record-file.js'
import { assertExecutionInstallBinding } from './execution-platform-install.js'
import { copyExecutionPoolBootSource } from './execution-pool-boot-source.js'
import { executionPoolBootExitScope } from './execution-pool-boot-native-exit.js'
import { copyLinuxExecutionPlannedPoolSlot, copyLinuxExecutionPoolSlot } from './execution-resource-pool-slot.js'
import { copyLinuxResourceIdentity } from './execution-resource-floor.js'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import type { ExecutionPoolBootSlotRecord, ExecutionPoolBootSlotAttempt, ExecutionPoolBootSlotSource, ExecutionPoolBootNativeExit, ExecutionPoolBootRetainedSource } from './execution-pool-boot-types.js'
import type { LinuxExecutionPlannedPoolSlot } from './execution-slot-pool-preparation-types.js'
import type { ExecutionBootContext } from './execution-platform-boot.js'
import type { ExecutionPlatformState, ExecutionPlatformStateChange } from './execution-platform-state.js'
import type { LinuxExecutionResourcePoolSlot } from './execution-control-pool-types.js'
import type { LinuxExecutionResourceIdentity } from './execution-domain-types.js'

type Helper = Parameters<typeof copyExecutionPoolBootSource>[2]
const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
const closed = (value: unknown, fields: string) => !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === fields
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const sha = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const phases = ['captured','proven','dispatching','observed','applied'] as const
const material = (slot: LinuxExecutionResourcePoolSlot) => ({baseline:slot.baseline,parent:slot.parent})
const held = (source: ExecutionPoolBootSlotSource) => source.lease
  ? {slot:source.slot,lease:source.lease.kind === 'control' ? {...source.lease,state:'unknown'} : source.lease}
  : source.work_slot?.lease ? {slot:source.slot,work:{instance_id:source.work_slot.instance_id,
    ...Object.fromEntries(Object.entries(source.work_slot.lease).filter(([key])=>key!=='state'&&key!=='resource_floor'))}} : null

function context(value: ExecutionBootContext): void {
  if (!closed(value,'binding,operation_id,source_boot_id') || !controlUuid(value.operation_id) || !controlUuid(value.source_boot_id)) return unknown()
  assertExecutionInstallBinding(value.binding)
  if (value.source_boot_id === value.binding.boot_id) return unknown()
}
function hostExit(value: ExecutionPoolBootNativeExit, source: ExecutionPoolBootSlotSource, boot?: string): void {
  if (!closed(value,'absent_cgroups,absent_runtime,boot_id,mountinfo_sha256,source_boot_id,source_sha256,units')
    || value.source_sha256 !== hash(source) || value.source_boot_id !== source.slot.identity.boot_id || !controlUuid(value.boot_id)
    || value.boot_id === value.source_boot_id || boot !== undefined && value.boot_id !== boot || !sha(value.mountinfo_sha256)) return unknown()
  const scope = executionPoolBootExitScope(source), names = scope.groups.map(row=>row.unit).sort()
  if (!isDeepStrictEqual(value.absent_cgroups,scope.groups.map(row=>'/sys/fs/cgroup'+row.cgroup_path).sort())
    || !isDeepStrictEqual(value.absent_runtime,scope.runtime) || !Array.isArray(value.units) || value.units.length !== names.length
    || !isDeepStrictEqual(value.units.map(row=>row.Id),names)) return unknown()
  for (const unit of value.units) {
    if (!closed(unit,'ActiveState,ControlGroup,FragmentPath,Id,InvocationID,Job,LoadState') || unit.ActiveState !== 'inactive'
      || unit.LoadState !== 'not-found' && (unit.LoadState !== 'loaded' || !unit.Id.endsWith('.slice'))
      || [unit.ControlGroup,unit.FragmentPath,unit.InvocationID,unit.Job].some(value=>value!=='')) return unknown()
  }
}

/** Bounded original operation log only. Actual Native observations and SQL ownership belong to the driver. */
export class ExecutionPoolBootSlotJournal {
  private readonly storage: ExecutionPlatformRecordFile<ExecutionPoolBootSlotRecord>
  readonly planned: LinuxExecutionPlannedPoolSlot
  readonly context: ExecutionBootContext
  constructor(file: string, planned: LinuxExecutionPlannedPoolSlot, target: ExecutionBootContext, readonly initial: string,
    private readonly node: string, private readonly helper: Helper, assertOwner: ()=>void,
    private readonly qualifySettlement?: (retained: ExecutionPoolBootRetainedSource, proof: string)=>boolean) {
    this.planned = copyLinuxExecutionPlannedPoolSlot(planned);this.context = structuredClone(target);context(target)
    if (!sha(initial) || path.basename(file) !== 'slot-'+planned.baseline.baseline_id+'.json') unknown()
    this.storage = new ExecutionPlatformRecordFile(file,262144,assertOwner,value=>this.decode(value),unknown,true)
  }
  read(): ExecutionPoolBootSlotRecord | null { return this.storage.read() }
  confirmDurable(): ExecutionPoolBootSlotRecord | null { return this.storage.confirmDurable() }
  private attempt(value: ExecutionPoolBootSlotAttempt): void {
    if (!closed(value,'context,host_exit,identity,operation_id,phase,predecessor,source') || !controlUuid(value.operation_id)
      || value.operation_id === value.context?.operation_id || !phases.includes(value.phase)) return unknown()
    context(value.context)
    value.source = copyExecutionPoolBootSource(value.source,this.node,this.helper)
    value.predecessor = copyLinuxExecutionPoolSlot(value.predecessor)
    if (!isDeepStrictEqual(material(value.source.slot),this.planned) || !isDeepStrictEqual(material(value.predecessor),this.planned)
      || value.source.slot.identity.boot_id === value.context.binding.boot_id || value.predecessor.identity.boot_id === value.context.binding.boot_id) return unknown()
    if (value.phase === 'captured') { if (value.host_exit !== null) return unknown() }
    else { if (!value.host_exit) return unknown();hostExit(value.host_exit,value.source,value.context.binding.boot_id) }
    if (value.phase === 'observed' || value.phase === 'applied') {
      if (!value.identity || copyLinuxResourceIdentity(value.identity).boot_id !== value.context.binding.boot_id) return unknown()
    } else if (value.identity !== null) return unknown()
  }
  private decode(input: ExecutionPoolBootSlotRecord): ExecutionPoolBootSlotRecord {
    if (!closed(input,'current,initial_preparation_sha256,previous,retained,version') || input.version !== 1 || input.initial_preparation_sha256 !== this.initial) return unknown()
    const value = structuredClone(input);this.attempt(value.current)
    if (value.previous !== null) {
      this.attempt(value.previous)
      if (value.current.operation_id === value.previous.operation_id || value.current.context.binding.boot_id === value.previous.context.binding.boot_id
        || value.current.context.source_boot_id !== value.previous.context.binding.boot_id) return unknown()
      const before = value.previous, next = value.current.predecessor
      if (!isDeepStrictEqual(next,before.predecessor) && (!before.identity || !isDeepStrictEqual(next,{...before.predecessor,identity:before.identity}))) return unknown()
    } else if (value.current.predecessor.identity.boot_id !== value.current.context.source_boot_id
      || !isDeepStrictEqual(value.current.source.slot,value.current.predecessor)) return unknown()
    if (value.retained !== null) {
      const retained = value.retained
      if (!closed(retained,'host_exit,settlement_sha256,source') || retained.settlement_sha256 !== null && !sha(retained.settlement_sha256)) return unknown()
      retained.source = copyExecutionPoolBootSource(retained.source,this.node,this.helper)
      if (!held(retained.source) || !isDeepStrictEqual(material(retained.source.slot),this.planned)) return unknown()
      hostExit(retained.host_exit,retained.source)
      if (retained.settlement_sha256 === null && !isDeepStrictEqual(held(retained.source),held(value.current.source))) return unknown()
    }
    if (value.current.phase !== 'captured' && held(value.current.source) && !value.retained) return unknown()
    return value
  }
  write(value: ExecutionPoolBootSlotRecord): void {
    this.storage.write(value,(before,after)=>{
      const now = after.current
      if (!before) {
        if (!isDeepStrictEqual(now.context,this.context) || now.phase !== 'captured' || after.previous !== null || after.retained !== null) return unknown()
        return
      }
      const old = before.current
      if (old.operation_id !== now.operation_id) {
        if (!isDeepStrictEqual(now.context,this.context) || now.phase !== 'captured' || !isDeepStrictEqual(after.previous,old)
          || !isDeepStrictEqual(after.retained,before.retained)) return unknown()
      } else {
        if (!isDeepStrictEqual({...old,phase:now.phase,host_exit:now.host_exit,identity:now.identity},now)
          || !isDeepStrictEqual(before.previous,after.previous)) return unknown()
        const step = phases.indexOf(now.phase)-phases.indexOf(old.phase)
        if (step < 0 || step > 1 || old.host_exit && !isDeepStrictEqual(old.host_exit,now.host_exit)
          || old.identity && !isDeepStrictEqual(old.identity,now.identity)) return unknown()
      }
      const heldBefore = before.retained, heldAfter = after.retained
      if (heldBefore && isDeepStrictEqual({...heldBefore,settlement_sha256:heldAfter?.settlement_sha256},heldAfter)) {
        if (heldBefore.settlement_sha256 !== heldAfter!.settlement_sha256
          && (heldBefore.settlement_sha256 !== null || !heldAfter!.settlement_sha256 || this.qualifySettlement?.(heldBefore,heldAfter!.settlement_sha256) !== true)) return unknown()
      } else {
        if (heldBefore?.settlement_sha256 === null) return unknown()
        if (heldAfter && (now.phase !== 'proven' || !isDeepStrictEqual(heldAfter,{source:now.source,host_exit:now.host_exit,settlement_sha256:null}))) return unknown()
      }
    })
  }
}

interface Driver {
  exit(source: ExecutionPoolBootSlotSource): Promise<ExecutionPoolBootNativeExit>
  assertFresh(): Promise<void>
  create(operation_id: string): Promise<LinuxExecutionResourceIdentity>
  observe(operation_id: string): Promise<LinuxExecutionResourceIdentity | null>
}

function originalSql(store: ExecutionPlatformState, source: ExecutionPoolBootSlotSource, predecessor: LinuxExecutionResourcePoolSlot,
  helpersRetired: boolean): void {
  store.assertAvailable()
  const id = source.slot.baseline.baseline_id
  if (!isDeepStrictEqual(store.read('pool_slot',id),predecessor) || !isDeepStrictEqual(store.read('pool_baseline',id),source.slot.baseline)
    || !isDeepStrictEqual(store.list('pool_lease').filter(row=>row.baseline_id===id),source.lease?[source.lease]:[])
    || !isDeepStrictEqual(store.read('core',id),source.core) || !isDeepStrictEqual(store.read('work_slot',id),source.work_slot)
    || source.domain && !isDeepStrictEqual(store.read('domain',source.domain.domain_id),source.domain)
    || source.commitment && !isDeepStrictEqual(store.read('commitment',source.commitment.commitment_id),source.commitment)) return unknown()
  for (const [kind,value] of [['pool_control_dispatch',source.control_dispatch],['work_dispatch',source.work_dispatch]] as const) {
    const actual = store.read(kind,id)
    if (!isDeepStrictEqual(actual,value) && !(helpersRetired && actual === null)) return unknown()
  }
}

/** New physical B only. Original leases/C/Core/work metadata remain unchanged throughout. */
export async function recoverExecutionPoolBootSlot(journal: ExecutionPoolBootSlotJournal, store: ExecutionPlatformState,
  source: ExecutionPoolBootSlotSource, predecessor: LinuxExecutionResourcePoolSlot, driver: Driver, assertOwner: ()=>void): Promise<LinuxExecutionResourcePoolSlot> {
  assertOwner();let record = journal.confirmDurable()
  if (!record || !isDeepStrictEqual(record.current.context,journal.context)) {
    originalSql(store,source,predecessor,false)
    record = {version:1,initial_preparation_sha256:journal.initial,previous:record?.current ?? null,retained:record?.retained ?? null,
      current:{operation_id:randomUUID(),context:journal.context,source:structuredClone(source),predecessor:structuredClone(predecessor),phase:'captured',host_exit:null,identity:null}}
    journal.write(record)
  }
  const current = record.current, id = current.source.slot.baseline.baseline_id
  const check = (retired=true,identity?: LinuxExecutionResourceIdentity) => {
    assertOwner();store.assertAvailable()
    if (!isDeepStrictEqual(journal.read(),record)) return unknown()
    originalSql(store,current.source,identity?{...current.predecessor,identity}:current.predecessor,retired)
  }
  const published = () => {
    assertOwner();const expected = {...current.predecessor,identity:current.identity!}
    if (!isDeepStrictEqual(store.read('pool_slot',id),expected) || !isDeepStrictEqual(store.read('pool_baseline',id),expected.baseline)) return unknown()
    return structuredClone(expected)
  }
  if (current.phase === 'applied') return published()
  if (current.phase === 'captured') {
    check(false);const proof = await driver.exit(structuredClone(current.source));check(false)
    current.host_exit = proof;current.phase = 'proven'
    if (held(current.source) && (!record.retained || record.retained.settlement_sha256 !== null)) record.retained = {source:structuredClone(current.source),host_exit:proof,settlement_sha256:null}
    journal.write(record)
  }
  if (current.phase === 'proven') {
    check()
    const changes: ExecutionPlatformStateChange[] = []
    for (const kind of ['pool_control_dispatch','work_dispatch'] as const) {
      const before = store.read(kind,id)
      if (before) changes.push({kind,key:id,before,after:null} as ExecutionPlatformStateChange)
    }
    if (changes.length) store.commit(changes)
    check();await driver.assertFresh();check()
    current.phase = 'dispatching';journal.write(record)
    const identity = await driver.create(current.operation_id);check()
    current.identity = copyLinuxResourceIdentity(identity);current.phase = 'observed';journal.write(record)
  } else if (current.phase === 'dispatching') {
    check();const identity = await driver.observe(current.operation_id);check()
    if (!identity) return unknown()
    current.identity = copyLinuxResourceIdentity(identity);current.phase = 'observed';journal.write(record)
  }
  if (current.phase === 'observed') {
    const next = {...current.predecessor,identity:current.identity!}, actual = store.read('pool_slot',id)
    if (isDeepStrictEqual(actual,next)) check(true,current.identity!)
    else { check();store.commit([{kind:'pool_slot',key:id,before:current.predecessor,after:next}]);check(true,current.identity!) }
    current.phase = 'applied';journal.write(record)
  }
  return published()
}
