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
import { executionPoolPriorBootExitScope } from './execution-pool-prior-boot-native-exit.js'
import { ExecutionPoolPriorBootSettlementJournal, executionPoolPriorBootSettlementProof,
  executionPoolPriorBootSettlementSource, type ExecutionPoolPriorBootSettlementAttempt } from './execution-pool-prior-boot-settlement-journal.js'
import { readExecutionPoolPriorBootCompletion, readExecutionPoolPriorBootRetainedSettlement } from './execution-pool-prior-boot-completion.js'
import { removeExecutionPriorBootObjects } from './execution-prior-boot-removal.js'
import { executionPoolPriorBootRemovalTargets } from './execution-pool-prior-boot-removal.js'
import { readExecutionPriorBootObjectFacts } from './execution-prior-boot-objects.js'
import { ExecutionPoolPriorBootInstanceRecovery } from './execution-pool-prior-boot-recovery.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import * as nativeExitModule from './execution-pool-prior-boot-native-exit.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import type { LinuxExecutionResourcePoolSlot } from './execution-control-pool-types.js'
import type { ExecutionPoolInstancePriorBootSettlement } from './execution-platform-state-types.js'

const mib=1048576,uuid=(n:number)=>'57000000-0000-4000-8000-'+String(n).padStart(12,'0')
const oldBoot=uuid(1),boot=uuid(2),node='/opt/crabot/node',hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex')
const directories:string[]=[],stores:ExecutionPlatformState[]=[]
afterEach(()=>{vi.restoreAllMocks();for(const s of stores.splice(0))s.close();for(const d of directories.splice(0))fs.rmSync(d,{recursive:true,force:true})})
function fixture(sealed=false,reserved=false,late=false){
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
  const commitment=store.read('commitment',work.commitment_id)!;if(!reserved)initial.commit(commitment)
  const domain=store.read('domain',work.domain_id)!,slot=oldSlots[2]
  if(late)initial.markUnknown(commitment)
  if(!reserved)store.commit([{kind:'domain',key:domain.domain_id,before:domain,after:{...domain,state:late?'unknown':'ready',sandbox_id:late?null:uuid(50)}},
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

function journalFixture(created=false,late=false){
  const f=fixture(false,!created,late),source=structuredClone(f.source),binding=f.proof.binding
  const objects:ExecutionPoolPriorBootSettlementAttempt['origin']['objects']={boot_inventory_sha256:'d'.repeat(64),domains:[],settled:[],
    not_dispatched:source.slots.filter(r=>r.source.domain&&r.source.commitment?.state==='reserved').map(r=>({baseline_id:r.stock.baseline.baseline_id,
      source_boot_id:r.source.slot.identity.boot_id,domain_id:r.source.domain!.domain_id}))}
  if(created){
    const row=source.slots.find(r=>r.source.domain?.state===(late?'unknown':'ready'))!,domain=row.source.domain!,plan_sha256='c'.repeat(64)
    const sandbox=late?uuid(50):domain.sandbox_id!
    const aggregate=row.source.slot.parent.parent.replace(/\.slice$/,'-'+domain.domain_id.replace(/-/g,'')+'.slice')
    const parent=row.source.slot.parent.cgroup_path+'/'+aggregate
    const limits={domain:{parent:aggregate,cgroup_path:parent,memory_bytes:1408*mib,pids:224,nano_cpus:1000000000},
      work:{parent:aggregate.replace(/\.slice$/,'-work.slice'),cgroup_path:parent+'/'+aggregate.replace(/\.slice$/,'-work.slice'),memory_bytes:1280*mib,pids:192,nano_cpus:500000000},
      auxiliary:{parent:aggregate.replace(/\.slice$/,'-auxiliary.slice'),cgroup_path:parent+'/'+aggregate.replace(/\.slice$/,'-auxiliary.slice'),memory_bytes:128*mib,pids:32,nano_cpus:500000000}}
    const identity={domain_id:domain.domain_id,owner:domain.owner,execution_id:domain.execution_id,commitment_id:domain.commitment_id,plan_sha256,
      backend:{boot_id:oldBoot,core_id:binding.core_id,server_pid:100,server_start_ticks:'100'}}
    const facts=['work','auxiliary'].map((role,i)=>{
      const limit=limits[role as 'work'|'auxiliary']
      return readExecutionPriorBootObjectFacts({Id:String(i+1).repeat(64),Image:'sha256:'+String(i+1).repeat(64),
        Config:{User:i?'':source.uid+':'+source.gid,Labels:{'crabot.domain_id':domain.domain_id,'crabot.instance_id':source.instance.instance_id,
          'crabot.runtime_id':domain.owner.runtime_id,'crabot.commitment_id':domain.commitment_id,'crabot.plan_sha256':plan_sha256,
          [i?'opensandbox.io/egress-sidecar-for':'opensandbox.io/id']:sandbox}},
        State:{Running:false,Paused:false,Restarting:false,Dead:false,Pid:0,Status:'exited'},HostConfig:{Privileged:false,CgroupParent:limit.parent,
          Memory:limit.memory_bytes,MemorySwap:limit.memory_bytes,NanoCpus:limit.nano_cpus,PidsLimit:limit.pids,RestartPolicy:{Name:'no',MaximumRetryCount:0}}},String(i+1).repeat(64))
    })
    objects.domains.push({baseline_id:row.stock.baseline.baseline_id,source_boot_id:oldBoot,objects:{boot_inventory_sha256:objects.boot_inventory_sha256,
      domains:[{domain_id:domain.domain_id,plan_sha256,objects_sha256:hash(facts),creation:{version:2,...identity,phase:'dispatching'},
        receipt:{version:1,...identity,state:'created',sandbox_id:sandbox,reason_code:null},limits,objects:facts}]}})
  }
  const native=(s=source,b=binding)=>structuredClone({source_sha256:hash(s),binding:b,slots:s.slots.map(row=>{
    const part=objects.domains.find(p=>p.baseline_id===row.stock.baseline.baseline_id)?.objects.domains[0]
    const scope=executionPoolPriorBootExitScope(row,part?{baseline_id:row.stock.baseline.baseline_id,domain_id:part.domain_id,limits:part.limits}:undefined)
    return {baseline_id:row.stock.baseline.baseline_id,identity:row.stock.identity,host:{source_boot_id:row.source.slot.identity.boot_id,
      boot_id:b.boot_id,absent_cgroups:scope.groups.map(g=>'/sys/fs/cgroup'+g.cgroup_path).sort(),absent_runtime:scope.runtime,
      units:scope.groups.map(g=>({Id:g.unit,LoadState:'not-found',ActiveState:'inactive',FragmentPath:'',ControlGroup:'',InvocationID:'',Job:''})).sort((a,b)=>a.Id.localeCompare(b.Id)),
      mountinfo_sha256:'f'.repeat(64)}}
  })})
  const attempt:ExecutionPoolPriorBootSettlementAttempt={origin:{uid:source.uid,gid:source.gid,operation_id:uuid(70),binding,
    boot_operation_id:uuid(71),instance_operation_id:uuid(72),source,objects,native_exit:native()},
    phase:'removing',targets:executionPoolPriorBootRemovalTargets({source,original:objects,context:{binding,operation_id:uuid(71),source_boot_id:oldBoot}}),final_native_exit:null}
  const open=()=>new ExecutionPoolPriorBootSettlementJournal(f.directory,source.uid,node,f.helper,()=>{})
  const record={version:1 as const,current:attempt,previous:null}
  return {...f,attempt,record,open,native}
}

function recoveryFixture(f=fixture(false,true)){
  const context={binding:f.proof.binding,operation_id:uuid(71),source_boot_id:oldBoot}
  let memory=f.memory(),target={operation_id:uuid(72),phase:'blocked' as const},valid=true
  const config={directory:path.join(f.directory,'pool-recovery'),plans:f.directory,node,helper:f.helper,profile_bytes:f.profileBytes,context,egressImage:'sha256:'+'e'.repeat(64)}
  const native=vi.spyOn(nativeExitModule,'readExecutionPoolPriorBootNativeExit').mockImplementation(async input=>{
    input.assertCurrent()
    const proof={source_sha256:hash(input.source),binding:input.binding,slots:input.source.slots.map(row=>{
      const scope=executionPoolPriorBootExitScope(row)
      return {baseline_id:row.stock.baseline.baseline_id,identity:row.stock.identity,host:{source_boot_id:row.source.slot.identity.boot_id,
        boot_id:input.binding.boot_id,absent_cgroups:scope.groups.map(g=>'/sys/fs/cgroup'+g.cgroup_path).sort(),absent_runtime:scope.runtime,
        units:scope.groups.map(g=>({Id:g.unit,LoadState:'not-found',ActiveState:'inactive',FragmentPath:'',ControlGroup:'',InvocationID:'',Job:''})).sort((a,b)=>a.Id.localeCompare(b.Id)),
        mountinfo_sha256:'f'.repeat(64)}}
    })};input.assertCurrent();return structuredClone(proof)
  })
  const stage=(source:Parameters<typeof executionPoolPriorBootSettlementChanges>[0],proof:ExecutionPoolInstancePriorBootSettlement)=>
    memory.slots.stagePoolPriorBootSettlement(source,memory.domains.stagePoolPriorBootSettlement(source,proof))
  const dependencies:ConstructorParameters<typeof ExecutionPoolPriorBootInstanceRecovery>[1]={store:f.store,native:{inspectProcess:()=>null} as never,
    platform:{containers:vi.fn(async()=>[]),sandboxContainers:vi.fn(async()=>[]),container:vi.fn(async()=>null),removeStoppedContainer:vi.fn(async()=>{})},
    assertOwner:()=>{},resolve:()=>f.plans[0],assertAvailable:()=>{},target:()=>target,
    source:id=>f.inputs.find(r=>r.stock.baseline.baseline_id===id)!.source,observeStock:async s=>s.identity,qualify:vi.fn(async()=>true),
    inventory:()=>{const inventory=Buffer.from(JSON.stringify({version:1,binding:config.context.binding,operation_id:config.context.operation_id,object_ids:[]}))
      return {inventory,inventory_sha256:createHash('sha256').update(inventory).digest('hex')}},
    stage, publishCompleted:(source,proof)=>{
      const ids=new Set(source.slots.flatMap(row=>row.source.lease?[row.source.lease.lease_id]:[]))
      if(memory.ledger.snapshot().leases.some(row=>ids.has(row.lease_id)))stage(source,proof)()
    },complete:vi.fn((source,proof)=>{
      expect(f.store.read('provision',source.instance.instance_id)?.pool_prior_boot_settlement).toEqual(proof)
      expect(memory.ledger.snapshot().leases.some(row=>source.slots.some(s=>s.source.lease?.lease_id===row.lease_id))).toBe(false)
    }),retireOriginal:vi.fn(async(_source,current)=>{current()}),prepare:vi.fn(async uid=>({uid,instance_id:f.plans[0].instance_id,prepared:true})),notifyCapacityChanged:vi.fn()}
  const current=()=>{if(!valid)throw new Error('request expired')},open=()=>new ExecutionPoolPriorBootInstanceRecovery(config,dependencies)
  const saved=()=>new ExecutionPoolPriorBootSettlementJournal(config.directory,f.source.uid,node,f.helper,()=>{}).confirmDurable()!
  return {...f,config,dependencies,native,current,open,saved,stage,get memory(){return memory},
    expire:()=>{valid=false},reload:()=>{memory=f.memory()},nextBoot:()=>{
      config.context={...config.context,binding:{...config.context.binding,boot_id:uuid(80)},operation_id:uuid(81),source_boot_id:boot}
      target={operation_id:uuid(82),phase:'blocked'}
      f.stock.forEach((s,i)=>{const before=structuredClone(s);s.identity={boot_id:uuid(80),cgroup_inode:String(800+i),invocation_id:String(80+i).padStart(32,'0')}
        f.store.commit([{kind:'pool_slot',key:s.baseline.baseline_id,before,after:s}])})
      memory=f.memory()
    }}
}

describe.skipIf(!process.getuid)('pool recovery owner with real SQL, journal, backend lifecycle and memory publication; Native/provenance explicitly injected',()=>{
  it('retires only the captured original after confirmed SQL and memory return, before publishing facilities ready',async()=>{
    const f=recoveryFixture(),brother=f.store.list('commitment').filter(c=>c.owner.instance_id!==f.source.instance.instance_id)
    const retireOriginal=vi.fn(async(source:typeof f.source,current:()=>void)=>{
      current();expect(source).toEqual(f.source)
      expect(f.saved().current.phase).toBe('committed')
      expect(f.store.read('provision',source.instance.instance_id)?.pool_prior_boot_settlement).toBeTruthy()
      expect(f.store.list('commitment').filter(c=>c.owner.instance_id===source.instance.instance_id)).toEqual([])
      expect(f.memory.ledger.snapshot().leases.some(l=>source.slots.some(r=>r.source.lease?.lease_id===l.lease_id))).toBe(false)
      for(const row of source.slots)if(row.source.domain)expect(f.store.read('domain',row.source.domain.domain_id)).toEqual({...row.source.domain,state:'stopped',stop_requested:true})
    })
    f.dependencies.prepare.mockImplementationOnce(async uid=>{
      expect(retireOriginal).toHaveBeenCalledOnce();return {uid,instance_id:f.source.instance.instance_id,prepared:true}
    })
    await expect(new ExecutionPoolPriorBootInstanceRecovery(f.config,{...f.dependencies,retireOriginal}).recover(f.source.uid,f.current)).resolves.toMatchObject({settled:true,prepared:true})
    expect(retireOriginal).toHaveBeenCalledOnce();expect(f.store.list('commitment')).toEqual(brother)
  })

  it('keeps confirmed credit returned when original retirement is pending and continues the same proof without redoing settlement',async()=>{
    const f=recoveryFixture(),retireOriginal=vi.fn(async(_source:typeof f.source,current:()=>void)=>{current();throw new Error('original retirement pending')})
    vi.spyOn(console,'error').mockImplementation(()=>{})
    const recovery=new ExecutionPoolPriorBootInstanceRecovery(f.config,{...f.dependencies,retireOriginal})
    await expect(recovery.recover(f.source.uid,f.current)).resolves.toMatchObject({settled:true,prepared:false})
    expect(f.saved().current.phase).toBe('committed');expect(f.dependencies.prepare).not.toHaveBeenCalled()
    const state=f.store.list('commitment'),proof=f.store.read('provision',f.source.instance.instance_id)!.pool_prior_boot_settlement
    retireOriginal.mockImplementation(async(_source,current)=>{current()})
    await expect(recovery.recover(f.source.uid,f.current)).resolves.toMatchObject({settled:true,prepared:true})
    expect(retireOriginal.mock.calls.map(([source])=>source)).toEqual([f.source,f.source])
    expect(f.store.list('commitment')).toEqual(state)
    expect(f.store.read('provision',f.source.instance.instance_id)!.pool_prior_boot_settlement).toEqual(proof)
  })

  it('stops facilities publication after authority expires during original retirement, retaining confirmed accounting',async()=>{
    const f=recoveryFixture(),retireOriginal=vi.fn(async(_source:typeof f.source,current:()=>void)=>{f.expire();current()})
    vi.spyOn(console,'error').mockImplementation(()=>{})
    await expect(new ExecutionPoolPriorBootInstanceRecovery(f.config,{...f.dependencies,retireOriginal}).recover(f.source.uid,f.current)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(retireOriginal).toHaveBeenCalledOnce();expect(f.dependencies.prepare).not.toHaveBeenCalled()
    expect(f.saved().current.phase).toBe('committed')
    expect(f.store.list('commitment').some(c=>c.owner.instance_id===f.source.instance.instance_id)).toBe(false)
  })

  it.each([0,1])('persists the existing intermediate target stage before verifying %s remaining originals, using the real journal',async present=>{
    const f=journalFixture(true),attempt=f.attempt,part=attempt.origin.objects.domains[0].objects,domain=part.domains[0]
    const facts=structuredClone(domain.objects),source=attempt.origin.source
    for(const slot of source.slots)if(slot.source.domain?.domain_id===domain.domain_id)slot.source.domain={...slot.source.domain,state:'unknown',stop_requested:true}
    domain.deletion_source={version:1,domain_id:domain.domain_id,owner:domain.creation.owner,execution_id:domain.creation.execution_id,
      commitment_id:domain.creation.commitment_id,plan_sha256:domain.plan_sha256,backend:domain.creation.backend,sandbox_id:domain.receipt.sandbox_id,
      create_receipt_sha256:createHash('sha256').update(JSON.stringify(domain.receipt)+'\n').digest('hex'),
      objects:facts.map(({state:_,...identity})=>identity)}
    domain.objects=facts.slice(0,present);domain.objects_sha256=hash(domain.objects)
    attempt.origin.native_exit=f.native(source)
    const journal=f.open();journal.write(f.record)
    const held=f.store.list('commitment'),remaining=new Map(domain.objects.map(object=>[object.id,object])),states:string[][]=[]
    const removeStoppedContainer=vi.fn(async(id:string)=>{remaining.delete(id)})
    const result=await removeExecutionPriorBootObjects({scope:{instance_id:source.instance.instance_id,uid:source.uid,gid:source.gid,source_boot_id:oldBoot,core_id:attempt.origin.binding.core_id},
      original:part,targets:attempt.targets,assertCurrent:()=>{},platform:{
        containers:async()=>[...remaining.keys()].map(Id=>({Id})),sandboxContainers:async()=>[...remaining.keys()].map(Id=>({Id})),
        container:async id=>{const o=remaining.get(id);return o?{Id:o.id,Image:o.image,Config:{User:o.user,Labels:o.labels},State:o.state,HostConfig:o.host}:null},removeStoppedContainer},
      persist:targets=>{
        const current=journal.confirmDurable()!;journal.write({...current,current:{...current.current,targets:structuredClone([...targets])}})
        states.push(targets.map(target=>target.state));return true
      }})
    expect(result.map(target=>target.state)).toEqual(['absent','absent'])
    expect(states).toEqual([['dispatching','pending'],['absent','pending'],['absent','dispatching'],['absent','absent']])
    expect(journal.confirmDurable()!.current.targets).toEqual(result)
    expect(removeStoppedContainer).toHaveBeenCalledTimes(present)
    expect(f.store.list('commitment')).toEqual(held)
  })

  it('retains the live historical-node verifier while cloning only recovery data',async()=>{
    const f=recoveryFixture(),historicalNode=vi.fn(()=>node)
    const recovery=new ExecutionPoolPriorBootInstanceRecovery({...f.config,historicalNode},f.dependencies)
    const result=await recovery.recover(f.source.uid,f.current)
    expect(result.settled).toBe(true)
    expect(historicalNode).toHaveBeenCalled()
    expect(f.dependencies.complete).toHaveBeenCalledOnce()
  })
  it('settles the complete original graph once, preserving sibling rows, fixed B and new physical stock',async()=>{
    const f=recoveryFixture(),sibling=f.store.list('pool_lease').filter(row=>row.uid!==f.source.uid),stock=f.store.list('pool_slot'),before=f.memory.ledger.used()
    const result=await f.open().recover(f.source.uid,f.current)
    expect(result).toEqual({uid:f.source.uid,instance_id:f.source.instance.instance_id,settled:true,prepared:true})
    expect(f.saved().current.phase).toBe('committed');expect(f.store.list('pool_lease')).toEqual(sibling);expect(f.store.list('pool_slot')).toEqual(stock)
    expect(f.memory.ledger.used().memory_bytes).toBe(before.memory_bytes-896*mib-2*1408*mib)
    const used=f.memory.ledger.used(),commit=vi.spyOn(f.store,'commitAndConfirm')
    await expect(f.open().recover(f.source.uid,f.current)).resolves.toEqual(result)
    expect(f.memory.ledger.used()).toEqual(used);expect(commit).not.toHaveBeenCalled();expect(f.dependencies.platform.removeStoppedContainer).not.toHaveBeenCalled()
  })
  it.each(['native','source','request','material','after_native_material','qualification'] as const)('retains the original graph on %s failure before dispatch',async fault=>{
    const f=recoveryFixture(),leases=f.store.list('pool_lease'),C=f.store.list('commitment'),used=f.memory.ledger.used()
    if(fault==='native')f.native.mockRejectedValueOnce(new Error('native unknown'))
    if(fault==='source')f.native.mockImplementationOnce(async()=>{const row=f.store.read('core',f.source.slots[0].stock.baseline.baseline_id)!
      f.store.commit([{kind:'core',key:row.baseline_id,before:row,after:{...row,phase:'starting'}}]);throw new Error('changed source')})
    if(fault==='request')f.native.mockImplementationOnce(async()=>{f.expire();throw new Error('expired')})
    if(fault==='material')fs.writeFileSync(path.join(f.directory,'creation-'+f.source.slots[1].source.domain!.domain_id+'.json'),'unexpected',{mode:0o600})
    if(fault==='after_native_material'){
      const observe=f.native.getMockImplementation()!
      f.native.mockImplementationOnce(async input=>{const result=await observe(input)
        fs.writeFileSync(path.join(f.directory,'creation-'+f.source.slots[1].source.domain!.domain_id+'.json'),'unexpected',{mode:0o600});return result})
    }
    if(fault==='qualification')vi.mocked(f.dependencies.qualify).mockResolvedValueOnce(false)
    await expect(f.open().recover(f.source.uid,f.current)).rejects.toThrow()
    expect(f.store.list('pool_lease')).toEqual(leases);expect(f.store.list('commitment')).toEqual(C);expect(f.memory.ledger.used()).toEqual(used)
    expect(f.dependencies.platform.removeStoppedContainer).not.toHaveBeenCalled();expect(fs.existsSync(f.config.directory)).toBe(false)
  })
  it('reopens the original removing intent without replacing its operation or repeating business',async()=>{
    const f=recoveryFixture(),observe=f.native.getMockImplementation()!;let calls=0
    f.native.mockImplementation(async input=>{if(++calls===2)throw new Error('Root interrupted after intent');return observe(input)})
    await expect(f.open().recover(f.source.uid,f.current)).rejects.toThrow('OUTCOME_UNKNOWN')
    const original=f.saved().current.origin;expect(f.saved().current.phase).toBe('removing')
    f.native.mockImplementation(observe)
    await expect(f.open().recover(f.source.uid,f.current)).resolves.toMatchObject({settled:true})
    expect(f.saved().current.origin).toEqual(original)
  })
  it('continues that original intent after a second actual stock generation, preserving original ownership',async()=>{
    const f=recoveryFixture(),observe=f.native.getMockImplementation()!;let calls=0
    f.native.mockImplementation(async input=>{if(++calls===2)throw new Error('Root interrupted');return observe(input)})
    await expect(f.open().recover(f.source.uid,f.current)).rejects.toThrow('OUTCOME_UNKNOWN')
    const original=f.saved().current.origin;f.nextBoot();f.native.mockImplementation(observe)
    await expect(f.open().recover(f.source.uid,f.current)).resolves.toMatchObject({settled:true})
    expect(f.saved().current.origin).toEqual(original);expect(f.saved().current.continuation?.stocks.every(s=>s.identity.boot_id===uuid(80))).toBe(true)
    expect(f.store.read('provision',f.source.instance.instance_id)?.pool_prior_boot_settlement?.binding.boot_id).toBe(uuid(80))
  })
  it('does not replay a committing operation whose SQL result is absent',async()=>{
    const f=recoveryFixture(),commit=vi.spyOn(f.store,'commitAndConfirm').mockImplementation(()=>{throw new Error('commit outcome unknown')})
    await expect(f.open().recover(f.source.uid,f.current)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.saved().current.phase).toBe('committing');const leases=f.store.list('pool_lease'),used=f.memory.ledger.used()
    await expect(f.open().recover(f.source.uid,f.current)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(commit).toHaveBeenCalledTimes(1);expect(f.store.list('pool_lease')).toEqual(leases);expect(f.memory.ledger.used()).toEqual(used)
  })
  it.each(['same_Root','new_Root'] as const)('confirms SQL then finishes only old publication under %s without another transaction',async which=>{
    const f=recoveryFixture(),commit=vi.spyOn(f.store,'commitAndConfirm'),original=f.dependencies.stage
    f.dependencies.stage=(source,proof)=>{original(source,proof);return()=>{throw new Error('Root interrupted before publication')}}
    await expect(f.open().recover(f.source.uid,f.current)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.saved().current.phase).toBe('committing');expect(f.store.list('pool_lease').some(r=>r.uid===f.source.uid)).toBe(false)
    if(which==='new_Root')f.reload();f.dependencies.stage=original
    await expect(f.open().recover(f.source.uid,f.current)).resolves.toMatchObject({settled:true})
    expect(commit).toHaveBeenCalledTimes(1);expect(f.saved().current.phase).toBe('committed')
  })
  it('rechecks the same settlement once a request expires after credit but before facility preparation',async()=>{
    const f=recoveryFixture(),commit=vi.spyOn(f.store,'commitAndConfirm')
    const siblings=f.store.list('pool_lease').filter(row=>row.uid!==f.source.uid)
    const otherWork=f.store.list('commitment').filter(row=>row.owner.instance_id!==f.source.instance.instance_id)
    const before=f.memory.ledger.used(),log=vi.spyOn(console,'error').mockImplementation(()=>{})
    let expired=false
    vi.mocked(f.dependencies.notifyCapacityChanged).mockImplementationOnce(()=>{expired=true})
    await expect(f.open().recover(f.source.uid,()=>{
      if(expired)throw new ExecutionControlError('STALE_INSTANCE')
    })).rejects.toThrow('STALE_INSTANCE')
    expect(log).toHaveBeenCalledWith(expect.stringContaining('stage=publish_memory code=STALE_INSTANCE'))
    expect(f.dependencies.retireOriginal).not.toHaveBeenCalled()
    expect(f.dependencies.prepare).not.toHaveBeenCalled()
    const original=f.saved().current,used=f.memory.ledger.used()
    expect(original.phase).toBe('committed')
    expect(used.memory_bytes).toBeLessThan(before.memory_bytes)
    expect(f.store.list('pool_lease')).toEqual(siblings)
    expect(f.store.list('commitment')).toEqual(otherWork)

    await expect(f.open().recover(f.source.uid,f.current)).resolves.toMatchObject({settled:true,prepared:true})
    expect(commit).toHaveBeenCalledOnce()
    expect(f.dependencies.complete).toHaveBeenCalledOnce()
    expect(f.dependencies.prepare).toHaveBeenCalledOnce()
    expect(f.saved().current).toEqual(original)
    expect(f.memory.ledger.used()).toEqual(used)
    expect(f.store.list('pool_lease')).toEqual(siblings)
    expect(f.store.list('commitment')).toEqual(otherWork)
  })
  it('settles a disabled account but does not turn a failed preparation into new business permission',async()=>{
    const f=recoveryFixture();f.plans[0].account.enabled=false
    vi.mocked(f.dependencies.prepare).mockRejectedValueOnce(new Error('account disabled'))
    await expect(f.open().recover(f.source.uid,f.current)).resolves.toMatchObject({settled:true,prepared:false})
    expect(f.store.list('pool_lease').some(row=>row.uid===f.source.uid)).toBe(false);expect(f.plans[0].account.enabled).toBe(false)
  })
})

describe.skipIf(!process.getuid)('bounded real private pool recovery journal; source and Native evidence explicitly injected',()=>{
  it('persists each exact stopped-object dispatch and absence, never skipping or reversing a delete',()=>{
    const f=journalFixture(true);expect(f.attempt.targets).toHaveLength(2);f.open().write(f.record)
    const skip=structuredClone(f.record);skip.current.targets[0].state='absent'
    expect(()=>f.open().write(skip)).toThrow('OUTCOME_UNKNOWN')
    for(let i=0;i<2;i++){
      f.attempt.targets[i].state='dispatching';f.open().write(f.record);expect(f.open().confirmDurable()).toEqual(f.record)
      const ready=structuredClone(f.record);ready.current.phase='ready';ready.current.final_native_exit=f.native()
      expect(()=>f.open().write(ready)).toThrow('OUTCOME_UNKNOWN')
      f.attempt.targets[i].state='absent';f.open().write(f.record)
      const reverse=structuredClone(f.record);reverse.current.targets[i].state='dispatching'
      expect(()=>f.open().write(reverse)).toThrow('OUTCOME_UNKNOWN')
    }
    f.attempt.phase='ready';f.attempt.final_native_exit=f.native();f.open().write(f.record)
    expect(executionPoolPriorBootSettlementProof(f.open().read()!.current).objects_exit_sha256).toBe(hash({objects:f.attempt.origin.objects,targets:f.attempt.targets}))
  })
  it('persists immutable old ownership, reopens, and binds exact final source and Native hashes',()=>{
    const f=journalFixture(),sql=fs.readFileSync(path.join(f.directory,'execution-state.sqlite'))
    f.open().write(f.record);expect(f.open().read()).toEqual(f.record)
    expect(()=>executionPoolPriorBootSettlementProof(f.attempt)).toThrow('OUTCOME_UNKNOWN')
    f.attempt.final_native_exit=f.native();f.attempt.phase='ready';f.open().write(f.record)
    const proof=executionPoolPriorBootSettlementProof(f.attempt)
    expect(proof.source_sha256).toBe(hash(f.source));expect(proof.native_exit_sha256).toBe(hash(f.attempt.final_native_exit))
    f.attempt.phase='committing';f.open().write(f.record);f.attempt.phase='committed';f.open().write(f.record)
    expect(f.open().read()!.current.phase).toBe('committed');expect(fs.readFileSync(path.join(f.directory,'execution-state.sqlite'))).toEqual(sql)
  })
  it('continues after another boot with actual new stock while retaining original source and its Native proof',()=>{
    const f=journalFixture();f.open().write(f.record)
    f.attempt.final_native_exit=f.native();f.attempt.phase='ready';f.open().write(f.record)
    const original=structuredClone(f.attempt.origin),stocks=f.source.slots.map((r,i)=>({...r.stock,
      identity:{boot_id:uuid(80),cgroup_inode:String(800+i),invocation_id:String(80+i).padStart(32,'0')}}))
    f.attempt.continuation={binding:{...f.proof.binding,boot_id:uuid(80)},boot_operation_id:uuid(81),instance_operation_id:uuid(82),stocks}
    f.attempt.phase='removing';f.attempt.final_native_exit=null;f.open().write(f.record)
    const effective=executionPoolPriorBootSettlementSource(f.attempt)
    f.store.commit(stocks.map(after=>({kind:'pool_slot',key:after.baseline.baseline_id,before:f.store.read('pool_slot',after.baseline.baseline_id),after})))
    const actual=readExecutionPoolInstancePriorBootSource(f.store,f.plans[0],uuid(80),f.source.slots.map((row,i)=>({...row,stock:stocks[i]})),node,f.helper)
    expect(hash(effective)).toBe(hash(actual))
    expect(effective.slots.map(r=>r.stock)).toEqual(stocks);expect(effective.slots.map(r=>r.source)).toEqual(f.source.slots.map(r=>r.source))
    f.attempt.final_native_exit=f.native(effective,f.attempt.continuation.binding);f.attempt.phase='ready';f.open().write(f.record)
    const proof=executionPoolPriorBootSettlementProof(f.attempt)
    expect(proof.source_sha256).toBe(hash(effective));expect(proof.source_sha256).not.toBe(hash(f.source))
    expect(proof.intent_sha256).toBe(hash({origin:original,continuation:f.attempt.continuation}))
    expect(f.open().read()!.current.origin).toEqual(original)
  })
  it.each(['source','binding','missing_stock','reordered_stock','old_native','wrong_native_identity','wrong_native_paths','wrong_inventory','extra_object_field',
    'missing_domain','duplicate_domain','foreign_domain','skipped_phase','origin_replaced','unexpected_previous','bad_uid'] as const)('rejects %s and keeps the original durable intent',fault=>{
    const f=journalFixture();f.open().write(f.record);const next=structuredClone(f.record)
    if(fault==='source')next.current.origin.source.slots[0].source.lease!.gid++
    if(fault==='binding')next.current.origin.binding.core_id='e'.repeat(64)
    if(['missing_stock','reordered_stock'].includes(fault)){
      next.current.continuation={binding:{...f.proof.binding,boot_id:uuid(80)},boot_operation_id:uuid(81),instance_operation_id:uuid(82),
        stocks:f.source.slots.map((r,i)=>({...r.stock,identity:{...r.stock.identity,boot_id:uuid(80),cgroup_inode:String(800+i)}}))}
      if(fault==='missing_stock')next.current.continuation.stocks.pop();else next.current.continuation.stocks.reverse()
    }
    if(['old_native','wrong_native_identity','wrong_native_paths'].includes(fault)){
      next.current.phase='ready';next.current.final_native_exit=f.native()
      if(fault==='old_native')next.current.final_native_exit.binding.boot_id=oldBoot
      if(fault==='wrong_native_identity')next.current.final_native_exit.slots[0].identity.cgroup_inode='8888'
      if(fault==='wrong_native_paths')next.current.final_native_exit.slots[0].host.absent_cgroups.push('/sys/fs/cgroup/foreign.slice')
    }
    if(fault==='wrong_inventory')next.current.origin.objects.boot_inventory_sha256='invalid'
    if(fault==='extra_object_field')Object.assign(next.current.origin.objects.not_dispatched[0],{container_id:'e'.repeat(64)})
    if(fault==='missing_domain')next.current.origin.objects.not_dispatched.pop()
    if(fault==='duplicate_domain')next.current.origin.objects.not_dispatched.push(structuredClone(next.current.origin.objects.not_dispatched[0]))
    if(fault==='foreign_domain')next.current.origin.objects.not_dispatched[0].domain_id=uuid(99)
    if(fault==='skipped_phase'){next.current.phase='committing';next.current.final_native_exit=f.native()}
    if(fault==='origin_replaced')next.current.origin.operation_id=uuid(99)
    if(fault==='unexpected_previous')next.previous=structuredClone(next.current) as never
    if(fault==='bad_uid')next.current.origin.uid++
    expect(()=>f.open().write(next)).toThrow('OUTCOME_UNKNOWN');expect(f.open().read()).toEqual(f.record)
  })
  it('rejects a new boot after commit dispatch, reopening only the existing transaction outcome',()=>{
    const f=journalFixture();f.open().write(f.record);f.attempt.phase='ready';f.attempt.final_native_exit=f.native();f.open().write(f.record)
    f.attempt.phase='committing';f.open().write(f.record)
    const before=structuredClone(f.record);f.attempt.continuation={binding:{...f.proof.binding,boot_id:uuid(80)},boot_operation_id:uuid(81),
      instance_operation_id:uuid(82),stocks:f.source.slots.map(r=>({...r.stock,identity:{...r.stock.identity,boot_id:uuid(80)}}))}
    f.attempt.phase='removing';f.attempt.final_native_exit=null
    expect(()=>f.open().write(f.record)).toThrow('OUTCOME_UNKNOWN');expect(f.open().read()).toEqual(before)
  })
  it('recovers only its fixed safe scratch and confirms the durable original record',()=>{
    const f=journalFixture();f.open().write(f.record)
    fs.writeFileSync(path.join(f.directory,'u'+f.source.uid+'.json.tmp'),'unfinished',{mode:0o600})
    expect(f.open().confirmDurable()).toEqual(f.record)
    expect(fs.existsSync(path.join(f.directory,'u'+f.source.uid+'.json.tmp'))).toBe(false)
  })
  it.each(['symlink','hardlink','public','oversized','revoked'] as const)('rejects private-file ownership failure: %s',fault=>{
    const f=journalFixture();f.open().write(f.record);const file=path.join(f.directory,'u'+f.source.uid+'.json')
    if(fault==='symlink'){fs.renameSync(file,file+'.original');fs.symlinkSync(file+'.original',file)}
    if(fault==='hardlink')fs.linkSync(file,file+'.other')
    if(fault==='public')fs.chmodSync(file,0o644)
    if(fault==='oversized')fs.appendFileSync(file,' '.repeat(1048576))
    expect(()=>fault==='revoked'?new ExecutionPoolPriorBootSettlementJournal(f.directory,f.source.uid,node,f.helper,()=>{throw new Error('revoked')}):f.open()).toThrow()
  })
})

describe.skipIf(!process.getuid)('original pool settlement completion after exact SQL, never a new tenant launcher',()=>{
  it('reopens the exact late creation after commit without rewriting the stopped domain or charging twice',async()=>{
    const f=journalFixture(true,true),d=recoveryFixture(f),journal=f.open()
    journal.write(f.record)
    for(const target of f.attempt.targets){
      target.state='dispatching';journal.write(f.record)
      target.state='absent';journal.write(f.record)
    }
    f.attempt.phase='ready';f.attempt.final_native_exit=f.native();journal.write(f.record)
    const proof=executionPoolPriorBootSettlementProof(f.attempt)
    f.attempt.phase='committing';journal.write(f.record)
    f.store.commitAndConfirm(executionPoolPriorBootSettlementChanges(f.source,proof))
    f.attempt.phase='committed';journal.write(f.record)
    const original=f.attempt.origin.objects.domains[0].objects.domains[0]
    const commit=vi.spyOn(f.store,'commitAndConfirm'),retireOriginal=vi.fn(async()=>{})
    const recovery=new ExecutionPoolPriorBootInstanceRecovery({...d.config,directory:f.directory},{
      ...d.dependencies,retireOriginal,
    })
    await expect(recovery.recover(f.source.uid,d.current)).resolves.toMatchObject({settled:true,prepared:true})
    expect(retireOriginal).toHaveBeenCalledWith(f.source,expect.any(Function),[original.receipt])
    expect(f.store.read('domain',original.domain_id)).toMatchObject({state:'stopped',stop_requested:true,sandbox_id:null})
    expect(commit).not.toHaveBeenCalled();expect(d.dependencies.platform.removeStoppedContainer).not.toHaveBeenCalled()
  })

  function completed(){
    const f=journalFixture();f.open().write(f.record);f.attempt.phase='ready';f.attempt.final_native_exit=f.native();f.open().write(f.record)
    const proof=executionPoolPriorBootSettlementProof(f.attempt);f.attempt.phase='committing';f.open().write(f.record)
    f.store.commitAndConfirm(executionPoolPriorBootSettlementChanges(f.source,proof))
    const read=()=>readExecutionPoolPriorBootCompletion(f.store,f.source.uid,f.source.instance.instance_id,f.open(),f.source.provision.profile_sha256)
    return {...f,proof,read}
  }
  function consumeMetadata(f:ReturnType<typeof completed>){
    const {domains}=f.memory()
    for(const row of f.source.slots)if(row.source.domain)domains.consumeStoppedDomain(f.store.read('domain',row.source.domain.domain_id)!)
  }
  it.each(['committing','committed'] as const)('retains the exact %s receipt after legitimate metadata consumption',phase=>{
    const f=completed();f.attempt.phase=phase;f.open().write(f.record)
    consumeMetadata(f)
    expect(f.source.slots.filter(row=>row.source.domain).every(row=>f.store.read('domain',row.source.domain!.domain_id)===null)).toBe(true)
    const before=f.memory().ledger.snapshot(),bytes=fs.readFileSync(path.join(f.directory,'execution-state.sqlite'))
    expect(f.read()).toEqual({attempt:f.attempt,proof:f.proof,source:f.source})
    for(const row of f.source.slots)expect(readExecutionPoolPriorBootRetainedSettlement(f.store,{source:row.source},f.open(),
      {...f.proof.binding,boot_id:uuid(90)},f.source.provision.profile_sha256)).toBe(hash(f.proof))
    expect(f.memory().ledger.snapshot()).toEqual(before)
    expect(fs.readFileSync(path.join(f.directory,'execution-state.sqlite'))).toEqual(bytes)
  })
  it('confirms an original committing transaction without writing it again',()=>{
    const f=completed(),bytes=fs.readFileSync(path.join(f.directory,'execution-state.sqlite'))
    expect(f.read()).toEqual({attempt:f.attempt,proof:f.proof,source:f.source})
    expect(fs.readFileSync(path.join(f.directory,'execution-state.sqlite'))).toEqual(bytes)
  })
  it.each([false,true])('retains the exact original completed settlement across profile rebinds with forged first reference=%s',forged=>{
    const f=completed(),id=f.source.instance.instance_id,original=f.store.read('provision',id)!
    let row={...original,profile_sha256:'d'.repeat(64),prepared_profile_sha256:forged?'e'.repeat(64):original.profile_sha256}
    f.store.commit([{kind:'provision',key:id,before:original,after:row}])
    const read=()=>readExecutionPoolPriorBootCompletion(f.store,f.source.uid,id,f.open(),row.profile_sha256)
    if(forged){expect(read).toThrow('OUTCOME_UNKNOWN');return}
    expect(read()?.proof).toEqual(f.proof)
    const next={...row,profile_sha256:'f'.repeat(64)};f.store.commit([{kind:'provision',key:id,before:row,after:next}]);row=next
    expect(read()?.proof).toEqual(f.proof)
    expect(f.store.read('provision',id)!.prepared_profile_sha256).toBe(original.profile_sha256)
  })
  it('qualifies the held original only from the same saved intent, exact SQL receipt and full original outcome',()=>{
    const f=completed(),retained={source:f.source.slots[0].source},binding={...f.proof.binding,boot_id:uuid(90)}
    expect(readExecutionPoolPriorBootRetainedSettlement(f.store,retained,f.open(),binding,f.source.provision.profile_sha256)).toBe(hash(f.proof))
    const foreign=structuredClone(retained);foreign.source.lease!.lease_id=uuid(91)
    expect(readExecutionPoolPriorBootRetainedSettlement(f.store,foreign,f.open(),binding,f.source.provision.profile_sha256)).toBeNull()
    expect(()=>readExecutionPoolPriorBootRetainedSettlement(f.store,retained,f.open(),{...binding,core_id:'e'.repeat(64)},f.source.provision.profile_sha256)).toThrow('OUTCOME_UNKNOWN')
  })
  it.each([false,true])('accepts fixed positions now reused by a different UID after metadata consumed=%s, preserving all new ownership',consumed=>{
    const f=completed();if(consumed)consumeMetadata(f)
    const m=f.memory(),next=f.plans[2],stock=f.source.slots[0].stock
    const reserved=m.ledger.reserveControlSlot(stock.baseline.baseline_id,{uid:next.account.uid,gid:next.account.gid,boot_id:boot,
      instance_id:next.instance_id,binding_sha256:executionAccountBinding(next.account),startup_id:uuid(88)})
    if(reserved.status!=='reserved')throw new Error('new tenant fixture capacity')
    const lease=m.ledger.commitControlSlot(reserved.lease),newCore=f.store.read('core',stock.baseline.baseline_id),bytes=fs.readFileSync(path.join(f.directory,'execution-state.sqlite'))
    expect(f.read()?.proof).toEqual(f.proof);expect(f.store.read('core',stock.baseline.baseline_id)).toEqual(newCore)
    expect(f.store.read('pool_lease',lease.lease_id)).toEqual(lease);expect(fs.readFileSync(path.join(f.directory,'execution-state.sqlite'))).toEqual(bytes)
  })
  it.each([false,true].flatMap(consumed=>['missing_intent','changed_receipt','old_lease','old_C','old_work','live_domain','changed_domain','old_launch','missing_core','wrong_uid','wrong_profile'].map(fault=>({consumed,fault}))))(
    'rejects incomplete or unrelated confirmation: $fault after metadata consumed=$consumed',({consumed,fault})=>{
      const f=completed(),old=f.source.slots.find(r=>r.source.lease?.kind==='work')!,control=f.source.slots[0].source
      if(consumed)consumeMetadata(f)
      if(fault==='missing_intent')fs.unlinkSync(path.join(f.directory,'u'+f.source.uid+'.json'))
      if(fault==='changed_receipt'){const before=f.store.read('provision',f.source.instance.instance_id)!;f.store.commit([{kind:'provision',key:before.instance_id,before,
        after:{...before,pool_prior_boot_settlement:{...f.proof,intent_sha256:'e'.repeat(64)}}}])}
      if(fault==='old_lease')f.store.commit([{kind:'pool_lease',key:old.source.lease!.lease_id,before:null,after:old.source.lease}])
      if(fault==='old_C')f.store.commit([{kind:'commitment',key:old.source.commitment!.commitment_id,before:null,after:old.source.commitment}])
      if(fault==='old_work'){
        const lease=old.source.lease!;if(lease.kind!=='work')throw new Error('fixture role')
        f.store.commit([{kind:'work_slot',key:lease.baseline_id,before:null,after:{baseline_id:lease.baseline_id,instance_id:f.source.instance.instance_id,parent:old.source.slot.parent,
          identity:old.source.slot.identity,lease:{lease_id:lease.lease_id,domain_id:lease.domain_id,owner:lease.owner,execution_id:lease.execution_id,commitment_id:lease.commitment_id,
            resources:old.source.slot.baseline.commitment_resources,state:'unknown',resource_floor:null}}}])
      }
      if(fault==='live_domain'||fault==='changed_domain'){
        const original=old.source.domain!,before=f.store.read('domain',original.domain_id),stopped={...original,state:'stopped' as const,stop_requested:true}
        f.store.commit([{kind:'domain',key:original.domain_id,before,after:fault==='live_domain'?{...stopped,state:'ready'}:{...stopped,execution_id:'changed'}}])
      }
      if(fault==='old_launch'){
        const lease=control.lease!;if(lease.kind!=='control')throw new Error('fixture role')
        const parent={...control.slot.parent,memory_bytes:control.slot.parent.memory_bytes+control.slot.baseline.commitment_resources.memory_bytes,
          pids:control.slot.parent.pids+control.slot.baseline.commitment_resources.pids}
        f.store.commit([{kind:'core',key:control.slot.baseline.baseline_id,before:f.store.read('core',control.slot.baseline.baseline_id),after:{...control.core!,phase:'starting',
          launch:{startup_id:lease.startup_id,unit:'crabot-core-'+lease.startup_id.replace(/-/g,'')+'.service',parent,parent_identity:control.slot.identity,
            limits:{memory_bytes:parent.memory_bytes,pids:parent.pids,nano_cpus:parent.nano_cpus}}}}])
      }
      if(fault==='missing_core')f.store.commit([{kind:'core',key:control.slot.baseline.baseline_id,before:f.store.read('core',control.slot.baseline.baseline_id),after:null}])
      const bytes=fs.readFileSync(path.join(f.directory,'execution-state.sqlite'))
      expect(()=>readExecutionPoolPriorBootCompletion(f.store,f.source.uid+(fault==='wrong_uid'?1:0),f.source.instance.instance_id,f.open(),
        fault==='wrong_profile'?'e'.repeat(64):f.source.provision.profile_sha256)).toThrow('OUTCOME_UNKNOWN')
      expect(fs.readFileSync(path.join(f.directory,'execution-state.sqlite'))).toEqual(bytes)
    })
})

describe.skipIf(!process.getuid)('exact prior-boot pool accounting, actual SQLite, exit evidence explicitly injected',()=>{
  it('retires old cache after a confirmed transaction and publication, including a fresh Root with no old cache',()=>{
    const f=fixture(),m=f.memory(),id=f.source.slots.find(r=>r.source.work_slot)!.stock.baseline.baseline_id
    expect(()=>m.slots.retireCompletedPoolSettlement(f.source,f.proof)).toThrow('OUTCOME_UNKNOWN')
    const publish=m.domains.stagePoolPriorBootSettlement(f.source,f.proof)
    f.store.commitAndConfirm(executionPoolPriorBootSettlementChanges(f.source,f.proof))
    expect(()=>m.slots.retireCompletedPoolSettlement(f.source,f.proof)).toThrow('OUTCOME_UNKNOWN')
    publish();expect(m.slots.availablePoolSlots().some(s=>s.baseline.baseline_id===id)).toBe(false)
    const before=m.ledger.used(),commit=vi.spyOn(f.store,'commit')
    m.slots.retireCompletedPoolSettlement(f.source,f.proof);m.slots.retireCompletedPoolSettlement(f.source,f.proof)
    expect(m.slots.availablePoolSlots().some(s=>s.baseline.baseline_id===id)).toBe(true)
    f.memory().slots.retireCompletedPoolSettlement(f.source,f.proof)
    expect(m.ledger.used()).toEqual(before);expect(commit).not.toHaveBeenCalled()
  })
  it('keeps a newly claimed current-boot work cache when the original completion arrives late',()=>{
    const f=fixture(),m=f.memory(),id=f.source.slots.find(r=>r.source.work_slot)!.stock.baseline.baseline_id
    const publish=m.slots.stagePoolPriorBootSettlement(f.source,m.domains.stagePoolPriorBootSettlement(f.source,f.proof))
    f.store.commitAndConfirm(executionPoolPriorBootSettlementChanges(f.source,f.proof));publish()
    const plan=f.plans[2],reserved=m.ledger.reserveWorkSlot(id,{uid:plan.account.uid,gid:plan.account.gid,boot_id:boot,binding_sha256:executionAccountBinding(plan.account),
      owner:{instance_id:plan.instance_id,runtime_id:'new-tenant'},execution_id:'new-git',domain_id:uuid(98)})
    if(reserved.status!=='reserved')throw new Error('fixture capacity')
    m.ledger.commit(reserved.commitment);const domain=f.store.read('domain',reserved.lease.domain_id)!,claim=m.slots.claim(domain,id)
    const used=m.ledger.used();m.slots.retireCompletedPoolSettlement(f.source,f.proof)
    expect(m.slots.lookup(domain)).toEqual(claim);expect(m.ledger.used()).toEqual(used)
    expect(f.store.read('pool_lease',reserved.lease.lease_id)).toEqual(reserved.lease)
  })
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
