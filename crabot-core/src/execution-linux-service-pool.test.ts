import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLinuxExecutionServices } from './execution-linux-service.js'
import { ExecutionPlatformState } from './execution-platform-state.js'
import type { LinuxExecutionResourcePoolSlot } from './execution-control-pool-types.js'
import type { ExecutionStartupControl } from './execution-startup-control.js'
import type { ExecutionControlDispatch } from './execution-control-dispatch.js'
import { installedExecutionPoolAccountPlan } from './execution-installed-pool-accounts.js'
import { executionAccountBinding } from './execution-account-binding.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import { LinuxExecutionManagedCoreLauncher } from './execution-managed-core-launcher.js'
import type { LinuxExecutionWorkPool } from './execution-linux-work-pool.js'
import type { LinuxExecutionSlots } from './execution-linux-slots.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import type { ExecutionPoolBootSlotSource } from './execution-pool-boot-types.js'

// Real SQL, both pool owners, launcher record validation and startup/coordinator.
// Root/file ownership, NSS, network, Native park and unused backend/sockets are seams.
const captured=vi.hoisted(()=>({startup:null as ExecutionStartupControl|null,dispatch:null as ExecutionControlDispatch|null,
  supervisor:vi.fn(),resources:vi.fn(),park:vi.fn(),fresh:vi.fn(),close:vi.fn(),poolRecovery:vi.fn(),poolRecover:vi.fn(),
  qualifyRetirement:vi.fn(),quiescent:vi.fn(),forgetRetired:vi.fn(),coreExit:vi.fn(),retire:vi.fn()}))
vi.mock('./execution-pool-prior-boot-recovery.js',()=>({ExecutionPoolPriorBootInstanceRecovery:class{
  constructor(...args:unknown[]){captured.poolRecovery(...args)}
  recover=captured.poolRecover
}}))
vi.mock('./execution-linux-network.js',()=>({LinuxExecutionManagementNetwork:class{
  verifyControl(){return true} verifyBackend(){return true} verifyUplink(){return true}
}}))
vi.mock('./execution-linux-resource-supervisor.js',()=>({LinuxExecutionResourceSupervisor:class{
  constructor(...args:unknown[]){captured.supervisor(...args)}
  runControlPool=captured.park
  verifyControlPoolParked=captured.fresh
}}))
vi.mock('./execution-linux-object-capacity.js',()=>({LinuxExecutionObjectCapacity:class{async verifyProtection(){} qualifyCoreExit=captured.coreExit}}))
vi.mock('./execution-opensandbox-client.js',()=>({ExecutionOpenSandboxClient:class{close=captured.close}}))
vi.mock('./execution-linux-resources.js',()=>({LinuxExecutionResources:class{constructor(...args:unknown[]){captured.resources(...args)}}}))
vi.mock('./execution-opensandbox-backend.js',()=>({ExecutionOpenSandboxBackend:class{
  close=captured.close;qualifyRetirement=captured.qualifyRetirement;assertRetirementQuiescent=captured.quiescent;forgetRetired=captured.forgetRetired;retire=captured.retire
}}))
vi.mock('./execution-control-server.js',()=>({ExecutionControlServer:class{
  constructor(_generation:unknown,_authority:unknown,_native:unknown,dispatch:ExecutionControlDispatch){captured.dispatch=dispatch}
}}))
vi.mock('./execution-startup-server.js',()=>({ExecutionStartupServer:class{
  constructor(_generation:unknown,startup:ExecutionStartupControl){captured.startup=startup}
}}))
const directories:string[]=[],mib=1048576,uuid=(n:number)=>'40000000-0000-4000-8000-'+String(n).padStart(12,'0')
afterEach(()=>{
  vi.restoreAllMocks();vi.clearAllMocks();captured.startup=null;captured.dispatch=null
  for(const dir of directories.splice(0))fs.rmSync(dir,{recursive:true,force:true})
})
function fixture(controlCount=1){
  const state=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'crabot-root-pool-')));directories.push(state);fs.chmodSync(state,0o700)
  const lstat=fs.lstatSync,fstat=fs.fstatSync
  vi.spyOn(process,'platform','get').mockReturnValue('linux');vi.spyOn(process,'getuid').mockReturnValue(0)
  vi.spyOn(fs,'lstatSync').mockImplementation(((...args:Parameters<typeof fs.lstatSync>)=>{
    const info=lstat(...args);return info&&Object.assign(info,{uid:typeof info.uid==='bigint'?0n:0})
  }) as typeof fs.lstatSync)
  vi.spyOn(fs,'fstatSync').mockImplementation(((...args:Parameters<typeof fs.fstatSync>)=>{
    const info=fstat(...args);return Object.assign(info,{uid:typeof info.uid==='bigint'?0n:0})
  }) as typeof fs.fstatSync)
  const accounts=[1,2,3].map(n=>({uid:62000+n,gid:62000+n,user:'qa'+n,home:'/home/qa'+n,data_dir:'/home/qa'+n+'/.crabot/data-'+n*100,
    port_offset:n*100,enabled:true,autostart:false}))
  const instance=(n:number)=>createHash('sha256').update(String(accounts[n-1].uid)+'\0'+accounts[n-1].data_dir).digest('hex')
  const roles=[...Array.from({length:controlCount},()=> 'control'),...Array.from({length:controlCount+1},()=> 'work')]
  const positions:LinuxExecutionResourcePoolSlot[]=roles.map((kind,i)=>({
    baseline:{baseline_id:uuid(10+i),pool_id:uuid(kind==='control'?1:5),slot_id:kind==='control'?i+1:i-controlCount+1,kind:kind as 'control'|'work',
      resources:{memory_bytes:(kind==='control'?128:32)*mib,pids:kind==='control'?4:2},commitment_resources:{memory_bytes:(kind==='control'?896:64)*mib,pids:kind==='control'?252:16}},
    parent:{parent:'crabot-slot'+i+'.slice',cgroup_path:'/crabot.slice/crabot-slot'+i+'.slice',memory_bytes:(kind==='control'?128:32)*mib,pids:kind==='control'?4:2,nano_cpus:1000000000},
    identity:{boot_id:uuid(2),cgroup_inode:String(100+i),invocation_id:'a'.repeat(32)}}))
  const limits=new Map(accounts.map((_,i)=>[instance(i+1),{memory_bytes:2048*mib,pids:512}]))
  const accountProfile={work_parent:{memory_bytes:1024*mib,pids:256,nano_cpus:1000000000},core_budget:{memory_bytes:1024*mib,pids:256,nano_cpus:1000000000}} as LinuxExecutionInstalledProfile
  const accountPlan=(uid:number)=>installedExecutionPoolAccountPlan(accounts.find(a=>a.uid===uid)!,accountProfile)
  const profile={database_bytes:1048576,journal_bytes:2097152,record_bytes:16384,records:200,transaction_bytes:262144,transaction_records:20,cache_bytes:65536,busy_ms:20}
  ExecutionPlatformState.initialize(state,profile,[
    ...[...limits].map(([instance_id,limit])=>({kind:'instance' as const,key:instance_id,before:null,after:{instance_id,limit}})),
    ...accounts.map(a=>({kind:'provision' as const,key:accountPlan(a.uid).instance_id,before:null,after:{version:1 as const,operation_id:uuid(a.uid),uid:a.uid,
      instance_id:accountPlan(a.uid).instance_id,binding_sha256:executionAccountBinding(a),profile_sha256:accountPlan(a.uid).profile_sha256,phase:'prepared' as const}})),
    ...positions.flatMap(slot=>[{kind:'pool_baseline' as const,key:slot.baseline.baseline_id,before:null,after:slot.baseline},
      {kind:'pool_slot' as const,key:slot.baseline.baseline_id,before:null,after:slot}]),
  ],()=>{})
  const configuration={state,plans:state,boot_id:uuid(2),deployment_mode:'system' as const,programs:{node:'/opt/crabot/node',controller:'/opt/crabot/controller.js',core:'/opt/crabot/core.js'},
    capacity:{memory_bytes:3072*mib,pids:1024},instance_limits:limits,baselines:[],controls:[],work_slots:[],slot_pool:{slots:positions,core_wait_ms:10},
    state_limits:profile,work_slots_per_instance:2,helper:{max_in_flight:1},platform:{port:18011},resources:{installation:{},inventory:{account:(id:string)=>{
      const a=accounts.find(a=>accountPlan(a.uid).instance_id===id);return a?accountPlan(a.uid).resources:undefined
    },profile:()=>undefined}},
    admission:{total:8,per_instance:2,wait_ms:100},wire:{control:{},startup:{}}} as unknown as Parameters<typeof createLinuxExecutionServices>[0]
  const peer={pid:900,parent:1,owner:'0',started:'root-cli',executable:'/usr/bin/cli'},root={...peer,pid:process.pid,started:'root-service'}
  const registry={read:vi.fn(()=>accounts),verifyAccount:vi.fn(account=>account)},assertOwner=vi.fn()
  const dependencies={installedCoreId:'f'.repeat(64),native:{inspectProcess:(pid:number)=>pid===process.pid?root:peer,inspectProcessArguments:()=>[],inspectPeer:()=>peer},
    registry,qualifyControl:async()=>true,qualifyInstallation:async()=>false,assertAvailable:vi.fn(),
    poolAccounts:{resolve:accountPlan,prepare:vi.fn(async()=>{}),observe:vi.fn(async()=>true)},
    workCpu:{ready:true,apply:vi.fn()},
    checkPolicy:async()=>({state:'not_ready',reason_codes:['BACKEND_UNAVAILABLE']}),
    network:{anchor:{...root,pid:1400},engine:()=>null,backend:()=>null}} as unknown as Parameters<typeof createLinuxExecutionServices>[1]
  captured.park.mockImplementation(async (lease,_kind,current?:()=>void)=>{current?.();return {state:'parked',lease_id:lease.lease_id}});captured.fresh.mockResolvedValue(undefined)
  const rows=<K extends Parameters<ExecutionPlatformState['list']>[0]>(kind:K)=>{
    const store=new ExecutionPlatformState(state,profile,assertOwner,true)
    try{return store.list(kind)}finally{store.close()}
  }
  const update=(mutate:(store:ExecutionPlatformState)=>void)=>{const store=new ExecutionPlatformState(state,profile,assertOwner);try{mutate(store)}finally{store.close()}}
  return {state,accounts,instance,positions,configuration,dependencies,registry,rows,update,accountPlan,
    mutateCurrent:(mutate:(store:ExecutionPlatformState)=>void)=>mutate(captured.supervisor.mock.calls.at(-1)![4]),
    open:()=>createLinuxExecutionServices(configuration,dependencies,uuid(3),assertOwner),
    call:(uid:number,method:'get_core'|'start_core'|'stop_core'|'prepare_instance'|'recover_instance'='get_core')=>captured.startup!.call({uid:0,instance_id:null,peer,isCurrent:()=>true},
      {version:1,id:1,generation:uuid(3),uid,...(method==='stop_core'?{method,startup_id:uuid(97)}:{method})})}
}

describe.skipIf(process.platform==='win32')('actual Root pool composition with explicit OS/backend seams',()=>{
  it('initializes CPU policy and passes the same guarded writer to materialization; unverified policy denies new leases',async()=>{
    const f=fixture(),service=await f.open()
    try {
      expect(f.dependencies.workCpu!.apply).toHaveBeenCalledTimes(1)
      const resources=captured.resources.mock.calls.at(-1)!
      resources[7].apply();expect(f.dependencies.workCpu!.apply).toHaveBeenCalledTimes(2)
      Object.assign(f.dependencies.workCpu!,{ready:false})
      const pool=resources[6] as LinuxExecutionWorkPool
      expect(()=>pool.reserve({instance_id:f.instance(1),runtime_id:'one'},'new-work',{memory_bytes:mib,pids:1})).toThrow('NOT_READY')
      expect(f.rows('pool_lease')).toEqual([]);expect(f.rows('commitment')).toEqual([])
    } finally {await service.close()}
  })

  it.each([true,false])('requires an independent Native Core-exit permit before Root consumes an unacknowledged record: qualified=%s',async qualified=>{
    const f=fixture(),original={domain_id:uuid(91),owner:{instance_id:f.instance(1),runtime_id:'a'.repeat(64)},execution_id:'original',
      commitment_id:uuid(92),sandbox_id:'original-sandbox',state:'stopped' as const,stop_requested:true}
    f.update(store=>store.commit([{kind:'domain',key:original.domain_id,before:null,after:original}]))
    for(const role of ['domain','creation','create-receipt'])fs.writeFileSync(path.join(f.state,role+'-'+original.domain_id+'.json'),'{}',{mode:0o600})
    captured.qualifyRetirement.mockResolvedValue({sha256:'f'.repeat(64),absent:['deletion-source']})
    captured.coreExit.mockImplementation(async(targets,uid,native,idle)=>{
      expect(targets).toHaveLength(1);expect(uid).toBe(62001);expect(native).toBe(f.dependencies.native);expect(idle()).toBe(true)
      return ()=>{if(!qualified)throw new ExecutionControlError('NOT_READY');return true}
    })
    const service=await f.open()
    try {
      await expect(f.call(62001,'stop_core')).resolves.toMatchObject({phase:'idle',work_settled:true})
      expect(captured.coreExit).toHaveBeenCalledOnce();expect(captured.retire).toHaveBeenCalledOnce()
      expect(f.rows('domain')).toEqual(qualified?[]:[original]);expect(f.rows('pool_lease')).toEqual([])
      expect(captured.qualifyRetirement).toHaveBeenCalledTimes(qualified?1:0)
    }finally{await service.close()}
  })

  it('wires authenticated metadata consumption to the original Root SQL owner without changing sibling C',async()=>{
    const f=fixture(),original={domain_id:uuid(91),owner:{instance_id:f.instance(1),runtime_id:'a'.repeat(64)},execution_id:'original',
      commitment_id:uuid(92),sandbox_id:'original-sandbox',state:'stopped' as const,stop_requested:true}
    const sibling={...original,domain_id:uuid(93),commitment_id:uuid(94),sandbox_id:'sibling-sandbox',owner:{instance_id:f.instance(2),runtime_id:'b'.repeat(64)}}
    f.update(store=>store.commit([original,sibling].map(after=>({kind:'domain',key:after.domain_id,before:null,after}))))
    for(const role of ['domain','creation','create-receipt'])fs.writeFileSync(path.join(f.state,role+'-'+original.domain_id+'.json'),'{}',{mode:0o600})
    captured.qualifyRetirement.mockResolvedValue({sha256:'f'.repeat(64),absent:['deletion-source']})
    const service=await f.open()
    try {
      const before=f.rows('pool_lease'),context={uid:62001,peer:f.dependencies.native.inspectProcess(900)!,owner:original.owner,connection_id:'original',isCurrent:()=>true}
      await expect(captured.dispatch!.call(context,{version:1,id:1,generation:uuid(3),method:'retire_domain',domain_id:original.domain_id})).resolves.toBeNull()
      expect(f.rows('domain')).toEqual([sibling]);expect(f.rows('pool_lease')).toEqual(before)
      expect(captured.qualifyRetirement).toHaveBeenCalledWith(original);expect(captured.forgetRetired).toHaveBeenCalledWith(original)
      expect(fs.readdirSync(path.join(f.state,'domain-gc'))).toEqual([])
      await expect(captured.dispatch!.call(context,{version:1,id:2,generation:uuid(3),method:'retire_domain',domain_id:sibling.domain_id})).rejects.toThrow('UNAUTHORIZED')
      expect(captured.qualifyRetirement).toHaveBeenCalledOnce()
    }finally{await service.close()}
  })

  function recovery(f:ReturnType<typeof fixture>){
    f.configuration.helper={...f.configuration.helper,parent:{parent:'crabot-execution-helpers.slice',cgroup_path:'/crabot.slice/crabot-execution.slice/crabot-execution-helpers.slice',
      memory_bytes:128*mib,pids:32,nano_cpus:1000000000},budget:{memory_bytes:64*mib,pids:8,nano_cpus:500000000,timeout_ms:5000},slots_max_bytes:32768}
    f.dependencies.poolBoot={repairWorkspace:vi.fn(),source:vi.fn(),observeStock:vi.fn(),settlementTarget:vi.fn(),completeSettlement:vi.fn()} as any
    f.dependencies.poolPriorBootRecovery={context:{binding:{core_id:'f'.repeat(64),profile_sha256:'a'.repeat(64),boot_id:uuid(2)},operation_id:uuid(70),source_boot_id:uuid(1)},
      profile_bytes:Buffer.from('{}\n'),egressImage:'sha256:'+'e'.repeat(64),qualify:vi.fn(async()=>true),inventory:vi.fn(),assertAvailable:vi.fn()}
  }
  it('binds pool recovery to the sole Root store and denies the same request from an employee',async()=>{
    const f=fixture();recovery(f)
    captured.poolRecover.mockResolvedValue({uid:62001,instance_id:f.instance(1),settled:true,prepared:false})
    const service=await f.open()
    try{
      expect(captured.poolRecovery).toHaveBeenCalledOnce()
      const [config,deps]=captured.poolRecovery.mock.calls[0]
      expect(deps.store).toBe(captured.supervisor.mock.calls[0][4]);expect(config.profile_bytes).toEqual(Buffer.from('{}\n'))
      await expect(f.call(62001,'recover_instance')).resolves.toEqual({uid:62001,instance_id:f.instance(1),settled:true,prepared:false})
      const peer=f.dependencies.native.inspectProcess(900)!
      await expect(captured.startup!.call({uid:62001,instance_id:f.instance(1),peer:{...peer,owner:'62001'},isCurrent:()=>true},
        {version:1,id:2,generation:uuid(3),method:'recover_instance',uid:62001})).rejects.toThrow('UNAUTHORIZED')
      expect(captured.poolRecover).toHaveBeenCalledTimes(1);expect(f.rows('pool_lease')).toEqual([])
      f.accounts[0].enabled=false
      expect(deps.resolve(62001).account.enabled).toBe(false)
      expect(()=>deps.assertAvailable(f.accountPlan(62001))).toThrow('NOT_READY')
      expect(f.dependencies.poolPriorBootRecovery!.assertAvailable).not.toHaveBeenCalled()
    }finally{await service.close()}
  })
  it.each(['poolBoot','context_boot','profile_bytes','observe','complete'] as const)('refuses incomplete pool recovery %s before any resource acquisition',fault=>{
    const f=fixture();recovery(f)
    if(fault==='poolBoot')delete f.dependencies.poolBoot
    if(fault==='context_boot')f.dependencies.poolPriorBootRecovery!.context.binding.boot_id=uuid(80)
    if(fault==='profile_bytes')f.dependencies.poolPriorBootRecovery!.profile_bytes=new Uint8Array() as never
    if(fault==='observe')f.dependencies.poolBoot!.observeStock=undefined!
    if(fault==='complete')f.dependencies.poolBoot!.completeSettlement=undefined!
    return expect(f.open()).rejects.toThrow('NOT_READY').then(()=>{expect(f.rows('pool_lease')).toEqual([])})
  })
  it.each([false,true])('uses the pool boot claim through ordinary managed startup, respecting suspended admission=%s',async suspended=>{
    const f=fixture(),invocation='e'.repeat(32),pending=new Set([62001])
    f.accounts[0].autostart=true
    const claimAutostart=vi.fn((id:string,uid:number)=>id===invocation&&pending.delete(uid))
    f.dependencies.poolBoot={autostartTargets:(id:string)=>id===invocation?[...pending]:[],claimAutostart,repairWorkspace:async()=>{},
      source:vi.fn(),observeStock:vi.fn(),settlementTarget:vi.fn(),completeSettlement:vi.fn()}
    const coordinate=vi.fn(async(targets:()=>number[],current:()=>void,run:(uids:number[])=>Promise<void>)=>{
      current();await run(targets());current()
    })
    f.dependencies.coordinateBootAutostart=coordinate
    const service=await f.open()
    try{
      if(suspended){
        service.suspendAdmission();await expect(service.startBootInstances(invocation)).rejects.toThrow('NOT_READY')
        expect(claimAutostart).not.toHaveBeenCalled();expect(coordinate).not.toHaveBeenCalled();expect(f.rows('pool_lease')).toEqual([])
      }else{
        await service.startBootInstances(invocation);await service.startBootInstances(invocation)
        expect(claimAutostart).toHaveBeenCalledOnce();expect(claimAutostart).toHaveBeenCalledWith(invocation,62001)
        expect(coordinate).toHaveBeenCalledOnce();expect(pending.size).toBe(0)
        expect(f.dependencies.assertAvailable).toHaveBeenCalledWith(expect.anything(),62001,'start_core')
        // Fixed installation is deliberately unqualified: claim is not replayed and no running Core is invented.
        expect(f.rows('core').some(row=>row.phase==='running')).toBe(false)
      }
    }finally{await service.close()}
  })

  it.each(['qualified','withheld','global_failure','global_not_ready'] as const)('loads new stock and old metadata through an explicit source qualifier: %s',async qualification=>{
    const f=fixture(2),first=await f.open(),workPool=captured.resources.mock.calls.at(-1)![6] as LinuxExecutionWorkPool
    const ledger=(workPool as any).ledger as import('./sqlite-execution-resource-ledger.js').SqliteExecutionResourceLedger
    const slots=captured.resources.mock.calls.at(-1)![4] as LinuxExecutionSlots,control=f.positions[0],work=f.positions[2]
    const reserve=ledger.reserveControlSlot(control.baseline.baseline_id,{instance_id:f.instance(1),uid:62001,gid:62001,boot_id:uuid(2),
      binding_sha256:executionAccountBinding(f.accounts[0]),startup_id:uuid(88)})
    if(reserve.status!=='reserved')throw new Error('old control reserve')
    const coreLease=ledger.commitControlSlot(reserve.lease),oldWork=ledger.reserveWorkSlot(work.baseline.baseline_id,{owner:{instance_id:f.instance(1),runtime_id:'old-core'},
      execution_id:'old-work',domain_id:uuid(89),uid:62001,gid:62001,boot_id:uuid(2),binding_sha256:executionAccountBinding(f.accounts[0])})
    if(oldWork.status!=='reserved')throw new Error('old work reserve')
    ledger.commit(oldWork.commitment)
    f.mutateCurrent(store=>{slots.claim(store.read('domain',oldWork.lease.domain_id)!)})
    const before={core:f.rows('core'),work:f.rows('work_slot'),leases:f.rows('pool_lease'),commitments:f.rows('commitment')},used=ledger.used()
    await first.close()
    const sources=new Map<string,ExecutionPoolBootSlotSource>()
    f.update(store=>{
      for(const slot of [control,work]){
        const lease=store.list('pool_lease').find(l=>l.baseline_id===slot.baseline.baseline_id)!
        sources.set(slot.baseline.baseline_id,{version:1,slot:structuredClone(slot),lease,core:slot.baseline.kind==='control'?store.read('core',slot.baseline.baseline_id):null,
          work_slot:slot.baseline.kind==='work'?store.read('work_slot',slot.baseline.baseline_id):null,
          domain:lease.kind==='work'?store.read('domain',lease.domain_id):null,commitment:lease.kind==='work'?store.read('commitment',lease.commitment_id):null,
          control_dispatch:null,work_dispatch:null})
      }
      for(const slot of f.positions){const next={...slot,identity:{...slot.identity,boot_id:uuid(90),invocation_id:'c'.repeat(32)}}
        store.commit([{kind:'pool_slot',key:slot.baseline.baseline_id,before:slot,after:next}]);Object.assign(slot,next)}
    })
    f.configuration.boot_id=uuid(90)
    const source=vi.fn((_store:ExecutionPlatformState,id:string)=>{
      if(qualification==='global_failure')throw new Error('shared boot owner unavailable')
      if(qualification==='global_not_ready')throw new ExecutionControlError('NOT_READY')
      if(qualification==='withheld')throw new ExecutionControlError('OUTCOME_UNKNOWN')
      return structuredClone(sources.get(id)!)
    })
    f.dependencies.poolBootSource=source
    if(qualification==='global_failure'){await expect(f.open()).rejects.toThrow('shared boot owner unavailable');return}
    if(qualification==='global_not_ready'){await expect(f.open()).rejects.toThrow('NOT_READY');return}
    const service=await f.open()
    try{
      const loaded=captured.resources.mock.calls.at(-1)![4] as LinuxExecutionSlots,newPool=captured.resources.mock.calls.at(-1)![6] as LinuxExecutionWorkPool
      expect(loaded.snapshot().slots).toEqual([]);expect(loaded.availablePoolSlots()).toHaveLength(2)
      expect((newPool as any).ledger.used()).toEqual(used)
      if(qualification==='qualified'){
        await expect(f.call(62001)).resolves.toMatchObject({phase:'idle',work_settled:false});expect(source).toHaveBeenCalled()
      }else await expect(f.call(62001)).rejects.toThrow('NOT_READY')
      const created=captured.park.mock.calls.length
      await expect(f.call(62001,'start_core')).rejects.toThrow();await expect(f.call(62001,'stop_core')).rejects.toThrow()
      expect(captured.park.mock.calls.length).toBe(created)
      // A sibling can reserve a current position; installation remains a deliberate not-ready OS seam.
      await expect(f.call(62002,'start_core')).rejects.toThrow('NOT_READY')
      expect(f.rows('pool_lease').filter(l=>l.kind==='control')).toHaveLength(2)
      expect(f.rows('pool_lease').find(l=>l.lease_id===coreLease.lease_id)).toEqual(before.leases.find(l=>l.lease_id===coreLease.lease_id))
      expect(f.rows('work_slot')).toEqual(before.work);expect(f.rows('commitment')).toEqual(before.commitments)
      service.suspendAdmission();await expect(service.drainForShutdown(performance.now()+1000)).resolves.toEqual({stopped:1,unsettled:1})
      expect(captured.park.mock.calls.every(([lease])=>lease.lease_id!==coreLease.lease_id)).toBe(true)
      expect(f.rows('pool_lease')).toEqual(before.leases);expect((newPool as any).ledger.used()).toEqual(used)
      expect(f.rows('work_slot')).toEqual(before.work);expect(f.rows('commitment')).toEqual(before.commitments)
    }finally{await service.close()}
  })

  it.each(['committed','unknown','unverified_core','changed_tuple','old_work'] as const)('after Root reopens, admits new work only with original committed SQL and a current Core: %s',async scenario=>{
    const f=fixture(),first=await f.open(),initial=captured.resources.mock.calls.at(-1)![6] as LinuxExecutionWorkPool
    const ledger=(initial as any).ledger as import('./sqlite-execution-resource-ledger.js').SqliteExecutionResourceLedger
    const reserved=ledger.reserveControlSlot(f.positions[0].baseline.baseline_id,{instance_id:f.instance(1),uid:62001,gid:62001,
      boot_id:f.positions[0].identity.boot_id,binding_sha256:executionAccountBinding(f.accounts[0]),startup_id:uuid(88)})
    if(reserved.status!=='reserved')throw new Error('test control reservation failed')
    const original=ledger.commitControlSlot(reserved.lease)
    if(scenario==='unknown')ledger.markControlSlotUnknown(original)
    if(scenario==='old_work'){
      const work=ledger.reserveWorkSlot(f.positions[1].baseline.baseline_id,{owner:{instance_id:f.instance(1),runtime_id:'original-runtime'},
        execution_id:'explicit-new-work',domain_id:uuid(89),uid:62001,gid:62001,boot_id:f.positions[1].identity.boot_id,binding_sha256:executionAccountBinding(f.accounts[0])})
      if(work.status!=='reserved')throw new Error('test original work reservation failed')
    }
    await first.close()
    // Actual SQL reopen/lease restoration; current Core snapshot/Native proof are explicit seams.
    vi.spyOn(LinuxExecutionManagedCoreLauncher.prototype,'snapshot').mockReturnValue({version:1,baseline_id:original.baseline_id,instance_id:original.instance_id,uid:62001,
      phase:'running',launch:{startup_id:original.startup_id},birth:null} as ReturnType<LinuxExecutionManagedCoreLauncher['snapshot']>)
    vi.spyOn(LinuxExecutionManagedCoreLauncher.prototype,'lookup').mockReturnValue(scenario==='unverified_core'?undefined:{} as NonNullable<ReturnType<LinuxExecutionManagedCoreLauncher['lookup']>>)
    const service=await f.open(),pool=captured.resources.mock.calls.at(-1)![6] as LinuxExecutionWorkPool
    try{
      expect((pool as any).ledger.snapshot().leases.find((row:any)=>row.kind==='control').state).toBe('unknown')
      if(scenario==='changed_tuple')f.mutateCurrent(store=>{const row=store.read('pool_lease',original.lease_id)!;store.commit([
        {kind:'pool_lease',key:row.lease_id,before:row,after:{...row,binding_sha256:'c'.repeat(64)}},
      ])})
      const reserve=()=>pool.reserve({instance_id:f.instance(1),runtime_id:'original-runtime'},'explicit-new-work',{memory_bytes:mib,pids:1})
      if(scenario==='committed'){
        expect(reserve()).toMatchObject({status:'reserved'});expect(f.rows('domain')).toHaveLength(1)
        expect(f.rows('pool_lease').find(row=>row.kind==='control')).toEqual(original)
        expect((pool as any).ledger.snapshot().leases.find((row:any)=>row.kind==='control').state).toBe('unknown')
      }else if(scenario==='old_work'){
        const before=f.rows('pool_lease');expect(reserve).toThrow();expect(f.rows('domain')).toHaveLength(1);expect(f.rows('pool_lease')).toEqual(before)
      }else{expect(reserve).toThrow('STALE_INSTANCE');expect(f.rows('domain')).toEqual([]);expect(f.rows('pool_lease')).toHaveLength(1)}
    }finally{await service.close()}
  })

  it('requires account preparation dependencies and never accepts them in a non-pool assembly',async()=>{
    const f=fixture(),original=f.dependencies.poolAccounts
    delete f.dependencies.poolAccounts
    await expect(f.open()).rejects.toThrow('NOT_READY')
    f.dependencies.poolAccounts={...original!,observe:undefined!}
    await expect(f.open()).rejects.toThrow('NOT_READY')
    f.dependencies.poolAccounts=original;delete f.configuration.slot_pool
    await expect(f.open()).rejects.toThrow('NOT_READY')
  })

  it('holds new Core admission before control C if original account preparation or mount proof is absent',async()=>{
    const f=fixture(2),service=await f.open()
    try{
      f.dependencies.poolAccounts!.observe=vi.fn(async()=>false)
      await expect(f.call(62001,'start_core')).rejects.toThrow('NOT_READY')
      expect(f.rows('pool_lease')).toEqual([]);expect(f.rows('core')).toEqual([]);expect(captured.park).not.toHaveBeenCalled()
      f.dependencies.poolAccounts!.observe=vi.fn(async()=>true)
      f.mutateCurrent(store=>{const row=store.read('provision',f.instance(1))!;store.commit([{kind:'provision',key:row.instance_id,before:row,after:{...row,phase:'unknown'}}])})
      await expect(f.call(62001,'start_core')).rejects.toThrow('NOT_READY')
      expect(f.rows('pool_lease')).toEqual([]);expect(f.dependencies.poolAccounts!.prepare).not.toHaveBeenCalled()
      await expect(f.call(62002,'start_core')).rejects.toThrow('NOT_READY')
      expect(f.rows('pool_lease')).toMatchObject([{kind:'control',uid:62002,state:'unknown'}])
    }finally{await service.close()}
  })

  it('prepares only account files through the Root startup entry and publishes them after SQL before permitting a Core attempt',async()=>{
    const f=fixture(),id=f.instance(1)
    f.update(store=>store.commit([
      {kind:'provision',key:id,before:store.read('provision',id),after:null},
      {kind:'instance',key:id,before:store.read('instance',id),after:null},
    ]))
    f.configuration.instance_limits=new Map([...f.configuration.instance_limits].filter(([key])=>key!==id))
    f.configuration.resources.inventory.account=()=>undefined;f.dependencies.qualifyInstallation=async()=>true
    const service=await f.open()
    try{
      const prepare=vi.fn(async()=>{expect(f.rows('provision').find(r=>r.instance_id===id)!.phase).toBe('preparing')})
      f.dependencies.poolAccounts!.prepare=prepare
      await expect(f.call(62001,'prepare_instance')).resolves.toEqual({uid:62001,instance_id:id,prepared:true})
      expect(prepare).toHaveBeenCalledOnce();expect(f.rows('pool_lease')).toEqual([]);expect(f.rows('core')).toEqual([])
      expect(captured.resources.mock.calls[0][1].account(id)).toEqual(f.accountPlan(62001).resources)
      f.dependencies.qualifyInstallation=async()=>false
      await expect(f.call(62001,'start_core')).rejects.toThrow('NOT_READY')
      expect(f.rows('pool_lease')).toMatchObject([{kind:'control',instance_id:id,state:'unknown'}])
    }finally{await service.close()}
  })

  it('does not acquire a Core slot if original prepared SQL changes during fresh workspace observation',async()=>{
    const f=fixture(),service=await f.open()
    try{
      f.dependencies.poolAccounts!.observe=vi.fn(async()=>{
        f.mutateCurrent(store=>{const r=store.read('provision',f.instance(1))!;store.commit([{kind:'provision',key:r.instance_id,before:r,after:{...r,operation_id:uuid(999)}}])})
        return true
      })
      await expect(f.call(62001,'start_core')).rejects.toThrow('NOT_READY');expect(f.rows('pool_lease')).toEqual([])
    }finally{await service.close()}
  })

  it('queries registered accounts without allocating a control slot, Core or work domain',async()=>{
    const f=fixture(),service=await f.open()
    try{
      for(const a of f.accounts)await expect(f.call(a.uid)).resolves.toMatchObject({phase:'idle',startup_id:null,work_settled:true})
      expect(f.rows('core')).toEqual([]);expect(f.rows('pool_lease')).toEqual([]);expect(f.rows('domain')).toEqual([])
      expect(captured.supervisor.mock.calls[0][6].slots).toEqual([f.positions[0]])
      expect(captured.resources.mock.calls[0][6]).toBeDefined();expect(captured.park).not.toHaveBeenCalled()
    }finally{await service.close()}
  })

  it('retains original control C after a failed qualified start and only returns it after park plus fresh proof',async()=>{
    const f=fixture(),service=await f.open()
    try{
      await expect(f.call(62001,'start_core')).rejects.toThrow('NOT_READY')
      const first=f.rows('pool_lease')[0]
      expect(first).toMatchObject({kind:'control',uid:62001,instance_id:f.instance(1),state:'unknown'})
      expect(f.rows('core')[0]).toMatchObject({phase:'idle',uid:62001})
      await expect(f.call(62002,'start_core')).rejects.toThrow('CAPACITY_WAIT')
      await expect(f.call(62001,'stop_core')).resolves.toMatchObject({phase:'idle',work_settled:true})
      expect(captured.park).toHaveBeenCalledWith(expect.objectContaining({lease_id:'lease_id' in first?first.lease_id:''}),'park_control',expect.any(Function))
      expect(captured.fresh).toHaveBeenCalledOnce();expect(f.rows('pool_lease')).toEqual([])
      await expect(f.call(62002,'start_core')).rejects.toThrow('NOT_READY')
      expect(f.rows('pool_lease')[0]).toMatchObject({kind:'control',uid:62002,baseline_id:f.positions[0].baseline.baseline_id})
    }finally{await service.close()}
  })

  it('allows Root to settle the original stopped Core of a disabled account',async()=>{
    const f=fixture(),service=await f.open()
    try{
      await expect(f.call(62001,'start_core')).rejects.toThrow('NOT_READY');f.accounts[0].enabled=false
      f.dependencies.poolAccounts!.observe=vi.fn(async()=>false)
      await expect(f.call(62001,'stop_core')).resolves.toMatchObject({phase:'idle',work_settled:true})
      expect(f.dependencies.poolAccounts!.observe).not.toHaveBeenCalled()
      expect(f.rows('pool_lease')).toEqual([])
      await expect(f.call(62001,'start_core')).rejects.toThrow('NOT_READY')
    }finally{await service.close()}
  })

  it('refuses control C return on missing fresh park proof and preserves all original SQL rows',async()=>{
    const f=fixture(),service=await f.open()
    try{
      await expect(f.call(62001,'start_core')).rejects.toThrow('NOT_READY');const before=f.rows('pool_lease')
      captured.fresh.mockRejectedValueOnce(new Error('Original Native floor is unknown'))
      await expect(f.call(62001,'stop_core')).rejects.toThrow()
      expect(f.rows('pool_lease')).toEqual(before);expect(f.rows('core')[0]).toMatchObject({phase:'idle',uid:62001})
    }finally{await service.close()}
  })

  it('shares the service pool for execution turns and requires both protection and the original Core without creating work',async()=>{
    const f=fixture(),service=await f.open()
    try {
      const owner={instance_id:f.instance(1),runtime_id:'a'.repeat(64)}
      const peer=f.dependencies.native.inspectProcess(900)!
      const context={uid:62001,peer,owner,connection_id:'current',isCurrent:()=>true}
      const request={version:1,id:1,generation:uuid(3),method:'system_execution_turn',turn:{action:'request',turn_id:uuid(88)}} as const
      const call=()=>captured.dispatch!.call(context,request)
      await expect(call()).rejects.toThrow('NOT_READY')
      f.dependencies.checkPolicy=async()=>({state:'ready',reason_codes:[]})
      f.dependencies.network.backend=()=>({engine:peer,server:peer,uplink:peer,uid:62001,gid:62001})
      await expect(call()).rejects.toThrow('STALE_INSTANCE')
      const pool=captured.resources.mock.calls.at(-1)![6]
      const ledger=pool.ledger as import('./sqlite-execution-resource-ledger.js').SqliteExecutionResourceLedger
      const reserved=ledger.reserveControlSlot(f.positions[0].baseline.baseline_id,{instance_id:owner.instance_id,uid:62001,gid:62001,
        boot_id:f.positions[0].identity.boot_id,binding_sha256:executionAccountBinding(f.accounts[0]),startup_id:uuid(85)})
      if(reserved.status!=='reserved')throw new Error('test control reservation failed')
      const original=ledger.commitControlSlot(reserved.lease)
      vi.spyOn(LinuxExecutionManagedCoreLauncher.prototype,'snapshot').mockReturnValue({version:1,baseline_id:original.baseline_id,
        instance_id:owner.instance_id,uid:62001,phase:'running',launch:{startup_id:original.startup_id},birth:null} as ReturnType<LinuxExecutionManagedCoreLauncher['snapshot']>)
      vi.spyOn(LinuxExecutionManagedCoreLauncher.prototype,'lookup').mockReturnValue({} as NonNullable<ReturnType<LinuxExecutionManagedCoreLauncher['lookup']>>)
      const before=ledger.snapshot()
      await expect(call()).resolves.toMatchObject({owner,turn:{turn_id:uuid(88),state:'ready'}})
      f.dependencies.network.backend=()=>null
      await expect(call()).rejects.toThrow('NOT_READY')
      await expect(captured.dispatch!.call(context,{...request,turn:{...request.turn,action:'finish'}}))
        .resolves.toEqual({owner,turn:{turn_id:uuid(88),state:'finished'}})
      expect(ledger.snapshot()).toEqual(before)
      expect(f.rows('pool_lease')).toEqual([original])
      expect(f.rows('domain')).toEqual([])
    } finally { await service.close() }
  })

  it('does not reserve business work from a supplied owner without an original running Core',async()=>{
    const f=fixture(),service=await f.open()
    try{
      const allocator=captured.resources.mock.calls[0][6]
      expect(()=>allocator.reserve({instance_id:f.instance(1),runtime_id:'invented'},'work',{memory_bytes:mib,pids:1})).toThrow('STALE_INSTANCE')
      expect(f.rows('pool_lease')).toEqual([]);expect(f.rows('domain')).toEqual([])
    }finally{await service.close()}
  })

  it('preserves an invalid held Core on reload while another fixed position can serve its own account',async()=>{
    const f=fixture(2),first=await f.open()
    await expect(f.call(62001,'start_core')).rejects.toThrow('NOT_READY');await first.close()
    const held=f.rows('pool_lease')[0]
    f.update(store=>{
      const before=store.read('core',f.positions[0].baseline.baseline_id)!
      store.commit([{kind:'core',key:before.baseline_id,before,after:{...before,uid:62003}}])
    })
    const service=await f.open()
    try{
      await expect(f.call(62001)).rejects.toThrow('NOT_READY')
      expect(service.unavailable_instances).toContainEqual({uid:62001,reason_code:'CONTROL_UNVERIFIED'})
      await expect(f.call(62002)).resolves.toMatchObject({phase:'idle',work_settled:true})
      await expect(f.call(62002,'start_core')).rejects.toThrow('NOT_READY')
      expect(f.rows('pool_lease')).toHaveLength(2);expect(f.rows('pool_lease')).toContainEqual(held)
      expect(f.rows('pool_lease').some(row=>'uid' in row&&row.uid===62002)).toBe(true)
    }finally{await service.close()}
  })

  it('reports an original account binding mismatch without clearing its charged position',async()=>{
    const f=fixture(),service=await f.open()
    try{
      await expect(f.call(62001,'start_core')).rejects.toThrow('NOT_READY');const before=f.rows('pool_lease')
      f.accounts[0].gid++
      await expect(f.call(62001)).rejects.toThrow('NOT_READY')
      expect(service.unavailable_instances).toContainEqual({uid:62001,reason_code:'OWNER_UNVERIFIED'})
      expect(f.rows('pool_lease')).toEqual(before)
    }finally{await service.close()}
  })

  it('propagates shared registry failure without converting it into a per-position diagnostic',async()=>{
    const f=fixture(),service=await f.open()
    try{
      f.registry.read.mockImplementation(()=>{throw new Error('shared registry unavailable')})
      await expect(f.call(62001)).rejects.toThrow('shared registry unavailable')
      expect(service.unavailable_instances).toEqual([]);expect(f.rows('pool_lease')).toEqual([])
    }finally{await service.close()}
  })

  it.each(['legacy_budget','wrong_boot','work_count','user','legacy_lifecycle'] as const)('rejects mixed or unqualified %s composition before a new pool owner',async issue=>{
    const f=fixture()
    if(issue==='legacy_budget')f.configuration.baselines=[{baseline_id:uuid(99),instance_id:f.instance(1),resources:{memory_bytes:mib,pids:1}}]
    if(issue==='wrong_boot')f.configuration.slot_pool!.slots[0].identity.boot_id=uuid(4)
    if(issue==='work_count')f.configuration.slot_pool!.slots=f.positions.slice(0,2)
    if(issue==='user')f.configuration.deployment_mode='user'
    if(issue==='legacy_lifecycle')f.dependencies.provisioning={} as NonNullable<typeof f.dependencies.provisioning>
    await expect(f.open()).rejects.toThrow('NOT_READY');expect(f.rows('pool_lease')).toEqual([])
  })
})
