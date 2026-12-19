import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionPoolBootRecovery } from './execution-pool-boot-recovery.js'
import { ExecutionPlatformState } from './execution-platform-state.js'
import { ExecutionSlotPoolPreparationJournal, prepareInstalledExecutionSlotPools } from './execution-slot-pool-preparation.js'
import { installedExecutionPoolAccountPlan } from './execution-installed-pool-accounts.js'
import { executionAccountBinding } from './execution-account-binding.js'
import { executionPoolBootExitScope } from './execution-pool-boot-native-exit.js'
import { SqliteExecutionResourceLedger } from './sqlite-execution-resource-ledger.js'
import { stageExecutionControlPoolCore } from './execution-control-pool-core-state.js'
import { stageExecutionWorkPoolDomain } from './execution-work-pool-domain-state.js'
import { ExecutionPlatformBootJournal, prepareExecutionBoot, executionBootSteps,type ExecutionBootContext } from './execution-platform-boot.js'
import { ExecutionPlatformInstallJournal, executionInstallSteps } from './execution-platform-install.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import * as poolSlice from './execution-installed-pool-slice.js'
import { readExecutionPoolInstancePriorBootSource } from './execution-pool-prior-boot-source.js'
import { executionPoolPriorBootExitScope } from './execution-pool-prior-boot-native-exit.js'
import { ExecutionPoolPriorBootSettlementJournal, executionPoolPriorBootSettlementProof, type ExecutionPoolPriorBootSettlementAttempt } from './execution-pool-prior-boot-settlement-journal.js'
import { executionPoolPriorBootSettlementChanges } from './execution-pool-prior-boot-settlement-state.js'
import { executionPoolGeneration } from './execution-pool-generation.js'
import { readExecutionPoolUpgradeLedger,rebindExecutionPoolUpgradeLedger } from './execution-platform-pool-upgrade.js'
import type { ExecutionPlatformInstallRecord } from './execution-platform-install.js'
import { readExecutionPoolStock } from './execution-pool-stock.js'
import { copyExecutionPoolBootSource } from './execution-pool-boot-source.js'

// Real original preparation, bounded job and per-slot records, SQLite and resource ledger.
// Native effects and workspace/NSS observation are explicit seams; no business or actual C return.
const hooks=vi.hoisted(()=>({native:vi.fn(),workspace:vi.fn()}))
vi.mock('./execution-installed-pool-boot-native.js',()=>({installedExecutionPoolBootNative:(...args:unknown[])=>hooks.native(...args)}))
vi.mock('./execution-installed-pool-account-workspace.js',()=>({installedExecutionPoolAccountWorkspace:(profile:any,registry:any,owner:()=>void)=>({
 resolve:(uid:number)=>{owner();const a=registry.read().find((a:any)=>a.uid===uid);registry.verifyAccount(a);return installedExecutionPoolAccountPlan(a,profile)},
 observe:async(plan:any,_original:any,current:()=>void)=>{current();return hooks.workspace(plan.account.uid)},
 recover:async(_plan:any,_original:any,_operation:string,current:()=>void)=>{current()},
})}))
const mib=1048576,uuid=(n:number)=>'60000000-0000-4000-8000-'+String(n).padStart(12,'0')
const directories:string[]=[],stores:ExecutionPlatformState[]=[]
afterEach(()=>{vi.restoreAllMocks();vi.resetAllMocks();for(const store of stores.splice(0))store.close();for(const dir of directories.splice(0))fs.rmSync(dir,{recursive:true,force:true})})
function profile():LinuxExecutionInstalledProfile {
  const budget=(memory:number,pids:number)=>({memory_bytes:memory*mib,pids,nano_cpus:1000000000})
  const wire={connections:16,connectionsPerUid:4,inFlight:8,inFlightPerUid:3,inFlightPerConnection:3,
    frameBytes:65536,pendingBytes:131072,requestMs:90000,idleMs:120000,requestsPerSecond:100,requestsPerUidSecond:20}
  return {version:1,arch:'arm64',image:'sha256:'+'a'.repeat(64),capacity:{memory_bytes:5120*mib,pids:1024},
    platform:budget(8192,1600),infrastructure:budget(1024,128),helpers:budget(128,32),work_parent:budget(1536,256),
    core_budget:budget(1024,256),work_baseline:{memory_bytes:32*mib,pids:2},work_slots_per_instance:2,
    sandbox_infrastructure:budget(128,16),services:{control:budget(128,24),anchor:budget(32,4),engine:budget(256,32),server:budget(128,24),uplink:budget(32,4)},
    helper_budget:{...budget(64,8),nano_cpus:500000000,timeout_ms:30000},helper_concurrency:2,slots_max_bytes:32768,core_wait_ms:90000,
    state_limits:{database_bytes:1048576,journal_bytes:2097152,record_bytes:32768,records:2048,transaction_bytes:65536,transaction_records:2,cache_bytes:65536,busy_ms:100},
    admission:{total:4,per_instance:2,wait_ms:1000},wire:{control:{...wire},startup:{...wire}},
    workload:{work:{...budget(1280,192),nano_cpus:500000000},auxiliary:{...budget(128,32),nano_cpus:500000000},runtime_bytes:64*mib}}
}

async function fixture(){
  const directory=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'crabot-pool-platform-boot-')));directories.push(directory);fs.chmodSync(directory,0o700)
  const p=profile();p.state_limits.transaction_records=40;p.state_limits.transaction_bytes=262144
  const binding={core_id:'a'.repeat(64),profile_sha256:'b'.repeat(64),boot_id:uuid(1)},owner=vi.fn()
  ExecutionPlatformState.initialize(directory,p.state_limits,[],owner)
  const store=new ExecutionPlatformState(directory,p.state_limits,owner);stores.push(store)
  const preparation=new ExecutionSlotPoolPreparationJournal(path.join(directory,'pool-preparation.json'),p,binding,owner)
  const slots=await prepareInstalledExecutionSlotPools(preparation,p,binding,store,{assertFresh:async()=>{},create:async slot=>({boot_id:uuid(1),
    cgroup_inode:String(100+slot.baseline.slot_id+(slot.baseline.kind==='work'?10:0)),invocation_id:'a'.repeat(32)}),observe:async()=>null},owner)
  const accounts=[1,2].map(n=>({uid:62000+n,gid:62000+n,user:'qa'+n,home:'/home/qa'+n,data_dir:'/home/qa'+n+'/.crabot/data-'+n*100,
    port_offset:n*100,enabled:true,autostart:true}))
  for(const account of accounts){
    const plan=installedExecutionPoolAccountPlan(account,p)
    store.commit([{kind:'instance',key:plan.instance_id,before:null,after:{instance_id:plan.instance_id,limit:plan.limit}},
      {kind:'provision',key:plan.instance_id,before:null,after:{version:1,operation_id:uuid(account.uid),instance_id:plan.instance_id,uid:account.uid,
        binding_sha256:executionAccountBinding(account),profile_sha256:plan.profile_sha256,phase:'prepared'}}])
  }
  const registry={read:vi.fn(()=>structuredClone(accounts)),verifyAccount:vi.fn(a=>({uid:a.uid,gid:a.gid,user:a.user,home:a.home}))}
  const input={context:{operation_id:uuid(90),binding:{...binding,boot_id:uuid(2)},source_boot_id:uuid(1)},profile:p,
    objects:{max_control_slots:3,max_work_slots:4,control_max_descendants:8,work_max_descendants:16} as any,registry,node:'/opt/crabot/node',
    native:{inspectProcess:vi.fn(()=>null)},blockedUids:[] as number[],assertOwner:owner}
  const effects=new Map<string,any>(),created:any[]=[],observed:string[]=[]
  let beforeCreate:(journal:any,op:string)=>void=()=>{},afterCreate:(journal:any,op:string)=>void=()=>{}
  hooks.workspace.mockResolvedValue(true)
  hooks.native.mockImplementation((_prep,journal)=>({exit:async(source:any)=>{
    expect(journal.read().current.phase).toBe('captured')
    const scope=executionPoolBootExitScope(source)
    return {source_sha256:createHash('sha256').update(JSON.stringify(source)).digest('hex'),source_boot_id:source.slot.identity.boot_id,
      boot_id:journal.context.binding.boot_id,absent_cgroups:scope.groups.map(row=>'/sys/fs/cgroup'+row.cgroup_path).sort(),absent_runtime:scope.runtime,
      units:scope.groups.map(row=>({Id:row.unit,LoadState:'not-found',ActiveState:'inactive',FragmentPath:'',ControlGroup:'',InvocationID:'',Job:''})).sort((a,b)=>a.Id.localeCompare(b.Id)),mountinfo_sha256:'f'.repeat(64)}
  },assertFresh:async()=>{},create:async(op:string)=>{
    expect(journal.read().current.phase).toBe('dispatching');expect(JSON.parse(fs.readFileSync(path.join(directory,'pool-boot.json'),'utf8')).current.accounts).toHaveLength(2)
    beforeCreate(journal,op)
    const identity={boot_id:journal.context.binding.boot_id,cgroup_inode:String(900+effects.size),invocation_id:createHash('sha256').update(op).digest('hex').slice(0,32)}
    effects.set(op,identity);created.push({op,baseline_id:journal.planned.baseline.baseline_id,boot:journal.context.binding.boot_id});afterCreate(journal,op);return identity
  },observe:async(op:string)=>{observed.push(op);return effects.get(op)??null}}))
  const open=()=>{store.close();return new ExecutionPoolBootRecovery(directory,input)}
  const record=()=>JSON.parse(fs.readFileSync(path.join(directory,'pool-boot.json'),'utf8'))
  const rows=(kind:Parameters<ExecutionPlatformState['list']>[0])=>{
    const view=new ExecutionPlatformState(directory,p.state_limits,owner,true);try{return view.list(kind)}finally{view.close()}
  }
  const update=(fn:(writer:ExecutionPlatformState)=>void)=>{
    store.close();const writer=new ExecutionPlatformState(directory,p.state_limits,owner);try{fn(writer)}finally{writer.close()}
  }
  const next=(n:number)=>{input.context={operation_id:uuid(90+n),binding:{...binding,boot_id:uuid(n)},source_boot_id:input.context.binding.boot_id}}
  const hold=(reserved=false)=>{
    const limits=new Map(store.list('instance').map(row=>[row.instance_id,row.limit])),book=new SqliteExecutionResourceLedger(store,p.capacity,limits,[],slots.map(s=>s.baseline),
      (before,after)=>stageExecutionControlPoolCore(store,slots[0],input.node,before,after),
      (before,after,commitment)=>stageExecutionWorkPoolDomain(store,slots.find(s=>s.baseline.baseline_id===(after||before)!.baseline_id)!,before,after,commitment))
    const a=accounts[0],instance=installedExecutionPoolAccountPlan(a,p).instance_id,claim={instance_id:instance,uid:a.uid,gid:a.gid,boot_id:uuid(1),binding_sha256:executionAccountBinding(a),startup_id:uuid(60)}
    const control=book.reserveControlSlot(slots[0].baseline.baseline_id,claim);if(control.status!=='reserved')throw new Error('control reserve')
    book.commitControlSlot(control.lease)
    const work=book.reserveWorkSlot(slots[3].baseline.baseline_id,{owner:{instance_id:instance,runtime_id:'old-core'},execution_id:'old-work',domain_id:uuid(61),
      uid:a.uid,gid:a.gid,boot_id:uuid(1),binding_sha256:executionAccountBinding(a)})
    if(work.status!=='reserved')throw new Error('work reserve');if(!reserved)book.commit(work.commitment);return book
  }
  const ready=()=>{open().verify();return record().current.accounts.filter((e:any)=>e.phase==='prepared').length}
  return {directory,p,store,slots,input,accounts,registry,owner,open,record,next,hold,created,observed,effects,rows,update,ready,
    beforeCreate:(fn:typeof beforeCreate)=>{beforeCreate=fn},afterCreate:(fn:typeof afterCreate)=>{afterCreate=fn}}
}

describe.skipIf(!process.getuid)('pool-only shared boot producer with actual SQL and explicit Native/workspace seams',()=>{
  it('reads the exact private old-kernel Core birth after the selected release changes its Node path',async()=>{
    const f=await fixture(),oldNode='/opt/crabot/releases/'+'a'.repeat(64)+'/.product-runtime/node/bin/node',nextNode='/opt/crabot/releases/'+'c'.repeat(64)+'/.product-runtime/node/bin/node'
    f.input.node=oldNode;const book=f.hold(true),slot=f.slots[0],lease=book.snapshot().leases.find(row=>row.kind==='control')!
    if(lease.kind!=='control')throw Error('fixture control')
    const original=f.store.read('core',slot.baseline.baseline_id)!,parent={...slot.parent,memory_bytes:slot.baseline.resources.memory_bytes+slot.baseline.commitment_resources.memory_bytes,
      pids:slot.baseline.resources.pids+slot.baseline.commitment_resources.pids}
    const limits={memory_bytes:parent.memory_bytes,pids:parent.pids,nano_cpus:parent.nano_cpus},unit='crabot-core-'+lease.startup_id.replace(/-/g,'')+'.service'
    f.store.commit([{kind:'core',key:original.baseline_id,before:original,after:{...original,phase:'running',launch:{startup_id:lease.startup_id,unit,parent,parent_identity:slot.identity,limits},
      birth:{instance_id:lease.instance_id,uid:lease.uid,startup_id:lease.startup_id,unit,cgroup_path:parent.cgroup_path+'/'+unit,identity:{...slot.identity,cgroup_inode:'991'},limits,
        controller:{pid:3001,parent:1,owner:String(lease.uid),executable:oldNode,started:'original-kernel-start'}}}}])
    await f.open().restore()
    const first=JSON.parse(fs.readFileSync(path.join(f.directory,'pool-preparation.json'),'utf8')),hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex')
    const initial:ExecutionPlatformInstallRecord={version:1,operation_id:uuid(810),binding:first.binding,phase:'prepared',
      steps:executionInstallSteps.map(step=>({step,status:'completed',facts:{verified:1}}))}
    const reader={read:()=>structuredClone(initial)},source=executionPoolGeneration(reader,reader,f.input.context.binding,f.owner)
    const selected={...f.input.context.binding,core_id:'c'.repeat(64)},effective:ExecutionPlatformInstallRecord={...structuredClone(initial),operation_id:uuid(811),binding:selected}
    effective.steps.find(row=>row.step==='state')!.facts={verified:1,...source.facts(first,f.record())}
    // Shared boot completion/selected install are explicit provenance seams; per-slot journals and SQL are real.
    fs.writeFileSync(path.join(f.directory,'boot-recovery.json'),JSON.stringify({version:1,initial_install_sha256:hash(initial),previous:null,
      current:{...f.input.context,phase:'prepared',steps:executionBootSteps.map(step=>({step,status:'completed',facts:{verified:1}}))}})+'\n',{mode:0o600})
    const generation=executionPoolGeneration(reader,{read:()=>structuredClone(effective)},selected,f.owner),store=new ExecutionPlatformState(f.directory,f.p.state_limits,f.owner,true)
    stores.push(store);const before=store.list('pool_lease')
    const stock=readExecutionPoolStock(f.directory,f.p,selected,generation,nextNode,f.owner)
    expect(stock.inventory(store)).toHaveLength(f.slots.length)
    const saved=stock.boot!.journal({baseline:slot.baseline,parent:slot.parent}).confirmDurable()!
    expect(saved.current.source.core!.birth!.controller.executable).toBe(oldNode)
    expect(saved.retained!.source.core!.birth!.controller.executable).toBe(oldNode)
    expect(()=>copyExecutionPoolBootSource(saved.current.source,nextNode,stock.boot!.helper)).toThrow('OUTCOME_UNKNOWN')
    expect(()=>generation.assertContext(first,f.input.context.binding)).toThrow('OUTCOME_UNKNOWN')
    expect(readExecutionPoolStock(f.directory,f.p,f.input.context.binding,source,nextNode,f.owner).inventory(store)).toHaveLength(f.slots.length)
    expect(store.list('pool_lease')).toEqual(before);expect(store.list('commitment')).not.toEqual([])
  })
  it('rebuilds stock on the first new-release kernel boot and the following boot while preserving initial preparation',async()=>{
    const f=await fixture();await f.open().restore()
    const firstFile=path.join(f.directory,'pool-preparation.json'),before=fs.readFileSync(firstFile),preparation=JSON.parse(before.toString())
    const initial:ExecutionPlatformInstallRecord={version:1,operation_id:uuid(800),binding:preparation.binding,phase:'prepared',
      steps:executionInstallSteps.map(step=>({step,status:'completed',facts:{verified:1}}))}
    const reader={read:()=>structuredClone(initial)},source=executionPoolGeneration(reader,reader,f.input.context.binding,f.owner)
    const target={...f.p,image:'sha256:'+'c'.repeat(64)},nextBinding={...f.input.context.binding,core_id:'c'.repeat(64),
      profile_sha256:createHash('sha256').update(JSON.stringify(target)).digest('hex')}
    const effective:ExecutionPlatformInstallRecord={...structuredClone(initial),operation_id:uuid(801),binding:nextBinding}
    effective.steps.find(row=>row.step==='state')!.facts={verified:1,...source.facts(preparation,f.record())}
    f.update(store=>rebindExecutionPoolUpgradeLedger(store,readExecutionPoolUpgradeLedger(store,f.accounts,f.p,uuid(2),store.list('pool_slot')),target))
    for(const n of [3,4]){
      const context={operation_id:uuid(900+n),binding:{...nextBinding,boot_id:uuid(n)},source_boot_id:uuid(n-1)}
      const generation=executionPoolGeneration(reader,{read:()=>structuredClone(effective)},context.binding,f.owner)
      const recovery=new ExecutionPoolBootRecovery(f.directory,{...f.input,profile:target,context,generation})
      await recovery.restore();recovery.verify()
      expect(f.record().current.context).toEqual(context);expect(f.rows('pool_slot').every(row=>row.identity.boot_id===uuid(n))).toBe(true)
      expect(f.rows('provision').every(row=>row.prepared_profile_sha256!==undefined)).toBe(true)
      expect(fs.readFileSync(firstFile)).toEqual(before)
    }
    expect(f.rows('commitment')).toEqual([]);expect(f.rows('pool_lease')).toEqual([])
  })
  it.each(['exact','explicit','changed_receipt'] as const)('confirms the SQL-committed/Root-exited window only from the %s original outcome',async outcome=>{
    const f=await fixture();f.hold(true);const recovery=f.open();await recovery.restore()
    const repair=recovery.openRepair(),store=new ExecutionPlatformState(f.directory,f.p.state_limits,f.owner);stores.push(store)
    const plan=installedExecutionPoolAccountPlan(f.accounts[0],f.p),helper={parent:{parent:'crabot-execution-helpers.slice',
      cgroup_path:'/crabot.slice/crabot-execution.slice/crabot-execution-helpers.slice',...f.p.helpers},budget:f.p.helper_budget,slots_max_bytes:f.p.slots_max_bytes}
    const originals=store.list('pool_lease').filter(l=>l.uid===plan.account.uid).map(l=>({stock:store.read('pool_slot',l.baseline_id)!,source:repair.source(store,l.baseline_id)}))
    const source=readExecutionPoolInstancePriorBootSource(store,plan,f.input.context.binding.boot_id,originals,f.input.node,helper)
    const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex')
    const native_exit={source_sha256:digest(source),binding:f.input.context.binding,slots:source.slots.map(row=>{
      const scope=executionPoolPriorBootExitScope(row)
      return {baseline_id:row.stock.baseline.baseline_id,identity:row.stock.identity,host:{source_boot_id:row.source.slot.identity.boot_id,
        boot_id:f.input.context.binding.boot_id,absent_cgroups:scope.groups.map(g=>'/sys/fs/cgroup'+g.cgroup_path).sort(),absent_runtime:scope.runtime,
        units:scope.groups.map(g=>({Id:g.unit,LoadState:'not-found',ActiveState:'inactive',FragmentPath:'',ControlGroup:'',InvocationID:'',Job:''})).sort((a,b)=>a.Id.localeCompare(b.Id)),
        mountinfo_sha256:'f'.repeat(64)}}
    })}
    const operation_id=f.record().current.accounts.find((r:any)=>r.uid===plan.account.uid).operation_id
    const attempt:ExecutionPoolPriorBootSettlementAttempt={origin:{uid:plan.account.uid,gid:plan.account.gid,operation_id:uuid(900),
      binding:f.input.context.binding,boot_operation_id:f.input.context.operation_id,instance_operation_id:operation_id,source,native_exit,
      objects:{boot_inventory_sha256:'d'.repeat(64),domains:[],settled:[],not_dispatched:source.slots.filter(r=>r.source.domain).map(r=>({
        baseline_id:r.stock.baseline.baseline_id,source_boot_id:r.source.slot.identity.boot_id,domain_id:r.source.domain!.domain_id}))}},
      phase:'removing',targets:[],final_native_exit:null}
    const directory=path.join(f.directory,'pool-prior-boot-instances');fs.mkdirSync(directory,{mode:0o700})
    const journal=new ExecutionPoolPriorBootSettlementJournal(directory,plan.account.uid,f.input.node,helper,f.owner),record={version:1 as const,current:attempt,previous:null}
    journal.write(record);attempt.phase='ready';attempt.final_native_exit=native_exit;journal.write(record)
    const proof=executionPoolPriorBootSettlementProof(attempt);attempt.phase='committing';journal.write(record)
    expect(repair.settlementTarget(store,plan)).toMatchObject({uid:plan.account.uid,instance_id:plan.instance_id,phase:'blocked',operation_id})
    store.commitAndConfirm(executionPoolPriorBootSettlementChanges(source,proof))
    if(outcome==='explicit'){
      const commit=vi.spyOn(store,'commit')
      expect(()=>repair.completeSettlement(store,source,{...proof,intent_sha256:'e'.repeat(64)})).toThrow('OUTCOME_UNKNOWN')
      repair.completeSettlement(store,source,proof);repair.completeSettlement(store,source,proof)
      expect(commit).not.toHaveBeenCalled()
      for(const row of source.slots){const saved=JSON.parse(fs.readFileSync(path.join(f.directory,'pool-boot-slots','slot-'+row.stock.baseline.baseline_id+'.json'),'utf8'))
        expect(saved.retained.settlement_sha256).toBe(digest(proof))}
    }
    store.close()
    // No journal-confirmed or retained-marker write: this is the real SQL-committed/Root-exited window.
    if(outcome==='changed_receipt'){
      f.update(writer=>{const before=writer.read('provision',plan.instance_id)!;writer.commit([{kind:'provision',key:plan.instance_id,before,
        after:{...before,pool_prior_boot_settlement:{...proof,intent_sha256:'e'.repeat(64)}}}])})
      f.next(3);await expect(f.open().restore()).rejects.toThrow('OUTCOME_UNKNOWN')
      expect(f.created.filter(row=>row.boot===uuid(3))).toEqual([]);expect(f.rows('pool_lease')).toEqual([])
      for(const row of source.slots){const saved=JSON.parse(fs.readFileSync(path.join(f.directory,'pool-boot-slots','slot-'+row.stock.baseline.baseline_id+'.json'),'utf8'))
        expect(saved.retained.settlement_sha256).toBeNull()}
      return
    }
    f.next(3);await f.open().restore()
    expect(f.ready()).toBe(2);expect(f.rows('pool_lease')).toEqual([]);expect(f.rows('commitment')).toEqual([])
    expect(f.created.filter(row=>row.boot===uuid(3))).toHaveLength(7)
    for(const row of source.slots){
      const saved=JSON.parse(fs.readFileSync(path.join(f.directory,'pool-boot-slots','slot-'+row.stock.baseline.baseline_id+'.json'),'utf8'))
      expect(saved.retained.settlement_sha256).toBe(digest(proof));expect(saved.retained.source.slot.identity.boot_id).toBe(uuid(1))
    }
    expect(new ExecutionPoolPriorBootSettlementJournal(directory,plan.account.uid,f.input.node,helper,f.owner).read()!.current.phase).toBe('committing')
  })
  it('observes the exact current stock through the fixed native definition without releasing the original graph',async()=>{
    const f=await fixture(),book=f.hold(),recovery=f.open();await recovery.restore()
    const repair=recovery.openRepair(),store=new ExecutionPlatformState(f.directory,f.p.state_limits,f.owner);stores.push(store)
    const slot=store.read('pool_slot',f.slots[0].baseline.baseline_id)!,before=book.snapshot(),source=repair.source(store,slot.baseline.baseline_id)
    const observe=vi.fn(async()=>structuredClone(slot.identity))
    const factory=vi.spyOn(poolSlice,'installedExecutionPoolSlice').mockImplementation((_slot,_boot,_max,_description,current)=>{
      return {observe:async()=>{current();return observe()},assertFresh:async()=>{},create:async()=>slot.identity}
    })
    expect(await repair.observeStock(store,slot,()=>{})).toEqual(slot.identity)
    const saved=JSON.parse(fs.readFileSync(path.join(f.directory,'pool-boot-slots','slot-'+slot.baseline.baseline_id+'.json'),'utf8'))
    expect(factory).toHaveBeenCalledWith({baseline:slot.baseline,parent:slot.parent},f.input.context.binding.boot_id,f.input.objects.control_max_descendants,
      'Crabot pool boot '+saved.current.operation_id+' '+slot.baseline.baseline_id,expect.any(Function))
    expect(source.lease).not.toBeNull();expect(book.snapshot()).toEqual(before);expect(observe).toHaveBeenCalledOnce()
  })
  it.each(['identity','stock','other baseline','writer'] as const)('refuses current-stock qualification when original %s changes across native observation',async fault=>{
    const f=await fixture();f.hold();const recovery=f.open();await recovery.restore()
    const repair=recovery.openRepair(),store=new ExecutionPlatformState(f.directory,f.p.state_limits,f.owner);stores.push(store)
    const slot=store.read('pool_slot',f.slots[0].baseline.baseline_id)!,before=store.list('pool_lease')
    vi.spyOn(poolSlice,'installedExecutionPoolSlice').mockImplementation((_slot,_boot,_max,_description,current)=>({
      assertFresh:async()=>{},create:async()=>slot.identity,observe:async()=>{
        current()
        if(fault==='writer')f.owner.mockImplementation(()=>{throw new Error('native write owner lost')})
        if(fault==='stock')store.commit([{kind:'pool_slot',key:slot.baseline.baseline_id,before:slot,after:{...slot,identity:{...slot.identity,cgroup_inode:'999'}}}])
        if(fault==='other baseline'){
          const before=f.slots[1].baseline
          store.commit([{kind:'pool_baseline',key:before.baseline_id,before,after:null}])
        }
        return fault==='identity'?{...slot.identity,invocation_id:'f'.repeat(32)}:slot.identity
      },
    }))
    await expect(repair.observeStock(store,slot,()=>{})).rejects.toThrow()
    if(fault==='writer')f.owner.mockImplementation(()=>{})
    expect(store.list('pool_lease')).toEqual(before)
  })
  it('checks every baseline without querying unrelated rows again before the first native effect',async()=>{
    const f=await fixture(),recovery=f.open()
    const read=vi.spyOn(ExecutionPlatformState.prototype,'read')
    hooks.native.mockImplementationOnce(()=>{throw new Error('stop before creation')})
    await expect(recovery.restore()).rejects.toThrow('stop before creation')
    const first=f.slots[0].baseline.baseline_id
    expect(read.mock.calls.filter(([kind,id])=>kind==='pool_baseline'&&id!==first)).toEqual([])
    expect(f.created).toEqual([])
  })
  it.each(['resources','replacement'] as const)('rejects changed baseline %s with the original row count before any effect',async fault=>{
    const f=await fixture(),recovery=f.open(),before=f.slots.at(-1)!.baseline
    const replacement={...before,baseline_id:uuid(600)}
    f.update(store=>store.commit(fault==='resources'
      ? [{kind:'pool_baseline',key:before.baseline_id,before,after:{...before,resources:{...before.resources,pids:before.resources.pids+1}}}]
      : [{kind:'pool_baseline',key:before.baseline_id,before,after:null},
        {kind:'pool_baseline',key:replacement.baseline_id,before:null,after:replacement}]))
    expect(f.rows('pool_baseline')).toHaveLength(f.slots.length)
    await expect(recovery.restore()).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(fs.existsSync(path.join(f.directory,'pool-boot.json'))).toBe(false)
    expect(hooks.native).not.toHaveBeenCalled()
  })
  it('captures targets before Native effects, preserves two old charges and leaves only that account source-blocked',async()=>{
    const f=await fixture(),book=f.hold(),before=book.snapshot(),sql=f.rows('pool_lease'),recovery=f.open()
    await recovery.restore();const verified=recovery.verify(),record=f.record()
    expect(verified.instances).toBe(2);expect(f.ready()).toBe(1);expect(f.created).toHaveLength(7);expect(f.observed).toEqual([])
    expect(record.current.accounts[0]).toMatchObject({phase:'blocked',reason:'SOURCE_UNSETTLED'});expect(record.current.accounts[1]).toMatchObject({phase:'prepared',reason:null})
    expect(hooks.workspace).toHaveBeenCalledOnce();expect(hooks.workspace).toHaveBeenCalledWith(62002)
    expect(book.snapshot()).toEqual(before);expect(f.rows('pool_lease')).toEqual(sql)
    expect(f.rows('core')[0].phase).toBe('idle');expect(f.rows('domain')).toHaveLength(1)
    await f.open().restore();expect(f.created).toHaveLength(7);expect(f.open().verify()).toEqual(verified)
    recovery.armAutostart('c'.repeat(32));const repair=recovery.openRepair();expect(repair.autostartTargets('c'.repeat(32))).toEqual([62002])
    expect(repair.claimAutostart('c'.repeat(32),62002)).toBe(true);expect(repair.claimAutostart('c'.repeat(32),62002)).toBe(false)
    expect(repair.autostartTargets('c'.repeat(32))).toEqual([])
  })

  it('resumes one lost Native result by the original observation with no new target or operation',async()=>{
    const f=await fixture();let lost=true
    f.afterCreate(()=>{if(lost){lost=false;throw new Error('Native result lost')}})
    await expect(f.open().restore()).rejects.toThrow('Native result lost');const original=f.record().current.accounts.map((e:any)=>e.operation_id)
    await f.open().restore();expect(f.created).toHaveLength(7);expect(f.observed).toEqual([f.created[0].op])
    expect(f.record().current.accounts.map((e:any)=>e.operation_id)).toEqual(original);expect(f.ready()).toBe(2)
  })

  it('moves to another boot without replaying an unknown previous creation or inventing births for untouched positions',async()=>{
    const f=await fixture();let failed=false
    f.beforeCreate(()=>{if(f.created.length===1&&!failed){failed=true;throw new Error('second Native outcome unknown')}})
    await expect(f.open().restore()).rejects.toThrow('second Native outcome unknown');const original=f.record().current
    const rows=f.rows('pool_slot');expect(rows.filter(row=>row.identity.boot_id===uuid(2))).toHaveLength(1)
    f.next(3);const recovery=f.open();recovery.verifyInterruptedSource(original.context);await recovery.restore()
    expect(f.record().previous).toEqual(original);expect(f.created).toHaveLength(8);expect(f.observed).toEqual([])
    expect(f.rows('pool_slot').every(row=>row.identity.boot_id===uuid(3))).toBe(true);expect(f.ready()).toBe(2)
  })

  it('rejects a substituted predecessor during preflight before changing the old platform job or C',async()=>{
    const f=await fixture();f.hold();let lost=true
    f.afterCreate(()=>{if(lost){lost=false;throw new Error('lost')}})
    await expect(f.open().restore()).rejects.toThrow('lost');const before=fs.readFileSync(path.join(f.directory,'pool-boot.json')),source=f.record().current.context
    f.update(writer=>{const row=writer.read('pool_slot',f.slots[0].baseline.baseline_id)!
      writer.commit([{kind:'pool_slot',key:row.baseline.baseline_id,before:row,after:{...row,identity:{...row.identity,invocation_id:'d'.repeat(32)}}}])})
    f.next(3);expect(()=>f.open().verifyInterruptedSource(source)).toThrow('OUTCOME_UNKNOWN')
    expect(fs.readFileSync(path.join(f.directory,'pool-boot.json'))).toEqual(before);expect(f.created).toHaveLength(1);expect(f.rows('pool_lease')).toHaveLength(2)
  })

  it.each(['account_job','position_job'] as const)('rejects a substituted original shared operation in the %s before the next intent',async changed=>{
    const f=await fixture();let lost=true
    f.afterCreate(()=>{if(lost){lost=false;throw new Error('lost')}})
    await expect(f.open().restore()).rejects.toThrow('lost');const source=f.record().current.context
    const file=changed==='account_job'?path.join(f.directory,'pool-boot.json'):
      path.join(f.directory,'pool-boot-slots','slot-'+f.created[0].baseline_id+'.json')
    const saved=JSON.parse(fs.readFileSync(file,'utf8'));saved.current.context.operation_id=uuid(999)
    fs.writeFileSync(file,JSON.stringify(saved)+'\n');const bytes=fs.readFileSync(file)
    f.next(3);expect(()=>f.open().verifyInterruptedSource(source)).toThrow('OUTCOME_UNKNOWN')
    expect(fs.readFileSync(file)).toEqual(bytes);expect(f.created).toHaveLength(1)
  })

  it('records actual workspace refusal, maintenance and disabled policy without native business or automatic retry',async()=>{
    const f=await fixture();hooks.workspace.mockRejectedValue(new Error('workspace source not verified'))
    await f.open().restore();expect(f.record().current.accounts.every((e:any)=>e.reason==='WORKSPACE_UNVERIFIED')).toBe(true)
    expect(f.ready()).toBe(0);const calls=hooks.workspace.mock.calls.length
    await f.open().restore();expect(hooks.workspace).toHaveBeenCalledTimes(calls)
    f.next(3);f.input.blockedUids=[62001];f.accounts[1].enabled=false
    await f.open().restore();expect(f.record().current.accounts.map((e:any)=>e.reason)).toEqual(['MAINTENANCE','DISABLED'])
    expect(f.rows('pool_lease')).toEqual([]);expect(f.rows('commitment')).toEqual([])
  })

  it('propagates loss of the platform owner from a per-account await without publishing a blocked or ready result',async()=>{
    const f=await fixture()
    hooks.workspace.mockImplementationOnce(async()=>{f.owner.mockImplementation(()=>{throw new Error('writer lost')});return true})
    await expect(f.open().restore()).rejects.toThrow('writer lost')
    expect(f.record().current.accounts.every((e:any)=>e.phase==='pending')).toBe(true)
    expect(f.created).toHaveLength(7)
    f.owner.mockReset();expect(()=>f.open().verify()).toThrow('OUTCOME_UNKNOWN')
    await f.open().restore();expect(f.created).toHaveLength(7);expect(f.ready()).toBe(2)
  })

  it('rejects 201 targets without side effects and durably records 200 before the first native operation',async()=>{
    const f=await fixture(),before=f.rows('pool_slot')
    const targets=Array.from({length:201},(_,i)=>({...f.accounts[0],uid:63000+i,gid:63000+i,
      user:'qa'+i,home:'/home/qa'+i,data_dir:'/home/qa'+i+'/.crabot/data-'+i*100,port_offset:i*100}))
    f.registry.read.mockReturnValue(targets)
    await expect(f.open().restore()).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(fs.existsSync(path.join(f.directory,'pool-boot.json'))).toBe(false);expect(f.created).toEqual([])
    expect(hooks.native).not.toHaveBeenCalled()
    expect(f.rows('pool_slot')).toEqual(before)

    const allowed=targets.slice(1)
    f.registry.read.mockReturnValue(allowed)
    hooks.native.mockImplementationOnce(()=>{throw new Error('interrupted before native operation')})
    await expect(f.open().restore()).rejects.toThrow('interrupted before native operation')
    expect(f.record().current.accounts).toMatchObject(allowed.map(({uid})=>({uid,phase:'pending',autostart:'off'})))
    expect(f.rows('pool_slot')).toEqual(before)
  })

  it('reopens only unclaimed autostarts and rechecks the current account before claiming',async()=>{
    const f=await fixture(),recovery=f.open(),invocation='c'.repeat(32),other='d'.repeat(32)
    await recovery.restore();recovery.armAutostart(invocation)
    const first=recovery.openRepair()
    expect(first.autostartTargets(invocation)).toEqual([62001,62002])
    expect(first.claimAutostart(invocation,62001)).toBe(true)
    const resumed=f.open().openRepair()
    expect(resumed.autostartTargets(invocation)).toEqual([62002])
    expect(resumed.claimAutostart(invocation,62001)).toBe(false)
    expect(resumed.claimAutostart(other,62002)).toBe(false)
    f.accounts[1].autostart=false
    expect(resumed.claimAutostart(invocation,62002)).toBe(false)
    f.accounts[1].autostart=true
    expect(resumed.claimAutostart(invocation,62002)).toBe(true)
    expect(f.open().openRepair().autostartTargets(invocation)).toEqual([])
  })

  it('keeps original target identities on a same-boot retry and blocks a changed account instead of substituting it',async()=>{
    const f=await fixture();let lost=true
    f.afterCreate(()=>{if(lost){lost=false;throw new Error('lost')}})
    await expect(f.open().restore()).rejects.toThrow('lost');const targets=f.record().current.accounts.map((e:any)=>({uid:e.uid,instance_id:e.instance_id,operation_id:e.operation_id}))
    f.accounts[0].data_dir='/home/qa1/.crabot/replaced-data'
    await f.open().restore()
    expect(f.record().current.accounts.map((e:any)=>({uid:e.uid,instance_id:e.instance_id,operation_id:e.operation_id}))).toEqual(targets)
    expect(f.record().current.accounts[0]).toMatchObject({phase:'blocked',reason:'ACCOUNT_UNVERIFIED'})
    expect(f.ready()).toBe(1);expect(f.created).toHaveLength(7)
  })

  it('repairs only the original account without changing shared immutable facts or retrying business',async()=>{
    const f=await fixture();hooks.workspace.mockResolvedValue(false);await f.open().restore()
    const before=f.open().verify(),targets=f.record().current.accounts.map((e:any)=>e.operation_id)
    hooks.workspace.mockResolvedValue(true)
    const writer=new ExecutionPlatformState(f.directory,f.p.state_limits,f.owner)
    try{
      const repair=f.open().openRepair(),plan=installedExecutionPoolAccountPlan(f.accounts[0],f.p),original=writer.read('provision',plan.instance_id)!
      await repair.repairWorkspace(writer,plan,original,()=>{})
      expect(f.record().current.accounts.map((e:any)=>e.phase)).toEqual(['prepared','blocked'])
      expect(f.open().verify()).toEqual(before);expect(f.record().current.accounts.map((e:any)=>e.operation_id)).toEqual(targets)
      const calls=hooks.workspace.mock.calls.length;await repair.repairWorkspace(writer,plan,original,()=>{})
      expect(hooks.workspace).toHaveBeenCalledTimes(calls);expect(f.created).toHaveLength(7)
      expect(writer.list('pool_lease')).toEqual([]);expect(writer.list('commitment')).toEqual([])
    }finally{writer.close()}
  })

  it('refuses workspace repair while the original account still holds C and leaves its original graph unchanged',async()=>{
    const f=await fixture(),book=f.hold(),used=book.snapshot();await f.open().restore()
    const bytes=fs.readFileSync(path.join(f.directory,'pool-boot.json')),leases=f.rows('pool_lease'),calls=hooks.workspace.mock.calls.length
    const writer=new ExecutionPlatformState(f.directory,f.p.state_limits,f.owner)
    try{
      const plan=installedExecutionPoolAccountPlan(f.accounts[0],f.p)
      await expect(f.open().openRepair().repairWorkspace(writer,plan,writer.read('provision',plan.instance_id)!,()=>{})).rejects.toThrow('OUTCOME_UNKNOWN')
      expect(fs.readFileSync(path.join(f.directory,'pool-boot.json'))).toEqual(bytes);expect(writer.list('pool_lease')).toEqual(leases)
      expect(book.snapshot()).toEqual(used);expect(hooks.workspace).toHaveBeenCalledTimes(calls)
    }finally{writer.close()}
  })

  it('merges independent per-UID repair results after awaits and retains the fixed target identities',async()=>{
    const f=await fixture();hooks.workspace.mockResolvedValue(false);await f.open().restore();const before=f.open().verify()
    let release!:(v:boolean)=>void,started!:()=>void
    const observing=new Promise<void>(resolve=>{started=resolve})
    hooks.workspace.mockImplementation((uid:number)=>uid===62001?new Promise<boolean>(resolve=>{release=resolve;started()}):Promise.resolve(true))
    const writer=new ExecutionPlatformState(f.directory,f.p.state_limits,f.owner)
    try{
      const repair=f.open().openRepair(),plans=f.accounts.map(a=>installedExecutionPoolAccountPlan(a,f.p))
      const first=repair.repairWorkspace(writer,plans[0],writer.read('provision',plans[0].instance_id)!,()=>{})
      await Promise.race([observing,first.then(()=>{throw new Error('workspace observation not reached')})])
      await repair.repairWorkspace(writer,plans[1],writer.read('provision',plans[1].instance_id)!,()=>{})
      release(true);await first
      expect(f.record().current.accounts.every((e:any)=>e.phase==='prepared')).toBe(true);expect(f.open().verify()).toEqual(before)
    }finally{writer.close()}
  })

  it('runs the actual shared journal and pool producer through two interrupted boots while retaining old leases and C',async()=>{
    const f=await fixture(),book=f.hold(),before=book.snapshot(),leases=f.rows('pool_lease')
    f.store.close()
    const install=new ExecutionPlatformInstallJournal(path.join(f.directory,'install.json'),f.owner)
    install.write({version:1,operation_id:uuid(80),binding:{...f.input.context.binding,boot_id:uuid(1)},phase:'prepared',
      steps:executionInstallSteps.map(step=>({step,status:'completed',facts:{inode:1}}))})
    const shared=()=>new ExecutionPlatformBootJournal(path.join(f.directory,'boot-recovery.json'),f.owner)
    const effects=new Map<string,{inode:number}>(),qualifications:ExecutionBootContext[]=[]
    const key=(step:string,context:ExecutionBootContext)=>context.operation_id+':'+step
    const recovery=(context:ExecutionBootContext)=>new ExecutionPoolBootRecovery(f.directory,{...f.input,context})
    const driver={preflight:async()=>{},preflightPoolInterrupted:async(context:ExecutionBootContext,source:ExecutionBootContext)=>{
      const original={operation_id:source.operation_id,binding:source.binding,source_boot_id:source.source_boot_id}
      recovery(context).verifyInterruptedSource(original);qualifications.push(original)
    },dispatch:async(step:string,context:ExecutionBootContext)=>{
      if(step==='instances'){await recovery(context).restore();return recovery(context).verify()}
      effects.set(key(step,context),{inode:effects.size+1})
    },resume:async(step:string,context:ExecutionBootContext)=>{if(step==='instances')await recovery(context).restore()},
    observe:async(step:string,context:ExecutionBootContext)=>step==='instances'?recovery(context).verify():effects.get(key(step,context))??null}
    let interruptions=0
    f.afterCreate(()=>{if(interruptions++<2)throw new Error('kernel interrupted after Native effect')})
    const run=(n:number)=>prepareExecutionBoot(install,shared(),{...f.input.context.binding,boot_id:uuid(n)},driver,f.owner)
    await expect(run(2)).rejects.toThrow('kernel interrupted after Native effect');const first=shared().read()!.current
    await expect(run(3)).rejects.toThrow('kernel interrupted after Native effect');const second=shared().read()!.current
    await run(4)
    expect(shared().read()).toMatchObject({version:3,previous:second,current:{phase:'prepared',source_boot_id:uuid(3)}})
    expect(qualifications).toEqual([first,second].map(({operation_id,binding,source_boot_id})=>({operation_id,binding,source_boot_id})))
    expect(f.record().current.accounts[0]).toMatchObject({phase:'blocked',reason:'SOURCE_UNSETTLED'})
    expect(f.record().current.accounts[1].phase).toBe('prepared')
    expect(f.rows('pool_slot').every(row=>row.identity.boot_id===uuid(4))).toBe(true)
    expect(f.rows('pool_lease')).toEqual(leases);expect(book.snapshot()).toEqual(before)
    expect(f.created).toHaveLength(9);expect(f.observed).toEqual([])
  })
})
