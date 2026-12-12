import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ExecutionPlatformState } from './execution-platform-state.js'
import { SqliteExecutionResourceLedger } from './sqlite-execution-resource-ledger.js'
import { stageExecutionControlPoolCore } from './execution-control-pool-core-state.js'
import { stageExecutionWorkPoolDomain } from './execution-work-pool-domain-state.js'
import { readExecutionPoolBootSource } from './execution-pool-boot-source.js'
import { ExecutionPoolBootSlotJournal, recoverExecutionPoolBootSlot } from './execution-pool-boot-slot.js'
import { readExecutionPoolBootInventory } from './execution-pool-boot-inventory.js'
import { executionPoolBootExitScope } from './execution-pool-boot-native-exit.js'
import { createHash } from 'node:crypto'
import { vi } from 'vitest'
import type { LinuxExecutionResourcePoolSlot, LinuxExecutionControlPoolRecord } from './execution-control-pool-types.js'
import type { LinuxExecutionResourceSlot, LinuxExecutionResourceOperationRecord } from './execution-opensandbox-types.js'
import type { ExecutionWorkPoolLease } from './execution-resource-types.js'

const mib=1048576,uuid=(n:number)=>'58000000-0000-4000-8000-'+String(n).padStart(12,'0')
const directories:string[]=[],stores:ExecutionPlatformState[]=[]
afterEach(()=>{vi.restoreAllMocks();for(const store of stores.splice(0))store.close();for(const directory of directories.splice(0))fs.rmSync(directory,{recursive:true,force:true})})
function fixture(){
  const directory=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'crabot-pool-boot-source-')));directories.push(directory);fs.chmodSync(directory,0o700)
  const slots:LinuxExecutionResourcePoolSlot[]=['control','work','work'].map((kind,i)=>{
    const parent='crabot-execution-'+(kind==='control'?'cslot1':'wslot'+i)+'.slice'
    return {baseline:{baseline_id:uuid(10+i),pool_id:uuid(kind==='control'?3:4),slot_id:kind==='control'?1:i,kind:kind as 'control'|'work',
      resources:{memory_bytes:(kind==='control'?128:32)*mib,pids:kind==='control'?4:2},
      commitment_resources:{memory_bytes:(kind==='control'?896:1408)*mib,pids:kind==='control'?252:224}},
      parent:{parent,cgroup_path:'/crabot.slice/crabot-execution.slice/'+parent,memory_bytes:(kind==='control'?128:32)*mib,pids:kind==='control'?4:2,nano_cpus:1000000000},
      identity:{boot_id:uuid(1),cgroup_inode:String(i+10),invocation_id:String(i+1).padStart(32,'0')}}
  })
  const limits=new Map(['a','b'].map(id=>[id.repeat(64),{memory_bytes:4096*mib,pids:1024}]))
  const policy={database_bytes:1048576,journal_bytes:2097152,record_bytes:32768,records:100,transaction_bytes:262144,transaction_records:40,cache_bytes:65536,busy_ms:20}
  ExecutionPlatformState.initialize(directory,policy,[...[...limits].map(([instance_id,limit])=>({kind:'instance' as const,key:instance_id,before:null,after:{instance_id,limit}})),
    ...slots.flatMap(slot=>[{kind:'pool_baseline' as const,key:slot.baseline.baseline_id,before:null,after:slot.baseline},
      {kind:'pool_slot' as const,key:slot.baseline.baseline_id,before:null,after:slot}])],()=>{})
  const store=new ExecutionPlatformState(directory,policy,()=>{});stores.push(store)
  const ledger=new SqliteExecutionResourceLedger(store,{memory_bytes:8192*mib,pids:2048},limits,[],slots.map(s=>s.baseline),
    (before,after)=>stageExecutionControlPoolCore(store,slots[0],'/opt/crabot/node',before,after),
    (before,after,commitment)=>stageExecutionWorkPoolDomain(store,slots.find(s=>s.baseline.baseline_id===(after||before)!.baseline_id)!,before,after,commitment))
  const helper={parent:{parent:'crabot-execution-helpers.slice',cgroup_path:'/crabot.slice/crabot-execution.slice/crabot-execution-helpers.slice',memory_bytes:128*mib,pids:32,nano_cpus:1000000000},
    budget:{memory_bytes:64*mib,pids:8,nano_cpus:500000000,timeout_ms:5000},slots_max_bytes:32768}
  const control=(id='a')=>{
    const reserved=ledger.reserveControlSlot(slots[0].baseline.baseline_id,{instance_id:id.repeat(64),uid:id==='a'?62001:62002,gid:62001,
      boot_id:uuid(1),binding_sha256:id.repeat(64),startup_id:uuid(id==='a'?20:21)})
    if(reserved.status!=='reserved')throw new Error('control reservation');return ledger.commitControlSlot(reserved.lease)
  }
  const work=(index=1,revision=0)=>{
    const reserved=ledger.reserveWorkSlot(slots[index].baseline.baseline_id,{owner:{instance_id:(revision?'b':'a').repeat(64),runtime_id:'original-core'},execution_id:'work-'+index+'-'+revision,
      uid:revision?62002:62001,gid:62001,boot_id:uuid(1),binding_sha256:(revision?'b':'a').repeat(64),domain_id:uuid(30+index+revision*10)})
    if(reserved.status!=='reserved')throw new Error('work reservation');return reserved
  }
  const claim=(lease:ExecutionWorkPoolLease):LinuxExecutionResourceSlot=>{
    const slot=slots.find(s=>s.baseline.baseline_id===lease.baseline_id)!
    const row:LinuxExecutionResourceSlot={baseline_id:lease.baseline_id,instance_id:lease.owner.instance_id,parent:slot.parent,identity:slot.identity,
      lease:{lease_id:lease.lease_id,domain_id:lease.domain_id,owner:lease.owner,execution_id:lease.execution_id,commitment_id:lease.commitment_id,
        resources:slot.baseline.commitment_resources,state:'assigned',resource_floor:null}}
    store.commit([{kind:'work_slot',key:lease.baseline_id,before:null,after:row}]);return row
  }
  const operation=(operation_id:string)=>{const unit='crabot-resource-'+operation_id.replace(/-/g,'')+'.service';return {...helper.budget,unit,cgroup_path:helper.parent.cgroup_path+'/'+unit}}
  const read=(i=0)=>readExecutionPoolBootSource(store,slots[i],'/opt/crabot/node',helper)
  return {store,ledger,slots,helper,control,work,claim,operation,read}
}

function bootFixture(index=0){
  const f=fixture(),predecessor=structuredClone(f.slots[index])
  const state=directories.at(-1)!,file=path.join(state,'slot-'+predecessor.baseline.baseline_id+'.json')
  const context={operation_id:uuid(80),binding:{core_id:'c'.repeat(64),profile_sha256:'d'.repeat(64),boot_id:uuid(2)},source_boot_id:uuid(1)}
  const planned={baseline:predecessor.baseline,parent:predecessor.parent},owner=vi.fn()
  const first={version:1 as const,operation_id:uuid(90),binding:{...context.binding,boot_id:uuid(1)},phase:'prepared' as const,
    slots:f.slots.map(slot=>({slot:{baseline:slot.baseline,parent:slot.parent},phase:'observed' as const,identity:slot.identity}))}
  const preparation={read:vi.fn(()=>structuredClone(first))},initial=createHash('sha256').update(JSON.stringify(first)).digest('hex'),node='/opt/crabot/node'
  const journal=()=>new ExecutionPoolBootSlotJournal(file,planned,context,initial,node,f.helper,owner)
  const effects=new Map<string,any>(),identity={boot_id:uuid(2),cgroup_inode:'900',invocation_id:'b'.repeat(32)}
  const driver={exit:vi.fn(async(source:any)=>{
    expect(journal().read()?.current.phase).toBe('captured')
    const scopes=executionPoolBootExitScope(source)
    return {source_sha256:createHash('sha256').update(JSON.stringify(source)).digest('hex'),source_boot_id:source.slot.identity.boot_id,boot_id:context.binding.boot_id,
      absent_cgroups:scopes.groups.map(row=>'/sys/fs/cgroup'+row.cgroup_path).sort(),absent_runtime:scopes.runtime,
      units:scopes.groups.map(row=>({Id:row.unit,LoadState:'not-found',ActiveState:'inactive',FragmentPath:'',ControlGroup:'',InvocationID:'',Job:''})).sort((a,b)=>a.Id.localeCompare(b.Id)),mountinfo_sha256:'f'.repeat(64)}
  }),assertFresh:vi.fn(async()=>{}),create:vi.fn(async(operation:string)=>{
    expect(journal().read()?.current.phase).toBe('dispatching');effects.set(operation,identity);return identity
  }),observe:vi.fn(async(operation:string)=>effects.get(operation)??null)}
  const run=(source=f.read(index),j=journal())=>recoverExecutionPoolBootSlot(j,f.store,source,predecessor,driver,owner)
  return {...f,file,context,planned,initial,node,owner,journal,driver,effects,identity,run,first,preparation}
}

describe.skipIf(!process.getuid)('durable per-position pool boot operations with real SQL and Native seams',()=>{
  it('archives Host exit before helper retirement and creates once while old control C stays charged',async()=>{
    const f=bootFixture(),lease=f.control(),operation_id=uuid(50)
    const original={version:1 as const,request:{version:1 as const,operation_id,kind:'activate_control' as const,slot:f.slots[0],lease,helper:f.operation(operation_id)},
      phase:'dispatching' as const,helper_invocation_id:null,helper_exit:null,observed_result:null}
    f.store.commit([{kind:'pool_control_dispatch',key:lease.baseline_id,before:null,after:original}])
    const before=f.ledger.snapshot(),create=f.driver.create.getMockImplementation()!
    f.driver.create.mockImplementation(async op=>{
      const record=f.journal().read()!;expect(record.current.host_exit).not.toBeNull();expect(record.retained?.source.control_dispatch).toEqual(original)
      expect(f.store.read('pool_control_dispatch',lease.baseline_id)).toBeNull();return create(op)
    })
    expect(await f.run()).toEqual({...f.slots[0],identity:f.identity})
    const record=f.journal().read()!;expect(record.current.phase).toBe('applied');expect(record.retained?.source.lease).toEqual(lease)
    expect(f.store.read('pool_slot',lease.baseline_id)?.identity).toEqual(f.identity)
    expect(f.store.read('core',lease.baseline_id)).toEqual(record.current.source.core);expect(f.ledger.snapshot()).toEqual(before)
    expect(f.driver.create).toHaveBeenCalledOnce();expect(fs.statSync(f.file).mode&0o777).toBe(0o600)
  })

  it('retains the exact same operation and observes a lost Native creation result without replay',async()=>{
    const f=bootFixture(),create=f.driver.create.getMockImplementation()!
    f.driver.create.mockImplementationOnce(async operation=>{await create(operation);throw new Error('Native result lost')})
    await expect(f.run()).rejects.toThrow('Native result lost')
    const original=f.journal().read()!;expect(original.current.phase).toBe('dispatching')
    expect(await f.run(original.current.source)).toEqual({...f.slots[0],identity:f.identity})
    expect(f.journal().read()!.current.operation_id).toBe(original.current.operation_id)
    expect(f.driver.create).toHaveBeenCalledOnce();expect(f.driver.observe).toHaveBeenCalledOnce()
  })

  it('does not reinterpret a missing issued effect as permission to create again',async()=>{
    const f=bootFixture();f.driver.create.mockRejectedValueOnce(new Error('unknown create'))
    await expect(f.run()).rejects.toThrow('unknown create');const before=fs.readFileSync(f.file)
    await expect(f.run(f.journal().read()!.current.source)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.driver.create).toHaveBeenCalledOnce();expect(fs.readFileSync(f.file)).toEqual(before)
  })

  it('recovers a committed pool_slot update whose caller confirmation was lost, without another creation',async()=>{
    const f=bootFixture(),commit=f.store.commit.bind(f.store)
    vi.spyOn(f.store,'commit').mockImplementationOnce(changes=>{commit(changes);throw new Error('SQL acknowledgement lost')})
    await expect(f.run()).rejects.toThrow('SQL acknowledgement lost')
    const source=f.journal().read()!.current.source
    expect(f.journal().read()!.current.phase).toBe('observed');expect(f.store.read('pool_slot',f.slots[0].baseline.baseline_id)?.identity).toEqual(f.identity)
    expect(await f.run(source)).toEqual({...f.slots[0],identity:f.identity});expect(f.driver.create).toHaveBeenCalledOnce()
  })

  it('preserves unclaimed work C and its domain when only its physical Native identity is renewed',async()=>{
    const f=bootFixture(1),reserved=f.work();f.ledger.commit(reserved.commitment)
    const before=f.ledger.snapshot(),domain=f.store.read('domain',reserved.lease.domain_id)
    await f.run();expect(f.ledger.snapshot()).toEqual(before);expect(f.store.read('domain',reserved.lease.domain_id)).toEqual(domain)
    expect(f.store.read('work_slot',reserved.lease.baseline_id)).toBeNull();expect(f.journal().read()!.retained?.source.lease).toEqual(reserved.lease)
  })

  it.each(['source','owner','proof'] as const)('refuses changed %s before Native creation and retains the old charge',async changed=>{
    const f=bootFixture(),lease=f.control(),before=f.ledger.snapshot(),exit=f.driver.exit.getMockImplementation()!
    f.driver.exit.mockImplementationOnce(async source=>{
      const proof=await exit(source)
      if(changed==='source'){const original=f.store.read('pool_lease',lease.lease_id)!;f.store.commit([{kind:'pool_lease',key:lease.lease_id,before:original,after:{...original,gid:62002}}])}
      if(changed==='owner')f.owner.mockImplementation(()=>{throw new Error('original owner lost')})
      if(changed==='proof')proof.source_sha256='0'.repeat(64)
      return proof
    })
    await expect(f.run()).rejects.toThrow();expect(f.driver.create).not.toHaveBeenCalled();expect(f.ledger.snapshot()).toEqual(before)
  })

  it('reads applied stock after ordinary business acquires a new lease without treating that receipt as business authority',async()=>{
    const f=bootFixture();await f.run();const original=f.journal().read()!
    const slot=f.store.read('pool_slot',f.slots[0].baseline.baseline_id)!
    const book=new SqliteExecutionResourceLedger(f.store,{memory_bytes:8192*mib,pids:2048},new Map(['a','b'].map(id=>[id.repeat(64),{memory_bytes:4096*mib,pids:1024}])),[],
      f.slots.map(s=>s.baseline),(before,after)=>stageExecutionControlPoolCore(f.store,slot,f.node,before,after))
    const reserved=book.reserveControlSlot(slot.baseline.baseline_id,{instance_id:'b'.repeat(64),uid:62002,gid:62001,boot_id:uuid(2),binding_sha256:'b'.repeat(64),startup_id:uuid(98)})
    if(reserved.status!=='reserved')throw new Error('new current-boot reservation')
    const lease=book.commitControlSlot(reserved.lease)
    expect(await f.run(original.current.source)).toEqual({...f.slots[0],identity:f.identity});expect(f.driver.create).toHaveBeenCalledOnce()
    expect(f.driver.exit).toHaveBeenCalledOnce();expect(f.store.read('pool_lease',lease.lease_id)).toEqual(lease)
  })

  it('resumes retirement of the exact original helper after its SQL commit acknowledgement was lost',async()=>{
    const f=bootFixture(),lease=f.control(),operation_id=uuid(50)
    const helper={version:1 as const,request:{version:1 as const,operation_id,kind:'activate_control' as const,slot:f.slots[0],lease,helper:f.operation(operation_id)},
      phase:'dispatching' as const,helper_invocation_id:null,helper_exit:null,observed_result:null}
    f.store.commit([{kind:'pool_control_dispatch',key:lease.baseline_id,before:null,after:helper}])
    const original=f.read(),commit=f.store.commit.bind(f.store),before=f.ledger.snapshot()
    vi.spyOn(f.store,'commit').mockImplementationOnce(changes=>{commit(changes);throw new Error('helper retirement acknowledgement lost')})
    await expect(f.run(original)).rejects.toThrow('helper retirement acknowledgement lost')
    const record=f.journal().read()!;expect(record.current.phase).toBe('proven');expect(record.retained?.source.control_dispatch).toEqual(helper)
    expect(f.store.read('pool_control_dispatch',lease.baseline_id)).toBeNull();expect(f.driver.create).not.toHaveBeenCalled()
    await f.run(original);expect(f.ledger.snapshot()).toEqual(before);expect(f.driver.create).toHaveBeenCalledOnce()
  })

  it('retains the earliest occupied source through another real boot identity while publishing only new stock',async()=>{
    const f=bootFixture(),lease=f.control(),before=f.ledger.snapshot(),original=f.read()
    const first=await f.run(original),record=f.journal().read()!
    f.context.binding.boot_id=uuid(3);f.context.source_boot_id=uuid(2);f.context.operation_id=uuid(81)
    f.identity.boot_id=uuid(3);f.identity.cgroup_inode='901'
    const next=await recoverExecutionPoolBootSlot(f.journal(),f.store,original,first,f.driver,f.owner)
    expect(next.identity.boot_id).toBe(uuid(3));expect(f.journal().read()!.previous).toEqual(record.current)
    expect(f.journal().read()!.retained).toEqual(record.retained);expect(f.ledger.snapshot()).toEqual(before)
    expect(f.store.read('core',lease.baseline_id)).toEqual(original.core);expect(f.driver.create).toHaveBeenCalledTimes(2)
  })

  it.each(['phase','identity','source','settlement'] as const)('refuses an unauthorized %s rewrite of the original operation',async changed=>{
    const f=bootFixture();f.control();await f.run();const before=fs.readFileSync(f.file),record=f.journal().read()!
    if(changed==='phase')record.current.phase='captured'
    if(changed==='identity')record.current.identity!.cgroup_inode='1000'
    if(changed==='source')record.current.source.lease!.gid=62002
    if(changed==='settlement')record.retained!.settlement_sha256='1'.repeat(64)
    expect(()=>f.journal().write(record)).toThrow('OUTCOME_UNKNOWN');expect(fs.readFileSync(f.file)).toEqual(before)
  })

  it.each([true,false])('accepts an immutable settlement digest only with a synchronous trusted qualifier=%s',async qualified=>{
    const f=bootFixture();f.control();await f.run();const before=f.journal().read()!,record=structuredClone(before),proof='1'.repeat(64)
    const qualify=vi.fn((original,digest)=>qualified&&JSON.stringify(original)===JSON.stringify(before.retained)&&digest===proof)
    const journal=new ExecutionPoolBootSlotJournal(f.file,f.planned,f.context,f.initial,f.node,f.helper,f.owner,qualify)
    record.retained!.settlement_sha256=proof
    if(qualified){journal.write(record);expect(journal.read()!.retained!.settlement_sha256).toBe(proof)}
    else{expect(()=>journal.write(record)).toThrow('OUTCOME_UNKNOWN');expect(journal.read()).toEqual(before)}
    expect(qualify).toHaveBeenCalledOnce();expect(qualify).toHaveBeenCalledWith(before.retained,proof)
    if(qualified){record.retained!.settlement_sha256='2'.repeat(64);expect(()=>journal.write(record)).toThrow('OUTCOME_UNKNOWN')}
  })

  it('does not retire a substituted helper even after the original Host proof was durably saved',async()=>{
    const f=bootFixture(),lease=f.control(),before=f.ledger.snapshot()
    f.driver.assertFresh.mockRejectedValueOnce(new Error('pause before dispatch'))
    await expect(f.run()).rejects.toThrow('pause before dispatch');expect(f.journal().read()!.current.phase).toBe('proven')
    const operation_id=uuid(50),helper={version:1 as const,request:{version:1 as const,operation_id,kind:'activate_control' as const,slot:f.slots[0],lease,helper:f.operation(operation_id)},
      phase:'dispatching' as const,helper_invocation_id:null,helper_exit:null,observed_result:null}
    f.store.commit([{kind:'pool_control_dispatch',key:lease.baseline_id,before:null,after:helper}])
    await expect(f.run(f.journal().read()!.current.source)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.store.read('pool_control_dispatch',lease.baseline_id)).toEqual(helper);expect(f.ledger.snapshot()).toEqual(before);expect(f.driver.create).not.toHaveBeenCalled()
  })
})

describe.skipIf(!process.getuid)('current physical pool stock and separately retained old SQL source',()=>{
  const inventory=(f:ReturnType<typeof bootFixture>)=>readExecutionPoolBootInventory(f.preparation,f.store,f.context,f.journal(),f.node,f.helper,f.owner)

  it.each([0,1])('loads new stock while retaining exact old control/work source and C index=%s',async index=>{
    const f=bootFixture(index)
    if(index===0)f.control();else{const reserved=f.work();f.claim(reserved.lease);f.ledger.commit(reserved.commitment)}
    const source=f.read(index),before=f.ledger.snapshot(),oldCore=source.core,oldWork=source.work_slot
    await f.run(source);const current=inventory(f)
    expect(current.slot.identity).toEqual(f.identity);expect(current.source()).toEqual({...source,control_dispatch:null,work_dispatch:null})
    expect(current.source().slot.identity.boot_id).toBe(uuid(1));expect(f.ledger.snapshot()).toEqual(before)
    expect(f.store.read('core',source.slot.baseline.baseline_id)).toEqual(oldCore);expect(f.store.read('work_slot',source.slot.baseline.baseline_id)).toEqual(oldWork)
  })

  it('reads the actual current-boot logical graph after an unoccupied position is normally acquired',async()=>{
    const f=bootFixture();await f.run();const stock=inventory(f),slot=stock.slot
    const book=new SqliteExecutionResourceLedger(f.store,{memory_bytes:8192*mib,pids:2048},new Map(['a','b'].map(id=>[id.repeat(64),{memory_bytes:4096*mib,pids:1024}])),[],
      f.slots.map(s=>s.baseline),(before,after)=>stageExecutionControlPoolCore(f.store,slot,f.node,before,after))
    const reserved=book.reserveControlSlot(slot.baseline.baseline_id,{instance_id:'b'.repeat(64),uid:62002,gid:62001,boot_id:uuid(2),binding_sha256:'b'.repeat(64),startup_id:uuid(98)})
    if(reserved.status!=='reserved')throw new Error('new current-boot reservation')
    const lease=book.commitControlSlot(reserved.lease)
    expect(stock.source().lease).toEqual(lease);expect(stock.source().slot).toEqual(slot)
  })

  it.each(['original','context','stock','baseline','owner','phase'] as const)('rejects changed %s without modifying original C or metadata',async fault=>{
    const f=bootFixture();f.control();const source=f.read(),before=f.ledger.snapshot();await f.run(source)
    if(fault==='original')f.first.operation_id=uuid(99)
    if(fault==='context')f.context.operation_id=uuid(99)
    if(fault==='owner')f.owner.mockImplementation(()=>{throw new Error('original owner lost')})
    if(fault==='phase'){
      const record=f.journal().read()!;record.current.phase='observed';fs.writeFileSync(f.file,JSON.stringify(record)+'\n')
    }
    if(fault==='stock'){
      const row=f.store.read('pool_slot',source.slot.baseline.baseline_id)!
      f.store.commit([{kind:'pool_slot',key:row.baseline.baseline_id,before:row,after:{...row,identity:{...row.identity,invocation_id:'c'.repeat(32)}}}])
    }
    if(fault==='baseline'){
      const row=f.store.read('pool_baseline',source.slot.baseline.baseline_id)!
      f.store.commit([{kind:'pool_baseline',key:row.baseline_id,before:row,after:{...row,commitment_resources:{...row.commitment_resources,pids:223}}}])
    }
    expect(()=>inventory(f)).toThrow();expect(f.ledger.snapshot()).toEqual(before);expect(f.store.read('core',source.slot.baseline.baseline_id)).toEqual(source.core)
  })

  it.each(['replacement','missing','late_change'] as const)('cannot use archived Native identity to accept a %s old lease',async fault=>{
    const f=bootFixture(),lease=f.control(),source=f.read();await f.run(source);const current=inventory(f)
    const actual=f.store.read('pool_lease',lease.lease_id)!
    f.store.commit([{kind:'pool_lease',key:lease.lease_id,before:actual,after:fault==='missing'?null:{...actual,startup_id:uuid(99)}}])
    expect(()=>fault==='late_change'?current.source():inventory(f).source()).toThrow('OUTCOME_UNKNOWN')
    expect(f.store.read('core',lease.baseline_id)).toEqual(source.core);expect(f.driver.create).toHaveBeenCalledOnce()
  })

  it('requires the trusted settlement digest for a stored C0 old cache completion',async()=>{
    const f=bootFixture(1),reserved=f.work(),work=f.claim(reserved.lease);f.ledger.commit(reserved.commitment)
    await f.run();const domain=f.store.read('domain',reserved.lease.domain_id)!
    const sealed={...work,lease:{...work.lease!,state:'sealed' as const,resource_floor:{baseline_id:work.baseline_id,lease_id:work.lease!.lease_id,
      identity:work.identity,limit:f.slots[1].baseline.resources,memory_current_bytes:0}}}
    // Explicit completed-SQL and receipt-qualifier seams; ordinary live release cannot settle an old boot.
    const lease=f.store.read('pool_lease',reserved.lease.lease_id)!,commitment=f.store.read('commitment',reserved.commitment.commitment_id)!
    f.store.commit([{kind:'domain',key:domain.domain_id,before:domain,after:{...domain,state:'stopped',stop_requested:true}},
      {kind:'work_slot',key:work.baseline_id,before:work,after:sealed},
      {kind:'pool_lease',key:lease.lease_id,before:lease,after:null},{kind:'commitment',key:commitment.commitment_id,before:commitment,after:null}])
    expect(()=>inventory(f).source()).toThrow('OUTCOME_UNKNOWN')
    const record=f.journal().read()!,qualify=vi.fn(()=>true),journal=new ExecutionPoolBootSlotJournal(f.file,f.planned,f.context,f.initial,f.node,f.helper,f.owner,qualify)
    record.retained!.settlement_sha256='1'.repeat(64);journal.write(record)
    const source=inventory(f).source();expect(source.lease).toBeNull();expect(source.commitment).toBeNull()
    expect(source.work_slot).toEqual(sealed);expect(source.slot.identity.boot_id).toBe(uuid(1));expect(qualify).toHaveBeenCalledOnce()
  })
})
