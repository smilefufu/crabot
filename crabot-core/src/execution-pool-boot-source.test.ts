import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ExecutionPlatformState } from './execution-platform-state.js'
import { SqliteExecutionResourceLedger } from './sqlite-execution-resource-ledger.js'
import { stageExecutionControlPoolCore } from './execution-control-pool-core-state.js'
import { stageExecutionWorkPoolDomain } from './execution-work-pool-domain-state.js'
import { readExecutionPoolBootSource, copyExecutionPoolBootSource } from './execution-pool-boot-source.js'
import type { LinuxExecutionResourcePoolSlot, LinuxExecutionControlPoolRecord } from './execution-control-pool-types.js'
import type { LinuxExecutionResourceSlot, LinuxExecutionResourceOperationRecord } from './execution-opensandbox-types.js'
import type { ExecutionWorkPoolLease } from './execution-resource-types.js'

const mib=1048576,uuid=(n:number)=>'56000000-0000-4000-8000-'+String(n).padStart(12,'0')
const directories:string[]=[],stores:ExecutionPlatformState[]=[]
afterEach(()=>{for(const store of stores.splice(0))store.close();for(const directory of directories.splice(0))fs.rmSync(directory,{recursive:true,force:true})})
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

describe.skipIf(!process.getuid)('original pooled boot source from actual SQL, no Native or release proof',()=>{
  it('captures unused fixed stock without inventing a renter, Core, work record or exit result',()=>{
    const f=fixture(),before=f.ledger.snapshot(),source=f.read()
    expect(source).toEqual({version:1,slot:f.slots[0],lease:null,core:null,work_slot:null,domain:null,commitment:null,control_dispatch:null,work_dispatch:null})
    expect(f.ledger.snapshot()).toEqual(before);expect(f.store.list('core')).toEqual([])
  })

  it.each(['core','work_slot','domain','commitment','control_dispatch','work_dispatch'] as const)('rejects an undefined %s in a saved source rather than treating it as an explicit null',field=>{
    const f=fixture(),source=f.read();(source as any)[field]=undefined
    expect(()=>copyExecutionPoolBootSource(source,'/opt/crabot/node',f.helper)).toThrow('OUTCOME_UNKNOWN')
    expect(f.read()[field]).toBeNull()
  })

  it('retains the exact original unknown control lease and Core binding without changing state or C',()=>{
    const f=fixture(),lease=f.control();f.ledger.markControlSlotUnknown(lease)
    const before=f.ledger.snapshot(),source=f.read()
    expect(source.lease).toEqual({...lease,state:'unknown'});expect(source.core).toMatchObject({phase:'idle',uid:lease.uid,instance_id:lease.instance_id})
    expect(f.ledger.snapshot()).toEqual(before)
  })

  it.each(['starting','running','stopping'] as const)('captures the actual original %s Core metadata without interpreting it as stopped',phase=>{
    const f=fixture(),lease=f.control(),slot=f.slots[0]
    const parent={...slot.parent,memory_bytes:1024*mib,pids:256},limits={memory_bytes:parent.memory_bytes,pids:parent.pids,nano_cpus:parent.nano_cpus}
    const unit='crabot-core-'+lease.startup_id.replace(/-/g,'')+'.service'
    const core={version:1 as const,baseline_id:lease.baseline_id,instance_id:lease.instance_id,uid:lease.uid,phase,
      launch:{startup_id:lease.startup_id,unit,parent,parent_identity:slot.identity,limits},
      birth:phase==='starting'?null:{startup_id:lease.startup_id,unit,uid:lease.uid,instance_id:lease.instance_id,limits,
        cgroup_path:parent.cgroup_path+'/'+unit,identity:{...slot.identity,cgroup_inode:'100'},
        controller:{pid:1200,parent:1,owner:String(lease.uid),started:'original-birth',executable:'/opt/crabot/node'}}}
    f.store.commit([{kind:'core',key:lease.baseline_id,before:f.store.read('core',lease.baseline_id),after:core}])
    const before=f.ledger.snapshot(),source=f.read();expect(source.core).toEqual(core);expect(f.ledger.snapshot()).toEqual(before)
    source.core!.phase='idle';expect(f.store.read('core',lease.baseline_id)?.phase).toBe(phase)
  })

  it('rejects a starting Core whose launch is a falsy non-null value instead of losing its original unit scope',()=>{
    const f=fixture(),lease=f.control(),core=f.store.read('core',lease.baseline_id)!
    f.store.commit([{kind:'core',key:lease.baseline_id,before:core,after:{...core,phase:'starting',launch:0 as any}}])
    expect(()=>f.read()).toThrow('OUTCOME_UNKNOWN')
  })

  it.each(['reserved','committed'] as const)('captures an unclaimed %s work C and its original domain instead of interpreting missing metadata as no effect',state=>{
    const f=fixture(),reserved=f.work()
    if(state==='committed')f.ledger.commit(reserved.commitment)
    const before=f.ledger.snapshot(),source=f.read(1)
    expect(source.lease).toEqual(reserved.lease);expect(source.work_slot).toBeNull()
    expect(source.domain).toMatchObject({domain_id:reserved.lease.domain_id,state:'preparing'})
    expect(source.commitment?.state).toBe(state);expect(f.ledger.snapshot()).toEqual(before)
  })

  it('captures a claimed unknown work tree with its full original C and helper intent',()=>{
    const f=fixture(),reserved=f.work();f.ledger.commit(reserved.commitment);const row=f.claim(reserved.lease),operation_id=uuid(40)
    const dispatch:LinuxExecutionResourceOperationRecord={version:1,request:{version:1,operation_id,kind:'activate',slot:row,pool_lease:reserved.lease,
      helper:f.operation(operation_id),slots_max_bytes:f.helper.slots_max_bytes},phase:'dispatching',helper_invocation_id:null,helper_exit:null,observed_result:null}
    f.store.commit([{kind:'work_dispatch',key:row.baseline_id,before:null,after:dispatch}])
    f.ledger.markUnknown(reserved.commitment);const before=f.ledger.snapshot(),source=f.read(1)
    expect(source.work_slot).toEqual(row);expect(source.work_dispatch).toEqual(dispatch);expect(source.commitment?.state).toBe('unknown')
    expect(f.ledger.snapshot()).toEqual(before)
  })

  it('rejects a falsy non-null saved work floor instead of silently dropping it',()=>{
    const f=fixture(),reserved=f.work();f.ledger.commit(reserved.commitment);const row=f.claim(reserved.lease)
    f.store.commit([{kind:'work_slot',key:row.baseline_id,before:row,after:{...row,lease:{...row.lease!,state:'reclaiming',resource_floor:0 as any}}}])
    expect(()=>f.read(1)).toThrow('OUTCOME_UNKNOWN')
  })

  it('retains sealed metadata after C and the pool lease were already returned, requiring its original stopped domain and floor',()=>{
    const f=fixture(),reserved=f.work();f.ledger.commit(reserved.commitment);const row=f.claim(reserved.lease)
    const domain=f.store.read('domain',reserved.lease.domain_id)!,sealed={...row,lease:{...row.lease!,state:'sealed' as const,
      resource_floor:{baseline_id:row.baseline_id,lease_id:row.lease!.lease_id,identity:row.identity,limit:f.slots[1].baseline.resources,memory_current_bytes:0}}}
    // Trusted-observer seam: source reading must not turn this saved floor into fresh Native evidence.
    f.store.commit([{kind:'domain',key:domain.domain_id,before:domain,after:{...domain,state:'stopped',stop_requested:true}},
      {kind:'work_slot',key:row.baseline_id,before:row,after:sealed}])
    f.ledger.releaseWorkSlot(reserved.lease,'stopped');const before=f.ledger.snapshot(),source=f.read(1)
    expect(source.lease).toBeNull();expect(source.commitment).toBeNull();expect(source.domain?.state).toBe('stopped');expect(source.work_slot).toEqual(sealed)
    expect(f.ledger.snapshot()).toEqual(before)
    const actual=f.store.read('work_slot',row.baseline_id)!
    f.store.commit([{kind:'work_slot',key:row.baseline_id,before:actual,after:{...actual,lease:{...actual.lease!,resource_floor:null}}}])
    expect(()=>f.read(1)).toThrow('OUTCOME_UNKNOWN')
  })

  it.each(['retired','dispatching'] as const)('distinguishes a previous work renter %s helper from a new unclaimed lease',phase=>{
    const f=fixture(),reserved=f.work();f.ledger.commit(reserved.commitment);const row=f.claim(reserved.lease),operation_id=uuid(43)
    const domain=f.store.read('domain',reserved.lease.domain_id)!
    f.store.commit([{kind:'domain',key:domain.domain_id,before:domain,after:{...domain,state:'stopped',stop_requested:true}}])
    f.ledger.releaseWorkSlot(reserved.lease,'stopped') // Explicit observer seam for an already verified prior return.
    f.store.commit([{kind:'work_slot',key:row.baseline_id,before:row,after:{...row,lease:null}}])
    const dispatch:LinuxExecutionResourceOperationRecord={version:1,request:{version:1,operation_id,kind:'reclaim',slot:row,pool_lease:reserved.lease,
      helper:f.operation(operation_id),slots_max_bytes:f.helper.slots_max_bytes},phase,helper_invocation_id:null,helper_exit:null,observed_result:null}
    f.store.commit([{kind:'work_dispatch',key:row.baseline_id,before:null,after:dispatch}])
    const next=f.work(1,1),before=f.ledger.snapshot()
    if(phase==='retired'){
      const source=f.read(1);expect(source.lease).toEqual(next.lease);expect(source.work_dispatch).toEqual(dispatch)
      expect(source.work_slot?.lease).toBeNull();expect(source.domain?.domain_id).toBe(next.lease.domain_id)
    }else expect(()=>f.read(1)).toThrow('OUTCOME_UNKNOWN')
    expect(f.ledger.snapshot()).toEqual(before)
  })

  it.each(['missing_claim','extra_slot'] as const)('rejects an active work helper with %s instead of attributing it to an unclaimed C',fault=>{
    const f=fixture(),reserved=f.work();f.ledger.commit(reserved.commitment);const row=f.claim(reserved.lease),operation_id=uuid(44)
    const dispatch:LinuxExecutionResourceOperationRecord={version:1,request:{version:1,operation_id,kind:'activate',slot:row,pool_lease:reserved.lease,
      helper:f.operation(operation_id),slots_max_bytes:f.helper.slots_max_bytes},phase:'dispatching',helper_invocation_id:null,helper_exit:null,observed_result:null}
    if(fault==='missing_claim')f.store.commit([{kind:'work_slot',key:row.baseline_id,before:row,after:null}])
    else (dispatch.request.slot as any).uid=62001
    f.store.commit([{kind:'work_dispatch',key:row.baseline_id,before:null,after:dispatch}])
    expect(()=>f.read(1)).toThrow('OUTCOME_UNKNOWN')
  })

  it('retains a previous renter retired helper without granting it the replacement control lease',()=>{
    const f=fixture(),first=f.control(),operation_id=uuid(41)
    const dispatch:LinuxExecutionControlPoolRecord={version:1,request:{version:1,operation_id,kind:'park_control',slot:f.slots[0],lease:{...first,state:'unknown'},helper:f.operation(operation_id)},
      phase:'retired',helper_invocation_id:'d'.repeat(32),helper_exit:{code:1,status:0,result:'success'},
      observed_result:{version:1,operation_id,baseline_id:first.baseline_id,lease_id:first.lease_id,helper_invocation_id:'d'.repeat(32),state:'parked',memory_current_bytes:0}}
    f.store.commit([{kind:'pool_control_dispatch',key:first.baseline_id,before:null,after:dispatch}])
    f.ledger.releaseControlSlot(first,'stopped');const next=f.control('b'),source=f.read()
    expect(source.control_dispatch).toEqual(dispatch);expect(source.lease).toEqual(next);expect(source.core?.uid).toBe(62002)
    f.store.commit([{kind:'pool_control_dispatch',key:first.baseline_id,before:dispatch,after:{...dispatch,phase:'dispatching',helper_invocation_id:null,helper_exit:null,observed_result:null}}])
    expect(()=>f.read()).toThrow('OUTCOME_UNKNOWN')
  })

  it.each(['gid','binding_sha256','startup_id'] as const)('rejects a retired helper claiming the same control lease ID with a changed immutable %s',field=>{
    const f=fixture(),lease=f.control(),operation_id=uuid(45)
    const dispatch:LinuxExecutionControlPoolRecord={version:1,request:{version:1,operation_id,kind:'activate_control',slot:f.slots[0],lease,helper:f.operation(operation_id)},
      phase:'retired',helper_invocation_id:null,helper_exit:null,observed_result:null}
    f.store.commit([{kind:'pool_control_dispatch',key:lease.baseline_id,before:null,after:dispatch}])
    const changed={...lease,...{[field]:field==='gid'?62002:field==='startup_id'?uuid(46):'c'.repeat(64)}}
    f.store.commit([{kind:'pool_lease',key:lease.lease_id,before:lease,after:changed}])
    expect(()=>f.read()).toThrow('OUTCOME_UNKNOWN');expect(f.store.read('pool_lease',lease.lease_id)).toEqual(changed)
  })

  it.each(['slot','baseline','duplicate','core','domain','commitment','foreign_helper','extra'] as const)('refuses inconsistent %s without mutating any resource record',fault=>{
    const f=fixture(),control=f.control(),work=f.work();f.ledger.commit(work.commitment);const row=f.claim(work.lease)
    if(fault==='slot')f.slots[0].identity.invocation_id='b'.repeat(32)
    if(fault==='baseline')f.slots[0].baseline.commitment_resources.pids++
    if(fault==='duplicate')f.store.commit([{kind:'pool_lease',key:uuid(90),before:null,after:{...control,lease_id:uuid(90)}}])
    if(fault==='core'){const old=f.store.read('core',control.baseline_id)!;f.store.commit([{kind:'core',key:control.baseline_id,before:old,after:{...old,uid:62002}}])}
    if(fault==='domain'){const old=f.store.read('domain',work.lease.domain_id)!;f.store.commit([{kind:'domain',key:old.domain_id,before:old,after:{...old,execution_id:'replacement'}}])}
    if(fault==='commitment'){const old=f.store.read('commitment',work.commitment.commitment_id)!;f.store.commit([{kind:'commitment',key:old.commitment_id,before:old,after:{...old,resources:{...old.resources,pids:1}}}])}
    if(fault==='foreign_helper'){
      const operation_id=uuid(42);f.store.commit([{kind:'work_dispatch',key:row.baseline_id,before:null,after:{version:1,request:{version:1,operation_id,kind:'activate',slot:row,
        pool_lease:work.lease,helper:{...f.operation(operation_id),unit:'foreign.service'},slots_max_bytes:f.helper.slots_max_bytes},phase:'dispatching',helper_invocation_id:null,helper_exit:null,observed_result:null}}])
    }
    if(fault==='extra')(f.slots[0] as any).uid=62001
    const before=f.store.list('pool_lease'),which=['domain','commitment','foreign_helper'].includes(fault)?1:0
    expect(()=>f.read(which)).toThrow('OUTCOME_UNKNOWN');expect(f.store.list('pool_lease')).toEqual(before)
  })
})
