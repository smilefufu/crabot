import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionPlatformState } from './execution-platform-state.js'
import { SqliteExecutionResourceLedger } from './sqlite-execution-resource-ledger.js'
import { ExecutionPoolAccountProvisioner } from './execution-pool-account-provisioner.js'
import { installedExecutionPoolAccountPlan, recoverInstalledExecutionPoolAccounts } from './execution-installed-pool-accounts.js'
import { executionAccountBinding } from './execution-account-binding.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import type { LinuxExecutionPoolAccountPlan } from './execution-pool-account-types.js'
import type { ExecutionInstanceProvision } from './execution-platform-state-types.js'

const directories:string[]=[],stores:ExecutionPlatformState[]=[],mib=1048576,uuid=(n:number)=>'52000000-0000-4000-8000-'+String(n).padStart(12,'0')
afterEach(()=>{vi.restoreAllMocks();for(const db of stores.splice(0))db.close();for(const directory of directories.splice(0))fs.rmSync(directory,{recursive:true,force:true})})
function fixture(){
  const directory=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'crabot-pool-accounts-')));directories.push(directory);fs.chmodSync(directory,0o700)
  const profile={work_parent:{memory_bytes:1536*mib,pids:256,nano_cpus:1000000000},core_budget:{memory_bytes:1024*mib,pids:256,nano_cpus:1000000000}} as LinuxExecutionInstalledProfile
  const accounts=Array.from({length:201},(_,i)=>({uid:62000+i,gid:62000+i,user:'qa'+i,home:'/home/qa'+i,data_dir:'/home/qa'+i+'/.crabot/data-'+(i+1)*100,
    port_offset:(i+1)*100,enabled:true,autostart:false}))
  const limits={database_bytes:1048576,journal_bytes:2097152,record_bytes:32768,records:4096,transaction_bytes:65536,transaction_records:8,cache_bytes:65536,busy_ms:100}
  const capacity={memory_bytes:5120*mib,pids:1024}
  const positions=['control','work','work'].map((kind,i)=>({baseline:{baseline_id:uuid(10+i),pool_id:uuid(kind==='control'?1:2),slot_id:kind==='control'?1:i,kind:kind as 'control'|'work',
    resources:{memory_bytes:(kind==='control'?128:32)*mib,pids:kind==='control'?4:2},commitment_resources:{memory_bytes:(kind==='control'?896:1408)*mib,pids:kind==='control'?252:224}},
    parent:{parent:'crabot-pool'+i+'.slice',cgroup_path:'/crabot.slice/crabot-pool'+i+'.slice',memory_bytes:(kind==='control'?128:32)*mib,pids:kind==='control'?4:2,nano_cpus:1000000000},
    identity:{boot_id:uuid(3),cgroup_inode:String(100+i),invocation_id:'a'.repeat(32)}}))
  let owned=true;const owner=()=>{if(!owned)throw new Error('owner lost')}
  ExecutionPlatformState.initialize(directory,limits,positions.flatMap(slot=>[
    {kind:'pool_baseline' as const,key:slot.baseline.baseline_id,before:null,after:slot.baseline},
    {kind:'pool_slot' as const,key:slot.baseline.baseline_id,before:null,after:slot},
  ]),owner)
  const prepared=new Set<string>(),published=new Map<string,LinuxExecutionPoolAccountPlan>()
  let db:ExecutionPlatformState,ledger:SqliteExecutionResourceLedger,service:ExecutionPoolAccountProvisioner
  const dependencies={repairWorkspace:undefined as ConstructorParameters<typeof ExecutionPoolAccountProvisioner>[2]['repairWorkspace'],assertOwner:owner,resolve:vi.fn((uid:number)=>installedExecutionPoolAccountPlan(accounts.find(a=>a.uid===uid)!,profile)),qualify:vi.fn(async()=>true),
    prepare:vi.fn(async(_p:LinuxExecutionPoolAccountPlan,row:ExecutionInstanceProvision,_current:()=>void)=>{prepared.add(row.operation_id)}),
    observe:vi.fn(async(_p:LinuxExecutionPoolAccountPlan,row:ExecutionInstanceProvision,_current:()=>void)=>prepared.has(row.operation_id)),
    stage:vi.fn((plan:LinuxExecutionPoolAccountPlan)=>()=>{published.set(plan.instance_id,plan)})}
  const open=()=>{
    db=new ExecutionPlatformState(directory,limits,owner);stores.push(db)
    const catalog=recoverInstalledExecutionPoolAccounts(db,accounts.slice(0,200),profile)
    ledger=new SqliteExecutionResourceLedger(db,capacity,catalog.instance_limits,[],positions.map(s=>s.baseline))
    service=new ExecutionPoolAccountProvisioner(db,ledger,dependencies)
  }
  open()
  return {directory,profile,accounts,positions,dependencies,prepared,published,owner,lose:()=>{owned=false},db:()=>db!,ledger:()=>ledger!,
    plan:(i=0)=>installedExecutionPoolAccountPlan(accounts[i],profile),run:(i=0,current=()=>{})=>service.prepare(accounts[i].uid,current),
    reopen:()=>{db.close();open()}}
}

describe('pool account preparation with real SQL and explicit OS/registry seams',()=>{
  it('registers 200 accounts without claiming physical positions, C, Core or permanent B; refuses the 201st',async()=>{
    const f=fixture(),before=f.ledger().used()
    for(let i=0;i<200;i++)await expect(f.run(i)).resolves.toMatchObject({uid:f.accounts[i].uid,prepared:true})
    expect(f.db().list('instance')).toHaveLength(200);expect(f.db().list('provision')).toHaveLength(200)
    for(const kind of ['baseline','control_slot','core','work_slot','pool_lease','commitment','domain'] as const)expect(f.db().list(kind)).toEqual([])
    expect(f.ledger().used()).toEqual(before);expect(f.db().list('pool_slot')).toEqual(f.positions)
    const bytes=fs.readFileSync(path.join(f.directory,'execution-state.sqlite'))
    await expect(f.run(200)).rejects.toMatchObject({code:'CAPACITY_WAIT'})
    expect(fs.readFileSync(path.join(f.directory,'execution-state.sqlite'))).toEqual(bytes)
    expect(f.dependencies.prepare).toHaveBeenCalledTimes(200)
  },30000)

  it('publishes account files only after the original completed receipt and SQL prepared state',async()=>{
    const f=fixture(),prepare=f.dependencies.prepare.getMockImplementation()!,stage=f.dependencies.stage.getMockImplementation()!
    f.dependencies.prepare.mockImplementation(async(plan,row,current)=>{
      expect(f.db().read('provision',plan.instance_id)).toMatchObject({operation_id:row.operation_id,phase:'preparing'})
      expect(f.published.size).toBe(0);expect(f.ledger().used()).toEqual({memory_bytes:192*mib,pids:8});await prepare(plan,row,current)
    })
    f.dependencies.stage.mockImplementation(plan=>{const publish=stage(plan);return()=>{expect(f.db().read('provision',plan.instance_id)!.phase).toBe('prepared');publish()}})
    await f.run();expect(f.published.get(f.plan().instance_id)).toEqual(f.plan());expect('parent' in f.plan().resources).toBe(false)
  })

  it('uses explicit administrator preparation for current workspace repair, then verifies the original receipt without new OS preparation or C',async()=>{
    const f=fixture();await f.run();const row=f.db().read('provision',f.plan().instance_id)!,before=f.ledger().snapshot()
    f.prepared.delete(row.operation_id)
    f.dependencies.repairWorkspace=vi.fn(async(plan,original,current)=>{
      current();expect(original).toEqual(row);expect(plan.instance_id).toBe(row.instance_id);f.prepared.add(original.operation_id)
    })
    await expect(f.run()).resolves.toMatchObject({prepared:true});expect(f.dependencies.repairWorkspace).toHaveBeenCalledOnce()
    expect(f.dependencies.prepare).toHaveBeenCalledOnce();expect(f.db().read('provision',row.instance_id)).toEqual(row);expect(f.ledger().snapshot()).toEqual(before)
    f.dependencies.qualify.mockResolvedValue(false);await expect(f.run()).rejects.toThrow('NOT_READY')
    expect(f.dependencies.repairWorkspace).toHaveBeenCalledOnce()
  })

  it('observes an original completed OS effect after its result was lost, without another prepare',async()=>{
    const f=fixture(),prepare=f.dependencies.prepare.getMockImplementation()!
    f.dependencies.prepare.mockImplementationOnce(async(plan,row,current)=>{await prepare(plan,row,current);throw new Error('result lost')})
    await expect(f.run()).rejects.toMatchObject({code:'OUTCOME_UNKNOWN'});const original=f.db().list('provision')[0]
    expect(original.phase).toBe('unknown');expect(f.published.size).toBe(0)
    f.reopen();await f.run()
    expect(f.dependencies.prepare).toHaveBeenCalledTimes(1);expect(f.db().list('provision')[0].operation_id).toBe(original.operation_id)
  })

  it('keeps a missing original completion unknown, while a sibling can independently prepare',async()=>{
    const f=fixture();f.dependencies.prepare.mockRejectedValueOnce(new Error('unknown partial mount'))
    await expect(f.run()).rejects.toMatchObject({code:'OUTCOME_UNKNOWN'});const row=f.db().list('provision')[0]
    f.reopen();await expect(f.run()).rejects.toMatchObject({code:'OUTCOME_UNKNOWN'})
    expect(f.db().read('provision',row.instance_id)).toEqual(row);expect(f.dependencies.prepare).toHaveBeenCalledTimes(1)
    await expect(f.run(1)).resolves.toMatchObject({prepared:true});expect(f.db().list('pool_lease')).toEqual([])
  })

  it('reopens after SQL completion acknowledgment loss without recreating OS files or inventing Core records',async()=>{
    const f=fixture(),commit=f.db().commit.bind(f.db())
    vi.spyOn(f.db(),'commit').mockImplementation(changes=>{
      commit(changes)
      if(changes.some(c=>c.kind==='provision'&&c.after?.phase==='prepared'))throw new Error('prepared SQL confirmation lost')
    })
    await expect(f.run()).rejects.toMatchObject({code:'OUTCOME_UNKNOWN'});expect(f.db().list('provision')[0].phase).toBe('prepared')
    expect(f.published.size).toBe(0);f.reopen();await f.run();expect(f.dependencies.prepare).toHaveBeenCalledTimes(1)
    expect(f.db().list('core')).toEqual([])
  })

  it('retains the original Core and held control C when account preparation is repeated',async()=>{
    const f=fixture();await f.run();const p=f.plan(),slot=f.positions[0]
    const reserved=f.ledger().reserveControlSlot(slot.baseline.baseline_id,{instance_id:p.instance_id,uid:p.account.uid,gid:p.account.gid,
      boot_id:slot.identity.boot_id,binding_sha256:executionAccountBinding(p.account),startup_id:uuid(30)})
    if(reserved.status!=='reserved')throw new Error('test reservation failed')
    f.ledger().commitControlSlot(reserved.lease)
    const core={version:1 as const,baseline_id:slot.baseline.baseline_id,instance_id:p.instance_id,uid:p.account.uid,phase:'idle' as const,launch:null,birth:null}
    f.db().commit([{kind:'core',key:core.baseline_id,before:null,after:core}])
    const before=f.ledger().snapshot();await f.run()
    expect(f.ledger().snapshot()).toEqual(before);expect(f.db().read('core',core.baseline_id)).toEqual(core);expect(f.dependencies.prepare).toHaveBeenCalledTimes(1)
  })

  it.each(['binding','profile','half_instance','half_provision'] as const)('refuses %s mismatch without changing original rows or invoking OS preparation',async kind=>{
    const f=fixture();await f.run();const p=f.plan(),original=f.db().list('provision')[0],instance=f.db().list('instance')[0]
    if(kind==='half_instance')f.db().commit([{kind:'instance',key:p.instance_id,before:instance,after:null}])
    else if(kind==='half_provision')f.db().commit([{kind:'provision',key:p.instance_id,before:original,after:null}])
    else f.db().commit([{kind:'provision',key:p.instance_id,before:original,after:{...original,phase:'preparing',...(kind==='binding'?{binding_sha256:'c'.repeat(64)}:{profile_sha256:'c'.repeat(64)})}}])
    const before=fs.readFileSync(path.join(f.directory,'execution-state.sqlite'));f.dependencies.prepare.mockClear()
    await expect(f.run()).rejects.toThrow();expect(f.dependencies.prepare).not.toHaveBeenCalled()
    expect(fs.readFileSync(path.join(f.directory,'execution-state.sqlite'))).toEqual(before)
  })

  it('does not publish after original peer cancellation or owner loss, and never reissues the completed OS effect',async()=>{
    const f=fixture(),prepare=f.dependencies.prepare.getMockImplementation()!;let current=true
    f.dependencies.prepare.mockImplementationOnce(async(p,r,c)=>{await prepare(p,r,c);current=false})
    await expect(f.run(0,()=>{if(!current)throw new Error('peer gone')})).rejects.toMatchObject({code:'OUTCOME_UNKNOWN'})
    expect(f.published.size).toBe(0);expect(f.db().list('provision')[0].phase).toBe('unknown')
    await f.run();expect(f.dependencies.prepare).toHaveBeenCalledTimes(1)
    f.dependencies.observe.mockImplementationOnce(async()=>{f.lose();return true})
    await expect(f.run()).rejects.toMatchObject({code:'OUTCOME_UNKNOWN'})
  })

  it('cannot publish or mark a replacement intent unknown after the original async OS callback returns',async()=>{
    const f=fixture(),prepare=f.dependencies.prepare.getMockImplementation()!;let replacement!:ExecutionInstanceProvision
    f.dependencies.prepare.mockImplementationOnce(async(p,r,c)=>{
      await prepare(p,r,c);replacement={...r,operation_id:uuid(90)}
      f.db().commit([{kind:'provision',key:p.instance_id,before:r,after:replacement}])
    })
    await expect(f.run()).rejects.toMatchObject({code:'NOT_READY'})
    expect(f.db().read('provision',replacement.instance_id)).toEqual(replacement);expect(f.published.size).toBe(0)
  })

  it('rejects a second preparation for the same UID while another request is observing its original OS attempt',async()=>{
    const f=fixture(),prepare=f.dependencies.prepare.getMockImplementation()!;let release!:()=>void
    const gate=new Promise<void>(resolve=>{release=resolve})
    f.dependencies.prepare.mockImplementationOnce(async(p,r,c)=>{await gate;await prepare(p,r,c)})
    const first=f.run();await vi.waitFor(()=>expect(f.dependencies.prepare).toHaveBeenCalledOnce())
    await expect(f.run()).rejects.toMatchObject({code:'OUTCOME_UNKNOWN'});release();await first
    expect(f.dependencies.prepare).toHaveBeenCalledTimes(1)
  })

  it('withholds rebound, removed and explicitly blocked accounts while retaining all registered limits',async()=>{
    const f=fixture();await f.run();const p=f.plan(),before=fs.readFileSync(path.join(f.directory,'execution-state.sqlite'))
    expect(recoverInstalledExecutionPoolAccounts(f.db(),[f.accounts[0]],f.profile).resources.get(p.instance_id)).toEqual(p.resources)
    for(const entries of [[],[{...f.accounts[0],gid:63000}],[{...f.accounts[0],data_dir:'/home/qa0/other'}]]){
      const c=recoverInstalledExecutionPoolAccounts(f.db(),entries,f.profile);expect(c.resources.size).toBe(0);expect(c.instance_limits.size).toBe(1)
    }
    expect(recoverInstalledExecutionPoolAccounts(f.db(),[f.accounts[0]],f.profile,new Set([p.instance_id])).resources.size).toBe(0)
    expect(fs.readFileSync(path.join(f.directory,'execution-state.sqlite'))).toEqual(before)
  })

  it('rejects personal or legacy-parent plans before any new registration',async()=>{
    const f=fixture(),plan=f.plan()
    f.dependencies.resolve.mockReturnValueOnce({...plan,account:{...plan.account,registration_binding:'a'.repeat(64)}})
    await expect(f.run()).rejects.toMatchObject({code:'NOT_READY'})
    f.dependencies.resolve.mockReturnValueOnce({...plan,resources:{...plan.resources,parent:f.positions[0].parent}} as LinuxExecutionPoolAccountPlan)
    await expect(f.run()).rejects.toMatchObject({code:'NOT_READY'})
    expect(f.db().list('instance')).toEqual([]);expect(f.dependencies.prepare).not.toHaveBeenCalled()
  })
})
