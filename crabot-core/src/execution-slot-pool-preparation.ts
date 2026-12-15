import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { ExecutionPlatformRecordFile } from './execution-platform-record-file.js'
import { assertExecutionInstallBinding } from './execution-platform-install.js'
import { installedExecutionSlotPoolPlan } from './execution-installed-slot-pool-plan.js'
import { copyLinuxResourceIdentity } from './execution-resource-floor.js'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import type { ExecutionInstallBinding } from './execution-platform-install.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import type { LinuxExecutionResourcePoolSlot } from './execution-control-pool-types.js'
import type { LinuxExecutionPlannedPoolSlot, LinuxExecutionPoolPreparationRecord } from './execution-slot-pool-preparation-types.js'
import type { LinuxExecutionResourceIdentity } from './execution-domain-types.js'
import type { ExecutionPlatformState } from './execution-platform-state.js'
import type { ExecutionPlatformRecordMap } from './execution-platform-state-types.js'

const invalid = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
const closed = (v: unknown, fields: string) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join(',') === fields
const nonPoolKinds: ReadonlyArray<keyof ExecutionPlatformRecordMap> = ['instance','baseline','pool_lease','pool_control_dispatch','commitment','domain',
  'work_slot','control_slot','core','work_dispatch','control_dispatch','provision']
interface Driver {
  assertFresh(slot: LinuxExecutionPlannedPoolSlot): Promise<void>
  create(slot: LinuxExecutionPlannedPoolSlot, operation_id: string): Promise<LinuxExecutionResourceIdentity>
  observe(slot: LinuxExecutionPlannedPoolSlot, operation_id: string): Promise<LinuxExecutionResourceIdentity | null>
}

/** Original same-boot creation only. Runtime/boot settlement cannot be synthesized from this receipt. */
export class ExecutionSlotPoolPreparationJournal {
  private readonly storage: ExecutionPlatformRecordFile<LinuxExecutionPoolPreparationRecord>
  constructor(file: string, private readonly profile: LinuxExecutionInstalledProfile, private readonly binding: ExecutionInstallBinding,
    assertOwner: () => void,private readonly qualifyGeneration?:(first:LinuxExecutionPoolPreparationRecord,target:ExecutionInstallBinding)=>true) {
    assertExecutionInstallBinding(binding)
    this.storage = new ExecutionPlatformRecordFile(file,524288,assertOwner,v=>this.decode(v),invalid,true)
  }
  read(): LinuxExecutionPoolPreparationRecord | null { return this.storage.read() }
  confirmDurable(): LinuxExecutionPoolPreparationRecord | null { return this.storage.confirmDurable() }
  assertContext(target:ExecutionInstallBinding):true {
    assertExecutionInstallBinding(target)
    const first=this.read()
    if(!first||first.phase!=='prepared')return invalid()
    if(this.qualifyGeneration) {if(this.qualifyGeneration(first,target)!==true)return invalid()}
    else if(first.binding.core_id!==target.core_id||first.binding.profile_sha256!==target.profile_sha256)return invalid()
    return true
  }
  write(value: LinuxExecutionPoolPreparationRecord): void {
    this.storage.write(value,(before,after)=>{
      if (!before) {
        if (after.phase!=='preparing' || after.slots.some(row=>row.phase!=='reserved')) invalid()
        return
      }
      if (before.operation_id !== after.operation_id || !isDeepStrictEqual(before.binding,after.binding)
        || before.phase === 'prepared' && !isDeepStrictEqual(before,after)) invalid()
      for (let i=0;i<before.slots.length;i++) {
        const a=before.slots[i],b=after.slots[i]
        const advance=['reserved','dispatching','observed'].indexOf(b.phase)-['reserved','dispatching','observed'].indexOf(a.phase)
        if (!isDeepStrictEqual(a.slot,b.slot) || advance<0 || advance>1
          || a.identity && !isDeepStrictEqual(a.identity,b.identity)) invalid()
      }
    })
  }
  private decode(v: LinuxExecutionPoolPreparationRecord): LinuxExecutionPoolPreparationRecord {
    if (!closed(v,'binding,operation_id,phase,slots,version') || v.version!==1 || !controlUuid(v.operation_id)
      || !isDeepStrictEqual(v.binding,this.binding) || !['preparing','prepared'].includes(v.phase) || !Array.isArray(v.slots)) return invalid()
    const planned=installedExecutionSlotPoolPlan(this.profile,v.operation_id)
    if (v.slots.length!==planned.length) return invalid()
    let unfinished=false
    for (const [i,row] of v.slots.entries()) {
      if (!closed(row,'identity,phase,slot') || !isDeepStrictEqual(row.slot,planned[i]) || !['reserved','dispatching','observed'].includes(row.phase)
        || row.phase==='observed' && unfinished || row.phase==='dispatching' && unfinished) return invalid()
      if (row.phase==='observed') {
        if (!row.identity || copyLinuxResourceIdentity(row.identity).boot_id!==v.binding.boot_id) return invalid()
      } else { if (row.identity!==null) return invalid();unfinished=true }
    }
    if (v.phase==='prepared' && unfinished) return invalid()
    return structuredClone(v)
  }
}

/** Test readers retain the original strict binding; production may provide only its verified Root generation authority. */
export function assertExecutionPoolPreparationContext(preparation:Pick<ExecutionSlotPoolPreparationJournal,'read'>
  &Partial<Pick<ExecutionSlotPoolPreparationJournal,'assertContext'>>,first:LinuxExecutionPoolPreparationRecord,target:ExecutionInstallBinding):void {
  if(preparation.assertContext) {if(preparation.assertContext(target)!==true)invalid()}
  else if(first.binding.core_id!==target.core_id||first.binding.profile_sha256!==target.profile_sha256)invalid()
}

function originalCatalog(store: ExecutionPlatformState, record: LinuxExecutionPoolPreparationRecord): void {
  store.assertAvailable()
  if (nonPoolKinds.some(kind=>store.list(kind).length)) return invalid()
  const byId=new Map(record.slots.map(row=>[row.slot.baseline.baseline_id,row]))
  for (const b of store.list('pool_baseline')) {
    const row=byId.get(b.baseline_id)
    if (!row || row.phase!=='observed' || !isDeepStrictEqual(row.slot.baseline,b)) return invalid()
    if (!isDeepStrictEqual(store.read('pool_slot',b.baseline_id),{...row.slot,identity:row.identity})) return invalid()
  }
  for (const slot of store.list('pool_slot')) if (!store.read('pool_baseline',slot.baseline.baseline_id)) return invalid()
}

export async function prepareInstalledExecutionSlotPools(journal: ExecutionSlotPoolPreparationJournal, profile: LinuxExecutionInstalledProfile,
  binding: ExecutionInstallBinding, store: ExecutionPlatformState, driver: Driver, assertOwner: () => void): Promise<LinuxExecutionResourcePoolSlot[]> {
  assertOwner();let record=journal.confirmDurable()
  if (!record) {
    const operation_id=randomUUID(),slots=installedExecutionSlotPoolPlan(profile,operation_id)
    record={version:1,operation_id,binding:{...binding},phase:'preparing',slots:slots.map(slot=>({slot,phase:'reserved',identity:null}))}
    originalCatalog(store,record)
    const controls = slots.filter(slot => slot.baseline.kind === 'control').length
    if (controls === 200) {
      for (const field of ['memory_bytes', 'pids'] as const) {
        const required = BigInt(controls) * BigInt(profile.core_budget[field])
          + BigInt(slots.length - controls) * BigInt(profile.work_baseline[field])
          + BigInt(profile.workload.work[field]) + BigInt(profile.workload.auxiliary[field])
        if (required > BigInt(profile.capacity[field])) {
          throw Object.assign(new Error('发行容量不足以同时容纳 200 个常驻实例和一份完整工作。'), { code: 'CRABOT_EXECUTION_PROFILE_UNVERIFIED' })
        }
      }
    }
    journal.write(record)
  }
  if (!isDeepStrictEqual(record.binding,binding)) return invalid()
  // A prepared receipt is initial provenance only. Current leases/identities remain the runtime's responsibility.
  if (record.phase==='prepared') return readPreparedExecutionSlotPools(journal,store)
  originalCatalog(store,record)
  const current=()=>{assertOwner();store.assertAvailable();if(!isDeepStrictEqual(journal.read(),record))invalid()}
  for (const row of record.slots) {
    current()
    let identity: LinuxExecutionResourceIdentity | null
    if (row.phase==='reserved') {
      await driver.assertFresh(structuredClone(row.slot));current()
      row.phase='dispatching';journal.write(record)
      identity=await driver.create(structuredClone(row.slot),record.operation_id);current()
    } else { identity=await driver.observe(structuredClone(row.slot),record.operation_id);current() }
    if (!identity || copyLinuxResourceIdentity(identity).boot_id!==binding.boot_id
      || row.identity && !isDeepStrictEqual(row.identity,identity)) return invalid()
    row.phase='observed';row.identity=copyLinuxResourceIdentity(identity);journal.write(record)
    const id=row.slot.baseline.baseline_id,baseline=store.read('pool_baseline',id),slot=store.read('pool_slot',id),after={...row.slot,identity:row.identity}
    if (baseline || slot) {
      if (!isDeepStrictEqual(baseline,row.slot.baseline) || !isDeepStrictEqual(slot,after)) return invalid()
    } else store.commit([{kind:'pool_baseline',key:id,before:null,after:row.slot.baseline},{kind:'pool_slot',key:id,before:null,after}])
    current()
  }
  originalCatalog(store,record)
  record.phase='prepared';journal.write(record)
  return readPreparedExecutionSlotPools(journal,store)
}

/** Initial provenance/SQL only. Never proves current Native emptiness or authorizes a new execution. */
export function readPreparedExecutionSlotPools(journal: ExecutionSlotPoolPreparationJournal, store: ExecutionPlatformState): LinuxExecutionResourcePoolSlot[] {
  const record=journal.read()
  if (!record || record.phase!=='prepared' || store.list('pool_baseline').length!==record.slots.length
    || store.list('pool_slot').length!==record.slots.length || store.list('baseline').length || store.list('control_slot').length) return invalid()
  return record.slots.map(row=>{
    const slot={...row.slot,identity:row.identity!},id=row.slot.baseline.baseline_id
    if (!isDeepStrictEqual(store.read('pool_slot',id),slot) || !isDeepStrictEqual(store.read('pool_baseline',id),slot.baseline)) return invalid()
    return structuredClone(slot)
  })
}
