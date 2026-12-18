import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { ExecutionControlError, controlUuid } from './execution-control-protocol.js'
import { assertExecutionInstallBinding } from './execution-platform-install.js'
import { ExecutionPlatformState } from './execution-platform-state.js'
import { ExecutionPlatformRecordFile } from './execution-platform-record-file.js'
import { PrivateExecutionJournal } from './private-execution-journal.js'
import { ExecutionSlotPoolPreparationJournal } from './execution-slot-pool-preparation.js'
import { ExecutionPoolBootSlotJournal, recoverExecutionPoolBootSlot } from './execution-pool-boot-slot.js'
import { readExecutionPoolBootInventory, readExecutionPoolBootLogicalSource } from './execution-pool-boot-inventory.js'
import { installedExecutionPoolBootNative } from './execution-installed-pool-boot-native.js'
import { installedExecutionPoolSlice } from './execution-installed-pool-slice.js'
import { installedExecutionPoolAccountPlan, isOriginalExecutionPoolAccount } from './execution-installed-pool-accounts.js'
import { installedExecutionPoolAccountWorkspace } from './execution-installed-pool-account-workspace.js'
import { ExecutionPoolPriorBootSettlementJournal } from './execution-pool-prior-boot-settlement-journal.js'
import { readExecutionPoolPriorBootCompletion, readExecutionPoolPriorBootRetainedSettlement } from './execution-pool-prior-boot-completion.js'
import { executionPoolBootHeldIdentity } from './execution-pool-boot-source.js'
import type { ExecutionPoolGeneration } from './execution-pool-generation.js'
import type { ExecutionBootContext } from './execution-platform-boot.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import type { LinuxExecutionObjectCapacityProfile } from './execution-linux-object-types.js'
import type { LinuxExecutionPoolPreparationRecord } from './execution-slot-pool-preparation-types.js'
import type { ExecutionPoolBootPlatformRecord, ExecutionPoolBootPlatformAttempt, ExecutionPoolBootRegistryEntry, ExecutionPoolBootRetainedSource } from './execution-pool-boot-types.js'
import type { LinuxExecutionPoolAccountPlan } from './execution-pool-account-types.js'
import type { ExecutionInstanceProvision } from './execution-platform-state-types.js'
import type { LinuxExecutionResourcePoolSlot } from './execution-control-pool-types.js'
import type { ExecutionPoolInstancePriorBootSource } from './execution-pool-prior-boot-types.js'
import type { ExecutionPoolInstancePriorBootSettlement } from './execution-platform-state-types.js'

interface Input {
  context: ExecutionBootContext
  profile: LinuxExecutionInstalledProfile
  objects: LinuxExecutionObjectCapacityProfile
  registry: Parameters<typeof installedExecutionPoolAccountWorkspace>[1]
  node: string
  native: Parameters<typeof installedExecutionPoolBootNative>[5]
  blockedUids: readonly number[]
  assertOwner(): void
  generation?:ExecutionPoolGeneration
}
const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
const closed = (v: unknown, fields: string) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join(',') === fields
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex')
const reasons = ['MAINTENANCE','DISABLED','ACCOUNT_UNVERIFIED','SOURCE_UNSETTLED','WORKSPACE_UNVERIFIED']
function exists(file: string): boolean {
  try { fs.lstatSync(file);return true }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;throw error }
}
function context(value: ExecutionBootContext): void {
  if (!closed(value,'binding,operation_id,source_boot_id') || !controlUuid(value.operation_id) || !controlUuid(value.source_boot_id)) return unknown()
  assertExecutionInstallBinding(value.binding)
  if (value.source_boot_id === value.binding.boot_id) return unknown()
}
const target = (entry: ExecutionPoolBootRegistryEntry) => ({uid:entry.uid,instance_id:entry.instance_id,operation_id:entry.operation_id})
function attempt(value: ExecutionPoolBootPlatformAttempt): void {
  if (!closed(value,'accounts,autostart_invocation_id,context') || !Array.isArray(value.accounts) || value.accounts.length > 200
    || value.autostart_invocation_id !== null && !/^[a-f0-9]{32}$/.test(value.autostart_invocation_id)) return unknown()
  context(value.context)
  const ids = new Set<string>(), operations = new Set<string>()
  for (const [index,entry] of value.accounts.entries()) {
    if (!closed(entry,'autostart,instance_id,operation_id,phase,reason,uid') || !Number.isSafeInteger(entry.uid) || entry.uid < 1 || entry.uid > 0xfffffffe
      || index > 0 && value.accounts[index-1].uid >= entry.uid || !/^[a-f0-9]{64}$/.test(entry.instance_id) || ids.has(entry.instance_id)
      || !controlUuid(entry.operation_id) || operations.has(entry.operation_id) || entry.operation_id === value.context.operation_id
      || !['pending','blocked','prepared'].includes(entry.phase) || !['off','pending','attempted'].includes(entry.autostart)
      || (entry.phase === 'blocked' ? !reasons.includes(entry.reason!) : entry.reason !== null)
      || entry.autostart !== 'off' && (entry.phase !== 'prepared' || value.autostart_invocation_id === null)) return unknown()
    ids.add(entry.instance_id);operations.add(entry.operation_id)
  }
}

/** Private platform stock record only; install provenance and current Native ownership remain caller checks. */
export function copyExecutionPoolBootPlatformRecord(value:ExecutionPoolBootPlatformRecord,initial:string):ExecutionPoolBootPlatformRecord {
  if(!closed(value,'current,initial_preparation_sha256,previous,version')||value.version!==1||value.initial_preparation_sha256!==initial)unknown()
  attempt(value.current)
  if(value.previous!==null){
    attempt(value.previous)
    if(value.current.context.operation_id===value.previous.context.operation_id
      ||value.current.context.binding.boot_id===value.previous.context.binding.boot_id)unknown()
  }
  return structuredClone(value)
}

/** One fixed platform job. The installed wrapper fixes directory; Native effects retain their own journals. */
export class ExecutionPoolBootRecovery {
  private readonly preparation: ExecutionSlotPoolPreparationJournal
  private readonly first: LinuxExecutionPoolPreparationRecord
  private readonly initial: string
  private readonly journal: ExecutionPlatformRecordFile<ExecutionPoolBootPlatformRecord>
  private readonly helper: Parameters<typeof installedExecutionPoolBootNative>[4]
  constructor(private readonly directory: string, private readonly input: Input) {
    this.input = {...input,context:structuredClone(input.context),blockedUids:[...input.blockedUids]}
    input.assertOwner();context(input.context)
    const raw = new PrivateExecutionJournal<LinuxExecutionPoolPreparationRecord>(directory,'pool-preparation.json',524288).initial
    if(input.generation)input.generation.assertContext(raw,input.context.binding)
    else if(raw?.binding.core_id!==input.context.binding.core_id||raw.binding.profile_sha256!==input.context.binding.profile_sha256)unknown()
    if(raw.binding.boot_id===input.context.binding.boot_id)unknown()
    this.preparation = new ExecutionSlotPoolPreparationJournal(path.join(directory,'pool-preparation.json'),input.profile,raw.binding,input.assertOwner,
      input.generation?.assertContext)
    const first = this.preparation.confirmDurable()
    if (!first || first.phase !== 'prepared' || first.slots.filter(r=>r.slot.baseline.kind === 'control').length !== input.objects.max_control_slots
      || first.slots.filter(r=>r.slot.baseline.kind === 'work').length !== input.objects.max_work_slots) unknown()
    this.first = first ?? unknown();this.initial = digest(this.first)
    this.helper = {parent:{parent:'crabot-execution-helpers.slice',cgroup_path:'/crabot.slice/crabot-execution.slice/crabot-execution-helpers.slice',...input.profile.helpers},
      budget:input.profile.helper_budget,slots_max_bytes:input.profile.slots_max_bytes}
    this.journal = new ExecutionPlatformRecordFile(path.join(directory,'pool-boot.json'),1048576,input.assertOwner,v=>this.decode(v),unknown,true)
  }
  private decode(value: ExecutionPoolBootPlatformRecord): ExecutionPoolBootPlatformRecord {
    value=copyExecutionPoolBootPlatformRecord(value,this.initial)
    if (value.previous !== null) {
      if(!this.input.generation&&(value.current.context.binding.core_id!==value.previous.context.binding.core_id
        ||value.current.context.binding.profile_sha256!==value.previous.context.binding.profile_sha256))return unknown()
    }
    this.input.generation?.assertRecord(this.first,value)
    return structuredClone(value)
  }
  private save(record: ExecutionPoolBootPlatformRecord): void {
    this.journal.write(record,(before,after)=>{
      if (!before || !isDeepStrictEqual(before.current.context,after.current.context)) {
        if (!isDeepStrictEqual(after.current.context,this.input.context) || !isDeepStrictEqual(after.previous,before?.current ?? null)
          || after.current.autostart_invocation_id !== null || after.current.accounts.some(e=>e.phase !== 'pending' || e.autostart !== 'off')) return unknown()
        return
      }
      if (!isDeepStrictEqual(before.previous,after.previous) || !isDeepStrictEqual(before.current.accounts.map(target),after.current.accounts.map(target))
        || before.current.autostart_invocation_id !== null && before.current.autostart_invocation_id !== after.current.autostart_invocation_id) return unknown()
      for (const [index,old] of before.current.accounts.entries()) {
        const next = after.current.accounts[index]
        if (old.phase === 'prepared' && next.phase !== 'prepared' || old.phase !== 'pending' && next.phase === 'pending'
          || ['off','pending','attempted'].indexOf(next.autostart) < ['off','pending','attempted'].indexOf(old.autostart)) return unknown()
      }
    })
  }
  private available(store: ExecutionPlatformState): void {
    this.input.assertOwner();store.assertAvailable()
    if (!isDeepStrictEqual(this.preparation.read(),this.first) || store.list('pool_slot').length !== this.first.slots.length) return unknown()
    const baselines = new Map(store.list('pool_baseline').map(row=>[row.baseline_id,row]))
    if (baselines.size !== this.first.slots.length || store.list('baseline').length || store.list('control_slot').length
      || store.list('control_dispatch').length) return unknown()
    for (const {slot} of this.first.slots) if (!isDeepStrictEqual(baselines.get(slot.baseline.baseline_id),slot.baseline)) return unknown()
    store.assertAvailable()
  }
  private settlement(store: ExecutionPlatformState, retained: ExecutionPoolBootRetainedSource): string | null {
    this.available(store)
    const original = retained.source, id = original.lease?.kind === 'control' ? original.lease.instance_id
      : original.lease?.owner.instance_id ?? original.work_slot?.instance_id
    if (!id) return unknown()
    const provision = store.read('provision', id)
    if (!provision?.pool_prior_boot_settlement) return null
    const journal = new ExecutionPoolPriorBootSettlementJournal(path.join(this.directory,'pool-prior-boot-instances'),provision.uid,
      this.input.node,this.helper,this.input.assertOwner,this.historicalNode)
    return readExecutionPoolPriorBootRetainedSettlement(store,retained,journal,this.input.context.binding,digest(this.input.profile))
  }
  private confirmRetained(store: ExecutionPlatformState, journal: ExecutionPoolBootSlotJournal): void {
    const record = journal.confirmDurable(),retained = record?.retained
    if (!retained || retained.settlement_sha256 !== null) return
    const proof = this.settlement(store,retained)
    if (proof !== null) { retained.settlement_sha256 = proof;journal.write(record!) }
  }
  private slotJournal(row: LinuxExecutionPoolPreparationRecord['slots'][number], store: ExecutionPlatformState) {
    return new ExecutionPoolBootSlotJournal(path.join(this.directory,'pool-boot-slots','slot-'+row.slot.baseline.baseline_id+'.json'),row.slot,
      this.input.context,this.initial,this.input.node,this.helper,this.input.assertOwner,
      (retained,proof)=>this.settlement(store,retained)===proof,this.historicalNode)
  }
  private readonly historicalNode=(source:Parameters<ExecutionPoolGeneration['historicalNode']>[1])=>
    this.input.generation?.historicalNode(this.input.node,source)??this.input.node
  private source(store: ExecutionPlatformState, row: LinuxExecutionPoolPreparationRecord['slots'][number], journal: ExecutionPoolBootSlotJournal | null) {
    this.available(store)
    if (journal) this.confirmRetained(store,journal)
    const record = journal?.confirmDurable() ?? null, stock = store.read('pool_slot',row.slot.baseline.baseline_id), original = {...row.slot,identity:row.identity!}
    if (!stock) return unknown()
    if (record && isDeepStrictEqual(record.current.context,this.input.context)) return {source:record.current.source,predecessor:record.current.predecessor}
    const known = record ? [record.current.predecessor,...record.current.identity ? [{...record.current.predecessor,identity:record.current.identity}] : []] : [original]
    if (!known.some(value=>isDeepStrictEqual(value,stock))) return unknown()
    const current = () => {
      this.available(store)
      if (journal && !isDeepStrictEqual(journal.read(),record)) return unknown()
    }
    return {source:readExecutionPoolBootLogicalSource(store,stock,record,this.input.node,this.helper,current),predecessor:stock}
  }
  private current(record: ExecutionPoolBootPlatformRecord, store?: ExecutionPlatformState): void {
    this.input.assertOwner();store?.assertAvailable()
    if (!isDeepStrictEqual(record.current.context,this.input.context) || !isDeepStrictEqual(this.journal.read(),record)) return unknown()
  }
  private open(readonly=false) { return new ExecutionPlatformState(this.directory,this.input.profile.state_limits,this.input.assertOwner,readonly) }
  async restore(): Promise<void> {
    const store = this.open()
    try {
      this.available(store);let record = this.journal.confirmDurable()
      if (!record || !isDeepStrictEqual(record.current.context,this.input.context)) {
        const accounts = this.input.registry.read().map(account=>({uid:account.uid,instance_id:installedExecutionPoolAccountPlan(account,this.input.profile).instance_id,
          operation_id:randomUUID(),phase:'pending' as const,reason:null,autostart:'off' as const})).sort((a,b)=>a.uid-b.uid)
        record = {version:1,initial_preparation_sha256:this.initial,previous:record?.current ?? null,
          current:{context:structuredClone(this.input.context),accounts,autostart_invocation_id:null}}
        this.save(record)
      }
      this.current(record,store)
      const slotsDirectory = path.join(this.directory,'pool-boot-slots')
      if (!exists(slotsDirectory)) fs.mkdirSync(slotsDirectory,{mode:0o700})
      for (const row of this.first.slots) {
        this.current(record,store)
        const journal = this.slotJournal(row,store),source = this.source(store,row,journal)
        await recoverExecutionPoolBootSlot(journal,store,source.source,source.predecessor,
          installedExecutionPoolBootNative(this.preparation,journal,this.input.objects,this.input.node,this.helper,this.input.native,this.input.assertOwner),this.input.assertOwner)
        this.current(record,store)
      }
      const facilities = installedExecutionPoolAccountWorkspace(this.input.profile,this.input.registry,this.input.assertOwner,{
        context:this.input.context,node:this.input.node,native:this.input.native,timeout_ms:this.input.profile.helper_budget.timeout_ms,
      })
      for (const entry of record.current.accounts) {
        if (entry.phase !== 'pending') continue
        let reason: ExecutionPoolBootRegistryEntry['reason'] = 'ACCOUNT_UNVERIFIED'
        try {
          this.current(record,store)
          const account = this.input.registry.read().find(account=>account.uid === entry.uid)
          if (!account) return unknown()
          if (!account.enabled) { reason = 'DISABLED';throw new ExecutionControlError('NOT_READY') }
          if (this.input.blockedUids.includes(entry.uid)) { reason = 'MAINTENANCE';throw new ExecutionControlError('NOT_READY') }
          const plan = facilities.resolve(entry.uid),original = store.read('provision',entry.instance_id)
          if (plan.instance_id !== entry.instance_id) return unknown()
          reason = 'SOURCE_UNSETTLED'
          if (!isOriginalExecutionPoolAccount(plan,original) || original?.phase !== 'prepared') return unknown()
          if (store.list('pool_lease').some(lease=>lease.kind === 'control' ? lease.uid === entry.uid : lease.owner.instance_id === entry.instance_id)
            || store.list('commitment').some(row=>row.owner.instance_id === entry.instance_id)) return unknown()
          reason = 'WORKSPACE_UNVERIFIED'
          await facilities.recover(plan,original,entry.operation_id,()=>this.current(record!,store))
          if (await facilities.observe(plan,original,()=>this.current(record!,store)) !== true) return unknown()
          this.current(record,store);entry.phase = 'prepared';entry.reason = null
        } catch {
          this.current(record,store);this.input.registry.read()
          entry.phase = 'blocked';entry.reason = reason
          console.error('[crabot-execution-boot] pool uid='+entry.uid+' code='+reason)
        }
        this.save(record)
      }
    } finally { store.close() }
  }
  verify() {
    const record = this.journal.confirmDurable()
    if (!record || record.current.accounts.some(entry=>entry.phase === 'pending')) return unknown()
    const store = this.open(true)
    try {
      this.current(record,store);this.available(store)
      const positions = this.first.slots.map(row=>{
        const inventory = readExecutionPoolBootInventory(this.preparation,store,this.input.context,this.slotJournal(row,store),this.input.node,this.helper,this.input.assertOwner)
        return {baseline_id:row.slot.baseline.baseline_id,identity:inventory.slot.identity}
      })
      this.current(record,store)
      return {instances:record.current.accounts.length,
        instances_sha256:digest({initial_preparation_sha256:this.initial,context:this.input.context,positions,accounts:record.current.accounts.map(target)})}
    } finally { store.close() }
  }
  verifyInterruptedSource(source: ExecutionBootContext): void {
    this.input.assertOwner();context(source)
    if (source.binding.boot_id !== this.input.context.source_boot_id || source.binding.core_id !== this.input.context.binding.core_id
      || source.binding.profile_sha256 !== this.input.context.binding.profile_sha256) return unknown()
    const record = this.journal.confirmDurable(),store = this.open(true)
    try {
      this.available(store)
      if (record && record.current.context.binding.boot_id === source.binding.boot_id && !isDeepStrictEqual(record.current.context,source)) return unknown()
      for (const row of this.first.slots) {
        const file = path.join(this.directory,'pool-boot-slots','slot-'+row.slot.baseline.baseline_id+'.json')
        const journal = exists(file) ? this.slotJournal(row,store) : null,saved = journal?.read()
        if (saved && saved.current.context.binding.boot_id === source.binding.boot_id
          && (!isDeepStrictEqual(saved.current.context,source) || !isDeepStrictEqual(record?.current.context,source))) return unknown()
        this.source(store,row,journal)
      }
      this.input.assertOwner()
    } finally { store.close() }
  }
  armAutostart(invocation: string): void {
    const record = this.journal.confirmDurable()
    if (!record || !/^[a-f0-9]{32}$/.test(invocation) || record.current.autostart_invocation_id !== null) return unknown()
    const store = this.open(true)
    try {
      this.current(record,store);record.current.autostart_invocation_id = invocation
      const accounts = this.input.registry.read(),leases = store.list('pool_lease'),commitments = store.list('commitment')
      for (const entry of record.current.accounts) {
        const account = accounts.find(account=>account.uid === entry.uid)
        if (entry.phase === 'prepared' && account?.enabled && account.autostart
          && !leases.some(lease=>lease.kind === 'control' ? lease.uid === entry.uid : lease.owner.instance_id === entry.instance_id)
          && !commitments.some(row=>row.owner.instance_id === entry.instance_id)) entry.autostart = 'pending'
      }
      this.save(record)
    } finally { store.close() }
  }
  openRepair() {
    const read = () => {
      const record = this.journal.confirmDurable()
      if (!record) return unknown()
      this.current(record);return record
    }
    read()
    const inventory = (store:ExecutionPlatformState,id:string) => {
      this.available(store);const record=read(),row=this.first.slots.find(row=>row.slot.baseline.baseline_id===id)
      if(!row||record.current.accounts.some(e=>e.phase==='pending'))return unknown()
      const journal=this.slotJournal(row,store)
      const current=()=>{this.available(store);read()}
      const value=readExecutionPoolBootInventory(this.preparation,store,this.input.context,journal,this.input.node,this.helper,current)
      return {value,journal,row,current}
    }
    return {
      settlementTarget:(store:ExecutionPlatformState,plan:LinuxExecutionPoolAccountPlan)=>{
        this.available(store);const record=read(),entry=record.current.accounts.find(e=>e.uid===plan.account.uid&&e.instance_id===plan.instance_id)
        const account=this.input.registry.read().find(a=>a.uid===plan.account.uid)
        if(!entry||record.current.accounts.some(e=>e.phase==='pending')||!account
          ||!isDeepStrictEqual(installedExecutionPoolAccountPlan(account,this.input.profile),plan))return unknown()
        return structuredClone(entry)
      },
      completeSettlement:(store:ExecutionPlatformState,source:ExecutionPoolInstancePriorBootSource,proof:ExecutionPoolInstancePriorBootSettlement)=>{
        this.available(store);read()
        const journal=new ExecutionPoolPriorBootSettlementJournal(path.join(this.directory,'pool-prior-boot-instances'),source.uid,
          this.input.node,this.helper,this.input.assertOwner,this.historicalNode)
        const completed=readExecutionPoolPriorBootCompletion(store,source.uid,source.instance.instance_id,journal,digest(this.input.profile))
        if(!completed||!isDeepStrictEqual(completed.source,source)||!isDeepStrictEqual(completed.proof,proof)
          ||proof.binding.core_id!==this.input.context.binding.core_id||proof.binding.profile_sha256!==this.input.context.binding.profile_sha256)return unknown()
        for(const original of source.slots){
          const row=this.first.slots.find(r=>r.slot.baseline.baseline_id===original.stock.baseline.baseline_id)
          if(!row||!isDeepStrictEqual(row.slot,{baseline:original.stock.baseline,parent:original.stock.parent}))return unknown()
          const slot=this.slotJournal(row,store),record=slot.confirmDurable()
          if(!record)return unknown()
          const retained=record.retained
          // A later held subject must retain its own debt and marker. This completion only concerns the original one.
          if(!retained||!isDeepStrictEqual(executionPoolBootHeldIdentity(retained.source),executionPoolBootHeldIdentity(original.source)))continue
          const expected=digest(proof)
          if(retained.settlement_sha256!==null&&retained.settlement_sha256!==expected)return unknown()
          if(retained.settlement_sha256===null){retained.settlement_sha256=expected;slot.write(record)}
        }
        this.available(store);read()
      },
      source:(store:ExecutionPlatformState,id:string)=>inventory(store,id).value.source(),
      observeStock:async(store:ExecutionPlatformState,stock:LinuxExecutionResourcePoolSlot,current:()=>void)=>{
        current();const original=inventory(store,stock.baseline.baseline_id),record=original.journal.confirmDurable()
        if(!record||!isDeepStrictEqual(original.value.slot,stock))return unknown()
        const check=()=>{
          current();original.current()
          if(!isDeepStrictEqual(original.journal.read(),record)||!isDeepStrictEqual(this.preparation.read(),this.first)
            ||!isDeepStrictEqual(store.read('pool_slot',stock.baseline.baseline_id),stock))return unknown()
        }
        const maximum=stock.baseline.kind==='control'?this.input.objects.control_max_descendants:this.input.objects.work_max_descendants
        const observer=installedExecutionPoolSlice(original.row.slot,this.input.context.binding.boot_id,maximum,
          'Crabot pool boot '+record.current.operation_id+' '+stock.baseline.baseline_id,check)
        check();const identity=await observer.observe();check()
        if(!isDeepStrictEqual(identity,stock.identity))return unknown()
        return identity
      },
      repairWorkspace:async(store:ExecutionPlatformState,plan:LinuxExecutionPoolAccountPlan,original:ExecutionInstanceProvision,current:()=>void)=>{
        const before=read(),entry=before.current.accounts.find(e=>e.uid===plan.account.uid&&e.instance_id===plan.instance_id)
        if(!entry)return unknown()
        if(entry.phase==='prepared')return
        if(entry.phase!=='blocked')return unknown()
        const check=()=>{
          current();this.available(store)
          const now=read(),own=now.current.accounts.find(e=>e.uid===entry.uid)
          if(!isDeepStrictEqual(now.previous,before.previous)||!isDeepStrictEqual(now.current.accounts.map(target),before.current.accounts.map(target))
            ||!isDeepStrictEqual(own,entry)||!isDeepStrictEqual(store.read('provision',plan.instance_id),original)
            ||original.phase!=='prepared'||!isOriginalExecutionPoolAccount(plan,original)
            ||store.list('pool_lease').some(l=>l.kind==='control'?l.uid===entry.uid:l.owner.instance_id===entry.instance_id)
            ||store.list('commitment').some(c=>c.owner.instance_id===entry.instance_id))return unknown()
        }
        check()
        const facilities=installedExecutionPoolAccountWorkspace(this.input.profile,this.input.registry,this.input.assertOwner,{
          context:this.input.context,node:this.input.node,native:this.input.native,timeout_ms:this.input.profile.helper_budget.timeout_ms,
        })
        if(!isDeepStrictEqual(facilities.resolve(entry.uid),plan))return unknown()
        await facilities.recover(plan,original,entry.operation_id,check);check()
        if(await facilities.observe(plan,original,check)!==true)return unknown()
        check();const latest=read(),repaired=latest.current.accounts.find(e=>e.uid===entry.uid)!
        repaired.phase='prepared';repaired.reason=null;this.save(latest)
      },
      autostartTargets:(invocation:string)=>{
        const record = read()
        return record.current.autostart_invocation_id === invocation ? record.current.accounts.filter(e=>e.autostart === 'pending').map(e=>e.uid) : []
      },
      claimAutostart:(invocation:string,uid:number)=>{
        const record = read(),entry = record.current.accounts.find(e=>e.uid === uid && e.autostart === 'pending')
        if (!entry || record.current.autostart_invocation_id !== invocation) return false
        const account = this.input.registry.read().find(account=>account.uid === uid)
        if (!account?.enabled || !account.autostart || installedExecutionPoolAccountPlan(account,this.input.profile).instance_id !== entry.instance_id) return false
        const store = this.open(true)
        try {
          if (store.list('pool_lease').some(lease=>lease.kind === 'control' ? lease.uid === uid : lease.owner.instance_id === entry.instance_id)
            || store.list('commitment').some(row=>row.owner.instance_id === entry.instance_id)) return false
          this.current(record,store);entry.autostart = 'attempted';this.save(record);return true
        } finally { store.close() }
      },
    }
  }
}

/** Read-only Root diagnostic projection; it grants no readiness, original-source or resource-return authority. */
export function readExecutionPoolBootIssues(directory: string, boot: string) {
  if (!controlUuid(boot)) return unknown()
  const record = new ExecutionPlatformRecordFile<ExecutionPoolBootPlatformRecord>(path.join(directory,'pool-boot.json'),1048576,()=>{
    if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0) return unknown()
  },value=>{
    if (!closed(value,'current,initial_preparation_sha256,previous,version') || value.version !== 1 || !/^[a-f0-9]{64}$/.test(value.initial_preparation_sha256)) return unknown()
    attempt(value.current);if (value.previous !== null) attempt(value.previous)
    return structuredClone(value)
  },unknown).read()
  if (!record || record.current.context.binding.boot_id !== boot) return []
  return record.current.accounts.filter(e=>e.phase !== 'prepared').map(({uid,instance_id,phase,reason})=>({uid,instance_id,phase,reason:reason ?? 'WORKSPACE_UNVERIFIED'}))
}
