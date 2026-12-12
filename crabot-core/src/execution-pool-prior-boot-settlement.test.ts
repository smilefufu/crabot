import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionPlatformState } from './execution-platform-state.js'
import { SqliteExecutionResourceLedger } from './sqlite-execution-resource-ledger.js'
import { SqliteExecutionDomainRegistry } from './sqlite-execution-domain-registry.js'
import { LinuxExecutionSlots } from './execution-linux-slots.js'
import { stageExecutionControlPoolCore } from './execution-control-pool-core-state.js'
import { stageExecutionWorkPoolDomain } from './execution-work-pool-domain-state.js'
import { installedExecutionPoolAccountPlan, isOriginalExecutionPoolAccount } from './execution-installed-pool-accounts.js'
import { executionAccountBinding } from './execution-account-binding.js'
import { readExecutionPoolBootSource } from './execution-pool-boot-source.js'
import { readExecutionPoolInstancePriorBootSource } from './execution-pool-prior-boot-source.js'
import { executionPoolPriorBootSettlementChanges } from './execution-pool-prior-boot-settlement-state.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import type { LinuxExecutionResourcePoolSlot } from './execution-control-pool-types.js'
import type { ExecutionPoolInstancePriorBootSettlement } from './execution-platform-state-types.js'

const mib=1048576,uuid=(n:number)=>'57000000-0000-4000-8000-'+String(n).padStart(12,'0')
const oldBoot=uuid(1),boot=uuid(2),node='/opt/crabot/node',hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex')
const directories:string[]=[],stores:ExecutionPlatformState[]=[]
afterEach(()=>{vi.restoreAllMocks();for(const s of stores.splice(0))s.close();for(const d of directories.splice(0))fs.rmSync(d,{recursive:true,force:true})})
function fixture(sealed=false){
  const directory=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'crabot-pool-settlement-')));directories.push(directory);fs.chmodSync(directory,0o700)
  const profile={work_parent:{memory_bytes:8192*mib,pids:2048,nano_cpus:1000000000},core_budget:{memory_bytes:1024*mib,pids:256,nano_cpus:1000000000}} as LinuxExecutionInstalledProfile
  const plans=['first','second','next'].map((user,i)=>installedExecutionPoolAccountPlan({uid:62001+i,gid:62001+i,user,home:'/home/'+user,
    data_dir:'/home/'+user+'/.crabot/data-'+(100+i*100),port_offset:100+i*100,enabled:true,autostart:false},profile))
  const oldSlots:LinuxExecutionResourcePoolSlot[]=Array.from({length:5},(_,i)=>{
    const kind=i<2?'control':'work',slot_id=i<2?i+1:i-1,parent='crabot-execution-'+(i<2?'cslot':'wslot')+slot_id+'.slice'
    return {baseline:{baseline_id:uuid(10+i),pool_id:uuid(i<2?3:4),slot_id,kind,
      resources:{memory_bytes:(i<2?128:32)*mib,pids:i<2?4:2},commitment_resources:{memory_bytes:(i<2?896:1408)*mib,pids:i<2?252:224}},
      parent:{parent,cgroup_path:'/crabot.slice/crabot-execution.slice/'+parent,memory_bytes:(i<2?128:32)*mib,pids:i<2?4:2,nano_cpus:1000000000},
      identity:{boot_id:oldBoot,cgroup_inode:String(100+i),invocation_id:String(i+1).padStart(32,'0')}}
  })
  const policy={database_bytes:1048576,journal_bytes:2097152,record_bytes:32768,records:150,transaction_bytes:262144,transaction_records:64,cache_bytes:65536,busy_ms:20}
  ExecutionPlatformState.initialize(directory,policy,[...plans.flatMap((p,i)=>[
    {kind:'instance' as const,key:p.instance_id,before:null,after:{instance_id:p.instance_id,limit:p.limit}},
    {kind:'provision' as const,key:p.instance_id,before:null,after:{version:1 as const,operation_id:uuid(20+i),uid:p.account.uid,instance_id:p.instance_id,
      binding_sha256:executionAccountBinding(p.account),profile_sha256:p.profile_sha256,phase:'prepared' as const}}]),
    ...oldSlots.flatMap(s=>[{kind:'pool_baseline' as const,key:s.baseline.baseline_id,before:null,after:s.baseline},
      {kind:'pool_slot' as const,key:s.baseline.baseline_id,before:null,after:s}])],()=>{})
  const store=new ExecutionPlatformState(directory,policy,()=>{});stores.push(store)
  const limits=new Map(plans.map(p=>[p.instance_id,p.limit])),capacity={memory_bytes:12288*mib,pids:4096}
  const createLedger=(stock:LinuxExecutionResourcePoolSlot[])=>new SqliteExecutionResourceLedger(store,capacity,limits,[],stock.map(s=>s.baseline),
    (before,after)=>stageExecutionControlPoolCore(store,stock.find(s=>s.baseline.baseline_id===(after||before)!.baseline_id)!,node,before,after),
    (before,after,c)=>stageExecutionWorkPoolDomain(store,stock.find(s=>s.baseline.baseline_id===(after||before)!.baseline_id)!,before,after,c))
  const initial=createLedger(oldSlots)
  const claim=(index:number,who:number,work=false)=>{
    const p=plans[who],b=oldSlots[index].baseline,binding={uid:p.account.uid,gid:p.account.gid,boot_id:oldBoot,binding_sha256:executionAccountBinding(p.account)}
    if(!work){const r=initial.reserveControlSlot(b.baseline_id,{...binding,instance_id:p.instance_id,startup_id:uuid(30+index)})
      if(r.status!=='reserved')throw new Error('control fixture capacity');return initial.commitControlSlot(r.lease)}
    const r=initial.reserveWorkSlot(b.baseline_id,{...binding,owner:{instance_id:p.instance_id,runtime_id:'original-'+who},domain_id:uuid(40+index),execution_id:'git-'+index})
    if(r.status!=='reserved')throw new Error('work fixture capacity');return r.lease
  }
  claim(0,0);claim(1,1);claim(2,0,true);claim(3,0,true);claim(4,1,true)
  const work=initial.snapshot().leases.find(r=>r.baseline_id===oldSlots[2].baseline.baseline_id)!
  if(work.kind!=='work')throw new Error('work fixture role')
  const commitment=store.read('commitment',work.commitment_id)!;initial.commit(commitment)
  const domain=store.read('domain',work.domain_id)!,slot=oldSlots[2]
  store.commit([{kind:'domain',key:domain.domain_id,before:domain,after:{...domain,state:'ready',sandbox_id:uuid(50)}},
    {kind:'work_slot',key:work.baseline_id,before:null,after:{baseline_id:work.baseline_id,instance_id:work.owner.instance_id,parent:slot.parent,identity:slot.identity,
      lease:{lease_id:work.lease_id,domain_id:work.domain_id,owner:work.owner,execution_id:work.execution_id,commitment_id:work.commitment_id,
        resources:slot.baseline.commitment_resources,state:'assigned',resource_floor:null}}}])
  if(sealed){
    const before=store.read('work_slot',work.baseline_id)!,prior=store.read('domain',work.domain_id)!
    store.commit([{kind:'domain',key:prior.domain_id,before:prior,after:{...prior,state:'stopped',stop_requested:true}},
      {kind:'work_slot',key:work.baseline_id,before,after:{...before,lease:{...before.lease!,state:'sealed',resource_floor:{baseline_id:before.baseline_id,
        lease_id:before.lease!.lease_id,identity:before.identity,limit:slot.baseline.resources,memory_current_bytes:0}}}}])
    // Explicit original trusted-exit seam: C was already returned, old metadata is still retained.
    initial.releaseWorkSlot(work,'stopped')
  }
  const helper={parent:{parent:'crabot-execution-helpers.slice',cgroup_path:'/crabot.slice/crabot-execution.slice/crabot-execution-helpers.slice',memory_bytes:128*mib,pids:32,nano_cpus:1000000000},
    budget:{memory_bytes:64*mib,pids:8,nano_cpus:500000000,timeout_ms:5000},slots_max_bytes:32768}
  const originals=oldSlots.map(s=>readExecutionPoolBootSource(store,s,node,helper))
  const stock=oldSlots.map((s,i)=>({...s,identity:{boot_id:boot,cgroup_inode:String(200+i),invocation_id:String(i+6).padStart(32,'0')}}))
  // Native/provenance seam only: this component tests exact SQL and accounting, not real stock recreation or backend exit.
  store.commit(stock.map((after,i)=>({kind:'pool_slot',key:after.baseline.baseline_id,before:oldSlots[i],after})))
  const inputs=[0,2,3].map(i=>({stock:stock[i],source:originals[i]}))
  const capture=()=>readExecutionPoolInstancePriorBootSource(store,plans[0],boot,inputs,node,helper)
  const source=capture()
  const profileBytes=Buffer.from(JSON.stringify(profile)+'\n')
  const proof:ExecutionPoolInstancePriorBootSettlement={version:1,operation_id:uuid(60),binding:{core_id:'a'.repeat(64),profile_sha256:createHash('sha256').update(profileBytes).digest('hex'),boot_id:boot},
    boot_operation_id:uuid(61),source_sha256:hash(source),intent_sha256:'b'.repeat(64),native_exit_sha256:'c'.repeat(64),objects_exit_sha256:'d'.repeat(64)}
  const memory=()=>{
    const ledger=createLedger(stock),domains=new SqliteExecutionDomainRegistry(store,ledger)
    const slots=new LinuxExecutionSlots(directory,ledger,[],32768,store,boot,undefined,stock.filter(s=>s.baseline.kind==='work'),id=>originals.find(s=>s.slot.baseline.baseline_id===id)!)
    return {ledger,domains,slots}
  }
  return {directory,store,policy,plans,stock,inputs,source,proof,capture,memory,helper,profileBytes}
}

describe.skipIf(!process.getuid)('exact prior-boot pool accounting, actual SQLite, exit evidence explicitly injected',()=>{
  it('reads only the target original graph without fabricating permanent geometry or changing SQL',()=>{
    const f=fixture(),bytes=fs.readFileSync(path.join(f.directory,'execution-state.sqlite'))
    expect(f.capture()).toEqual(f.source);expect(f.source.slots).toHaveLength(3)
    expect(f.source.slots.map(s=>s.source.slot.identity.boot_id)).toEqual([oldBoot,oldBoot,oldBoot])
    expect(f.source.slots.every(s=>s.stock.identity.boot_id===boot)).toBe(true)
    expect(f.store.list('baseline')).toEqual([]);expect(f.store.list('control_slot')).toEqual([])
    expect(fs.readFileSync(path.join(f.directory,'execution-state.sqlite'))).toEqual(bytes)
  })
  it('allows the administrator to read original debt of a disabled account without re-enabling business',()=>{
    const f=fixture();f.plans[0].account.enabled=false
    const before=f.store.list('pool_lease')
    expect(f.capture()).toEqual(f.source)
    expect(f.store.list('pool_lease')).toEqual(before);expect(f.plans[0].account.enabled).toBe(false)
  })
  it.each(['missing_control','missing_work','duplicate','foreign','same_boot','changed_stock','changed_lease','orphan_C','orphan_domain'] as const)(
    'rejects an incomplete or replaced original graph: %s',fault=>{
      const f=fixture()
      if(fault==='missing_control')f.inputs.shift()
      if(fault==='missing_work')f.inputs.pop()
      if(fault==='duplicate')f.inputs.push(structuredClone(f.inputs[0]))
      if(fault==='foreign')f.inputs[0].source.lease!.uid=f.plans[1].account.uid
      if(fault==='same_boot')f.inputs[0].source.slot.identity.boot_id=boot
      if(fault==='changed_stock')f.inputs[0].stock.identity.cgroup_inode='999'
      if(fault==='changed_lease'){const row=f.store.read('pool_lease',f.inputs[0].source.lease!.lease_id)!;f.store.commit([{kind:'pool_lease',key:row.lease_id,before:row,after:{...row,binding_sha256:'f'.repeat(64)}}])}
      if(fault==='orphan_C'){const row=f.store.list('commitment')[0];f.store.commit([{kind:'commitment',key:uuid(90),before:null,after:{...row,commitment_id:uuid(90),owner:{instance_id:f.plans[0].instance_id,runtime_id:'orphan'},execution_id:'orphan'}}])}
      if(fault==='orphan_domain'){const row=f.store.list('domain')[0];f.store.commit([{kind:'domain',key:uuid(91),before:null,after:{...row,domain_id:uuid(91),owner:{instance_id:f.plans[0].instance_id,runtime_id:'orphan'},execution_id:'orphan'}}])}
      const bytes=fs.readFileSync(path.join(f.directory,'execution-state.sqlite')),leases=f.store.list('pool_lease')
      expect(()=>f.capture()).toThrow('OUTCOME_UNKNOWN');expect(f.store.list('pool_lease')).toEqual(leases)
      expect(fs.readFileSync(path.join(f.directory,'execution-state.sqlite'))).toEqual(bytes)
    })
  it('settles control and work together, preserving fixed B/current stock and every sibling row',()=>{
    const f=fixture(),changes=executionPoolPriorBootSettlementChanges(f.source,f.proof)
    const siblings=f.store.list('pool_lease').filter(r=>r.uid===f.plans[1].account.uid),baselines=f.store.list('pool_baseline'),stock=f.store.list('pool_slot')
    f.store.validateChanges(changes);f.store.commitAndConfirm(changes)
    expect(f.store.list('pool_lease')).toEqual(siblings);expect(f.store.list('commitment')).toHaveLength(1)
    expect(f.store.list('pool_baseline')).toEqual(baselines);expect(f.store.list('pool_slot')).toEqual(stock)
    expect(f.store.read('work_slot',f.inputs[1].stock.baseline.baseline_id)).toBeNull()
    expect(f.store.list('domain').filter(r=>r.owner.instance_id===f.plans[0].instance_id).every(r=>r.state==='stopped'&&r.stop_requested)).toBe(true)
    expect(f.store.read('core',f.inputs[0].stock.baseline.baseline_id)).toMatchObject({phase:'idle',launch:null,birth:null})
    expect(f.store.read('provision',f.plans[0].instance_id)).toEqual({...f.source.provision,pool_prior_boot_settlement:f.proof})
    expect(isOriginalExecutionPoolAccount(f.plans[0],f.store.read('provision',f.plans[0].instance_id))).toBe(true)
    expect(()=>f.store.validateChanges(changes)).toThrow();expect(f.store.persistenceBlocked).toBe(false)
  })
  it('keeps sealed file bytes and parsed account-profile hashes separate, with the formal trailing newline',()=>{
    const f=fixture()
    expect(f.profileBytes.at(-1)).toBe(10)
    expect(f.proof.binding.profile_sha256).toBe(createHash('sha256').update(f.profileBytes).digest('hex'))
    expect(f.source.provision.profile_sha256).not.toBe(f.proof.binding.profile_sha256)
    f.store.commitAndConfirm(executionPoolPriorBootSettlementChanges(f.source,f.proof))
    expect(f.store.read('provision',f.plans[0].instance_id)?.pool_prior_boot_settlement).toEqual(f.proof)
  })
  it.each(['starting','running','stopping'] as const)('retains the original %s Core in the source and idles it in the same transaction',phase=>{
    const f=fixture(),original=f.inputs[0].source,lease=original.lease!
    if(lease.kind!=='control')throw new Error('fixture role')
    const parent={...original.slot.parent,memory_bytes:1024*mib,pids:256},limits={memory_bytes:parent.memory_bytes,pids:parent.pids,nano_cpus:parent.nano_cpus}
    const unit='crabot-core-'+lease.startup_id.replace(/-/g,'')+'.service'
    const core={...original.core!,phase,launch:{startup_id:lease.startup_id,unit,parent,parent_identity:original.slot.identity,limits},
      birth:phase==='starting'?null:{instance_id:lease.instance_id,uid:lease.uid,startup_id:lease.startup_id,unit,
        cgroup_path:parent.cgroup_path+'/'+unit,identity:{...original.slot.identity,cgroup_inode:'500'},limits,
        controller:{pid:1729,parent:1,owner:String(lease.uid),executable:node,started:oldBoot+'\n:700'}}}
    f.store.commit([{kind:'core',key:core.baseline_id,before:original.core,after:core}]);original.core=core
    const source=f.capture(),proof={...f.proof,source_sha256:hash(source)}
    expect(source.slots[0].source.core).toEqual(core)
    f.store.commitAndConfirm(executionPoolPriorBootSettlementChanges(source,proof))
    expect(f.store.read('core',core.baseline_id)).toEqual({...core,phase:'idle',launch:null,birth:null})
    expect(source.slots[0].source.core).toEqual(core)
  })
  it('does not include a malformed sibling Core in this target settlement or change its rows',()=>{
    const f=fixture(),before=f.store.read('core',f.stock[1].baseline.baseline_id)!,after={...before,phase:'running' as const}
    f.store.commit([{kind:'core',key:before.baseline_id,before,after}])
    const source=f.capture();expect(source).toEqual(f.source)
    f.store.commitAndConfirm(executionPoolPriorBootSettlementChanges(source,f.proof))
    expect(f.store.read('core',before.baseline_id)).toEqual(after)
  })
  it('preserves an exact retired control helper belonging to a previous different renter',()=>{
    const f=fixture(),original=f.inputs[0].source,lease=original.lease!
    if(lease.kind!=='control')throw new Error('fixture role')
    const operation_id=uuid(92),unit='crabot-resource-'+operation_id.replace(/-/g,'')+'.service'
    const dispatch={version:1 as const,request:{version:1 as const,operation_id,kind:'park_control' as const,slot:original.slot,
      lease:{...lease,lease_id:uuid(93),instance_id:f.plans[1].instance_id,uid:f.plans[1].account.uid,gid:f.plans[1].account.gid,
        binding_sha256:executionAccountBinding(f.plans[1].account),startup_id:uuid(94),state:'unknown' as const},
      helper:{...f.helper.budget,unit,cgroup_path:f.helper.parent.cgroup_path+'/'+unit}},phase:'retired' as const,
      helper_invocation_id:null,helper_exit:null,observed_result:null}
    f.store.commit([{kind:'pool_control_dispatch',key:original.slot.baseline.baseline_id,before:null,after:dispatch}]);original.control_dispatch=dispatch
    const source=f.capture();f.store.commitAndConfirm(executionPoolPriorBootSettlementChanges(source,{...f.proof,source_sha256:hash(source)}))
    expect(f.store.read('pool_control_dispatch',original.slot.baseline.baseline_id)).toEqual(dispatch)
  })
  it.each(['source','operation','binding','native','objects','extra'] as const)('rejects an unbound %s proof before mutation',fault=>{
    const f=fixture(),bytes=fs.readFileSync(path.join(f.directory,'execution-state.sqlite'))
    if(fault==='source')f.proof.source_sha256='0'.repeat(64)
    if(fault==='operation')f.proof.operation_id=f.proof.boot_operation_id
    if(fault==='binding')f.proof.binding.profile_sha256='invalid'
    if(fault==='native')f.proof.native_exit_sha256=''
    if(fault==='objects')f.proof.objects_exit_sha256=''
    if(fault==='extra')Object.assign(f.proof,{inferred_exit:true})
    expect(()=>executionPoolPriorBootSettlementChanges(f.source,f.proof)).toThrow('OUTCOME_UNKNOWN')
    expect(fs.readFileSync(path.join(f.directory,'execution-state.sqlite'))).toEqual(bytes)
  })
  it('keeps all C and leases when any captured row changes before commit',()=>{
    const f=fixture(),changes=executionPoolPriorBootSettlementChanges(f.source,f.proof),row=f.store.read('pool_lease',f.inputs[2].source.lease!.lease_id)!
    f.store.commit([{kind:'pool_lease',key:row.lease_id,before:row,after:{...row,gid:62010}}])
    const held=f.store.list('pool_lease'),C=f.store.list('commitment')
    expect(()=>f.store.validateChanges(changes)).toThrow();expect(f.store.list('pool_lease')).toEqual(held);expect(f.store.list('commitment')).toEqual(C)
    expect(f.store.read('provision',f.plans[0].instance_id)).toEqual(f.source.provision)
  })
  it.each([false,true])('publishes only the exact confirmed SQL once, lost acknowledgment=%s',lost=>{
    const f=fixture(),m=f.memory(),before=m.ledger.used(),original=m.ledger.snapshot(),sibling=f.plans[1].instance_id,siblingUsed=m.ledger.used(sibling)
    const publish=m.slots.stagePoolPriorBootSettlement(f.source,m.domains.stagePoolPriorBootSettlement(f.source,f.proof))
    expect(()=>publish()).toThrow();expect(m.ledger.snapshot()).toEqual(original)
    expect(m.slots.availablePoolSlots()).toHaveLength(0)
    const native=(f.store as any).db,transaction=native.transaction.bind(native)
    const writes=vi.spyOn(native,'transaction')
    if(lost)writes.mockImplementation(((callback:()=>void)=>{const run=transaction(callback);return {immediate:()=>{run.immediate();throw new Error('controlled commit acknowledgment loss')}}}) as any)
    f.store.commitAndConfirm(executionPoolPriorBootSettlementChanges(f.source,f.proof));expect(writes).toHaveBeenCalledOnce()
    writes.mockRestore();const commit=vi.spyOn(f.store,'commit'),confirm=vi.spyOn(f.store,'commitAndConfirm')
    publish()
    expect(m.ledger.used(f.plans[0].instance_id)).toEqual({memory_bytes:0,pids:0});expect(m.ledger.used(sibling)).toEqual(siblingUsed)
    expect(m.ledger.used().memory_bytes).toBe(before.memory_bytes-(896+1408*2)*mib)
    expect(m.ledger.used().pids).toBe(before.pids-252-224*2)
    expect(m.slots.availablePoolSlots()).toHaveLength(2)
    expect(commit).not.toHaveBeenCalled();expect(confirm).not.toHaveBeenCalled()
    expect(()=>publish()).toThrow();expect(f.store.persistenceBlocked).toBe(false)
    const result=m.ledger.reserveWorkSlot(f.stock[2].baseline.baseline_id,{uid:f.plans[2].account.uid,gid:f.plans[2].account.gid,boot_id:boot,
      binding_sha256:executionAccountBinding(f.plans[2].account),owner:{instance_id:f.plans[2].instance_id,runtime_id:'next'},domain_id:uuid(80),execution_id:'next-git'})
    expect(result.status).toBe('reserved')
    const next=m.ledger.snapshot();expect(()=>publish()).toThrow();expect(m.ledger.snapshot()).toEqual(next)
  })
  it('can publish still-charged memory after the exact SQL completion without another SQL write',()=>{
    const f=fixture(),m=f.memory();f.store.commitAndConfirm(executionPoolPriorBootSettlementChanges(f.source,f.proof))
    const publish=m.slots.stagePoolPriorBootSettlement(f.source,m.domains.stagePoolPriorBootSettlement(f.source,f.proof)),commit=vi.spyOn(f.store,'commit')
    publish();expect(m.ledger.used(f.plans[0].instance_id)).toEqual({memory_bytes:0,pids:0});expect(commit).not.toHaveBeenCalled()
  })
  it('retires already-settled sealed metadata without crediting its C a second time',()=>{
    const f=fixture(true),m=f.memory(),old=f.source.slots.find(r=>r.source.work_slot?.lease?.state==='sealed')!
    expect(old.source.lease).toBeNull();expect(old.source.commitment).toBeNull()
    const before=m.ledger.used(),publish=m.slots.stagePoolPriorBootSettlement(f.source,m.domains.stagePoolPriorBootSettlement(f.source,f.proof))
    f.store.commitAndConfirm(executionPoolPriorBootSettlementChanges(f.source,f.proof));publish()
    expect(m.ledger.used().memory_bytes).toBe(before.memory_bytes-(896+1408)*mib)
    expect(m.slots.availablePoolSlots()).toHaveLength(2);expect(f.store.read('work_slot',old.stock.baseline.baseline_id)).toBeNull()
    expect(()=>publish()).toThrow()
  })
  it.each(['domain','lease','cache'] as const)('does not partly publish if the captured %s projection changes',fault=>{
    const f=fixture(),m=f.memory(),publish=m.slots.stagePoolPriorBootSettlement(f.source,m.domains.stagePoolPriorBootSettlement(f.source,f.proof))
    if(fault==='domain'){
      const original=f.source.slots.find(r=>r.source.domain)!.source.domain!
      const records=(m.domains as any).records as Map<string,typeof original>
      records.set(original.domain_id,{...records.get(original.domain_id)!,stop_requested:true})
    }
    if(fault==='lease'){
      const original=f.source.slots[0].source.lease!,leases=(m.ledger as any).leases as Map<string,typeof original>
      leases.set(original.lease_id,{...leases.get(original.lease_id)!,gid:62010})
    }
    if(fault==='cache'){
      const original=f.source.slots.find(r=>r.source.work_slot)!.source.work_slot!
      const persisted=(m.slots as any).persisted as Map<string,typeof original>
      persisted.set(original.baseline_id,{...original,lease:null})
    }
    const before=m.ledger.snapshot(),domains=m.domains.snapshot()
    f.store.commitAndConfirm(executionPoolPriorBootSettlementChanges(f.source,f.proof))
    expect(()=>publish()).toThrow();expect(m.ledger.snapshot()).toEqual(before);expect(m.domains.snapshot()).toEqual(domains)
  })
  it('does not infer completion from deleted leases and C without the same receipt and domain changes',()=>{
    const f=fixture(),m=f.memory(),publish=m.slots.stagePoolPriorBootSettlement(f.source,m.domains.stagePoolPriorBootSettlement(f.source,f.proof))
    const changes=executionPoolPriorBootSettlementChanges(f.source,f.proof).filter(r=>r.kind==='pool_lease'||r.kind==='commitment')
    f.store.commitAndConfirm(changes);const before=m.ledger.snapshot()
    expect(()=>publish()).toThrow();expect(m.ledger.snapshot()).toEqual(before)
  })
})
