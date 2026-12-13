import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionPlatformState } from './execution-platform-state.js'
import { ExecutionSlotPoolPreparationJournal, prepareInstalledExecutionSlotPools } from './execution-slot-pool-preparation.js'
import { recoverInstalledExecutionPoolCatalog } from './execution-installed-pool-catalog.js'
import { installedExecutionPoolAccountPlan } from './execution-installed-pool-accounts.js'
import { executionAccountBinding } from './execution-account-binding.js'
import { ExecutionPoolBootSlotJournal, recoverExecutionPoolBootSlot } from './execution-pool-boot-slot.js'
import { readExecutionPoolBootSource } from './execution-pool-boot-source.js'
import { executionPoolBootExitScope } from './execution-pool-boot-native-exit.js'
import { readExecutionPoolUpgradeLedger, rebindExecutionPoolUpgradeLedger } from './execution-platform-pool-upgrade.js'
import { executionPoolGeneration } from './execution-pool-generation.js'
import { readExecutionPoolStock } from './execution-pool-stock.js'
import { executionBootSteps,executionBootRecoveryFile } from './execution-platform-boot.js'
import { executionInstallSteps,type ExecutionPlatformInstallRecord } from './execution-platform-install.js'
import { readInstalledExecutionPoolUpgrade } from './execution-installed-pool-upgrade.js'
import * as nativeSlice from './execution-installed-pool-slice.js'
import * as workspace from './execution-installed-pool-account-workspace.js'
import { ExecutionPlatformUpgradeJournal,prepareExecutionUpgrade } from './execution-platform-upgrade.js'
import { createHash } from 'node:crypto'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import type { LinuxExecutionObjectCapacityProfile } from './execution-linux-object-types.js'

const mib=1048576,uuid=(n:number)=>'55000000-0000-4000-8000-'+String(n).padStart(12,'0')
const binding={core_id:'a'.repeat(64),profile_sha256:'b'.repeat(64),boot_id:uuid(1)}
const directories:string[]=[],stores:ExecutionPlatformState[]=[]
afterEach(()=>{vi.restoreAllMocks();for(const db of stores.splice(0))db.close();for(const dir of directories.splice(0))fs.rmSync(dir,{recursive:true,force:true})})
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

async function fixture(count=2){
  const directory=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'crabot-installed-pool-')));directories.push(directory);fs.chmodSync(directory,0o700)
  const p=profile(),owner=vi.fn(),file=path.join(directory,'pool-preparation.json')
  ExecutionPlatformState.initialize(directory,p.state_limits,[],owner)
  const db=new ExecutionPlatformState(directory,p.state_limits,owner);stores.push(db)
  const journal=new ExecutionSlotPoolPreparationJournal(file,p,binding,owner)
  const slots=await prepareInstalledExecutionSlotPools(journal,p,binding,db,{assertFresh:async()=>{},
    create:async slot=>({boot_id:binding.boot_id,cgroup_inode:String(slot.baseline.slot_id),invocation_id:'a'.repeat(32)}),observe:async()=>null},owner)
  const accounts=Array.from({length:count},(_,index)=>index+1).map(i=>({uid:62000+i,gid:62000+i,user:'qa'+i,home:'/home/qa'+i,data_dir:'/home/qa'+i+'/.crabot/data-'+i*100,
    port_offset:i*100,enabled:true,autostart:false}))
  for(const account of accounts){
    const plan=installedExecutionPoolAccountPlan(account,p)
    db.commit([{kind:'instance',key:plan.instance_id,before:null,after:{instance_id:plan.instance_id,limit:plan.limit}},
      {kind:'provision',key:plan.instance_id,before:null,after:{version:1,operation_id:uuid(account.uid),uid:account.uid,instance_id:plan.instance_id,
        binding_sha256:executionAccountBinding(account),profile_sha256:plan.profile_sha256,phase:'prepared'}}])
  }
  const objects={max_control_slots:3,max_work_slots:4} as LinuxExecutionObjectCapacityProfile
  const read=()=>recoverInstalledExecutionPoolCatalog(journal,db,accounts,p,objects,binding.boot_id)
  return {db,journal,file,p,slots,accounts,objects,read,owner}
}

async function bootFixture(){
  const f=await fixture(),context={operation_id:uuid(90),binding:{...binding,boot_id:uuid(2)},source_boot_id:binding.boot_id}
  const directory=path.join(path.dirname(f.file),'pool-boot-slots');fs.mkdirSync(directory,{mode:0o700})
  const initial=createHash('sha256').update(JSON.stringify(f.journal.read())).digest('hex'),node='/opt/crabot/node'
  const helper={parent:{parent:'crabot-execution-helpers.slice',cgroup_path:'/crabot.slice/crabot-execution.slice/crabot-execution-helpers.slice',...f.p.helpers},
    budget:f.p.helper_budget,slots_max_bytes:f.p.slots_max_bytes}
  const open=(slot:{baseline:typeof f.slots[number]['baseline'];parent:typeof f.slots[number]['parent']})=>new ExecutionPoolBootSlotJournal(
    path.join(directory,'slot-'+slot.baseline.baseline_id+'.json'),slot,context,initial,node,helper,f.owner)
  for(const [index,slot] of f.slots.entries()){
    const source=readExecutionPoolBootSource(f.db,slot,node,helper),journal=open({baseline:slot.baseline,parent:slot.parent})
    await recoverExecutionPoolBootSlot(journal,f.db,source,slot,{exit:async source=>{
      const scope=executionPoolBootExitScope(source)
      return {source_sha256:createHash('sha256').update(JSON.stringify(source)).digest('hex'),source_boot_id:binding.boot_id,boot_id:context.binding.boot_id,
        absent_cgroups:scope.groups.map(row=>'/sys/fs/cgroup'+row.cgroup_path).sort(),absent_runtime:scope.runtime,mountinfo_sha256:'f'.repeat(64),
        units:scope.groups.map(row=>({Id:row.unit,LoadState:'not-found',ActiveState:'inactive',FragmentPath:'',ControlGroup:'',InvocationID:'',Job:''})).sort((a,b)=>a.Id.localeCompare(b.Id))}
    },assertFresh:async()=>{},create:async()=>({boot_id:uuid(2),cgroup_inode:String(900+index),invocation_id:'c'.repeat(32)}),observe:async()=>null},f.owner)
  }
  const boot={context,journal:open,node,helper,assertPrepared:vi.fn(()=>{})}
  const read=()=>recoverInstalledExecutionPoolCatalog(f.journal,f.db,f.accounts,f.p,f.objects,context.binding.boot_id,boot)
  return {...f,boot,readBoot:read,directory}
}

function stockGeneration(f:Awaited<ReturnType<typeof bootFixture>>){
  // Fixture writes only. Production reads these through the actual private journals and full record decoders.
  const directory=path.dirname(f.file),hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex')
  const first:ExecutionPlatformInstallRecord={version:1,operation_id:uuid(500),binding,phase:'prepared',
    steps:executionInstallSteps.map(step=>({step,status:'completed',facts:{verified:1}}))}
  const stock={version:1,initial_preparation_sha256:hash(f.journal.read()),previous:null,current:{context:f.boot.context,autostart_invocation_id:null,
    accounts:f.accounts.map(a=>({uid:a.uid,instance_id:installedExecutionPoolAccountPlan(a,f.p).instance_id,operation_id:uuid(500+a.uid),phase:'prepared',reason:null,autostart:'off'}))}}
  const write=(name:string,value:unknown)=>fs.writeFileSync(path.join(directory,name),JSON.stringify(value)+'\n',{mode:0o600})
  write('pool-boot.json',stock)
  write(path.basename(executionBootRecoveryFile),{version:1,initial_install_sha256:hash(first),previous:null,
    current:{...f.boot.context,phase:'prepared',steps:executionBootSteps.map(step=>({step,status:'completed',facts:{verified:1}}))}})
  const initial={read:()=>structuredClone(first)},source=executionPoolGeneration(initial,initial,f.boot.context.binding,f.owner)
  const target={...f.p,image:'sha256:'+'d'.repeat(64)},nextBinding={...f.boot.context.binding,core_id:'d'.repeat(64),profile_sha256:hash(target)}
  const upgraded:ExecutionPlatformInstallRecord={...structuredClone(first),operation_id:uuid(501),binding:nextBinding}
  upgraded.steps.find(row=>row.step==='state')!.facts={verified:1,...source.facts(f.journal.read()!,stock as never)}
  const generation=executionPoolGeneration(initial,{read:()=>structuredClone(upgraded)},nextBinding,f.owner)
  const read=(profile=target,selected=generation,selectedBinding=nextBinding)=>readExecutionPoolStock(directory,profile,selectedBinding,selected,f.boot.node,f.owner)
  return {source,generation,target,nextBinding,stock,write,read,first,upgraded}
}

describe.skipIf(!process.getuid)('installed pool catalog from actual original preparation and SQLite',()=>{
  it('compares boot database identity separately only after verifying the original pool provenance',async()=>{
    const f=await bootFixture(),g=stockGeneration(f),file=path.join(path.dirname(f.file),'execution-state.sqlite'),info=fs.statSync(file,{bigint:true})
    const database={database_dev:info.dev.toString(),database_inode:info.ino.toString()}
    g.upgraded.steps.find(row=>row.step==='state')!.facts={...database,...g.source.facts(f.journal.read()!,g.stock as never)}
    const generation=executionPoolGeneration({read:()=>structuredClone(g.first)},{read:()=>structuredClone(g.upgraded)},g.nextBinding,f.owner)
    const before=fs.readFileSync(file)
    expect(g.upgraded.steps.find(row=>row.step==='state')!.facts).not.toEqual(database)
    expect(generation.databaseFacts(f.journal.read()!,g.stock as never)).toEqual(database)
    expect(generation.databaseFacts(f.journal.read()!,g.stock as never)).not.toEqual({...database,database_inode:'999'})
    expect(fs.readFileSync(file)).toEqual(before)
  })
  it.each(['preparation','physical-record','writer'] as const)('does not discard boot provenance facts when %s is unverified',async fault=>{
    const f=await bootFixture(),g=stockGeneration(f),first=f.journal.read()!,stock=structuredClone(g.stock)
    if(fault==='preparation')first.operation_id=uuid(999)
    if(fault==='physical-record')stock.current.accounts[0].operation_id=uuid(999)
    if(fault==='writer')f.owner.mockImplementation(()=>{throw new Error('owner changed')})
    expect(()=>g.generation.databaseFacts(first,stock as never)).toThrow(fault==='writer'?'owner changed':'OUTCOME_UNKNOWN')
  })
  it('resumes a real dispatched upgrade after the first account committed but its acknowledgement was lost',async()=>{
    const f=await bootFixture(),g=stockGeneration(f),file=path.join(path.dirname(f.file),'platform-upgrade.json'),operation=uuid(701)
    let store=f.db;const journal=()=>new ExecutionPlatformUpgradeJournal(file,f.owner)
    journal().begin(g.first,g.first,g.nextBinding,operation,null)
    const stock=g.read(f.p,g.source,f.boot.context.binding),read=()=>readExecutionPoolUpgradeLedger(store,f.accounts,f.p,g.nextBinding.boot_id,stock.inventory(store),g.target)
    const apply=vi.fn(async(step:string)=>{if(step==='state')rebindExecutionPoolUpgradeLedger(store,read(),g.target)})
    const observe=async(step:string)=>{
      if(step!=='state')return {verified:1}
      if(journal().read()!.target.steps[0].status==='dispatching')rebindExecutionPoolUpgradeLedger(store,read(),g.target)
      readExecutionPoolUpgradeLedger(store,f.accounts,g.target,g.nextBinding.boot_id,stock.inventory(store))
      return {verified:1,...g.source.facts(stock.first,stock.stock)}
    }
    const commit=store.commit.bind(store),lose=vi.spyOn(store,'commit').mockImplementation(rows=>{commit(rows);throw Error('actual commit acknowledgement lost')})
    await expect(prepareExecutionUpgrade(journal(),operation,g.nextBinding,{apply,observe},f.owner)).rejects.toThrow('acknowledgement lost')
    expect(journal().read()!.target.steps).toEqual([{step:'state',status:'dispatching'}])
    expect(store.list('provision').filter(row=>row.prepared_profile_sha256!==undefined)).toHaveLength(1)
    lose.mockRestore();store.close();store=new ExecutionPlatformState(path.dirname(f.file),f.p.state_limits,f.owner);stores.push(store)
    const remaining=vi.spyOn(store,'commit')
    await expect(prepareExecutionUpgrade(journal(),uuid(702),g.nextBinding,{apply,observe},f.owner)).rejects.toThrow()
    expect(remaining).not.toHaveBeenCalled()
    await prepareExecutionUpgrade(journal(),operation,g.nextBinding,{apply,observe},f.owner)
    expect(remaining).toHaveBeenCalledOnce();expect(journal().read()!.target.phase).toBe('prepared')
    expect(apply.mock.calls.filter(([step])=>step==='state')).toHaveLength(1)
    await prepareExecutionUpgrade(journal(),operation,g.nextBinding,{apply,observe},f.owner)
    expect(remaining).toHaveBeenCalledOnce();expect(store.list('pool_lease')).toEqual([]);expect(store.list('commitment')).toEqual([])
  })
  it('opens the original booted physical pool after a same-kernel release upgrade without rewriting its initial receipt',async()=>{
    const f=await bootFixture(),g=stockGeneration(f),before=fs.readFileSync(f.file),slots=f.db.list('pool_slot')
    const original=readExecutionPoolUpgradeLedger(f.db,f.accounts,f.p,f.boot.context.binding.boot_id,slots)
    rebindExecutionPoolUpgradeLedger(f.db,original,g.target)
    const provenance=g.read(),catalog=recoverInstalledExecutionPoolCatalog(provenance.journal,f.db,f.accounts,g.target,f.objects,g.nextBinding.boot_id,provenance.boot)
    const ordered=(rows:typeof slots)=>[...rows].sort((a,b)=>a.baseline.baseline_id.localeCompare(b.baseline.baseline_id))
    expect(ordered(catalog.slot_pool.slots)).toEqual(ordered(slots));expect(provenance.boot!.context.binding.core_id).toBe(binding.core_id)
    expect(g.generation.assertContext(provenance.first,g.nextBinding)).toBe(true)
    expect(()=>provenance.journal.assertContext(g.nextBinding)).toThrow('OUTCOME_UNKNOWN')
    expect(fs.readFileSync(f.file)).toEqual(before);expect(f.db.list('pool_slot')).toEqual(slots)
  })
  it.each(['absent-stock','stock','shared-context','physical-sql'])('rejects %s after upgrade without adopting initial identities or changing SQL',async fault=>{
    const f=await bootFixture(),g=stockGeneration(f)
    if(fault==='absent-stock')fs.unlinkSync(path.join(path.dirname(f.file),'pool-boot.json'))
    if(fault==='stock')g.write('pool-boot.json',{...g.stock,current:{...g.stock.current,autostart_invocation_id:'b'.repeat(32)}})
    if(fault==='shared-context'){
      const file=path.join(path.dirname(f.file),path.basename(executionBootRecoveryFile)),record=JSON.parse(fs.readFileSync(file,'utf8'))
      record.current.operation_id=uuid(990);g.write(path.basename(file),record)
    }
    if(fault==='physical-sql'){
      const slot=f.db.list('pool_slot')[0];f.db.commit([{kind:'pool_slot',key:slot.baseline.baseline_id,before:slot,after:{...slot,identity:{...slot.identity,cgroup_inode:'991'}}}])
    }
    const before=f.db.list('pool_slot')
    expect(()=>g.read().inventory(f.db)).toThrow();expect(f.db.list('pool_slot')).toEqual(before)
  })
  it('refuses a target pool geometry change before any profile rebind',async()=>{
    const f=await bootFixture(),g=stockGeneration(f),before=f.db.list('provision')
    expect(()=>g.read({...g.target,core_budget:{...g.target.core_budget,nano_cpus:500000000}})).toThrow('OUTCOME_UNKNOWN')
    expect(f.db.list('provision')).toEqual(before)
  })
  it('qualifies mixed original/target rows with real stock SQL while Native parked parents and mounts remain explicit observation seams',async()=>{
    const f=await bootFixture(),g=stockGeneration(f),stock=g.read(f.p,g.source,f.boot.context.binding),rows=readExecutionPoolUpgradeLedger(
      f.db,f.accounts,f.p,f.boot.context.binding.boot_id,f.db.list('pool_slot'))
    rebindExecutionPoolUpgradeLedger(f.db,rows.slice(0,1),g.target)
    const seen:unknown[]=[],mount=vi.fn(async()=>true)
    const create=vi.fn(),prepare=vi.fn()
    vi.spyOn(nativeSlice,'installedExecutionPoolSlice').mockImplementation((plan,boot,maximum,description,current)=>({create,assertFresh:prepare,observe:prepare,
      observeParked:async identity=>{current();seen.push({plan,boot,maximum,description,identity});return identity}}) as never)
    vi.spyOn(workspace,'installedExecutionPoolAccountWorkspace').mockImplementation(()=>({observe:mount}) as never)
    const registry={read:()=>f.accounts},objects={...f.objects,control_max_descendants:4,work_max_descendants:8}
    const qualified=await readInstalledExecutionPoolUpgrade(f.db,f.p,stock,objects,registry as never,f.boot.node,{inspectProcess:()=>null},f.owner,g.target)
    expect(qualified.map(r=>r.plan.profile_sha256)).toEqual([installedExecutionPoolAccountPlan(f.accounts[0],g.target).profile_sha256,
      installedExecutionPoolAccountPlan(f.accounts[1],f.p).profile_sha256])
    expect(seen).toHaveLength(f.slots.length);expect(mount).toHaveBeenCalledTimes(2);expect(create).not.toHaveBeenCalled();expect(prepare).not.toHaveBeenCalled()
    rebindExecutionPoolUpgradeLedger(f.db,qualified,g.target)
    expect(readExecutionPoolUpgradeLedger(f.db,f.accounts,g.target,f.boot.context.binding.boot_id,stock.inventory(f.db))).toHaveLength(2)
  })
  it('rebinds more accounts than the actual transaction limit and preserves every original pool and receipt identity',async()=>{
    const f=await fixture(3),target={...f.p,image:'sha256:'+'b'.repeat(64)},before=f.db.list('provision'),pool=f.db.list('pool_slot')
    const read=(profile:LinuxExecutionInstalledProfile)=>readExecutionPoolUpgradeLedger(f.db,f.accounts,profile,binding.boot_id,f.slots)
    const commit=vi.spyOn(f.db,'commit')
    rebindExecutionPoolUpgradeLedger(f.db,read(f.p),target)
    expect(commit).toHaveBeenCalledTimes(3);expect(commit.mock.calls.every(([rows])=>rows.length===1)).toBe(true)
    for(const {plan,provision} of read(target)){
      const original=before.find(row=>row.instance_id===plan.instance_id)!
      expect(provision).toEqual({...original,profile_sha256:plan.profile_sha256,prepared_profile_sha256:original.profile_sha256})
    }
    rebindExecutionPoolUpgradeLedger(f.db,read(target),target);expect(commit).toHaveBeenCalledTimes(3)
    expect(f.db.list('pool_slot')).toEqual(pool);expect(f.db.list('pool_lease')).toEqual([])
    expect(f.db.list('core')).toEqual([]);expect(f.db.list('domain')).toEqual([])
  })

  it('continues only the remaining original account rows after an actual SQL commit loses its acknowledgement',async()=>{
    const f=await fixture(3),target={...f.p,image:'sha256:'+'b'.repeat(64)},directory=path.dirname(f.file)
    const read=(store:ExecutionPlatformState)=>readExecutionPoolUpgradeLedger(store,f.accounts,f.p,binding.boot_id,f.slots,target)
    const commit=f.db.commit.bind(f.db)
    vi.spyOn(f.db,'commit').mockImplementationOnce(rows=>{commit(rows);throw Error('original account commit acknowledgement lost')})
    expect(()=>rebindExecutionPoolUpgradeLedger(f.db,read(f.db),target)).toThrow('acknowledgement lost')
    const first=f.db.list('provision').filter(row=>row.prepared_profile_sha256)
    expect(first).toHaveLength(1);f.db.close()
    const store=new ExecutionPlatformState(directory,f.p.state_limits,f.owner);stores.push(store)
    const subsequent=vi.spyOn(store,'commit');rebindExecutionPoolUpgradeLedger(store,read(store),target)
    expect(subsequent).toHaveBeenCalledTimes(2)
    expect(store.read('provision',first[0].instance_id)).toEqual(first[0])
    expect(readExecutionPoolUpgradeLedger(store,f.accounts,target,binding.boot_id,f.slots)).toHaveLength(3)
  })

  it.each(['lease','birth','provision','stock','boot','account','layout'])('refuses an unverified upgrade %s without changing SQL',async fault=>{
    const f=await fixture(),target={...f.p,image:'sha256:'+'b'.repeat(64)},inventory=structuredClone(f.slots)
    if(fault==='lease')f.db.commit([{kind:'work_slot',key:inventory[3].baseline.baseline_id,before:null,after:{baseline_id:inventory[3].baseline.baseline_id,
      instance_id:'a'.repeat(64),parent:inventory[3].parent,identity:inventory[3].identity,lease:{domain_id:uuid(9)} as never}}])
    if(fault==='birth')f.db.commit([{kind:'core',key:inventory[0].baseline.baseline_id,before:null,after:{version:1,baseline_id:inventory[0].baseline.baseline_id,
      instance_id:'a'.repeat(64),uid:62001,phase:'unknown',birth:null,launch:null}}])
    if(fault==='provision'){const row=f.db.list('provision')[0];f.db.commit([{kind:'provision',key:row.instance_id,before:row,after:{...row,phase:'unknown'}}])}
    if(fault==='stock')inventory[0].identity.cgroup_inode='999'
    if(fault==='account')f.accounts[0].data_dir+='/replacement'
    if(fault==='layout')target.work_parent={...target.work_parent,memory_bytes:target.work_parent.memory_bytes+1048576}
    const before=f.db.list('provision')
    expect(()=>readExecutionPoolUpgradeLedger(f.db,f.accounts,f.p,fault==='boot'?uuid(99):binding.boot_id,inventory,target)).toThrow()
    expect(f.db.list('provision')).toEqual(before)
  })

  it('loads applied boot stock and uses the service own open SQL for subsequent source reads',async()=>{
    const f=await bootFixture(),catalog=f.readBoot();expect(catalog.slot_pool.slots).toHaveLength(7)
    expect(catalog.slot_pool.slots.every(s=>s.identity.boot_id===uuid(2))).toBe(true);expect(f.boot.assertPrepared).toHaveBeenCalled()
    expect(()=>f.read()).toThrow()
    f.db.close();const serviceStore=new ExecutionPlatformState(path.dirname(f.file),f.p.state_limits,f.owner);stores.push(serviceStore)
    const source=catalog.poolBootSource!(serviceStore,f.slots[0].baseline.baseline_id)
    expect(source.slot.identity.boot_id).toBe(uuid(2));expect(source.lease).toBeNull();expect(serviceStore.list('core')).toEqual([])
    f.boot.assertPrepared.mockImplementation(()=>{throw new Error('shared boot qualification lost')})
    expect(()=>catalog.poolBootSource!(serviceStore,f.slots[0].baseline.baseline_id)).toThrow('shared boot qualification lost')
  })

  it.each(['shared_boot','position','target'] as const)('refuses unqualified %s without falling back to initial or permanent inventory',async fault=>{
    const f=await bootFixture(),before=f.db.list('pool_slot')
    if(fault==='shared_boot')f.boot.assertPrepared.mockImplementation(()=>{throw new Error('shared boot not prepared')})
    if(fault==='target')f.boot.context.operation_id=uuid(99)
    if(fault==='position'){
      const slot=f.slots[0],file=path.join(f.directory,'slot-'+slot.baseline.baseline_id+'.json'),record=JSON.parse(fs.readFileSync(file,'utf8'))
      record.current.phase='observed';fs.writeFileSync(file,JSON.stringify(record)+'\n')
    }
    expect(()=>f.readBoot()).toThrow();expect(f.db.list('pool_slot')).toEqual(before);expect(f.db.list('pool_lease')).toEqual([])
  })

  it('selects shared physical inventory and account-only resources without creating per-account parents or execution',async()=>{
    const f=await fixture(),before=f.db.list('pool_baseline'),catalog=f.read()
    expect(catalog.baselines).toEqual([]);expect(catalog.controls).toEqual([]);expect(catalog.work_slots).toEqual([])
    expect(catalog.slot_pool).toEqual({slots:f.slots,core_wait_ms:f.p.core_wait_ms})
    expect(catalog.instance_limits.size).toBe(2);expect(catalog.resources.size).toBe(2)
    for(const resource of catalog.resources.values())expect(resource).not.toHaveProperty('parent')
    for(const kind of ['core','pool_lease','domain','commitment'] as const)expect(f.db.list(kind)).toEqual([])
    expect(f.db.list('pool_baseline')).toEqual(before)
  })

  it.each(['controls','work','boot','missing_original','identity','legacy'] as const)('refuses %s instead of falling back to permanent-instance provisioning',async bad=>{
    const f=await fixture(),poolBefore=f.db.list('pool_slot')
    if(bad==='controls')f.objects.max_control_slots=200
    if(bad==='work')f.objects.max_work_slots=200
    if(bad==='missing_original')fs.unlinkSync(f.file)
    if(bad==='identity'){
      const row=f.slots[0];f.db.commit([{kind:'pool_slot',key:row.baseline.baseline_id,before:row,after:{...row,identity:{...row.identity,invocation_id:'b'.repeat(32)}}}])
    }
    if(bad==='legacy')f.db.commit([{kind:'baseline',key:uuid(999),before:null,after:{baseline_id:uuid(999),instance_id:'c'.repeat(64),resources:{memory_bytes:mib,pids:1}}}])
    const before=f.db.list('pool_slot')
    expect(()=>recoverInstalledExecutionPoolCatalog(f.journal,f.db,f.accounts,f.p,f.objects,bad==='boot'?uuid(2):binding.boot_id)).toThrow()
    expect(f.db.list('pool_slot')).toEqual(before);expect(f.db.list('pool_baseline')).toHaveLength(poolBefore.length)
    expect(f.db.list('core')).toEqual([]);expect(f.db.list('pool_lease')).toEqual([])
  })

  it('withholds changed account material while preserving all original instance limits and pool inventory',async()=>{
    const f=await fixture(),original=f.read(),changed=f.accounts[0];changed.data_dir+='/replacement'
    const next=f.read();expect(next.resources.size).toBe(1);expect(next.instance_limits).toEqual(original.instance_limits)
    expect(next.slot_pool).toEqual(original.slot_pool);expect(f.db.list('provision')).toHaveLength(2)
  })
})
